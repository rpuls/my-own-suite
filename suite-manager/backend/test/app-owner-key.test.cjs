'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { APP_AGENT_CONTRACT_VERSION } = require('../../../shared/app-agent-contract.cjs');
const { createConfigRows } = require('../src/apps/app-package-internals.cjs');
const { AppPackageService } = require('../src/apps/app-package-service.cjs');
const { validateManifestSemantics } = require('../src/apps/manifest-semantics.cjs');
const { publicPackageSummary } = require('../src/apps/package-manifest.cjs');
const { SuiteManagerStore } = require('../src/state/suite-manager-store.cjs');

const repoApps = path.resolve(__dirname, '..', '..', '..', 'apps');
const KEY_FIELD = { generated: { bytes: 32, encoding: 'hex', kind: 'random' }, id: 'shortcutKey', label: 'Key for your shortcut', ownerKey: true, secret: true, type: 'password' };
const FIRST_KEY = 'a'.repeat(64);
const SECOND_KEY = 'b'.repeat(64);

function withShortcutKey(manifest, field = KEY_FIELD) {
  manifest.setup.fields.push(field);
  manifest.resources.services.paperless.env.SHORTCUT_KEY = '${secret.shortcutKey}';
  return manifest;
}

function paperlessManifest() {
  return JSON.parse(fs.readFileSync(path.join(repoApps, 'paperless-ngx', 'manifest.json'), 'utf8'));
}

function context() {
  return { appHost: 'paperless.example.test', baseHost: 'example.test', publicUrl: 'https://paperless.example.test/', scheme: 'https' };
}

// Answers the health probe from the last runtime it applied, so a key the test
// declares fatal makes the app fail to come back for as long as it is applied.
function recordingAgent(fatalKey = null) {
  const state = { compose: null };
  return {
    state,
    async apply(input) { state.compose = input.compose; return { status: 'applied', steps: [] }; },
    async checkHealth() {
      const env = state.compose?.services.find((item) => item.id === 'paperless')?.environment || {};
      if (fatalKey && env.SHORTCUT_KEY === fatalKey) throw new Error('container exited');
      return { status: 'healthy' };
    },
    async claim() { return { result: 'created', status: 'claimed' }; },
    async connectNetwork() { return { status: 'connected' }; },
    async snapshotPackage(input) { return { snapshotPath: path.join(state.appsDir, input.packageId) }; },
    async status() { return { contractVersion: APP_AGENT_CONTRACT_VERSION }; },
  };
}

async function installed(t, { fatalKey = null, key = FIRST_KEY } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mos-owner-key-'));
  const appsDir = path.join(root, 'apps');
  await fsp.cp(path.join(repoApps, 'paperless-ngx'), path.join(appsDir, 'paperless-ngx'), { recursive: true });
  await fsp.rm(path.join(appsDir, 'paperless-ngx', 'privacy-review.json'), { force: true });
  await fsp.writeFile(path.join(appsDir, 'paperless-ngx', 'manifest.json'), JSON.stringify(withShortcutKey(paperlessManifest()), null, 2));
  const agent = recordingAgent(fatalKey);
  agent.state.appsDir = appsDir;
  const store = new SuiteManagerStore(path.join(root, 'state'));
  t.after(() => store.close());
  // A minute passes on every clock read, so a health wait gives up at once.
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 11, 16) + (tick++ * 60_000));
  const service = new AppPackageService({ agent, appsDir, now, secretDir: path.join(root, 'secrets'), store });
  await service.installPackage('paperless-ngx', { adminUsername: 'owner', ocrLanguage: 'eng', ...(key ? { shortcutKey: key } : {}), timeZone: 'Europe/Amsterdam' });
  await service.applyPackageRuntime('paperless-ngx', context());
  return { agent, service, store };
}

function appliedKey(agent) {
  return agent.state.compose.services.find((item) => item.id === 'paperless').environment.SHORTCUT_KEY;
}

test('an owner key must be a generated secret, and the browser learns its strength', () => {
  const errors = (field) => validateManifestSemantics(withShortcutKey(paperlessManifest(), field), { packageDir: path.join(repoApps, 'paperless-ngx') });
  assert.deepEqual(errors(KEY_FIELD), []);
  assert.match(errors({ ...KEY_FIELD, generated: undefined }).join('\n'), /ownerKey needs a generated secret field/u);
  assert.match(errors({ ...KEY_FIELD, secret: false }).join('\n'), /ownerKey needs a generated secret field/u);
  assert.match(errors({ ...KEY_FIELD, ownerKey: 'yes' }).join('\n'), /ownerKey must be true or false/u);

  const field = publicPackageSummary(withShortcutKey(paperlessManifest())).setup.fields.find((item) => item.id === 'shortcutKey');
  assert.deepEqual(field.ownerKey, { bytes: 32, encoding: 'hex' });
});

