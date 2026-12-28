const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { AppUpdateJobs } = require('../src/apps/app-update-jobs.cjs');
const { createAppWork } = require('../src/apps/app-work.cjs');
const { AppWorkLock } = require('../../../system-agents/backup/app-work.cjs');

// The backup agent's lock behind its socket: every answer arrives a tick later, as over the wire.
function backupAgentWorld() {
  const agentStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-app-work-sm-'));
  const state = { current: null, released: [], renewed: [] };
  const lock = new AppWorkLock({ agentStateDir, backupActive: () => Boolean(state.current) });
  const answer = async (fn) => {
    await new Promise((resolve) => { setImmediate(resolve); });
    try {
      return fn();
    } catch (error) {
      throw Object.assign(error, { statusCode: 409 });
    }
  };
  const backupAgent = {
    claimAppWork: ({ label }) => answer(() => ({ claim: lock.claim(label) })),
    releaseAppWork: ({ id }) => answer(() => { state.released.push(id); lock.release(id); return { released: true }; }),
    renewAppWork: ({ id, label }) => answer(() => { state.renewed.push(id); return { claim: lock.claim(label, id) }; }),
    startBackup: () => answer(() => {
      if (state.current) throw Object.assign(new Error('A backup or restore job is already running.'), { code: 'JOB_ACTIVE' });
      lock.assertFree('backup');
      state.current = { kind: 'backup' };
      return { job: state.current };
    }),
  };
  return { backupAgent, lock, state };
}

function updateJobs(appWork, stage = async () => {}) {
  return new AppUpdateJobs({ claimWork: (packageId) => appWork.claim(packageId === 'memos' ? 'Memos' : packageId), stage });
}

test('a backup and an app update started in the same instant cannot both go ahead', async () => {
  for (const order of [['update', 'backup'], ['backup', 'update']]) {
    const { backupAgent } = backupAgentWorld();
    const jobs = updateJobs(createAppWork({ backupAgent }), () => new Promise(() => {}));
    const starters = { backup: () => backupAgent.startBackup(), update: () => jobs.begin('memos', {}) };
    const results = await Promise.allSettled(order.map((name) => starters[name]()));

    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1, order.join(' then '));
    const refused = results.find((result) => result.status === 'rejected').reason;
    assert.equal(refused.statusCode, 409);
    assert.match(refused.message, /^(A backup or restore is running\. Install or update apps once it has finished\.|MOS is still installing or changing Memos\. Back up once that has finished\.)$/u);
  }
});

test('a refused job leaves nothing running, so the next try after the backup is not blocked', async () => {
  const { backupAgent, state } = backupAgentWorld();
  const jobs = updateJobs(createAppWork({ backupAgent }));
  await backupAgent.startBackup();

  await assert.rejects(jobs.begin('memos', {}), { code: 'BACKUP_IN_PROGRESS', statusCode: 409 });
  assert.equal(jobs.get('memos'), null);

  state.current = null;
  assert.equal((await jobs.begin('memos', {})).status, 'running');
  await jobs.lastRun;
});

test('the lock is released when the job fails, and a backup may start after it', async () => {
  const { backupAgent, lock } = backupAgentWorld();
  const jobs = updateJobs(createAppWork({ backupAgent }), async () => { throw new Error('the build broke'); });

  await jobs.begin('memos', {});
  await jobs.lastRun;
  await jobs.lastRelease;
  assert.equal(jobs.get('memos').status, 'failed');
  assert.deepEqual(lock.claims(), []);
  assert.equal((await backupAgent.startBackup()).job.kind, 'backup');
});

test('a claim is renewed while its work runs and released when it ends', async () => {
  const { backupAgent, lock, state } = backupAgentWorld();
  const appWork = createAppWork({ backupAgent, renewIntervalMs: 5 });
  let finish;
  const done = appWork.during('Memos', () => new Promise((resolve) => { finish = resolve; }));
  for (let waited = 0; !state.renewed.length && waited < 2000; waited += 10) await new Promise((resolve) => { setTimeout(resolve, 10); });

  assert.ok(state.renewed.length >= 1);
  assert.deepEqual(lock.claims().map((claim) => claim.label), ['Memos']);
  finish('installed');
  assert.equal(await done, 'installed');
  assert.deepEqual(lock.claims(), []);
  const renewedSoFar = state.renewed.length;
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(state.renewed.length, renewedSoFar, 'no renewal outlives the work');
});

test('a drive job refused by a backup speaks of drives, and no backup agent means nothing can back up', async () => {
  const { backupAgent } = backupAgentWorld();
  await backupAgent.startBackup();
  await assert.rejects(createAppWork({ backupAgent }).claim('a drive', { refused: 'A backup or restore is running. Use or eject drives once it has finished.' }), {
    code: 'BACKUP_IN_PROGRESS',
    message: 'A backup or restore is running. Use or eject drives once it has finished.',
    statusCode: 409,
  });

  const unavailable = { claimAppWork: async () => { throw Object.assign(new Error('Backup system agent is unavailable.'), { code: 'BACKUP_AGENT_UNAVAILABLE' }); } };
  assert.equal(await createAppWork({ backupAgent: unavailable }).during('Memos', async () => 'installed'), 'installed');
});

test('work nobody waits on starts once the running backup has finished, and holds the lock while it runs', async () => {
  const { backupAgent, lock, state } = backupAgentWorld();
  await backupAgent.startBackup();
  const appWork = createAppWork({ backupAgent });
  let heldDuringWork = null;
  const done = appWork.whenFree('your apps', async () => {
    heldDuringWork = (() => { try { lock.assertFree('backup'); return false; } catch { return true; } })();
    return 'reapplied';
  }, { retryMs: 1, sleep: async () => { state.current = null; } });

  assert.equal(await done, 'reapplied');
  assert.equal(heldDuringWork, true);
  assert.doesNotThrow(() => lock.assertFree('backup'));
});

test('starting or restarting an app is refused while a backup runs, and stopping it is not', async (t) => {
  const { AppPackageService } = require('../src/apps/app-package-service.cjs');
  const { SuiteManagerStore } = require('../src/state/suite-manager-store.cjs');
  const { backupAgent } = backupAgentWorld();
  const store = new SuiteManagerStore(fs.mkdtempSync(path.join(os.tmpdir(), 'mos-app-work-start-')));
  t.after(() => store.close());
  const apps = new AppPackageService({ appWork: createAppWork({ backupAgent }), appsDir: path.resolve(__dirname, '..', '..', '..', 'apps'), store });
  await backupAgent.startBackup();

  for (const start of [() => apps.restartPackageRuntime('memos'), () => apps.enablePackage('memos'), () => apps.startPackageRuntime('memos'), () => apps.savePackageEnvironment('memos', {})]) {
    await assert.rejects(start(), (error) => error.code === 'BACKUP_IN_PROGRESS' && error.statusCode === 409 && /Start or restart apps once it has finished/u.test(error.message));
  }
  await assert.rejects(apps.disablePackage('memos'), (error) => error.code !== 'BACKUP_IN_PROGRESS');
});
