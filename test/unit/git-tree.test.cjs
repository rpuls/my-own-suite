const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { extractTree } = require('../../scripts/git-tree.cjs');

function gitIn(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });
}

test('a committed tree is written byte for byte whatever the line-ending settings', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-git-tree-'));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-git-tree-out-'));
  try {
    gitIn(repo, 'init', '-q');
    gitIn(repo, 'config', 'core.autocrlf', 'true');
    fs.writeFileSync(path.join(repo, '.gitattributes'), '* text=auto\n*.sh text eol=lf\n');
    fs.mkdirSync(path.join(repo, 'apps', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'apps', 'demo', 'run.sh'), '#!/bin/sh\necho hi\n');
    fs.writeFileSync(path.join(repo, 'apps', 'demo', 'blob.bin'), Buffer.from([0, 1, 2, 13, 10, 255]));
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'one');
    const committed = gitIn(repo, 'rev-parse', 'HEAD').trim();

    extractTree(committed, 'apps/demo', out, { cwd: repo });

    assert.deepEqual(fs.readFileSync(path.join(out, 'run.sh')), Buffer.from('#!/bin/sh\necho hi\n'));
    assert.deepEqual(fs.readFileSync(path.join(out, 'blob.bin')), Buffer.from([0, 1, 2, 13, 10, 255]));
  } finally {
    fs.rmSync(repo, { force: true, recursive: true });
    fs.rmSync(out, { force: true, recursive: true });
  }
});

test('the published-packages floor compares tags by version, not as text', () => {
  const { isLocked } = require('../../scripts/published-packages-check.cjs');

  assert.equal(isLocked('v0.9.0'), false);
  assert.equal(isLocked('v0.16.1'), false);
  assert.equal(isLocked('v0.17.0'), true);
  assert.equal(isLocked('v0.24.0'), true);
  assert.equal(isLocked('v1.0.0'), true);
});
