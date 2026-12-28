// The one lock between backups and app work.
//
// A backup copies app snapshots and volumes while the apps are stopped, so an
// install, an app update or a drive move must never run beside a backup or a
// restore. Backup and restore jobs hold this lock exclusively, through the
// job pipeline; app work shares it through claims Suite Manager takes before it
// starts and releases when it ends. It lives in this agent because the agent
// starts scheduled backups by itself, and both sides decide here synchronously,
// so a backup and an install asked for in the same instant cannot both go ahead.
//
// Claims are written to disk, so an agent restart keeps them, and each expires
// unless renewed, so a Suite Manager that crashed never holds one for long.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const APP_WORK_FILENAME = 'app-work.json';
const CLAIM_TTL_MS = 60_000;
const LOCKING_JOB_KINDS = Object.freeze(['backup', 'restore']);

function refusal(code, message) {
  return Object.assign(new Error(message), { code });
}

class AppWorkLock {
  constructor({ agentStateDir, backupActive, now = () => Date.now() }) {
    this.backupActive = backupActive;
    this.now = now;
    this.statePath = path.join(agentStateDir, APP_WORK_FILENAME);
  }

  claims() {
    let stored = [];
    try {
      stored = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
    } catch { /* no claims written yet */ }
    return Array.isArray(stored) ? stored.filter((claim) => claim && claim.expiresAt > this.now()) : [];
  }

  write(claims) {
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
    const staged = `${this.statePath}.next`;
    fs.writeFileSync(staged, `${JSON.stringify(claims, null, 2)}\n`, 'utf8');
    fs.renameSync(staged, this.statePath);
  }

  // Renewing a claim that lapsed takes it again, under the same refusal as a new one.
  claim(label, id = crypto.randomUUID()) {
    if (this.backupActive()) throw refusal('BACKUP_IN_PROGRESS', 'A backup or restore is running. Install or update apps once it has finished.');
    const claim = { expiresAt: this.now() + CLAIM_TTL_MS, id: String(id), label: String(label || 'an app').slice(0, 80) };
    this.write([...this.claims().filter((held) => held.id !== claim.id), claim]);
    return claim;
  }

  release(id) {
    this.write(this.claims().filter((held) => held.id !== String(id)));
  }

  // Called by the job pipeline before it queues a job of `kind`, in the same tick.
  assertFree(kind) {
    if (!LOCKING_JOB_KINDS.includes(kind)) return;
    const labels = [...new Set(this.claims().map((claim) => claim.label))];
    if (!labels.length) return;
    const verb = kind === 'restore' ? 'Restore' : 'Back up';
    throw refusal('APP_WORK_ACTIVE', `MOS is still installing or changing ${labels.join(', ')}. ${verb} once that has finished.`);
  }
}

module.exports = { APP_WORK_FILENAME, AppWorkLock, CLAIM_TTL_MS, LOCKING_JOB_KINDS };
