'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { APP_AGENT_CONTRACT_VERSION } = require('../../../shared/app-agent-contract.cjs');
const { AppInstallJobs } = require('../src/apps/app-install-jobs.cjs');
const { AppPackageService } = require('../src/apps/app-package-service.cjs');
const { validateManifestSemantics } = require('../src/apps/manifest-semantics.cjs');
const { SuiteManagerStore } = require('../src/state/suite-manager-store.cjs');

const repoApps = path.resolve(__dirname, '..', '..', '..', 'apps');
const PASSWORD = 'canary-Owner-Pw-7d2e';

function paperless(change = () => {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(repoApps, 'paperless-ngx', 'manifest.json'), 'utf8'));
  change(manifest);
  return validateManifestSemantics(manifest, { packageDir: path.join(repoApps, 'paperless-ngx') });
}

test('a valid account block passes, and each broken part is named', () => {
  assert.deepEqual(paperless(), []);
  assert.match(paperless((manifest) => { manifest.account.service = 'nowhere'; }).join('\n'), /account.service must name a service/u);
  assert.match(paperless((manifest) => { manifest.account.username.field = 'secretKey'; }).join('\n'), /account.username.field must name a non-secret setup field/u);
  assert.match(paperless((manifest) => { manifest.account.username.field = 'missing'; }).join('\n'), /account.username.field must name a non-secret setup field/u);
  assert.match(paperless((manifest) => { manifest.account.command = ['mos-account']; }).join('\n'), /first is an absolute path/u);
  assert.match(paperless((manifest) => { manifest.account.command = ['/usr/local/bin/mos-account', '${config.adminUsername}']; }).join('\n'), /must not contain \$\{\.\.\.\} templates/u);
  assert.match(paperless((manifest) => { manifest.account.username.pattern = '(['; }).join('\n'), /pattern must be a regular expression/u);
  assert.match(paperless((manifest) => { manifest.account.reset = 'no'; }).join('\n'), /account.reset must be true or false/u);
});

test('a manifest from before accounts, with the password as a secret setup field, still validates', () => {
  const before = (forget) => paperless((manifest) => {
    delete manifest.account;
    delete manifest.update.retired;
    manifest.setup.fields.push({ id: 'adminPassword', label: 'Admin password', secret: true, type: 'password', ...(forget ? { forgetAfterStart: true } : {}) });
    manifest.resources.services.paperless.env.PAPERLESS_ADMIN_PASSWORD = '${secret.adminPassword}';
  });
  assert.deepEqual(before(false), []);
  assert.deepEqual(before(true), []);
});

function jobsHarness(claims) {
  const calls = [];
  const jobs = new AppInstallJobs({
    addToHomepage: async () => {},
    claimAccount: async (id, account) => {
      calls.push(['claim', id, { ...account }]);
      const next = claims.shift();
      if (next) throw Object.assign(new Error('not yet'), { code: next });
      return { result: 'created' };
    },
    pause: async () => {},
    prepare: async (id, input) => { calls.push(['prepare', id, input]); },
    progressOf: () => ({ homepageApplied: false, installed: false, runtimeApplied: false }),
    start: async (id) => { calls.push(['start', id]); },
    waitForAddress: async () => ({ status: 'ready' }),
  });
  return { calls, jobs };
}

test('an install with an account sets it after the start, retries while the app is not ready, then lets go of the password', async () => {
  const { calls, jobs } = jobsHarness(['APP_ACCOUNT_NOT_READY', 'APP_AGENT_TIMEOUT']);
  const input = { account: { password: PASSWORD }, config: { adminUsername: 'owner' } };
  const begun = await jobs.begin('paperless-ngx', input);
  assert.deepEqual(begun.steps.map((step) => step.id), ['prepare', 'runtime', 'account', 'address', 'ready']);
  await jobs.lastRun;

  assert.equal(jobs.get('paperless-ngx').status, 'succeeded');
  assert.deepEqual(calls.map(([kind]) => kind), ['prepare', 'start', 'claim', 'claim', 'claim']);
  assert.ok(!JSON.stringify(calls.find(([kind]) => kind === 'prepare')).includes(PASSWORD));
  assert.ok(!JSON.stringify(jobs.get('paperless-ngx')).includes(PASSWORD));
});

test('a refused password fails the account step and leaves the rest to a new sign-in', async () => {
  const { jobs } = jobsHarness(['APP_ACCOUNT_PASSWORD_REJECTED']);
  await jobs.begin('paperless-ngx', { account: { password: PASSWORD }, config: {} });
  await jobs.lastRun;
  const job = jobs.get('paperless-ngx');
  assert.equal(job.status, 'failed');
  assert.equal(job.steps.find((step) => step.id === 'account').status, 'failed');
  assert.ok(!JSON.stringify(job).includes(PASSWORD));
});

