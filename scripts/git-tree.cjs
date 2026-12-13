'use strict';

// Reads committed trees byte for byte. `git archive` and checkout apply
// line-ending rules, which would change what a package digests to.
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const RELEASE_TAG = /^v\d+\.\d+\.\d+$/u;
const BLOB_MODES = new Set(['100644', '100755']);

function git(args, options = {}) {
  return execFileSync('git', args, { cwd: options.cwd || repoRoot, maxBuffer: 1024 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...options });
}

function listBlobs(ref, subpath, cwd) {
  const target = subpath ? `${ref}:${subpath}` : ref;
  const listing = git(['ls-tree', '-r', '-z', target], { cwd, encoding: 'utf8' });
  return listing.split('\0').filter(Boolean).map((line) => {
    const [meta, name] = line.split('\t');
    const [mode, , oid] = meta.split(' ');
    return { mode, name, oid };
  }).filter((entry) => BLOB_MODES.has(entry.mode));
}

function readBlobs(blobs, cwd) {
  if (!blobs.length) return [];
  const batch = spawnSync('git', ['cat-file', '--batch'], {
    cwd,
    input: `${blobs.map((blob) => blob.oid).join('\n')}\n`,
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (batch.status !== 0) throw new Error(`git cat-file failed: ${String(batch.stderr).trim()}`);
  const output = batch.stdout;
  let offset = 0;
  return blobs.map((blob) => {
    const headerEnd = output.indexOf(0x0a, offset);
    const [, type, size] = output.subarray(offset, headerEnd).toString('utf8').split(' ');
    if (type !== 'blob') throw new Error(`git object ${blob.oid} is not a blob`);
    const start = headerEnd + 1;
    offset = start + Number(size) + 1;
    return output.subarray(start, start + Number(size));
  });
}

function extractTree(ref, subpath, directory, { cwd = repoRoot, keep = () => true } = {}) {
  const blobs = listBlobs(ref, subpath, cwd).filter((blob) => keep(blob.name));
  const contents = readBlobs(blobs, cwd);
  blobs.forEach((blob, index) => {
    const target = path.join(directory, ...blob.name.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents[index], { mode: blob.mode === '100755' ? 0o755 : 0o644 });
  });
}

function releaseTags(cwd = repoRoot) {
  return git(['tag', '--list', 'v*'], { cwd, encoding: 'utf8' })
    .split('\n')
    .map((tag) => tag.trim())
    .filter((tag) => RELEASE_TAG.test(tag))
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
}

const NO_RELEASE_TAGS = 'There is no release tag to build from. Fetch the v* tags.';

module.exports = { NO_RELEASE_TAGS, extractTree, releaseTags };
