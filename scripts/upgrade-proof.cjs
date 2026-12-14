'use strict';

// A release needs a passed `@upgrade` lab run that went from the previous
// release to code the release still carries. This is what release:prepare
// records and release:check --release holds the release to.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { NO_RELEASE_TAGS, releaseTags } = require('./git-tree.cjs');

// The paths whose change can break a server upgraded from the previous release.
const SURFACE = [
  'shared',
  'suite-manager/backend/src/state',
  'suite-manager/backend/src/apps/app-package-internals.cjs',
  'suite-manager/backend/src/apps/package-contracts.cjs',
  'suite-manager/backend/src/apps/package-manifest.cjs',
  'suite-manager/backend/src/apps/manifest-semantics.cjs',
  'suite-manager/backend/src/apps/manifest-schema.cjs',
  'suite-manager/backend/src/apps/app-platform-reapply.cjs',
  'suite-manager/backend/src/apps/app-update-service.cjs',
  'suite-manager/backend/src/oidc/oidc-state.cjs',
  ':(glob)system-agents/**/agent-core.cjs',
  ':(glob)system-agents/**/system-adapter.cjs',
  'system-agents/apps/storage.cjs',
  'system-agents/update',
  'system-agents/lib/storage-registry.cjs',
  'infrastructure/persistent-state.cjs',
  'apps/manifest.schema.json',
  'scripts/reconcile-system.cjs',
];

const RESULTS_DIR = path.join('test', 'e2e', 'results');
const UPGRADE_PATH = '@upgrade';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function isAncestor(cwd, ancestor, descendant) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function surfaceChangedSince(cwd, commit) {
  return git(cwd, ['diff', '--name-only', commit, 'HEAD', '--', ...SURFACE]).split('\n').filter(Boolean);
}

function versionOf(tag) {
  return tag.slice(1).split('.').map(Number);
}

function olderThan(tag, target) {
  const [left, right] = [versionOf(tag), versionOf(target)];
  for (let index = 0; index < 3; index += 1) if (left[index] !== right[index]) return left[index] < right[index];
  return false;
}

function previousRelease(cwd, version) {
  const tag = releaseTags(cwd).filter((candidate) => olderThan(candidate, `v${version}`)).at(-1);
  if (!tag) return null;
  return { commit: git(cwd, ['rev-list', '-n1', tag]), tag };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function problemWithRun(cwd, previous, run) {
  if (run.updatedFrom !== previous.commit) return `it updated from ${String(run.updatedFrom).slice(0, 12)}, not from ${previous.tag} (${previous.commit.slice(0, 12)})`;
  if (!run.updatedTo || !isAncestor(cwd, run.updatedTo, 'HEAD')) return 'the commit it updated to is not part of this release';
  const changed = surfaceChangedSince(cwd, run.updatedTo);
  if (changed.length) return `${changed.join(', ')} changed after the commit it updated to`;
  return null;
}

// The newest passed @upgrade run from the previous release to this code, or why none qualifies.
function findUpgradeRun(cwd, previous) {
  const resultsDir = path.join(cwd, RESULTS_DIR);
  const runs = fs.existsSync(resultsDir) ? fs.readdirSync(resultsDir).sort().reverse() : [];
  const reasons = [];
  for (const runId of runs) {
    const summaryFile = path.join(resultsDir, runId, 'summary.json');
    const plan = readJson(path.join(resultsDir, runId, 'plan.json'));
    const summary = readJson(summaryFile);
    if (plan?.label?.split(/\s+/u)[0] !== UPGRADE_PATH || summary?.status !== 'passed' || !summary.platform) continue;
    const problem = problemWithRun(cwd, previous, summary.platform);
    if (!problem) {
      return { proof: { passedAt: fs.statSync(summaryFile).mtime.toISOString(), runId, updatedFrom: summary.platform.updatedFrom, updatedTo: summary.platform.updatedTo } };
    }
    reasons.push(`${runId}: ${problem}`);
  }
  return { reasons };
}

function missingProofMessage(previous, reasons) {
  return [
    `no passed ${UPGRADE_PATH} run from ${previous.tag} to this code was found under ${RESULTS_DIR}.`,
    ...reasons.map((reason) => `  rejected ${reason}`),
    `Install the lab from ${previous.tag}'s image, switch its update track to staging, and run: npm run e2e -- ${UPGRADE_PATH}`,
    'Only a hotfix that cannot wait skips it: npm run release:prepare -- X.Y.Z --without-upgrade-proof "<reason>"',
  ].join('\n');
}

// What release:check --release asks of stable.json's upgradeProof; returns the problems found.
function upgradeProofProblems(cwd, version, proof) {
  if (!releaseTags(cwd).length) return [NO_RELEASE_TAGS];
  const previous = previousRelease(cwd, version);
  if (!previous) return [];
  if (proof?.skipped === true) return typeof proof.reason === 'string' && proof.reason.trim() ? [] : ['releases/stable.json upgradeProof is skipped without a reason.'];
  if (!proof?.runId) return [`releases/stable.json has no upgradeProof. Run: npm run release:prepare -- ${version}`];
  const problem = problemWithRun(cwd, previous, proof);
  if (problem) return [`releases/stable.json upgradeProof run ${proof.runId} does not hold: ${problem}.`];
  const local = readJson(path.join(cwd, RESULTS_DIR, proof.runId, 'summary.json'));
  if (local && local.status !== 'passed') return [`The upgrade run ${proof.runId} recorded in releases/stable.json is ${local.status} in ${RESULTS_DIR}.`];
  return [];
}

// What the pre-push hook prints when a push touches the surface. It never fails: a push is not stopped for want of a lab run.
function surfaceNotice(cwd, base, head) {
  let files = [];
  try {
    files = git(cwd, ['diff', '--name-only', base, head, '--', ...SURFACE]).split('\n').filter(Boolean);
  } catch {
    return '';
  }
  if (!files.length) return '';
  const lines = [
    'This push changes what a server upgraded from the last release has to open:',
    ...files.slice(0, 12).map((file) => `  ${file}`),
    ...(files.length > 12 ? [`  and ${files.length - 12} more`] : []),
    `A release needs a passed ${UPGRADE_PATH} lab run for this: npm run e2e -- ${UPGRADE_PATH}`,
  ];
  const width = Math.max(...lines.map((line) => line.length));
  const rule = `+${'-'.repeat(width + 2)}+`;
  return [rule, ...lines.map((line) => `| ${line.padEnd(width)} |`), rule].join('\n');
}

if (require.main === module && process.argv[2] === 'notice') {
  const notice = surfaceNotice(process.cwd(), process.argv[3], process.argv[4]);
  if (notice) process.stdout.write(`\n${notice}\n\n`);
}

module.exports = { SURFACE, findUpgradeRun, surfaceNotice, missingProofMessage, previousRelease, surfaceChangedSince, upgradeProofProblems };