async function serviceHarness() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mos-account-'));
  const appsDir = path.join(root, 'apps');
  await fsp.cp(path.join(repoApps, 'paperless-ngx'), path.join(appsDir, 'paperless-ngx'), { recursive: true });
  await fsp.rm(path.join(appsDir, 'paperless-ngx', 'privacy-review.json'), { force: true });
  const calls = [];
  const agent = {
    async apply(input) { calls.push(['apply', input]); return { status: 'applied', steps: [] }; },
    async claim(input) { calls.push(['claim', input]); return { result: 'created', status: 'claimed' }; },
    async snapshotPackage(input) { return { snapshotPath: path.join(appsDir, input.packageId) }; },
    async status() { return { contractVersion: APP_AGENT_CONTRACT_VERSION }; },
  };
  const store = new SuiteManagerStore(path.join(root, 'state'));
  store.insertOwner({ createdAt: '2026-11-28T00:00:00.000Z', email: 'owner@example.test', name: 'Owner', passwordHash: 'x' });
  const secretDir = path.join(root, 'secrets');
  const service = new AppPackageService({ agent, appsDir, secretDir, store });
  return { calls, root, secretDir, service, store };
}

async function filesUnder(dir) {
  const entries = await fsp.readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath || entry.path, entry.name));
}

test('the password reaches only the claim: no config row, no projection, no secret file, no apply', async () => {
  const h = await serviceHarness();
  const context = { appHost: 'paperless.example.test', baseHost: 'example.test', publicUrl: 'https://paperless.example.test/', scheme: 'https' };

  assert.throws(() => h.service.checkInstallAccount('paperless-ngx', { config: { adminUsername: 'owner' }, password: 'short' }), { code: 'APP_ACCOUNT_INPUT_INVALID' });
  assert.throws(() => h.service.checkInstallAccount('paperless-ngx', { config: { adminUsername: 'not allowed!' }, password: PASSWORD }), { code: 'APP_ACCOUNT_INPUT_INVALID' });
  assert.throws(() => h.service.checkInstallAccount('paperless-ngx', { config: { adminUsername: '  owner  ' }, password: PASSWORD }), { code: 'APP_ACCOUNT_INPUT_INVALID', message: /without spaces/u });
  assert.ok(h.service.checkInstallAccount('paperless-ngx', { config: { adminUsername: 'owner' }, password: PASSWORD }));

  await h.service.installPackage('paperless-ngx', { config: { adminUsername: 'owner' } });
  const instance = h.store.getAppInstanceByPackageId('paperless-ngx');
  assert.ok(instance.awaitingAccountSince);
  await h.service.applyPackageRuntime('paperless-ngx', context);
  assert.equal(h.calls.find(([kind]) => kind === 'apply')[1].awaitingAccount, true);

  const claimed = await h.service.claimPackageAccount('paperless-ngx', { password: PASSWORD });
  assert.equal(claimed.result, 'created');
  assert.equal(claimed.instance.awaitingAccount, false);
  const claim = h.calls.find(([kind]) => kind === 'claim')[1];
  assert.deepEqual(claim.account, { email: 'owner@example.test', password: PASSWORD, username: 'owner' });
  assert.equal(claim.packageDigest, instance.packageDigest);

  await h.service.applyPackageRuntime('paperless-ngx', context);
  assert.equal(h.calls.filter(([kind]) => kind === 'apply').at(-1)[1].awaitingAccount, undefined);
  for (const [kind, input] of h.calls) if (kind !== 'claim') assert.ok(!JSON.stringify(input).includes(PASSWORD), `${kind} must not carry the password`);
  assert.ok(!JSON.stringify(h.store.getAppConfig(instance.id)).includes(PASSWORD));
  assert.ok(!JSON.stringify(h.service.renderedProjections(instance)).includes(PASSWORD));
  for (const file of [...await filesUnder(h.secretDir), ...await filesUnder(path.join(h.root, 'state'))]) {
    assert.ok(!(await fsp.readFile(file)).includes(PASSWORD), `${file} must not hold the password`);
  }
});

test('a new password is set only on a claimed app whose package can reset', async () => {
  const h = await serviceHarness();
  await h.service.installPackage('paperless-ngx', { config: { adminUsername: 'owner' } });
  await assert.rejects(h.service.resetPackageAccount('paperless-ngx', { password: PASSWORD }), { code: 'APP_ACCOUNT_NOT_CLAIMED' });
  await h.service.claimPackageAccount('paperless-ngx', { password: PASSWORD });
  assert.equal((await h.service.resetPackageAccount('paperless-ngx', { password: `${PASSWORD}-new` })).result, 'created');
  assert.equal(h.calls.filter(([kind]) => kind === 'claim').at(-1)[1].account.password, `${PASSWORD}-new`);

  const noReset = await serviceHarness();
  const file = path.join(noReset.root, 'apps', 'paperless-ngx', 'manifest.json');
  const manifest = JSON.parse(await fsp.readFile(file, 'utf8'));
  await fsp.writeFile(file, `${JSON.stringify({ ...manifest, account: { ...manifest.account, reset: false } }, null, 2)}\n`);
  await noReset.service.installPackage('paperless-ngx', { config: { adminUsername: 'owner' } });
  await noReset.service.claimPackageAccount('paperless-ngx', { password: PASSWORD });
  await assert.rejects(noReset.service.resetPackageAccount('paperless-ngx', { password: PASSWORD }), { code: 'APP_ACCOUNT_RESET_UNSUPPORTED' });
});

