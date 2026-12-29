const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const { execFileSync } = require('node:child_process');

const { CommandFailure, describeFailure, runCommand: runCaptured } = require('../lib/command-output.cjs');
const { explainFetchFailure } = require('./origin-probe.cjs');
const { changeLead, changelogSections } = require('../../shared/changelog.cjs');

const DEFAULT_REPO = 'rpuls/my-own-suite';
// No apply step has a reason to run this long; one that does is stuck, and a
// stuck step used to hold the job open forever.
const STEP_TIMEOUT_MS = 60 * 60_000;
// A fetch that fails is tried again shortly: a dropped connection or a
// momentary refusal from GitHub should not become a failed check.
const FETCH_RETRY_DELAYS_MS = [1_000, 3_000];
const FETCH_TIMEOUT_MS = 60_000;
const DEFAULT_BRANCH_REF = 'main';
const SAFE_BRANCH_REF = /^[A-Za-z0-9._/-]+$/u;
const SAFE_RELEASE_VERSION = /^\d+\.\d+\.\d+$/u;
// Never reaches an installed machine: the public site, docs, tests, CI and the
// image build. A branch head that moved only through these is not an update.
const UNSHIPPED_PATHS = [/^site\//u,/^docs\//u, /^\.github\//u, /^\.claude\//u, /^image-builder\//u, /(^|\/)test\//u, /\.test\.c?js$/u, /\.md$/iu];

function now() {
  return new Date().toISOString();
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function readText(filePath) {
  try { return fs.readFileSync(filePath, 'utf8'); } catch { return ''; }
}

function repoRootFrom(startDir = process.cwd()) {
  const resolved = path.resolve(startDir);
  return resolved;
}

function buildPaths(repoRoot = repoRootFrom(process.cwd()), stateRoot = process.env.MOS_STATE_ROOT || '/var/lib/mos') {
  const updateStateDir = process.env.MOS_UPDATE_AGENT_STATE_DIR || path.join(stateRoot, 'update-agent');
  return {
    changelogPath: path.join(repoRoot, 'CHANGELOG.md'),
    appliedCommitPath: path.join(updateStateDir, 'applied-commit'),
    configPath: path.join(updateStateDir, 'config.json'),
    currentJobPath: path.join(updateStateDir, 'current-job.json'),
    jobsDir: path.join(updateStateDir, 'jobs'),
    packageJsonPath: path.join(repoRoot, 'package.json'),
    repoRoot,
    stateRoot,
    updateStateDir,
    rootPackageJsonPath: path.join(repoRoot, 'package.json'),
    versionFilePath: path.join(repoRoot, 'VERSION'),
  };
}

// GitHub's default smart-HTTP transport (protocol v2 over HTTP/2) is truncated
// intermittently on some networks: the v2 ref advertisement arrives without its
// terminating flush, git reads that as an auth challenge and falls back to
// prompting for a login it never needed. Pinning protocol v0 over HTTP/1.1 makes
// the fetch deterministic; both are inert for git commands that touch no network.
const GIT_TRANSPORT = ['-c', 'protocol.version=0', '-c', 'http.version=HTTP/1.1'];

// Nothing the updater runs has a terminal, so git must never wait on one:
// with the prompt off, an HTTP 401 is a plain failure that says so.
function commandEnv() {
  return { ...process.env, GIT_TERMINAL_PROMPT: '0' };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runCommand(cwd, command, args, options = {}) {
  const result = execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: commandEnv(),
    stdio: options.stdio || ['ignore', 'pipe', 'pipe'],
  });
  return typeof result === 'string' ? result.trim() : '';
}

function safeRunCommand(cwd, command, args) {
  try {
    return { ok: true, value: runCommand(cwd, command, args) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), ok: false, value: null };
  }
}

// Why an apply step failed, in one sentence, with the tail of what the step
// wrote kept apart from it for the job record.
class StepFailure extends Error {
  constructor(reason, output = '') {
    super(reason);
    this.name = 'StepFailure';
    this.output = output;
  }
}

// One step of the apply: streamed to the journal, as before, and captured so
// the last lines travel with a failure. The label names the command line, which
// is safe here in a way it is not for app containers — nothing the updater runs
// takes a secret as an argument.
async function runStep(cwd, what, command, args) {
  try {
    await runCaptured(command, args, { cwd, echo: true, env: commandEnv(), timeoutMs: STEP_TIMEOUT_MS });
  } catch (error) {
    throw new StepFailure(describeFailure(error, what)[0], error instanceof CommandFailure ? error.output : '');
  }
}

