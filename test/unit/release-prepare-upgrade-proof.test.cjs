const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const repoRoot = path.resolve(__dirname, '../..');
const COPIED = [
  'scripts/release-prepare.cjs', 'scripts/release-check.cjs', 'scripts/upgrade-proof.cjs', 'scripts/git-tree.cjs',
  'shared/changelog.cjs', 'shared/coded-error.cjs', 'suite-manager/backend/src/apps/catalog-signature.cjs',
  'trust/official-catalog.pub', 'apps/catalog.json', 'apps/catalog.json.sig', 'apps/advisories.json', 'apps/advisories.json.sig',
];
const CHANGELOG = ['# Changelog', '', '## [Unreleased]', '', '### Added', '', '- **Something owners can use.** Detail.', '', '## [0.1.0] - 2026-01-01', '', '### Added', '', '- **The first release.** Detail.', ''].join('\n');

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim();
}

function write(root, file, content) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

// A repository one release (0.1.0) in, with work since, on a staging branch.
function repositoryAfterRelease(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-release-proof-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  git(root, 'init', '-q', '-b', 'staging');
  for (const file of COPIED) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, file), path.join(root, file));
  }
  write(root, '.gitignore', 'test/e2e/results/\n');
  write(root, 'VERSION', '0.1.0\n');
  write(root, 'CHANGELOG.md', CHANGELOG);
  write(root, 'releases/stable.json', `${JSON.stringify({ channel: 'stable', notesUrl: 'https://github.com/rpuls/my-own-suite/releases/tag/v0.1.0', publishedAt: '2026-01-01T00:00:00.000Z', version: '0.1.0' }, null, 2)}\n`);
  write(root, 'shared/contract.cjs', 'module.exports = 1;\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'release 0.1.0');
  git(root, 'tag', 'v0.1.0');
  const released = git(root, 'rev-parse', 'HEAD');
  write(root, 'docs-only.md', 'work\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'work');
  return { released, root, updatedTo: git(root, 'rev-parse', 'HEAD') };
}

function recordRun(root, runId, { label = '@upgrade', platform, status = 'passed' }) {
  write(root, `test/e2e/results/${runId}/plan.json`, JSON.stringify({ label }));
  write(root, `test/e2e/results/${runId}/summary.json`, JSON.stringify({ platform, status }));
}

function prepare(root, ...args) {
  return spawnSync(process.execPath, ['scripts/release-prepare.cjs', '0.2.0', ...args], { cwd: root, encoding: 'utf8' });
}

const stable = (root) => JSON.parse(fs.readFileSync(path.join(root, 'releases/stable.json'), 'utf8'));

test('a release is not prepared without a passed upgrade run, and the refusal names the command and the bypass', (t) => {
  const { root } = repositoryAfterRelease(t);

  const result = prepare(root);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /npm run e2e -- @upgrade/u);
  assert.match(result.stderr, /--without-upgrade-proof/u);
  assert.equal(fs.readFileSync(path.join(root, 'VERSION'), 'utf8'), '0.1.0\n');
});

test('a passed run from the previous release to this code is recorded in stable.json and accepted by the gate', (t) => {
  const { released, root, updatedTo } = repositoryAfterRelease(t);
  recordRun(root, '20260101-120000-upgrade', { platform: { updatedFrom: released, updatedTo } });

  const result = prepare(root);

  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(stable(root).upgradeProof.runId, '20260101-120000-upgrade');
  assert.deepEqual([stable(root).upgradeProof.updatedFrom, stable(root).upgradeProof.updatedTo], [released, updatedTo]);
});

test('runs that do not count are refused: failed, another path, another starting release', (t) => {
  const { released, root, updatedTo } = repositoryAfterRelease(t);
  recordRun(root, '20260101-120000-a', { platform: { updatedFrom: released, updatedTo }, status: 'failed' });
  recordRun(root, '20260101-120001-b', { label: '@full', platform: { updatedFrom: released, updatedTo } });
  recordRun(root, '20260101-120002-c', { platform: { updatedFrom: updatedTo, updatedTo } });

  const result = prepare(root);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /20260101-120002-c: it updated from/u);
});

test('a run is refused when the cross-version surface changed after the commit it updated to', (t) => {
  const { released, root, updatedTo } = repositoryAfterRelease(t);
  recordRun(root, '20260101-120000-upgrade', { platform: { updatedFrom: released, updatedTo } });
  write(root, 'shared/contract.cjs', 'module.exports = 2;\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'change the surface');

  const result = prepare(root);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /shared\/contract\.cjs changed after the commit it updated to/u);
});

test('the bypass needs a reason, records it in stable.json and says so in the release notes', (t) => {
  const { root } = repositoryAfterRelease(t);

  assert.match(prepare(root, '--without-upgrade-proof').stderr, /needs the reason in quotes/u);
  const result = prepare(root, '--without-upgrade-proof', 'The lab is down and the hotfix cannot wait.');

  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(stable(root).upgradeProof, { reason: 'The lab is down and the hotfix cannot wait.', skipped: true });
  assert.match(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'), /### Changed\n\n- \*\*Release 0\.2\.0 went out without the upgrade rehearsal\.\*\* The lab is down and the hotfix cannot wait\./u);
  assert.match(result.stdout, /rehearsal was skipped for this release: The lab is down/u);
});

test('the release gate refuses a stable.json without a proof, and a proof whose run is not from the previous release', (t) => {
  const { released, root } = repositoryAfterRelease(t);
  assert.equal(prepare(root, '--without-upgrade-proof', 'hotfix').status, 0);
  const manifest = stable(root);
  const gate = () => spawnSync(process.execPath, ['scripts/release-check.cjs', '--release', 'v0.2.0'], { cwd: root, encoding: 'utf8' });

  delete manifest.upgradeProof;
  write(root, 'releases/stable.json', JSON.stringify(manifest));
  assert.match(gate().stderr, /has no upgradeProof/u);

  write(root, 'releases/stable.json', JSON.stringify({ ...manifest, upgradeProof: { runId: 'x', updatedFrom: 'f'.repeat(40), updatedTo: released } }));
  assert.match(gate().stderr, /does not hold: it updated from/u);

  write(root, 'releases/stable.json', JSON.stringify({ ...manifest, upgradeProof: { skipped: true, reason: ' ' } }));
  assert.match(gate().stderr, /skipped without a reason/u);
});

test('a repository with no release tags is a shallow checkout, not a first release: prepare and the gate name the fetch', (t) => {
  const { root } = repositoryAfterRelease(t);
  git(root, 'tag', '-d', 'v0.1.0');

  const prepared = prepare(root);
  const gate = spawnSync(process.execPath, ['scripts/release-check.cjs', '--release', 'v0.2.0'], { cwd: root, encoding: 'utf8' });

  assert.match(prepared.stderr, /Fetch the v\* tags/u);
  assert.match(gate.stderr, /Fetch the v\* tags/u);
});

test('a first release with tags present but none older needs no proof', (t) => {
  const { root } = repositoryAfterRelease(t);
  git(root, 'tag', '-d', 'v0.1.0');
  git(root, 'tag', 'v9.0.0');

  assert.equal(prepare(root).status, 0);
});

test('a run labelled with its apps after @upgrade counts as an @upgrade run', (t) => {
  const { released, root, updatedTo } = repositoryAfterRelease(t);
  recordRun(root, '20260101-120000-upgrade', { label: '@upgrade immich paperless-ngx seafile', platform: { updatedFrom: released, updatedTo } });

  assert.equal(prepare(root).status, 0);
  assert.equal(stable(root).upgradeProof.runId, '20260101-120000-upgrade');
});
