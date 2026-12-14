const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { freshCopy, openWithCurrentCode, readRecord } = require('../../scripts/release-state-check.cjs');

const repoRoot = path.resolve(__dirname, '../..');
const MARKER = 'a'.repeat(40);

// The recorder runs against this very checkout, so it breaks here the day the
// service API moves, not on the first push after a release.
function recordThisCheckout(t) {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-release-state-'));
  t.after(() => fs.rmSync(cacheDir, { force: true, recursive: true }));
  const recorded = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'release-state-record.cjs'), '--repo', repoRoot, '--commit', MARKER, '--out', cacheDir], { encoding: 'utf8' });
  assert.equal(recorded.status, 0, recorded.stderr);
  const record = readRecord(cacheDir);
  const name = `unit-${path.basename(cacheDir)}`;
  t.after(() => fs.rmSync(path.join(repoRoot, '.tmp', 'release-state', name), { force: true, recursive: true }));
  return { cacheDir, name, record };
}

test('the state a release records opens under the code that recorded it, with every half-done update classified', async (t) => {
  const { cacheDir, name, record } = recordThisCheckout(t);
  const { stateRoot } = freshCopy(cacheDir, record, name);

  const { failures, updated } = await openWithCurrentCode({ record, stateRoot });

  assert.deepEqual(failures, []);
  assert.deepEqual(updated, []);
  assert.equal(record.stalledUpdates.length, 3);
});

test('a newer package in the checkout is staged through to the agent validators', async (t) => {
  const { cacheDir, name, record } = recordThisCheckout(t);
  const { stateRoot } = freshCopy(cacheDir, record, name);
  const appsDir = path.join(path.dirname(stateRoot), 'newer-apps');
  fs.cpSync(path.join(repoRoot, 'apps'), appsDir, { filter: (source) => path.basename(source) !== 'e2e', recursive: true });
  const target = path.join(appsDir, 'stirling-pdf');
  const manifest = JSON.parse(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8'));
  fs.writeFileSync(path.join(target, 'manifest.json'), JSON.stringify({ ...manifest, version: '99.0.0' }));
  fs.rmSync(path.join(target, 'privacy-review.json'), { force: true });

  const { failures, updated } = await openWithCurrentCode({ appsDir, record, stateRoot });

  assert.deepEqual(failures, []);
  assert.deepEqual(updated, ['stirling-pdf']);
});

test('a storage record this code cannot read fails the check by name', async (t) => {
  const { cacheDir, name, record } = recordThisCheckout(t);
  const { stateRoot } = freshCopy(cacheDir, record, name);
  const storage = path.join(stateRoot, 'storage.json');
  fs.writeFileSync(storage, JSON.stringify({ ...JSON.parse(fs.readFileSync(storage, 'utf8')), version: 1 }));

  const { failures } = await openWithCurrentCode({ record, stateRoot });

  assert.ok(failures.some((failure) => failure.startsWith('storage.json:')), failures.join('\n'));
});
