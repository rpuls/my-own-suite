// A platform update ends by applying every app whose containers another platform
// created. These tests hold that at the service: who is chosen, what is reported,
// and what an ordinary restart leaves alone.

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { APP_AGENT_CONTRACT_VERSION } = require('../../../shared/app-agent-contract.cjs');
const { AppPackageService } = require('../src/apps/app-package-service.cjs');
const { AttentionService } = require('../src/attention/attention-service.cjs');
const { SuiteManagerStore } = require('../src/state/suite-manager-store.cjs');
const { UpdateService } = require('../src/updates/update-service.cjs');

const appsDir = path.resolve(__dirname, '..', '..', '..', 'apps');
const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);

const requestContext = {
  publicUrlFor: (packageId) => ({ appHost: `${packageId}.example.test`, baseHost: 'example.test', publicUrl: `https://${packageId}.example.test/`, scheme: 'https' }),
};

async function twoApps(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mos-platform-reapply-'));
  const store = new SuiteManagerStore(path.join(root, 'state'));
  t.after(() => store.close());
  const agent = {
    applies: [],
    drives: [],
    revision: OLD,
    failFor: new Set(),
    async apply(input) {
      if (agent.failFor.has(input.packageId)) throw Object.assign(new Error('container exited'), { code: 'APP_RUNTIME_FAILED' });
      agent.applies.push(input.packageId);
      return { status: 'applied', steps: [] };
    },
    async checkHealth() { return { status: 'healthy' }; },
    async snapshotPackage(input) { return { snapshotPath: path.join(appsDir, input.packageId) }; },
    async status() { return { contractVersion: APP_AGENT_CONTRACT_VERSION, platformRevision: agent.revision }; },
    async storageInventory() { return { drives: agent.drives }; },
  };
  const service = new AppPackageService({ agent, appsDir, store });
  await service.installPackage('stirling-pdf', { config: { adminUsername: 'owner@example.test' } });
  await service.installPackage('radicale', { config: { adminPassword: 'calendar passphrase', adminUsername: 'owner', calendarName: 'Family' } });
  for (const packageId of ['stirling-pdf', 'radicale']) await service.applyPackageRuntime(packageId, requestContext.publicUrlFor(packageId));
  agent.applies.length = 0;
  return { agent, service, store };
}

const homepageService = { reconcileUrls: async () => ({ status: 'applied' }) };

test('an ordinary restart on the same platform applies nothing', async (t) => {
  const { agent, service } = await twoApps(t);

  const result = await service.reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.equal(result.status, 'nothing');
  assert.deepEqual(result.apps, []);
  assert.deepEqual(agent.applies, []);
  assert.deepEqual(service.platformReapplyProgress(), { queue: [], state: 'done' });
});

test('only the apps another platform applied are applied again, and the queue is reported', async (t) => {
  const { agent, service } = await twoApps(t);
  agent.revision = NEW;
  await service.applyPackageRuntime('radicale', requestContext.publicUrlFor('radicale'));
  agent.applies.length = 0;
  const queues = [];

  const result = await service.reapplyPlatformRuntimes({ ...requestContext, homepageService }, { onApp: (queue) => queues.push(queue.map(({ name, state }) => `${name}:${state}`)) });

  assert.deepEqual(agent.applies, ['stirling-pdf']);
  assert.equal(result.status, 'applied');
  assert.deepEqual(result.apps.map(({ packageId, state }) => [packageId, state]), [['stirling-pdf', 'done']]);
  assert.deepEqual(queues, [['Stirling PDF:rebuilding'], ['Stirling PDF:done']]);
  assert.equal(service.lastPlatformReapply, result);
  assert.deepEqual(service.platformReapplyProgress().state, 'done');
  agent.applies.length = 0;
  assert.equal((await service.reapplyPlatformRuntimes({ ...requestContext, homepageService })).status, 'nothing');
});

test('an agent that names no revision gets every app applied again', async (t) => {
  const { agent, service } = await twoApps(t);
  agent.revision = null;

  const result = await service.reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.deepEqual(agent.applies.sort(), ['radicale', 'stirling-pdf']);
  assert.equal(result.status, 'applied');
});

test('an agent that does not answer leaves every app as it was', async (t) => {
  const { agent, service } = await twoApps(t);
  agent.status = async () => { throw new Error('socket closed'); };

  const result = await service.reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.equal(result.status, 'skipped');
  assert.deepEqual(agent.applies, []);
});

test('an app that fails to come back is reported, named by attention, and does not stop the others', async (t) => {
  const { agent, service, store } = await twoApps(t);
  agent.revision = NEW;
  agent.failFor.add('stirling-pdf');

  const result = await service.reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.equal(result.status, 'partial');
  assert.deepEqual(result.apps.map(({ error, packageId, state }) => [packageId, state, error]), [
    ['radicale', 'done', undefined],
    ['stirling-pdf', 'failed', 'APP_RUNTIME_FAILED'],
  ]);
  assert.equal(service.platformReapplyProgress().state, 'partial');

  const attention = new AttentionService({
    aiConnections: { aiStore: { levelFor: () => 'off', listClients: () => [] }, catalog: { sources: () => [], tokenOf: () => null } },
    appPackages: { containersDown: async () => () => false, lastPlatformReapply: service.lastPlatformReapply },
    backupAgent: { status: async () => null },
    chatGptTunnel: { status: async () => null },
    installJobs: { get: () => null },
    now: () => new Date(),
    storage: { inventory: async () => ({ storage: [] }) },
    store,
    updateJobs: { get: () => null },
    updates: { lastKnown: async () => ({ serviceAvailable: false }) },
  });
  assert.deepEqual((await attention.issues()).filter((issue) => issue.check === 'app-platform-reapply').map((issue) => [issue.text, issue.detail, issue.app]), [
    ['Stirling PDF did not come back after the update', 'Its page under Apps says what happened.', 'stirling-pdf'],
  ]);
});

test('an app paused on an unplugged drive is skipped with the reason', async (t) => {
  const { agent, service } = await twoApps(t);
  agent.revision = NEW;
  agent.drives = [{ apps: ['radicale'], name: 'Backup disk', state: 'away' }];

  const result = await service.reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.deepEqual(agent.applies, ['stirling-pdf']);
  const skipped = result.apps.find((app) => app.packageId === 'radicale');
  assert.equal(skipped.state, 'skipped');
  assert.match(skipped.reason, /paused while Backup disk is unplugged/u);
  assert.equal(result.status, 'applied');
});

test('the Updates screen reads the apps coming back from the update service', async (t) => {
  const { agent, service } = await twoApps(t);
  const updates = new UpdateService({ agent: { summary: async () => ({ currentJob: null, track: {} }) }, appPackages: service });
  assert.equal((await updates.progress()).apps, null);

  agent.revision = NEW;
  const running = service.reapplyPlatformRuntimes({ ...requestContext, homepageService });
  assert.equal((await updates.progress()).apps.state, 'running');
  await running;
  assert.equal((await updates.progress()).apps.state, 'done');
});