function runNpm(paths, args, log) {
  const what = `npm ${args.join(' ')}`;
  log(what);
  if (process.platform === 'win32') return runStep(paths.repoRoot, what, 'cmd.exe', ['/d', '/s', '/c', 'npm', ...args]);
  return runStep(paths.repoRoot, what, 'npm', args);
}

function runNode(paths, scriptPath, args, log) {
  const what = `node ${scriptPath} ${args.join(' ')}`.trim();
  log(what);
  return runStep(paths.repoRoot, what, process.execPath, [scriptPath, ...args]);
}

// The job record is written by the outgoing agent's worker and read by the next agent, so it states its shape.
const JOB_RECORD_VERSION = 1;

// The shape of a job that leaves the agent: what the status endpoint reports
// as the current job and what the worker mirrors into it.
function summarizeJob(job) {
  if (!job) return null;
  return {
    checkpoint: job.checkpoint || null,
    completedAt: job.completedAt || null,
    error: typeof job.error === 'string' ? job.error : null,
    id: job.id,
    logs: Array.isArray(job.logs) ? job.logs.slice(-30) : [],
    output: typeof job.output === 'string' && job.output ? job.output : null,
    recordVersion: JOB_RECORD_VERSION,
    stage: job.stage || null,
    status: job.status || null,
    target: job.target || null,
    updatedAt: job.updatedAt || null,
  };
}

// A finished job stored in another shape is rewritten through this one. A job still
// running belongs to its own worker, which outlives the agent restarts it causes.
function upgradeJobRecord(paths) {
  let job;
  try { job = readJson(paths.currentJobPath); } catch { return false; }
  // Only a record from before versions is brought up to date; one from a newer MOS is never rewritten as this one.
  if (!job?.id || job.recordVersion !== undefined || job.status === 'queued' || job.status === 'running') return false;
  const jobFile = path.join(paths.jobsDir, `${job.id}.json`);
  if (fs.existsSync(jobFile)) writeJson(jobFile, { ...readJson(jobFile), recordVersion: JOB_RECORD_VERSION });
  writeJson(paths.currentJobPath, summarizeJob(job));
  return true;
}

function currentGitState(repoRoot) {
  const branch = safeRunCommand(repoRoot, 'git', ['branch', '--show-current']);
  const commit = safeRunCommand(repoRoot, 'git', ['rev-parse', 'HEAD']);
  return {
    branch: branch.ok && branch.value ? branch.value : null,
    commit: commit.ok && commit.value ? commit.value : null,
  };
}

function shortCommit(value) {
  return value ? value.slice(0, 12) : null;
}

function normalizeTrack(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (normalized === 'stable') return 'stable';
  if (normalized === 'branch') return 'branch';
  return null;
}

function normalizeRef(track, value) {
  if (track === 'stable') return 'main';
  return String(value || '').trim() || DEFAULT_BRANCH_REF;
}

function trackLabel(track, ref) {
  if (track === 'stable') return 'Stable releases';
  if (ref === 'main') return 'Main branch';
  if (ref === 'staging') return 'Staging branch';
  return `Branch: ${ref}`;
}

function readConfig(paths) {
  try { return readJson(paths.configPath); } catch { return null; }
}

function readInstalledVersion(paths) {
  const value = readText(paths.versionFilePath).trim();
  return SAFE_RELEASE_VERSION.test(value) ? value : null;
}

function resolveTrack(paths) {
  const gitState = currentGitState(paths.repoRoot);
  const config = readConfig(paths);
  // Without an explicit choice, a detached checkout (how the installer leaves
  // fresh machines) follows Stable releases; a named branch checkout follows
  // that branch, so development installs keep tracking what they sit on.
  const track = normalizeTrack(process.env.MOS_UPDATE_TRACK) || normalizeTrack(config?.track) || (gitState.branch ? 'branch' : 'stable');
  const ref = String(process.env.MOS_UPDATE_REF || '').trim() || normalizeRef(track, config?.ref || gitState.branch);
  return {
    currentBranch: gitState.branch,
    currentCommit: gitState.commit,
    label: trackLabel(track, ref),
    ref,
    source: paths.configPath,
    type: track,
  };
}

