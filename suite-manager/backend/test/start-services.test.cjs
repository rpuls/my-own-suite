'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { startServices } = require('../src/server/services.cjs');

function services(t, { serveIcons }) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-start-'));
  t.after(() => fs.rmSync(stateDir, { force: true, recursive: true }));
  const calls = [];
  const warnings = [];
  return {
    calls,
    warnings,
    services: {
      addressService: { resumeInterruptedMove() { return null; }, watchEasyDoor() {} },
      appPackages: {
        async recoverInterruptedUpdates() { calls.push('recover'); return []; },
        appTileIconMoves: () => [],
        async reapplyPlatformRuntimes() { calls.push('reapply'); return { status: 'nothing' }; },
      },
      appUrls: { publicUrls: () => () => null },
      appWork: { whenFree: (label, work) => work() },
      attention: { watch() {} },
      catalogService: { async refresh() {}, schedule() {} },
      files: { async sweep() {} },
      homepageConfig: { serveIconsFromSuite: async () => { calls.push('icons'); return serveIcons(); } },
      logger: { info() {}, warn: (event) => warnings.push(event) },
      setup: { store: { stateDir } },
      terminalAccess: { async refresh() {} },
    },
  };
}

test("the dashboard's icons are moved onto the suite before any app is re-applied", async (t) => {
  const { calls, services: started } = services(t, { serveIcons: () => ({ changed: true }) });
  await startServices(started);
  assert.deepEqual(calls, ['recover', 'icons', 'reapply']);
});

test('a Homepage that cannot be written at start is logged and never holds the apps back', async (t) => {
  const { calls, services: started, warnings } = services(t, { serveIcons: () => { throw new Error('agent down'); } });
  await startServices(started);
  assert.deepEqual(calls, ['recover', 'icons', 'reapply']);
  assert.deepEqual(warnings, ['homepage-icons-not-served']);
});
