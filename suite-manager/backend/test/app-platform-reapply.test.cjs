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
  const service = new AppPackageService({ agent, appsDir, platformReapply: { platformRevision: OLD }, store });
  await service.installPackage('stirling-pdf', { config: { adminUsername: 'owner@example.test' } });
  await service.installPackage('radicale', { config: { adminPassword: 'calendar passphrase', adminUsername: 'owner', calendarName: 'Family' } });
  for (const packageId of ['stirling-pdf', 'radicale']) await service.applyPackageRuntime(packageId, requestContext.publicUrlFor(packageId));
  agent.applies.length = 0;
  return { agent, service, store };
}

const homepageService = { reconcileUrls: async () => ({ status: 'applied' }) };

// Suite Manager starting again on another commit, over the same state and agent.
function restartedOn({ agent, store }, platformRevision, { attempts = 3, sleeps = [], updateState = null } = {}) {
  return new AppPackageService({ agent, appsDir, platformReapply: { agentWait: { attempts, intervalMs: 5 }, platformRevision, sleep: async (ms) => { sleeps.push(ms); }, updateState }, store });
}

test('an ordinary restart on the same platform applies nothing', async (t) => {
  const { agent, service } = await twoApps(t);

  const result = await service.reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.equal(result.status, 'nothing');
  assert.deepEqual(result.apps, []);
  assert.deepEqual(agent.applies, []);
  assert.deepEqual(service.platformReapplyProgress(), { queue: [], state: 'done' });
});

