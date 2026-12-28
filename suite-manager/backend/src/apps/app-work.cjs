const { CodedError } = require('../../../../shared/coded-error.cjs');

// Within the backup agent's claim lifetime (system-agents/backup/app-work.cjs), with room for a slow answer.
const RENEW_INTERVAL_MS = 15_000;
const WAIT_RETRY_MS = 30_000;

// App work that changes what a backup copies holds the backup agent's one lock
// while it runs. The lock lives there because that agent starts scheduled backups itself.
function createAppWork({ backupAgent, renewIntervalMs = RENEW_INTERVAL_MS }) {
  // Resolves to the release, or refuses with a 409 while a backup or restore runs; `refused`
  // replaces the agent's sentence, which speaks of apps.
  async function claim(label, { refused = null } = {}) {
    let held;
    try {
      ({ claim: held } = await backupAgent.claimAppWork({ label }));
    } catch (error) {
      // No agent answering means nothing can start a backup either.
      if (error?.code === 'BACKUP_AGENT_UNAVAILABLE') return async () => {};
      if (refused && error?.code === 'BACKUP_IN_PROGRESS') throw new CodedError(error.code, refused, { statusCode: 409 });
      throw error;
    }
    const renewal = setInterval(() => { backupAgent.renewAppWork({ id: held.id, label }).catch(() => {}); }, renewIntervalMs);
    renewal.unref?.();
    return async () => {
      clearInterval(renewal);
      await backupAgent.releaseAppWork({ id: held.id }).catch(() => {});
    };
  }

  async function during(label, work) {
    const release = await claim(label);
    try {
      return await work();
    } finally {
      await release();
    }
  }

  // For work nobody waits on, such as bringing every app onto a new platform: it starts once a running backup has finished.
  async function whenFree(label, work, { retryMs = WAIT_RETRY_MS, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }) } = {}) {
    for (;;) {
      let release;
      try {
        release = await claim(label);
      } catch (error) {
        if (error?.code !== 'BACKUP_IN_PROGRESS') throw error;
        await sleep(retryMs);
        continue;
      }
      try {
        return await work();
      } finally {
        await release();
      }
    }
  }

  return { claim, during, whenFree };
}

module.exports = { createAppWork, RENEW_INTERVAL_MS };
