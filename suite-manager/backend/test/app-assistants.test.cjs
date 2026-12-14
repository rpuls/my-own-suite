'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { AiConnectionsService, hashToken } = require('../src/ai/ai-connections-service.cjs');
const { AiStore } = require('../src/ai/ai-store.cjs');
const { ASSISTANT_TOKEN_KEY, AppAssistants } = require('../src/ai/app-assistants.cjs');
const { materializeRuntimeCompose, secretFilePath } = require('../src/apps/app-package-internals.cjs');
const { SuiteManagerStore } = require('../src/state/suite-manager-store.cjs');

const ASSISTANT_MANIFEST = { assistant: {}, id: 'helper', name: 'Helper' };

function installInstance(store, { id = 'inst-helper', packageId = 'helper' } = {}) {
  store.installAppInstance({
    at: '2026-12-14T10:00:00.000Z',
    instance: {
      categorySnapshot: 'tools',
      displayNameSnapshot: 'Helper Agent',
      id,
      manifestDigest: 'sha256:manifest',
      packageDigest: `sha256:${'a'.repeat(64)}`,
      packageId,
      packageVersion: '1.0.0',
      privacy: { posture: 'privacy-configured', reviewedAt: '2026-12-01T10:00:00.000Z', status: 'reviewed' },
      snapshotPath: `/var/lib/mos/app-packages/${id}/installed`,
      source: { kind: 'official-git', path: `apps/${packageId}`, repository: 'https://github.com/rpuls/my-own-suite', revision: '0123456789abcdef0123456789abcdef01234567', trust: 'mos-reviewed' },
    },
    operationId: `op-${id}`,
    request: {},
  });
  return store.getAppInstanceByPackageId(packageId);
}

async function harness(t, { https = true, manifest = ASSISTANT_MANIFEST } = {}) {
  const stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mos-app-assistants-'));
  const store = new SuiteManagerStore(stateDir);
  t.after(() => {
    store.close();
    fs.rmSync(stateDir, { force: true, recursive: true });
  });
  const secretDir = path.join(stateDir, 'app-secrets');
  const aiStore = new AiStore(store);
  const suiteAddress = { readOrNull: () => ({ host: 'home.example.net', scheme: https ? 'https' : 'http' }) };
  const current = { manifest };
  const assistants = new AppAssistants({
    aiStore,
    appPackages: { installedPackageFor: () => ({ manifest: current.manifest }) },
    mcpUrl: () => (https ? 'https://home.example.net/ai/mcp' : null),
    secretDir,
    store,
  });
  const restarts = [];
  const connections = new AiConnectionsService({
    aiStore,
    appAssistants: assistants,
    catalog: { keptSources: () => [] },
    restartApp: async (packageId) => { restarts.push(packageId); },
    secretDir,
    store,
    suiteAddress,
  });
  const instance = installInstance(store);
  const tokenFile = () => secretFilePath(secretDir, instance.id, ASSISTANT_TOKEN_KEY);
  return { aiStore, assistants, connections, current, instance, restarts, store, tokenFile };
}

test('an app that declares assistant gets all three values, one stable token, and a row at Off named after it', async (t) => {
  const h = await harness(t);
  const first = h.assistants.templateValues('helper');
  assert.deepEqual([...first.keys()].sort(), ['enabled', 'token', 'url']);
  assert.equal(first.get('enabled'), 'true');
  assert.equal(first.get('url'), 'https://home.example.net/ai/mcp');
  assert.match(first.get('token'), /^mos_ai_/u);
  assert.equal(h.assistants.templateValues('helper').get('token'), first.get('token'));

  const [client] = h.aiStore.listClients();
  assert.equal(client.route, 'app');
  assert.equal(client.defaultLevel, 'off');
  assert.equal(client.name, 'Helper Agent');
  assert.equal(client.instanceId, h.instance.id);
  assert.equal(h.connections.authenticate(first.get('token')).id, client.id);
});

test('an app gets no values, and no row, without assistant or without an HTTPS address', async (t) => {
  const plain = await harness(t, { manifest: { id: 'helper', name: 'Helper' } });
  assert.equal(plain.assistants.templateValues('helper').size, 0);
  const insecure = await harness(t, { https: false });
  assert.equal(insecure.assistants.templateValues('helper').size, 0);
  assert.equal(plain.aiStore.listClients().length + insecure.aiStore.listClients().length, 0);
});

test('switching an app assistant off or on restarts the running app, so it starts with or without tools', async (t) => {
  const h = await harness(t);
  h.assistants.templateValues('helper');
  const [client] = h.aiStore.listClients();
  await h.connections.updateClient(client.id, { enabled: false });
  assert.equal(h.assistants.templateValues('helper').size, 0);
  await h.connections.updateClient(client.id, { defaultLevel: 'see', enabled: false });
  assert.deepEqual(h.restarts, ['helper']);
  await h.connections.updateClient(client.id, { enabled: true });
  assert.equal(h.assistants.templateValues('helper').get('enabled'), 'true');
  assert.deepEqual(h.restarts, ['helper', 'helper']);
});

