const assert = require('node:assert/strict');
const test = require('node:test');

const { AppReadiness } = require('../src/apps/app-readiness.cjs');
const { AppAgentCore } = require('../../../system-agents/apps/agent-core.cjs');
const { SystemAppAdapter, probePage } = require('../../../system-agents/apps/system-adapter.cjs');

function readiness(answers) {
  const checks = [];
  let clock = 0;
  const service = new AppReadiness({
    check: async (packageId) => {
      checks.push(packageId);
      if (!answers.get(packageId)) throw new Error('not answering');
    },
    now: () => clock,
    retryMs: 10_000,
    settleMs: 50,
  });
  return { checks, service, tick: (ms) => { clock += ms; } };
}

test('an app is starting until it answers its health check, and running once it has', async () => {
  const answers = new Map([['memos', false]]);
  const { service, tick } = readiness(answers);
  const started = { memos: '2026-12-16T01:00:00.000Z' };

  assert.equal((await service.startingOf(started))('memos'), true);
  answers.set('memos', true);
  tick(10_000);
  assert.equal((await service.startingOf(started))('memos'), false);
});

test('a healthy app is never shown as starting, and is checked once per start', async () => {
  const { checks, service } = readiness(new Map([['memos', true]]));
  const started = { memos: '2026-12-16T01:00:00.000Z' };

  assert.equal((await service.startingOf(started))('memos'), false);
  assert.equal((await service.startingOf(started))('memos'), false);
  assert.deepEqual(checks, ['memos']);
});

test('containers that start again make the app prove itself again', async () => {
  const answers = new Map([['memos', true]]);
  const { checks, service } = readiness(answers);
  await service.startingOf({ memos: '2026-12-16T01:00:00.000Z' });
  answers.set('memos', false);

  assert.equal((await service.startingOf({ memos: '2026-12-16T02:00:00.000Z' }))('memos'), true);
  assert.deepEqual(checks, ['memos', 'memos']);
});

test('a failed check is not repeated on every poll', async () => {
  const { checks, service, tick } = readiness(new Map([['memos', false]]));
  const started = { memos: '2026-12-16T01:00:00.000Z' };
  await service.startingOf(started);
  tick(2_000);
  await service.startingOf(started);
  assert.deepEqual(checks, ['memos']);
  tick(10_000);
  await service.startingOf(started);
  assert.deepEqual(checks, ['memos', 'memos']);
});

test('an app with no running containers is not starting, it is something else', async () => {
  const { service } = readiness(new Map());
  assert.equal((await service.startingOf({}))('memos'), false);
});

test('an app whose health URL answers stays starting until its page loads with a 200', async () => {
  const pageStatuses = [502, 200];
  const agent = new AppAgentCore(new SystemAppAdapter({
    probePage: (page) => probePage(page, async () => ({ status: pageStatuses.shift() })),
    waitForReady: async () => {},
  }), { easyDoorBase: () => null });
  let clock = 0;
  const service = new AppReadiness({
    check: (packageId) => agent.checkHealth({
      health: { host: 'seafile', target: 'http://127.0.0.1:18123/api2/ping/', type: 'http' },
      packageId,
      page: 'https://seafile.example.org/accounts/login/',
    }),
    now: () => clock,
    retryMs: 10_000,
    settleMs: 50,
  });
  const started = { seafile: '2026-12-18T01:00:00.000Z' };

  assert.equal((await service.startingOf(started))('seafile'), true);
  clock += 10_000;
  assert.equal((await service.startingOf(started))('seafile'), false);
  assert.deepEqual(pageStatuses, []);
});

test('an app whose page is refused only for its certificate is starting and waits for the certificate', async () => {
  const probes = [{ awaiting: 'certificate', ok: false, probe: 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR' }, { ok: false, probe: 'HTTP 502 from /accounts/login/' }];
  const agent = new AppAgentCore(new SystemAppAdapter({ probePage: async () => probes.shift(), waitForReady: async () => {} }), { easyDoorBase: () => null });
  let clock = 0;
  const service = new AppReadiness({
    check: (packageId) => agent.checkHealth({
      health: { host: 'seafile', target: 'http://127.0.0.1:18123/api2/ping/', type: 'http' },
      packageId,
      page: 'https://seafile.example.org/accounts/login/',
    }),
    now: () => clock,
    retryMs: 10_000,
    settleMs: 50,
  });
  const started = { seafile: '2026-12-18T01:00:00.000Z' };

  assert.equal((await service.startingOf(started))('seafile'), true);
  assert.equal(service.awaitsCertificate('seafile'), true);
  clock += 10_000;
  await service.startingOf(started);
  assert.equal(service.awaitsCertificate('seafile'), false);
});
