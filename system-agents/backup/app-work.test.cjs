const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { AppWorkLock, CLAIM_TTL_MS } = require('./app-work.cjs');

// A job pipeline as small as the agent's: one current job, queued only when the lock is free.
function world() {
  const agentStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-app-work-'));
  const state = { clock: 1_000_000, current: null };
  const lock = () => new AppWorkLock({ agentStateDir, backupActive: () => Boolean(state.current), now: () => state.clock });
  const appWork = lock();
  const createJob = (kind) => {
    if (state.current) throw Object.assign(new Error('A backup or restore job is already running.'), { code: 'JOB_ACTIVE' });
    appWork.assertFree(kind);
    state.current = { kind };
    return state.current;
  };
  return { appWork, createJob, lock, state };
}

test('a backup and an install asked for in the same instant cannot both go ahead', () => {
  const backupFirst = world();
  backupFirst.createJob('backup');
  assert.throws(() => backupFirst.appWork.claim('Memos'), { code: 'BACKUP_IN_PROGRESS', message: 'A backup or restore is running. Install or update apps once it has finished.' });

  const installFirst = world();
  installFirst.appWork.claim('Memos');
  assert.throws(() => installFirst.createJob('backup'), { code: 'APP_WORK_ACTIVE', message: 'MOS is still installing or changing Memos. Back up once that has finished.' });
  assert.throws(() => installFirst.createJob('restore'), { message: 'MOS is still installing or changing Memos. Restore once that has finished.' });
  assert.equal(installFirst.state.current, null);
});

test('app work shares the lock, and only backups and restores are kept out by it', () => {
  const { appWork, createJob } = world();
  appWork.claim('Memos');
  appWork.claim('a drive');
  appWork.claim('Memos');
  assert.throws(() => createJob('backup'), { message: 'MOS is still installing or changing Memos, a drive. Back up once that has finished.' });
  assert.equal(createJob('validate').kind, 'validate', 'checking a backup touches no app');
});

test('a released claim lets the backup start', () => {
  const { appWork, createJob } = world();
  const claim = appWork.claim('Memos');
  appWork.release(claim.id);
  assert.equal(createJob('backup').kind, 'backup');
});

test('an agent restart keeps the claims, and a claim nobody renews lets go on its own', () => {
  const { appWork, createJob, lock, state } = world();
  const claim = appWork.claim('Memos');

  const restarted = lock();
  assert.deepEqual(restarted.claims().map((held) => held.label), ['Memos']);

  state.clock += CLAIM_TTL_MS - 1;
  restarted.claim('Memos', claim.id);
  state.clock += CLAIM_TTL_MS - 1;
  assert.throws(() => createJob('backup'), { code: 'APP_WORK_ACTIVE' }, 'a renewed claim still holds');

  state.clock += 2;
  assert.equal(createJob('backup').kind, 'backup', 'a Suite Manager that stopped renewing no longer blocks backups');
});