test('rotating an app assistant rewrites the secret and the hash, and restarts the running app', async (t) => {
  const h = await harness(t);
  const before = h.assistants.templateValues('helper').get('token');
  const [client] = h.aiStore.listClients();
  assert.deepEqual(await h.connections.rotateClientToken(client.id), { token: null });
  const after = fs.readFileSync(h.tokenFile(), 'utf8');
  assert.notEqual(after, before);
  assert.equal(h.aiStore.tokenHashOf(client.id), hashToken(after));
  assert.equal(h.connections.authenticate(before), null);
  assert.deepEqual(h.restarts, ['helper']);
});

test('a secret file and a row that moved apart are brought together from the file', async (t) => {
  const h = await harness(t);
  h.assistants.templateValues('helper');
  fs.writeFileSync(h.tokenFile(), 'mos_ai_restored');
  h.assistants.templateValues('helper');
  assert.equal(h.connections.authenticate('mos_ai_restored').instanceId, h.instance.id);
});

test('an app assistant cannot be made over HTTP or removed by hand, and keeps its own name', async (t) => {
  const h = await harness(t);
  assert.throws(() => h.connections.createClient({ name: 'Sneaky', preset: 'app', route: 'app' }), { code: 'AI_ROUTE_UNAVAILABLE' });
  h.assistants.templateValues('helper');
  const [client] = h.aiStore.listClients();
  assert.throws(() => h.connections.deleteClient(client.id), { code: 'AI_APP_CLIENT', statusCode: 409 });
  await h.connections.updateClient(client.id, { defaultLevel: 'see', name: 'Renamed' });
  assert.equal(h.aiStore.clientById(client.id).name, 'Helper Agent');
  assert.equal(h.aiStore.clientById(client.id).defaultLevel, 'see');
  assert.equal(h.connections.clients()[0].appPackageId, 'helper');
});

test('housekeeping adds the row of an installed assistant, and removes it once an update drops assistant', async (t) => {
  const h = await harness(t);
  h.connections.housekeeping();
  assert.equal(h.aiStore.listClients().length, 1);
  assert.equal(fs.existsSync(h.tokenFile()), true);
  h.current.manifest = { id: 'helper', name: 'Helper' };
  h.instance.packageDigest = `sha256:${'b'.repeat(64)}`;
  h.store.database.prepare('UPDATE app_instances SET package_digest = ? WHERE id = ?').run(h.instance.packageDigest, h.instance.id);
  h.connections.housekeeping();
  assert.equal(h.aiStore.listClients().length, 0);
  assert.equal(fs.existsSync(h.tokenFile()), false);
});

test('uninstalling the app removes its assistant, levels and exceptions, and keeps what it did', async (t) => {
  const h = await harness(t);
  h.assistants.templateValues('helper');
  const [client] = h.aiStore.listClients();
  const at = '2026-12-14T11:00:00.000Z';
  h.aiStore.setLevel({ at, clientId: client.id, level: 'see', source: 'memos' });
  h.aiStore.setException({ at, clientId: client.id, exception: 'block', tool: 'memos_memo_list_memos' });
  h.aiStore.recordActivity({ at, client, durationMs: 4, method: 'tools/call', outcome: 'ok', tool: 'memos_memo_list_memos' });

  h.store.deleteAppInstance({ instanceId: h.instance.id });
  const count = (table) => h.store.database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  assert.deepEqual([count('ai_clients'), count('ai_app_levels'), count('ai_tool_exceptions')], [0, 0, 0]);
  assert.equal(h.aiStore.activity().entries[0].clientRemoved, true);
});

test('a variable that reads ${mcp.*} is filled when the app has tools and left out when it has none', () => {
  const compose = { services: [{ environment: { KEEP: 'yes', MCP_MOS_TOKEN: '${mcp.token}', MCP_MOS_URL: '${mcp.url}' }, id: 'agent' }] };
  const filled = materializeRuntimeCompose(compose, [], [], { mcp: new Map([['enabled', 'true'], ['token', 'mos_ai_x'], ['url', 'https://home.example.net/ai/mcp']]) });
  assert.deepEqual(filled.services[0].environment, { KEEP: 'yes', MCP_MOS_TOKEN: 'mos_ai_x', MCP_MOS_URL: 'https://home.example.net/ai/mcp' });
  const empty = materializeRuntimeCompose(compose, [], [], { mcp: new Map() });
  assert.deepEqual(empty.services[0].environment, { KEEP: 'yes' });
});
