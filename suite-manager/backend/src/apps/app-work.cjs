const { CodedError } = require('../../../../shared/coded-error.cjs');

// A backup copies app snapshots and volumes while apps are stopped, so no app changes during one.
function createAppWork({ backupAgent, busyApps }) {
  return {
    async refuseDuringBackup() {
      const job = (await backupAgent.summary().catch(() => null))?.currentJob;
      if (job?.status === 'queued' || job?.status === 'running') {
        throw new CodedError('BACKUP_IN_PROGRESS', 'A backup or restore is running. Install or update apps once it has finished.', { statusCode: 409 });
      }
    },
    refuseWhileAppsBusy() {
      const busy = busyApps();
      if (busy.length) throw new CodedError('APPS_BUSY', `MOS is still installing or changing ${busy.join(', ')}. Back up once that has finished.`, { statusCode: 409 });
    },
  };
}

module.exports = { createAppWork };
