const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

// The agent reads its state roots at load, so they point at scratch before it is required.
const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-update-agent-'));
process.env.MOS_STATE_ROOT = scratchRoot;
process.env.MOS_UPDATE_AGENT_STATE_DIR = path.join(scratchRoot, 'update-agent');
process.env.MOS_UPDATE_TRACK = 'stable';
const { summary } = require('./agent.cjs');

test('the summary carries the last written check and asks no origin for a new one', () => {
  const lastStatus = { checkedAt: '2026-11-30T08:00:00.000Z', latestRelease: { version: 'v0.24.0' }, updateAvailable: true };
  fs.writeFileSync(path.join(process.env.MOS_UPDATE_AGENT_STATE_DIR, 'state.json'), JSON.stringify(lastStatus));
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched += 1; throw new Error('no network in this test'); };
  try {
    assert.deepEqual(summary().lastStatus, lastStatus);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(fetched, 0);
});