function writeUpdateTrack(paths, input) {
  const track = normalizeTrack(input?.track);
  if (!track) throw new Error('Update track must be stable or branch.');
  const ref = normalizeRef(track, input?.ref);
  if (track === 'branch' && !SAFE_BRANCH_REF.test(ref)) throw new Error('Branch ref contains unsupported characters.');
  const next = { ref, track, updatedAt: now() };
  writeJson(paths.configPath, next);
  return { label: trackLabel(track, ref), ref, source: paths.configPath, type: track };
}

function readRemoteBranchHead(repoRoot, ref) {
  const result = safeRunCommand(repoRoot, 'git', ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${ref}`]);
  return result.ok && result.value ? result.value : null;
}

// The remote head after a fresh fetch, or the reason there is none. A failed
// fetch yields no commit rather than the one already on disk: that one is
// what the machine runs, and reporting it as the target is how a check that
// could not run used to say "already up to date".
async function refreshRemoteBranch(paths, ref, { retryDelaysMs = FETCH_RETRY_DELAYS_MS } = {}) {
  const started = Date.now();
  let failure = null;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    if (attempt > 0) await sleep(retryDelaysMs[attempt - 1]);
    try {
      await runCaptured('git', [...GIT_TRANSPORT, 'fetch', '--quiet', 'origin', ref], { cwd: paths.repoRoot, env: commandEnv(), timeoutMs: FETCH_TIMEOUT_MS });
      return { failure: null, latestCommit: readRemoteBranchHead(paths.repoRoot, ref) };
    } catch (error) {
      failure = error;
    }
  }
  const explained = await explainFetchFailure(paths, ref, failure, { attempts: retryDelaysMs.length + 1, elapsedMs: Date.now() - started, env: commandEnv() });
  return { failure: explained, latestCommit: null };
}

function parsePackageRepo(paths) {
  try {
    const packageJson = readJson(paths.packageJsonPath);
    const url = String(packageJson.repository?.url || '');
    const match = url.match(/github\.com[/:]([^/]+\/[^/.]+)(?:\.git)?$/iu);
    return match ? match[1] : DEFAULT_REPO;
  } catch {
    return DEFAULT_REPO;
  }
}

// GitHub's API says why it refused — a rate limit names the address and the
// reset time — so the refusal is kept in its words, with the request id.
function describeReleaseRefusal(response, raw) {
  let message = '';
  try { message = String(JSON.parse(raw).message || ''); } catch { message = String(raw || '').replace(/\s+/gu, ' ').trim().slice(0, 200); }
  const requestId = response.headers['x-github-request-id'];
  const remaining = response.headers['x-ratelimit-remaining'];
  const facts = [
    message ? `"${message}"` : '',
    remaining !== undefined ? `${remaining} requests left before the limit` : '',
    requestId ? `request ${requestId}` : '',
  ].filter(Boolean).join('; ');
  return `GitHub answered the release lookup with HTTP ${response.statusCode}${facts ? `: ${facts}` : ''}.`;
}

function fetchLatestRelease(repo) {
  return new Promise((resolve, reject) => {
    const request = https.get({
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'mos-update-agent' },
      hostname: 'api.github.com',
      path: `/repos/${repo}/releases/latest`,
    }, (response) => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { raw += chunk; });
      response.on('end', () => {
        if (response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(describeReleaseRefusal(response, raw)));
          return;
        }
        try {
          const parsed = JSON.parse(raw);
          const tagName = String(parsed.tag_name || parsed.name || '').replace(/^v/iu, '');
          resolve({
            channel: 'stable',
            notesUrl: typeof parsed.html_url === 'string' ? parsed.html_url : null,
            publishedAt: typeof parsed.published_at === 'string' ? parsed.published_at : null,
            source: 'github-release',
            version: tagName || null,
          });
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('error', reject);
    request.setTimeout(10_000, () => request.destroy(new Error('GitHub release check timed out.')));
  });
}

function changelogAt(repoRoot, revision) {
  const shown = revision ? safeRunCommand(repoRoot, 'git', ['show', `${revision}:CHANGELOG.md`]) : null;
  return shown?.ok ? shown.value : null;
}

// Read from the changelog of what the update brings: the installed checkout's
// own changelog lists only what this machine already runs. Of the sections
// newer than the installed version, it keeps the entries this machine lacks.
function buildChangeSummary(paths, { installedVersion, latestRelease, latestRevision, track, updateAvailable }) {
  const installed = readText(paths.changelogPath);
  const branch = track.type === 'branch';
  const version = latestRelease?.version || '';
  const title = branch ? 'Upcoming MOS changes' : version ? `Changes in ${version}` : 'Release changes';
  if (!updateAvailable) {
    const heading = branch ? 'Unreleased' : version;
    const items = heading ? changelogSections(installed).find((section) => section.heading.toLowerCase() === heading.toLowerCase())?.items || [] : [];
    return { items, source: heading ? `CHANGELOG.md [${heading}]` : null, title };
  }
  const target = changelogAt(paths.repoRoot, branch ? latestRevision : `refs/tags/v${version}`);
  if (!target) return { items: [], source: null, title };
  const sections = changelogSections(target);
  const installedAt = sections.findIndex((section) => section.heading === installedVersion);
  const newer = installedAt < 0
    ? sections.filter((section) => section.heading === (branch ? 'Unreleased' : version))
    : sections.slice(0, installedAt).filter((section) => branch || section.heading !== 'Unreleased');
  const present = new Set(changelogSections(installed).flatMap((section) => section.items.map(changeLead)));
  const items = newer.flatMap((section) => section.items).filter((item) => !present.has(changeLead(item)));
  const headings = newer.filter((section) => section.items.length).map((section) => section.heading);
  const span = headings.length > 1 ? `${headings.at(-1)} – ${headings[0]}` : headings[0];
  return { items, source: span ? `CHANGELOG.md [${span}]` : null, title };
}

function ensurePrerequisites(paths) {
  if (!fs.existsSync(paths.rootPackageJsonPath)) throw new Error('This does not look like a MOS checkout.');
}

function dirtyPathsFromPorcelain(value) {
  return value.trim().split(/\r?\n/u).filter(Boolean).map((line) => line.slice(2).trim());
}

async function recoverKnownMutableFiles(paths, dirtyPaths) {
  const knownMutablePaths = new Set(['package-lock.json']);
  if (!dirtyPaths.length || dirtyPaths.some((dirtyPath) => !knownMutablePaths.has(dirtyPath))) return false;
  await runStep(paths.repoRoot, `git checkout -- ${dirtyPaths.join(' ')}`, 'git', ['checkout', '--', ...dirtyPaths]);
  return true;
}

async function ensureCleanWorkingTree(paths) {
  let result = runCommand(paths.repoRoot, 'git', ['status', '--porcelain']);
  if (result.trim()) {
    const dirtyPaths = dirtyPathsFromPorcelain(result);
    if (await recoverKnownMutableFiles(paths, dirtyPaths)) {
      result = runCommand(paths.repoRoot, 'git', ['status', '--porcelain']);
    }
  }
  if (result.trim()) {
    throw new Error(`Working tree is not clean. Commit or stash changes before applying an update. Dirty paths: ${dirtyPathsFromPorcelain(result).join(', ')}`);
  }
}

// The check behind the Updates screen. `updateAvailable` is true, false, or
// null for a check that could not be completed, with `checkFailure` saying
// why; a branch track asks the origin for the branch head, a stable track asks
// GitHub for the latest release, and neither asks for what it does not show.
// A diff that cannot be read counts as a change, so a doubt offers the update.
function changesShippedCode(repoRoot, fromCommit, toCommit) {
  const diff = safeRunCommand(repoRoot, 'git', ['diff', '--name-only', `${fromCommit}..${toCommit}`]);
  if (!diff.ok) return true;
  return diff.value.split('\n').filter(Boolean).some((file) => !UNSHIPPED_PATHS.some((pattern) => pattern.test(file)));
}

// The commit the last update finished applying. A checkout that moved past it without the
// build and reconcile finishing is an update still owed, never "up to date" (AGENTS.md rule 7).
// No release before 0.25 records the commit it applied, so a server coming from
// one counts as unfinished when its latest finished update job failed (the job
// running now is the one asking). Carry-over for the 0.24 jump: delete in 0.26.
function latestFinishedJob(paths) {
  let active = false;
  let latest = null;
  for (const name of fs.readdirSync(paths.jobsDir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.json')).map((entry) => entry.name)) {
    try {
      const job = JSON.parse(fs.readFileSync(path.join(paths.jobsDir, name), 'utf8'));
      if (job.status === 'queued' || job.status === 'running') active = true;
      else if (!latest || Date.parse(job.updatedAt || 0) > Date.parse(latest.updatedAt || 0)) latest = job;
    } catch {}
  }
  return { active, latest };
}

function latestJobFailed(paths) {
  return latestFinishedJob(paths).latest?.status === 'failed';
}

function readAppliedCommit(paths) {
  try { return fs.readFileSync(paths.appliedCommitPath, 'utf8').trim() || null; } catch { return null; }
}

function writeAppliedCommit(paths, commit) {
  fs.mkdirSync(path.dirname(paths.appliedCommitPath), { recursive: true });
  fs.writeFileSync(paths.appliedCommitPath, `${commit}\n`);
}

// The update from 0.24 succeeds under 0.24's worker, which writes no record, so the
// new agent writes it once that job has succeeded and nothing runs. Delete in 0.26 too.
function recordCarriedOverAppliedCommit(paths, track = resolveTrack(paths)) {
  if (readAppliedCommit(paths) || !track.currentCommit || !fs.existsSync(paths.jobsDir)) return false;
  const { active, latest } = latestFinishedJob(paths);
  if (active || latest?.status !== 'succeeded') return false;
  writeAppliedCommit(paths, track.currentCommit);
  return true;
}

function platformUnfinished(paths, track = resolveTrack(paths)) {
  const appliedCommit = readAppliedCommit(paths);
  return appliedCommit
    ? Boolean(track.currentCommit && appliedCommit !== track.currentCommit)
    : fs.existsSync(paths.jobsDir) && latestJobFailed(paths);
}

async function collectStatus(paths = buildPaths(), { releaseLookup = fetchLatestRelease, retryDelaysMs } = {}) {
  ensurePrerequisites(paths);
  const track = resolveTrack(paths);
  const githubRepo = parsePackageRepo(paths);
  const installedVersion = readInstalledVersion(paths);
  let latestRelease = null;
  let latestRevision = null;
  let checkFailure = null;

  if (track.type === 'branch') {
    const refreshed = await refreshRemoteBranch(paths, track.ref, retryDelaysMs ? { retryDelaysMs } : {});
    latestRevision = refreshed.latestCommit;
    checkFailure = refreshed.failure;
  } else if (process.env.MOS_UPDATE_SKIP_RELEASE_LOOKUP !== '1') {
    try {
      latestRelease = await releaseLookup(githubRepo);
    } catch (error) {
      checkFailure = { details: [], reason: error instanceof Error ? error.message : String(error) };
    }
  }

  const unfinished = platformUnfinished(paths, track);
  const updateAvailable = checkFailure
    ? null
    : unfinished || (track.type === 'branch'
      ? Boolean(track.currentCommit && latestRevision && track.currentCommit !== latestRevision && changesShippedCode(paths.repoRoot, track.currentCommit, latestRevision))
      : Boolean(latestRelease?.version && latestRelease.version !== installedVersion));
  if (updateAvailable && track.type === 'stable') await fetchReleaseTag(paths, latestRelease.version);
  const status = {
    unfinished,
    checkFailure: checkFailure ? { at: now(), ...checkFailure } : null,
    checkedAt: now(),
    changeSummary: buildChangeSummary(paths, { installedVersion, latestRelease, latestRevision, track, updateAvailable }),
    githubRepo,
    installedVersion,
    latestRelease,
    latestRevision,
    service: 'mos-update-agent',
    track,
    updateAvailable,
  };
  writeJson(path.join(paths.updateStateDir, 'state.json'), status);
  return status;
}

// The last check written by collectStatus, for a status poll that must not
// run a new one — the Updates screen polls every few seconds while an update
// is in progress, and each check is a request to GitHub.
function readLastStatus(paths) {
  try { return readJson(path.join(paths.updateStateDir, 'state.json')); } catch { return null; }
}

async function checkoutBranch(paths, ref, log) {
  log(`Fetching latest commit for ${ref}`);
  await runStep(paths.repoRoot, `git fetch origin ${ref}`, 'git', [...GIT_TRANSPORT, 'fetch', 'origin', ref]);
  // checkout -B lands exactly on the remote head even when the local branch
  // diverged (for example after the tracked branch was force-rewritten); the
  // checkout is platform-owned and the working tree was verified clean above.
  log(`Checking out ${ref} at origin/${ref}`);
  await runStep(paths.repoRoot, `git checkout -B ${ref} origin/${ref}`, 'git', ['checkout', '-B', ref, `refs/remotes/origin/${ref}`]);
}

// Only so the check can read the release's changelog; a tag that cannot be fetched
// costs the summary, never the check.
async function fetchReleaseTag(paths, version) {
  if (!SAFE_RELEASE_VERSION.test(String(version || ''))) return;
  const tag = `refs/tags/v${version}`;
  await runCaptured('git', [...GIT_TRANSPORT, 'fetch', '--quiet', '--force', 'origin', `${tag}:${tag}`], { cwd: paths.repoRoot, env: commandEnv(), timeoutMs: FETCH_TIMEOUT_MS }).catch(() => {});
}

async function checkoutReleaseTag(paths, version, log) {
  if (!SAFE_RELEASE_VERSION.test(String(version || ''))) {
    throw new Error('The latest stable release version is missing or not plain X.Y.Z, so the release tag cannot be checked out.');
  }
  const tag = `v${version}`;
  log(`Fetching release tag ${tag}`);
  await runStep(paths.repoRoot, `git fetch origin ${tag}`, 'git', [...GIT_TRANSPORT, 'fetch', '--force', 'origin', `refs/tags/${tag}:refs/tags/${tag}`]);
  log(`Checking out release tag ${tag}`);
  await runStep(paths.repoRoot, `git checkout ${tag}`, 'git', ['checkout', '--detach', `refs/tags/${tag}`]);
}

// The step a log line opens, or null for a line inside a step (such as the command it runs),
// which must not move the job off the step it is in.
function stageForLog(message) {
  if (/Fetching|checkout|Fast-forwarding|Repository/u.test(message)) return 'updating-checkout';
  if (/dependencies/u.test(message)) return 'installing-dependencies';
  if (/frontend/u.test(message)) return 'building-frontend';
  if (/Reconciling/u.test(message)) return 'reconciling-system';
  if (/completed/u.test(message)) return 'succeeded';
  return null;
}

async function runApply(paths, { log = () => {}, releaseLookup } = {}) {
  ensurePrerequisites(paths);
  await ensureCleanWorkingTree(paths);
  const status = await collectStatus(paths, { releaseLookup });
  // An update still owed is already checked out, so a check that cannot reach the origin need not stop it.
  const finishInPlace = status.updateAvailable === null && status.unfinished;
  if (status.updateAvailable === null && !finishInPlace) throw new Error(status.checkFailure?.reason || 'The update check could not be completed.');
  if (status.updateAvailable === false) throw new Error('This machine is already up to date on its current track.');

  log(`Repository before update: ${shortCommit(status.track.currentCommit) || 'unknown'}`);
  if (finishInPlace) {
    log(`Finishing the update already on this machine, because the update check failed: ${status.checkFailure?.reason || 'unknown reason'}`);
  } else if (status.track.type === 'stable') {
    await checkoutReleaseTag(paths, status.latestRelease?.version, log);
  } else {
    await checkoutBranch(paths, status.track.ref, log);
  }
  log(`Repository after checkout: ${shortCommit(currentGitState(paths.repoRoot).commit) || 'unknown'}`);
  log('Installing dependencies from lockfile, including build tooling');
  await runNpm(paths, ['ci', '--include=dev'], log);
  log('Building Suite Manager frontend');
  await runNpm(paths, ['run', 'build:client'], log);
  log('Reconciling MOS host services and agents');
  await runNode(paths, path.join('scripts', 'reconcile-system.cjs'), [], log);
  writeAppliedCommit(paths, currentGitState(paths.repoRoot).commit);
  log('Managed core update completed; installed app runtimes remain bound to their package snapshots');
  return collectStatus(paths, { releaseLookup });
}

module.exports = {
  JOB_RECORD_VERSION,
  StepFailure,
  buildPaths,
  collectStatus,
  readJson,
  platformUnfinished,
  recordCarriedOverAppliedCommit,
  readLastStatus,
  repoRootFrom,
  resolveTrack,
  runApply,
  shortCommit,
  stageForLog,
  summarizeJob,
  upgradeJobRecord,
  writeJson,
  writeUpdateTrack,
};
