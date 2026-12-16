// Whether an app whose containers are up has answered its own health check since
// they last started. Docker starts an app's containers by itself after a reboot, so
// containers that run say nothing yet about an app that answers. Kept in memory and
// keyed by the start time, so a restart of the app makes it prove itself again.

const SETTLE_MS = 1_000;
const RETRY_MS = 10_000;

class AppReadiness {
  constructor({ check, now = () => Date.now(), retryMs = RETRY_MS, settleMs = SETTLE_MS }) {
    this.check = check;
    this.now = now;
    this.retryMs = retryMs;
    this.settleMs = settleMs;
    this.answered = new Map();
    this.checking = new Map();
    this.triedAt = new Map();
  }

  // `startedAt` maps each app with running containers to when they last started. A
  // check that settles within a moment counts, so a healthy app never shows as starting.
  async startingOf(startedAt) {
    const pending = Object.entries(startedAt).filter(([packageId, started]) => this.answered.get(packageId) !== started);
    await Promise.race([
      Promise.all(pending.map(([packageId, started]) => this.checkOnce(packageId, started))),
      new Promise((resolve) => { setTimeout(resolve, this.settleMs).unref?.(); }),
    ]);
    return (packageId) => Boolean(startedAt[packageId]) && this.answered.get(packageId) !== startedAt[packageId];
  }

  checkOnce(packageId, started) {
    if (this.checking.has(packageId)) return this.checking.get(packageId);
    if (this.now() - (this.triedAt.get(packageId) ?? -Infinity) < this.retryMs) return Promise.resolve();
    const checking = Promise.resolve()
      .then(() => this.check(packageId))
      .then(() => { this.answered.set(packageId, started); }, () => { this.triedAt.set(packageId, this.now()); })
      .finally(() => { this.checking.delete(packageId); });
    this.checking.set(packageId, checking);
    return checking;
  }
}

module.exports = { AppReadiness };
