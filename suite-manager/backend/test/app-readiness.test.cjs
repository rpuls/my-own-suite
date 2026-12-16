const assert = require('node:assert/strict');
const test = require('node:test');

const { AppReadiness } = require('../src/apps/app-readiness.cjs');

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