test('an app from before accounts is never held and is asked for no sign-in', async () => {
  const h = await serviceHarness();
  const dir = path.join(h.root, 'apps', 'paperless-ngx');
  const { account, ...manifest } = JSON.parse(await fsp.readFile(path.join(dir, 'manifest.json'), 'utf8'));
  delete manifest.update.retired;
  manifest.setup.fields.push({ forgetAfterStart: true, id: 'adminPassword', label: 'Admin password', required: true, secret: true, type: 'password' });
  manifest.resources.services.paperless.env.PAPERLESS_ADMIN_PASSWORD = '${secret.adminPassword}';
  await fsp.writeFile(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  assert.equal(h.service.checkInstallAccount('paperless-ngx', { config: {} }), null);
  await h.service.installPackage('paperless-ngx', { config: { adminPassword: 'old-style', adminUsername: 'owner' } });
  assert.equal(h.store.getAppInstanceByPackageId('paperless-ngx').awaitingAccountSince, null);
  await h.service.applyPackageRuntime('paperless-ngx', { appHost: 'paperless.example.test', baseHost: 'example.test', publicUrl: 'https://paperless.example.test/', scheme: 'https' });
  assert.equal(h.calls.find(([kind]) => kind === 'apply')[1].awaitingAccount, undefined);
  await assert.rejects(h.service.claimPackageAccount('paperless-ngx', { password: PASSWORD }), { code: 'APP_ACCOUNT_NOT_DECLARED' });
});

test('the account contract refuses a password longer than the app agent accepts', () => {
  const { ACCOUNT_VALUE_MAX_LENGTH, accountInputProblem, accountOf } = require('../../../shared/app-account-contract.cjs');
  const account = accountOf(JSON.parse(fs.readFileSync(path.join(repoApps, 'paperless-ngx', 'manifest.json'), 'utf8')));
  assert.equal(accountInputProblem(account, { password: 'x'.repeat(ACCOUNT_VALUE_MAX_LENGTH), username: 'owner' }), null);
  assert.equal(accountInputProblem(account, { password: 'x'.repeat(ACCOUNT_VALUE_MAX_LENGTH + 1), username: 'owner' }).field, 'password');
});

test('an env var that reads a secret MOS does not hold is left out of the projection', () => {
  const { materializeRuntimeCompose } = require('../src/apps/app-package-internals.cjs');
  const compose = { services: [{ environment: { ADMIN_PASSWORD: '${secret.adminPassword}', SECRET_KEY: '${secret.secretKey}' }, id: 'app' }] };
  const held = [{ key: 'secretKey', rawValue: 'held-value', secret: true, secretRef: 'secretKey' }];
  assert.deepEqual(materializeRuntimeCompose(compose, held).services[0].environment, { SECRET_KEY: 'held-value' });
});

test('an env var that reads an optional setup field the owner left empty is left out, never shipped as literal text', () => {
  const { materializeRuntimeCompose, renderDryRunProjections } = require('../src/apps/app-package-internals.cjs');
  const compose = { services: [{ environment: { EXTRA_URL: '${config.extraUrl}', NAME: '${config.name}' }, id: 'app' }] };
  const held = [{ key: 'name', secret: false, value: 'Owner' }];
  assert.deepEqual(materializeRuntimeCompose(compose, held).services[0].environment, { NAME: 'Owner' });
  // The stored render keeps the reference, as it does for integration env resolved later.
  const manifest = { health: { type: 'http', url: 'http://app:80/' }, id: 'app', resources: { services: { app: { dockerfile: 'Dockerfile', env: compose.services[0].environment, internalPort: 80 } } }, routes: [] };
  assert.equal(renderDryRunProjections(manifest, held).find((projection) => projection.kind === 'compose').content.services[0].environment.EXTRA_URL, '${config.extraUrl}');
});

test('Stirling PDF asks an existing install for nothing, and a new install still needs a sign-in name', () => {
  const { compareAppPackages } = require('../src/apps/app-update-comparison.cjs');
  const { accountInputProblem, accountOf } = require('../../../shared/app-account-contract.cjs');
  const { readAppPackageManifest } = require('../src/apps/package-manifest.cjs');
  const packageDir = path.join(repoApps, 'stirling-pdf');
  const current = readAppPackageManifest(packageDir);
  // 0.2.7, the version 0.23.1 shipped, had neither a setup field nor an account.
  const { account, setup, ...before } = current.manifest;
  const comparison = compareAppPackages({ candidate: current, installed: { ...current, folders: [], manifest: { ...before, version: '0.2.7' } }, minimumMosMet: true, platformVersion: '99.0.0' });
  assert.deepEqual(comparison.changes.filter((change) => change.classification === 'operator-action-required'), []);
  assert.equal(accountInputProblem(accountOf(current.manifest), { password: 'long-enough-password', username: '' }).field, 'username');
});
