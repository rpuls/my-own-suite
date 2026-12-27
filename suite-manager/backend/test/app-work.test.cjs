const assert = require('node:assert/strict');
const test = require('node:test');

const { createAppWork } = require('../src/apps/app-work.cjs');

function work({ currentJob = null, busy = [] } = {}) {
  return createAppWork({ backupAgent: { summary: async () => ({ currentJob }) }, busyApps: () => busy });
}

test('installing or updating an app is refused while a backup or restore runs', async () => {
  for (const status of ['queued', 'running']) {
    await assert.rejects(work({ currentJob: { status } }).refuseDuringBackup(), { code: 'BACKUP_IN_PROGRESS', statusCode: 409 });
  }
  await work({ currentJob: { status: 'succeeded' } }).refuseDuringBackup();
  await createAppWork({ backupAgent: { summary: async () => { throw new Error('agent down'); } }, busyApps: () => [] }).refuseDuringBackup();
});

test('a backup is refused while an app is installed or changed, naming it', () => {
  assert.throws(() => work({ busy: ['Memos', 'a drive'] }).refuseWhileAppsBusy(), {
    code: 'APPS_BUSY',
    message: 'MOS is still installing or changing Memos, a drive. Back up once that has finished.',
    statusCode: 409,
  });
  work().refuseWhileAppsBusy();
});