test('only the apps another platform applied are applied again, and the queue is reported', async (t) => {
  const apps = await twoApps(t);
  const { agent } = apps;
  agent.revision = NEW;
  const service = restartedOn(apps, NEW);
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

test('the old agent still running after an update is waited for, and the new one applies every app', async (t) => {
  const apps = await twoApps(t);
  const { agent } = apps;
  const answers = [null, OLD, NEW];
  agent.status = async () => ({ contractVersion: APP_AGENT_CONTRACT_VERSION, platformRevision: answers.length ? answers.shift() : NEW });
  const sleeps = [];

  const result = await restartedOn(apps, NEW, { sleeps }).reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.equal(sleeps.length, 2);
  assert.deepEqual(agent.applies.sort(), ['radicale', 'stirling-pdf']);
  assert.equal(result.status, 'applied');
  assert.equal(result.platformRevision, NEW);
});

test('a running update is waited out before the apps are applied again', async (t) => {
  const apps = await twoApps(t);
  apps.agent.revision = NEW;
  const states = [{ currentJob: { status: 'running' }, unfinished: true }, { currentJob: { status: 'succeeded' }, unfinished: false }];
  const sleeps = [];

  const result = await restartedOn(apps, NEW, { sleeps, updateState: async () => states.shift() }).reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.equal(sleeps.length, 1);
  assert.equal(result.status, 'applied');
  assert.deepEqual(apps.agent.applies.sort(), ['radicale', 'stirling-pdf']);
});

test('after a reboot cut an update off, the apps wait for Finish update instead of a half-reconciled host', async (t) => {
  const apps = await twoApps(t);
  apps.agent.revision = NEW;

  const result = await restartedOn(apps, NEW, { updateState: async () => ({ currentJob: { status: 'failed' }, unfinished: true }) }).reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.equal(result.status, 'skipped');
  assert.match(result.reason, /Finish update/u);
  assert.deepEqual(apps.agent.applies, []);
  const unreachable = await restartedOn(apps, NEW, { updateState: async () => { throw new Error('socket closed'); } }).reapplyPlatformRuntimes({ ...requestContext, homepageService });
  assert.equal(unreachable.status, 'applied');
});

test('an agent that never comes back on this version leaves every app as it was, and attention says so', async (t) => {
  const apps = await twoApps(t);
  const { agent, store } = apps;
  const service = restartedOn(apps, NEW);

  const result = await service.reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.equal(result.status, 'skipped');
  assert.match(result.reason, /did not come back on this version/u);
  assert.deepEqual(agent.applies, []);
  assert.deepEqual((await attentionFor(service, store).issues()).filter((issue) => issue.check === 'app-platform-reapply').map((issue) => issue.text), [
    'Your apps were not brought onto the new version',
  ]);
});

test('an ordinary restart while the app agent is down holds nothing and waits for nothing', async (t) => {
  const apps = await twoApps(t);
  apps.agent.status = async () => { throw new Error('socket closed'); };
  const sleeps = [];

  const result = await restartedOn(apps, OLD, { sleeps }).reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.equal(result.status, 'nothing');
  assert.deepEqual(sleeps, []);
});

test('an installed app that was never started is left for the owner to start', async (t) => {
  const apps = await twoApps(t);
  await apps.service.installPackage('memos', { config: { adminUsername: 'owner' } });
  assert.equal(apps.store.getAppInstanceByPackageId('memos').status, 'installed');
  apps.agent.revision = NEW;

  const result = await restartedOn(apps, NEW).reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.deepEqual(apps.agent.applies.sort(), ['radicale', 'stirling-pdf']);
  assert.equal(result.status, 'applied');
});

test('a Suite Manager that cannot read its own revision applies nothing and says why', async (t) => {
  const apps = await twoApps(t);
  apps.agent.revision = NEW;

  const result = await restartedOn(apps, null).reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.equal(result.status, 'skipped');
  assert.match(result.reason, /could not read which version it runs/u);
  assert.deepEqual(apps.agent.applies, []);
});

test('an app that fails to come back is reported, named by attention, and does not stop the others', async (t) => {
  const apps = await twoApps(t);
  const { agent, store } = apps;
  agent.revision = NEW;
  agent.failFor.add('stirling-pdf');
  const service = restartedOn(apps, NEW);

  const result = await service.reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.equal(result.status, 'partial');
  assert.deepEqual(result.apps.map(({ error, packageId, state }) => [packageId, state, error]), [
    ['radicale', 'done', undefined],
    ['stirling-pdf', 'failed', 'APP_RUNTIME_FAILED'],
  ]);
  assert.equal(service.platformReapplyProgress().state, 'partial');

  const attention = attentionFor(service, store);
  assert.deepEqual((await attention.issues()).filter((issue) => issue.check === 'app-platform-reapply').map((issue) => [issue.text, issue.detail, issue.app]), [
    ['Stirling PDF did not come back after the update', 'Its page under Apps says what happened.', 'stirling-pdf'],
  ]);
});

test('a link between apps that cannot be put back keeps every app\'s own result, and attention names it', async (t) => {
  const apps = await twoApps(t);
  const { agent, store } = apps;
  agent.revision = NEW;
  const service = restartedOn(apps, NEW);
  const radicale = store.getAppInstanceByPackageId('radicale');
  store.getAppIntegrations = () => [{ consumerInstanceId: radicale.id, id: 'link-1', providerInstanceId: 'gone', status: 'connected' }];
  service.reapplyIntegrationRelationship = async () => ({ relationshipId: 'link-1', status: 'failed' });

  const result = await service.reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.equal(result.status, 'partial');
  assert.deepEqual(result.apps.map(({ packageId, state }) => [packageId, state]), [['radicale', 'done'], ['stirling-pdf', 'done']]);
  assert.match(result.reason, /Radicale and an app could not be connected again/u);
  assert.deepEqual((await attentionFor(service, store).issues()).filter((issue) => issue.check === 'app-platform-reapply').map((issue) => issue.text), [
    'Your apps came back, but MOS could not finish connecting them',
  ]);
});

test('an app paused on an unplugged drive is skipped with the reason', async (t) => {
  const apps = await twoApps(t);
  const { agent } = apps;
  agent.revision = NEW;
  const service = restartedOn(apps, NEW);
  agent.drives = [{ apps: ['radicale'], name: 'Backup disk', state: 'away' }];

  const result = await service.reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.deepEqual(agent.applies, ['stirling-pdf']);
  const skipped = result.apps.find((app) => app.packageId === 'radicale');
  assert.equal(skipped.state, 'skipped');
  assert.match(skipped.reason, /paused while Backup disk is unplugged/u);
  assert.equal(result.status, 'applied');
});

test('an app that saves to a drive that can only be read is skipped, and a reader on it is applied', async (t) => {
  const apps = await twoApps(t);
  const { agent } = apps;
  agent.revision = NEW;
  agent.drives = [{ apps: ['radicale', 'stirling-pdf'], name: 'Backup disk', state: 'read-only', writers: ['radicale'] }];

  const result = await restartedOn(apps, NEW).reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.deepEqual(agent.applies, ['stirling-pdf']);
  assert.match(result.apps.find((app) => app.packageId === 'radicale').reason, /can only be read right now/u);
});

test('an app whose folders are on a drive this server has never seen is held as paused, but not while the drives are unknown', async (t) => {
  const { agent, service, store } = await twoApps(t);
  const radicale = store.getAppInstanceByPackageId('radicale');
  store.insertAppInstanceFolders(radicale.id, [{ driveId: 'restored-drive', name: 'Calendars' }], new Date().toISOString());

  assert.match(await service.pausedDriveReason('radicale'), /^The drive this app keeps its files on is not connected to this server/u);
  assert.equal(await service.pausedDriveReason('stirling-pdf'), null);
  agent.drives = [{ apps: [], id: 'restored-drive', name: 'Backup disk', state: 'ready' }];
  assert.equal(await service.pausedDriveReason('radicale'), null, 'the drive is plugged in, though it records the app only once the app starts');
  agent.storageInventory = async () => { throw new Error('agent restarting'); };
  assert.equal(await service.pausedDriveReason('radicale'), null);
});

test('the Updates screen reads the apps coming back from the update service', async (t) => {
  const apps = await twoApps(t);
  apps.agent.revision = NEW;
  const service = restartedOn(apps, NEW);
  const updates = new UpdateService({ agent: { summary: async () => ({ currentJob: null, track: {} }) }, appPackages: service });
  assert.equal((await updates.progress()).apps, null);

  const running = service.reapplyPlatformRuntimes({ ...requestContext, homepageService });
  assert.equal((await updates.progress()).apps.state, 'running');
  const agentDown = new UpdateService({ agent: { summary: async () => { throw new Error('socket closed'); } }, appPackages: service });
  assert.equal((await agentDown.progress()).apps.state, 'running', 'the hold stays on the apps while the update agent restarts');
  await running;
  assert.equal((await updates.progress()).apps.state, 'done');
});

function attentionFor(service, store) {
  return new AttentionService({
    aiConnections: { aiStore: { levelFor: () => 'off', listClients: () => [] }, catalog: { sources: () => [], tokenOf: () => null } },
    appPackages: { runtimeStates: async () => () => 'running', lastPlatformReapply: service.lastPlatformReapply },
    backupAgent: { status: async () => null },
    chatGptTunnel: { status: async () => null },
    installJobs: { get: () => null },
    now: () => new Date(),
    storage: { inventory: async () => ({ storage: [] }) },
    store,
    updateJobs: { get: () => null },
    updates: { lastKnown: async () => ({ serviceAvailable: false }) },
  });
}

test('an app another platform applied counts as running until the re-apply reaches it', async (t) => {
  const apps = await twoApps(t);
  apps.store.database.prepare("UPDATE app_applied_runtime SET digest = 'rendered-by-the-old-platform'").run();

  assert.equal(restartedOn(apps, NEW).installProgressOf('radicale').runtimeApplied, true);
  assert.equal(restartedOn(apps, OLD).installProgressOf('radicale').runtimeApplied, false);
});

test('a start this Suite Manager makes is never taken for an install lost in a restart', async (t) => {
  const apps = await twoApps(t);
  const service = restartedOn(apps, NEW);
  const seenDuringApply = [];
  const apply = apps.agent.apply;
  apps.agent.apply = async (input) => { seenDuringApply.push(service.startIsUnclaimed(input.packageId)); return apply(input); };

  await service.applyPackageRuntime('radicale', requestContext.publicUrlFor('radicale'));

  assert.deepEqual(seenDuringApply, [false]);
  assert.equal(service.applying.size, 0);
});

test('an app turned off or restarted by the owner before its turn is not reported as failed', async (t) => {
  const apps = await twoApps(t);
  const { agent, store } = apps;
  agent.revision = NEW;
  const service = restartedOn(apps, NEW);
  const apply = agent.apply;
  agent.apply = async (input) => {
    if (!agent.applies.length) {
      const other = input.packageId === 'radicale' ? 'stirling-pdf' : 'radicale';
      store.database.prepare("UPDATE app_instances SET status = 'disabled' WHERE package_id = ?").run(other);
    }
    return apply(input);
  };

  const result = await service.reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.equal(agent.applies.length, 1);
  assert.equal(result.status, 'applied');
  assert.deepEqual(result.apps.map((app) => app.state).sort(), ['done', 'skipped']);
});

test('a connected app the update already brought back only rejoins its provider', async (t) => {
  const apps = await twoApps(t);
  const { agent, store } = apps;
  agent.revision = NEW;
  const service = restartedOn(apps, NEW);
  const radicale = store.getAppInstanceByPackageId('radicale');
  const stirling = store.getAppInstanceByPackageId('stirling-pdf');
  store.getAppIntegrations = () => [{ consumerInstanceId: radicale.id, id: 'link-1', providerInstanceId: stirling.id, status: 'connected' }];
  const seen = [];
  service.reapplyIntegrationRelationship = async (_relationship, _context, options) => { seen.push(options); return { status: 'active' }; };

  await service.reapplyPlatformRuntimes({ ...requestContext, homepageService });

  assert.deepEqual(seen, [{ consumerApplied: true }]);
});
