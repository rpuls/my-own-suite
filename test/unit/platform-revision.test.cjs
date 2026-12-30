const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { readPlatformRevision } = require('../../shared/platform-revision.cjs');

test('the platform revision is the full commit of the checkout MOS runs from', () => {
  assert.match(readPlatformRevision(), /^[0-9a-f]{40}$/u);
});

test('a folder that is not a checkout has no platform revision', (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-no-checkout-'));
  t.after(() => fs.rmSync(folder, { force: true, recursive: true }));
  assert.equal(readPlatformRevision(folder), null);
});
