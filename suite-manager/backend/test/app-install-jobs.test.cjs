const assert = require('node:assert/strict');
const test = require('node:test');

const { AppInstallJobs } = require('../src/apps/app-install-jobs.cjs');

const OPEN = { publicUrl: 'https://immich.example.org/', seconds: 6, status: 'ready' };
const NO_CERTIFICATE = { awaiting: 'certificate', lastProbe: 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR', publicUrl: 'https://immich.example.org/', seconds: 300, status: 'waiting' };

function fakeApp({ addresses = [OPEN], now, start } = {}) {
  const calls = [];
  const state = { homepageApplied: false, installed: false, runtimeApplied: false };
  const jobs = new AppInstallJobs({
    addToHomepage: async () => { calls.push('homepage'); state.homepageApplied = true; },
    now,
    prepare: async (_id, { config }) => { calls.push(['prepare', config]); state.installed = true; },
    progressOf: () => ({ ...state }),
    start: start || (async () => { calls.push('start'); state.runtimeApplied = true; }),
    waitForAddress: async () => { calls.push('address'); return addresses.length > 1 ? addresses.shift() : addresses[0]; },
  });
  return { calls, jobs, state };
}

const statuses = (job) => Object.fromEntries(job.steps.map((step) => [step.id, step.status]));

test('an install runs to its Homepage shortcut with nobody waiting on the request', async () => {
  const { calls, jobs } = fakeApp();
  const begun = await jobs.begin('immich', { config: { region: 'eu' }, showOnHomepage: true });
  assert.equal(begun.status, 'running');

  await jobs.lastRun;
  const job = jobs.get('immich');
  assert.equal(job.status, 'succeeded');
  assert.equal(job.notice, null);
  assert.deepEqual(statuses(job), { address: 'complete', homepage: 'complete', prepare: 'complete', ready: 'complete', runtime: 'complete' });
  assert.deepEqual(calls, [['prepare', { region: 'eu' }], 'start', 'address', 'homepage']);
});

test('a second install of the same app while one runs is refused', async () => {
  let release;
  const { jobs } = fakeApp({ start: () => new Promise((resolve) => { release = resolve; }) });
  await jobs.begin('immich');
  await assert.rejects(jobs.begin('immich'), (error) => error.code === 'APP_OPERATION_IN_PROGRESS' && error.statusCode === 409);
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await jobs.lastRun;
  assert.equal((await jobs.begin('immich')).status, 'running', 'a finished job does not block the next one');
});

test('a retry skips what already happened and finishes what did not', async () => {
  const { calls, jobs, state } = fakeApp();
  Object.assign(state, { installed: true, runtimeApplied: true });
  await jobs.begin('immich', { showOnHomepage: true });
  await jobs.lastRun;
  assert.deepEqual(statuses(jobs.get('immich')), { address: 'complete', homepage: 'complete', prepare: 'skipped', ready: 'complete', runtime: 'skipped' });
  assert.deepEqual(calls, [['prepare', {}], 'address', 'homepage']);
});

test('a failed step is named and keeps its reason for the page to show', async () => {
  const { jobs } = fakeApp({ start: async () => { throw Object.assign(new Error('The app container could not be started.'), { code: 'APP_RUN_FAILED' }); } });
  await jobs.begin('immich', { showOnHomepage: true });
  await jobs.lastRun;
  const job = jobs.get('immich');
  assert.equal(job.status, 'failed');
  assert.deepEqual(job.error, { code: 'APP_RUN_FAILED', message: 'The app container could not be started.' });
  assert.deepEqual(statuses(job), { address: 'pending', homepage: 'pending', prepare: 'complete', ready: 'pending', runtime: 'failed' });
});

test('a finished job is forgotten when the app is uninstalled, a running one once it settles', async () => {
  let release;
  const failing = fakeApp({ start: async () => { throw new Error('The app container could not be started.'); } });
  await failing.jobs.begin('jellyfin');
  await failing.jobs.lastRun;
  failing.jobs.forget('jellyfin');
  assert.equal(failing.jobs.get('jellyfin'), null);

  const { jobs } = fakeApp({ start: () => new Promise((resolve) => { release = resolve; }) });
  await jobs.begin('jellyfin');
  jobs.forget('jellyfin');
  assert.equal(jobs.get('jellyfin').status, 'running');
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await jobs.lastRun;
  assert.equal(jobs.get('jellyfin'), null);
});

test('an address still waiting for its certificate finishes the install with a notice, cleared once it opens', async () => {
  const { calls, jobs } = fakeApp({ addresses: [NO_CERTIFICATE, NO_CERTIFICATE, OPEN] });
  await jobs.begin('immich', { showOnHomepage: true });
  await jobs.lastRun;

  const job = jobs.get('immich');
  assert.equal(job.status, 'succeeded');
  assert.deepEqual(statuses(job), { address: 'complete', homepage: 'complete', prepare: 'complete', ready: 'complete', runtime: 'complete' });
  assert.match(job.notice.message, /^immich\.example\.org does not open yet because its certificate has not arrived\./u);
  assert.equal(job.notice.detail, 'Last attempt on immich.example.org: ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR');

  await jobs.lastFollowUp;
  assert.equal(jobs.get('immich').notice, null);
  assert.deepEqual(calls.filter((call) => call === 'address'), ['address', 'address', 'address']);
});

test('a running step says how long it has run by the server clock', async () => {
  let clock = Date.parse('2026-10-06T20:00:00Z');
  let release;
  const { jobs } = fakeApp({ now: () => clock, start: () => new Promise((resolve) => { release = resolve; }) });
  await jobs.begin('paperless-ngx');
  await new Promise((resolve) => setImmediate(resolve));
  clock += 99_000;

  const runtime = jobs.get('paperless-ngx').steps.find((step) => step.id === 'runtime');
  assert.deepEqual([runtime.status, runtime.seconds], ['running', 99]);
  assert.equal(jobs.get('paperless-ngx').steps.find((step) => step.id === 'prepare').seconds, undefined);
  release();
  await jobs.lastRun;
});

const WAITING = { budgetSeconds: 900, cancellable: true, lastProbe: 'HTTP 503', phase: 'health', seconds: 40 };

test('the running start step carries what the agent says it is waiting on', async () => {
  let release;
  const { jobs } = fakeApp({ start: () => new Promise((resolve) => { release = resolve; }) });
  await jobs.begin('arrchive');
  await new Promise((resolve) => setImmediate(resolve));

  const runtime = jobs.view('arrchive', { adoptable: true, start: WAITING }).steps.find((step) => step.id === 'runtime');
  assert.deepEqual(runtime.wait, WAITING);
  assert.equal(jobs.view('arrchive', {}).steps.find((step) => step.id === 'runtime').wait, undefined);
  release();
  await jobs.lastRun;
});

test('stopping an install during the wait ends it as cancelled once the agent has settled it', async () => {
  let reject;
  const cancelled = [];
  const { jobs } = fakeApp({ start: () => new Promise((_resolve, fail) => { reject = fail; }) });
  jobs.cancelStart = async (id) => {
    cancelled.push(id);
    reject(Object.assign(new Error('The app was stopped while MOS waited for it to answer.'), { code: 'APP_START_CANCELLED' }));
  };
  await jobs.begin('arrchive', { showOnHomepage: true });
  await new Promise((resolve) => setImmediate(resolve));

  const job = await jobs.cancel('arrchive');
  assert.deepEqual(cancelled, ['arrchive']);
  assert.equal(job.status, 'cancelled');
  assert.deepEqual(statuses(job), { address: 'pending', homepage: 'pending', prepare: 'complete', ready: 'pending', runtime: 'failed' });
  assert.equal((await jobs.begin('arrchive')).status, 'running', 'a cancelled install can be finished again');
});

test('only a start in progress can be stopped', async () => {
  const { jobs } = fakeApp();
  await assert.rejects(() => jobs.cancel('arrchive'), (error) => error.code === 'APP_START_NOT_CANCELLABLE' && error.statusCode === 409);
  await jobs.begin('arrchive');
  await jobs.lastRun;
  await assert.rejects(() => jobs.cancel('arrchive'), (error) => error.code === 'APP_START_NOT_CANCELLABLE');
});

test('after a restart, an install the agent still runs is shown, refuses a second one, and goes once the agent lets go', async () => {
  const clock = Date.parse('2026-12-20T15:00:00Z');
  const { jobs } = fakeApp({ now: () => clock });

  const adopted = jobs.view('arrchive', { adoptable: true, start: WAITING });
  assert.equal(adopted.status, 'running');
  assert.equal(adopted.startedAt, '2026-12-20T14:59:20.000Z');
  assert.deepEqual(adopted.steps.map((step) => [step.id, step.status, step.wait]), [['runtime', 'running', WAITING]]);
  await assert.rejects(jobs.begin('arrchive'), (error) => error.code === 'APP_OPERATION_IN_PROGRESS');

  assert.equal(jobs.view('arrchive', {}), null);
  assert.equal((await jobs.begin('arrchive')).status, 'running');
});

test('a restart of an app that already runs is not taken for an install', () => {
  const { jobs } = fakeApp();
  assert.equal(jobs.view('memos', { adoptable: false, start: { ...WAITING, cancellable: false, phase: 'build' } }), null);
});

test('an install the agent still runs after a restart can be stopped too', async () => {
  const cancelled = [];
  const { jobs } = fakeApp();
  jobs.cancelStart = async (id) => { cancelled.push(id); };
  jobs.view('arrchive', { adoptable: true, start: WAITING });

  assert.equal(await jobs.cancel('arrchive'), null);
  assert.deepEqual(cancelled, ['arrchive']);
});