test('the key shown at install is the one the app runs with, and a weaker one is refused', async (t) => {
  const { agent } = await installed(t);
  assert.equal(appliedKey(agent), FIRST_KEY);

  const secretDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mos-owner-key-rows-'));
  const manifest = withShortcutKey(paperlessManifest());
  assert.throws(() => createConfigRows({ input: { adminUsername: 'owner', shortcutKey: 'short' }, instanceId: 'x', manifest, secretDir }), { code: 'APP_SETUP_INVALID' });
  const rows = createConfigRows({ input: { adminUsername: 'owner', shortcutKey: FIRST_KEY }, instanceId: 'y', manifest, secretDir });
  assert.equal(rows.find((row) => row.key === 'shortcutKey').source, 'generated');
});

test('an app has no owner key until the owner makes one, even when the field is required', async (t) => {
  const secretDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mos-owner-key-none-'));
  const manifest = withShortcutKey(paperlessManifest(), { ...KEY_FIELD, required: true });
  const rows = createConfigRows({ input: { adminUsername: 'owner' }, instanceId: 'z', manifest, secretDir });
  assert.equal(rows.some((row) => row.key === 'shortcutKey'), false);

  const { agent } = await installed(t, { key: null });
  assert.equal(appliedKey(agent), undefined);
});

test('a key made later reaches the app, and one that stops it leaves the app without a key again', async (t) => {
  const { agent, service, store } = await installed(t, { fatalKey: SECOND_KEY, key: null });
  const keyRow = () => store.getAppConfig(store.getAppInstanceByPackageId('paperless-ngx').id).find((row) => row.key === 'shortcutKey');

  assert.equal((await service.savePackageEnvironment('paperless-ngx', { entries: [], keys: { shortcutKey: FIRST_KEY } }, context())).status, 'applied');
  assert.equal(appliedKey(agent), FIRST_KEY);
  assert.ok(keyRow().fingerprint);

  assert.equal((await service.savePackageEnvironment('paperless-ngx', { entries: [], keys: { shortcutKey: null } }, context())).status, 'applied');
  assert.equal(appliedKey(agent), undefined);
  assert.equal(keyRow(), undefined);

  assert.equal((await service.savePackageEnvironment('paperless-ngx', { entries: [], keys: { shortcutKey: SECOND_KEY } }, context())).status, 'rolled-back');
  assert.equal(appliedKey(agent), undefined);
  assert.equal(keyRow(), undefined);
});

test('removing a key that the app cannot start without puts the key back', async (t) => {
  const { agent, service } = await installed(t, { fatalKey: undefined });
  agent.checkHealth = async () => {
    const env = agent.state.compose?.services.find((item) => item.id === 'paperless')?.environment || {};
    if (!env.SHORTCUT_KEY) throw new Error('container exited');
    return { status: 'healthy' };
  };
  const saved = await service.savePackageEnvironment('paperless-ngx', { entries: [], keys: { shortcutKey: null } }, context());
  assert.equal(saved.status, 'rolled-back');
  assert.equal(appliedKey(agent), FIRST_KEY);
});

test('a new key replaces the old one in the running app, and only its fingerprint is kept', async (t) => {
  const { agent, service, store } = await installed(t);
  const before = store.getAppConfig(store.getAppInstanceByPackageId('paperless-ngx').id).find((row) => row.key === 'shortcutKey');

  const saved = await service.savePackageEnvironment('paperless-ngx', { entries: [], keys: { shortcutKey: SECOND_KEY } }, context());

  assert.equal(saved.status, 'applied');
  assert.equal(appliedKey(agent), SECOND_KEY);
  const after = store.getAppConfig(store.getAppInstanceByPackageId('paperless-ngx').id).find((row) => row.key === 'shortcutKey');
  assert.notEqual(after.fingerprint, before.fingerprint);
  assert.equal(JSON.stringify(saved).includes(SECOND_KEY), false);
});

test('a new key that stops the app is put back with the old one', async (t) => {
  const { agent, service } = await installed(t, { fatalKey: SECOND_KEY });
  const saved = await service.savePackageEnvironment('paperless-ngx', { entries: [], keys: { shortcutKey: SECOND_KEY } }, context());
  assert.equal(saved.status, 'rolled-back');
  assert.equal(appliedKey(agent), FIRST_KEY);
});

test('only an owner key of the declared strength can be replaced', async (t) => {
  const { service } = await installed(t);
  await assert.rejects(service.savePackageEnvironment('paperless-ngx', { entries: [], keys: { shortcutKey: 'B'.repeat(64) } }, context()), { code: 'APP_KEY_INVALID' });
  await assert.rejects(service.savePackageEnvironment('paperless-ngx', { entries: [], keys: { adminUsername: SECOND_KEY } }, context()), { code: 'APP_KEY_INVALID' });
});
