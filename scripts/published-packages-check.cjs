#!/usr/bin/env node
'use strict';

// Every package MOS ever published must still read under the current code. An
// installed box keeps the snapshot it was published with, so a reader that
// narrows later turns that snapshot into "no longer matches its recorded
// identity" on an owner's server, which is how Memos broke.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { digestAppPackage, validatePrivacyBinding } = require('../suite-manager/backend/src/apps/package-contracts.cjs');
const { readAiToolsFile } = require('../suite-manager/backend/src/apps/ai-tools-file.cjs');
const { NO_RELEASE_TAGS, extractTree, releaseTags } = require('./git-tree.cjs');
const { readAppPackageManifest } = require('../suite-manager/backend/src/apps/package-manifest.cjs');

const repoRoot = path.resolve(__dirname, '..');
const scratchRoot = path.join(repoRoot, '.tmp', 'published-packages');
const OFFICIAL_REPOSITORY = 'https://github.com/rpuls/my-own-suite';
const MAIN_REFS = ['origin/main', 'main'];
// The locked manifest contract (docs/decisions.md, manifest generation 1, 2026-08-08) first shipped in this release.
const FIRST_LOCKED_CONTRACT_TAG = 'v0.17.0';

const versionParts = (tag) => tag.slice(1).split('.').map(Number);

function isLocked(tag) {
  const [tagParts, floorParts] = [versionParts(tag), versionParts(FIRST_LOCKED_CONTRACT_TAG)];
  for (let index = 0; index < 3; index += 1) if (tagParts[index] !== floorParts[index]) return tagParts[index] > floorParts[index];
  return true;
}

function git(args, options = {}) {
  return execFileSync('git', args, { cwd: repoRoot, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...options });
}

function mainRef() {
  return MAIN_REFS.find((ref) => {
    try {
      git(['rev-parse', '--verify', '--quiet', ref]);
      return true;
    } catch {
      return false;
    }
  });
}

function catalogAt(ref) {
  try {
    return JSON.parse(git(['show', `${ref}:apps/catalog.json`], { encoding: 'utf8' }));
  } catch {
    return null;
  }
}

function extractPackage(ref, packagePath, directory) {
  fs.rmSync(directory, { force: true, recursive: true });
  extractTree(ref, packagePath, directory);
}

function problemsWithPackage(directory, packageId, entry) {
  const problems = [];
  let manifest = null;
  try {
    manifest = readAppPackageManifest(directory).manifest;
  } catch (error) {
    return [`manifest does not read: ${(error.details || [error.message]).join(' ')}`];
  }
  try {
    const digest = digestAppPackage(directory, { manifest });
    if (digest !== entry.packageDigest) problems.push(`digest is ${digest}, the catalog says ${entry.packageDigest}`);
    const aiTools = readAiToolsFile(directory);
    if (aiTools.error) problems.push(aiTools.error);
    problems.push(...privacyProblems(directory, manifest, digest, packageId, entry));
  } catch (error) {
    problems.push(error.message);
  }
  return problems;
}

function privacyProblems(directory, manifest, digest, packageId, entry) {
  const reviewPath = path.join(directory, 'privacy-review.json');
  if (!fs.existsSync(reviewPath)) {
    return entry.privacy?.status === 'reviewed' ? ['the catalog says reviewed, but the package has no privacy-review.json'] : [];
  }
  let review;
  try {
    review = JSON.parse(fs.readFileSync(reviewPath, 'utf8'));
  } catch {
    return ['privacy-review.json is not valid JSON'];
  }
  const source = { kind: 'official-git', path: `apps/${packageId}`, repository: OFFICIAL_REPOSITORY, revision: review.scope?.source?.revision, trust: 'mos-reviewed' };
  return validatePrivacyBinding(review, { manifest, packageDigest: digest, source }).map((error) => `privacy review: ${error}`);
}

function main() {
  const tags = releaseTags();
  if (!tags.length) {
    process.stderr.write(`${NO_RELEASE_TAGS}\n`);
    process.exitCode = 1;
    return;
  }
  const earlier = tags.filter((tag) => !isLocked(tag));
  if (earlier.length) process.stdout.write(`${earlier[0]} to ${earlier.at(-1)}: before the locked manifest contract, not checked\n`);
  const refs = [...tags.filter(isLocked), mainRef()].filter(Boolean);
  const checked = new Map();
  const failures = new Map();
  fs.rmSync(scratchRoot, { force: true, recursive: true });

  for (const ref of refs) {
    const catalog = catalogAt(ref);
    if (!catalog?.packages) {
      process.stdout.write(`${ref}: no app catalog\n`);
      continue;
    }
    let read = 0;
    for (const [packageId, entry] of Object.entries(catalog.packages)) {
      if (!checked.has(entry.packageDigest)) {
        const directory = path.join(scratchRoot, entry.packageDigest.replace(/\W+/gu, '-'));
        let problems;
        try {
          extractPackage(ref, entry.path, directory);
          problems = problemsWithPackage(directory, packageId, entry);
        } catch (error) {
          problems = [`cannot extract: ${error.message}`];
        }
        checked.set(entry.packageDigest, problems);
        fs.rmSync(directory, { force: true, recursive: true });
      }
      const problems = checked.get(entry.packageDigest);
      if (!problems.length) read += 1;
      else if (failures.has(entry.packageDigest)) failures.get(entry.packageDigest).refs.push(ref);
      else failures.set(entry.packageDigest, { packageId, problems, refs: [ref], version: entry.packageVersion });
    }
    process.stdout.write(`${ref}: ${read} of ${Object.keys(catalog.packages).length} packages read\n`);
  }

  fs.rmSync(scratchRoot, { force: true, recursive: true });
  if (failures.size) {
    const lines = [...failures.values()].map((failure) => `${failure.packageId} ${failure.version} (${failure.refs.join(', ')}): ${failure.problems.join('; ')}`);
    process.stderr.write(`\nPublished packages the current code cannot read:\n${lines.join('\n').replaceAll(`${scratchRoot}${path.sep}`, '')}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`Every package published at ${refs.length} refs reads under the current code (${checked.size} distinct packages).\n`);
}

if (require.main === module) main();

module.exports = { FIRST_LOCKED_CONTRACT_TAG, isLocked };
