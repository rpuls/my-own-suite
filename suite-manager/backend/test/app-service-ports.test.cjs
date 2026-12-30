const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { APP_AGENT_CONTRACT_VERSION } = require('../../../shared/app-agent-contract.cjs');
const { AppPackageService, preferredLoopbackPorts } = require('../src/apps/app-package-service.cjs');
const { SuiteManagerStore } = require('../src/state/suite-manager-store.cjs');

const appsDir = path.resolve(__dirname, '..', '..', '..', 'apps');
const REVISION = 'a'.repeat(40);
const publicUrlFor = (packageId) => ({ appHost: `${packageId}.example.test`, baseHost: 'example.test', publicUrl: `https://${packageId}.example.test/`, scheme: 'https' });

function recordingAgent() {
  const agent = {
    applied: new Map(),
    async apply(input) { agent.applied.set(input.packageId, input); return { status: 'applied', steps: [] }; },
    async checkHealth() { return { status: 'healthy' }; },
    async snapshotPackage(input) { return { snapshotPath: path.join(appsDir, input.packageId) }; },
    async status() { return { contractVersion: APP_AGENT_CONTRACT_VERSION, platformRevision: REVISION }; },
    async storageInventory() { return { drives: [] }; },
  };
  return agent;
}

function portsOf(service, packageId) {
  const instance = service.store.getAppInstanceByPackageId(packageId);
  const projections = service.renderedProjections(instance);
  const compose = projections.find((projection) => projection.kind === 'compose').content;
  const caddy = projections.find((projection) => projection.kind === 'caddy').content;
  return { caddy: caddy.routes.map((route) => route.reverseProxy), compose: compose.services.filter((entry) => entry.loopbackPort).map((entry) => entry.loopbackPort) };
}

test('an app whose preferred port another app holds is given a free one, and keeps it after a restart', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mos-service-ports-'));
  const store = new SuiteManagerStore(path.join(root, 'state'));
  t.after(() => store.close());
  const agent = recordingAgent();
  const service = new AppPackageService({ agent, appsDir, platformReapply: { platformRevision: REVISION }, store });
  await service.installPackage('stirling-pdf', { config: { adminUsername: 'owner@example.test' } });
  const wanted = preferredLoopbackPorts(require('../../../apps/radicale/manifest.json'), 'radicale').get('radicale');
  store.appServicePorts(store.getAppInstanceByPackageId('stirling-pdf').id, new Map([['retired-service', wanted]]), { base: 18000, span: 1000 });

  await service.installPackage('radicale', { config: { adminPassword: 'calendar passphrase', adminUsername: 'owner', calendarName: 'Family' } });
  await service.applyPackageRuntime('radicale', publicUrlFor('radicale'));

  const held = portsOf(service, 'radicale');
  assert.equal(held.compose.includes(wanted), false);
  assert.equal(held.caddy.every((target) => held.compose.map((port) => `127.0.0.1:${port}`).includes(target)), true);
  assert.deepEqual(agent.applied.get('radicale').compose.services.filter((entry) => entry.loopbackPort).map((entry) => entry.loopbackPort), held.compose);

  const restarted = new AppPackageService({ agent, appsDir, platformReapply: { platformRevision: REVISION }, store });
  assert.deepEqual(portsOf(restarted, 'radicale'), held);
});

test('a port another program took is given up, so the retry starts the app on a free one', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mos-service-ports-'));
  const store = new SuiteManagerStore(path.join(root, 'state'));
  t.after(() => store.close());
  const agent = recordingAgent();
  const service = new AppPackageService({ agent, appsDir, platformReapply: { platformRevision: REVISION }, store });
  await service.installPackage('radicale', { config: { adminPassword: 'calendar passphrase', adminUsername: 'owner', calendarName: 'Family' } });
  const [taken] = portsOf(service, 'radicale').compose;
  const succeed = agent.apply;
  agent.apply = async () => { throw Object.assign(new Error('Another program on this server uses the port MOS gave this app.'), { code: 'APP_PORT_TAKEN', port: taken }); };

  await assert.rejects(service.applyPackageRuntime('radicale', publicUrlFor('radicale')), { code: 'APP_PORT_TAKEN' });
  agent.apply = succeed;
  await service.applyPackageRuntime('radicale', publicUrlFor('radicale'));

  assert.equal(portsOf(service, 'radicale').compose.includes(taken), false);
  assert.equal(agent.applied.get('radicale').compose.services.some((entry) => entry.loopbackPort === taken), false);
});
