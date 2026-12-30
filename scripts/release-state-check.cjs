#!/usr/bin/env node
'use strict';

// A server is upgraded from the release before, so the state that release left
// behind must open under the code being pushed. The previous release's own code
// records that state (release-state-record.cjs, cached under .cache/); this opens
// it with the current code the way a restart after a platform update does.
//
//   node scripts/release-state-check.cjs [--ref <tag or commit>]
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { assertPackageUpdateActivateRequest, assertRuntimeRequest } = require('../system-agents/apps/agent-core.cjs');
const { APP_AGENT_CONTRACT_VERSION } = require('../shared/app-agent-contract.cjs');
const { AppPackageService } = require('../suite-manager/backend/src/apps/app-package-service.cjs');
const { compareSemver } = require('../suite-manager/backend/src/apps/package-contracts.cjs');
const { SuiteManagerStore } = require('../suite-manager/backend/src/state/suite-manager-store.cjs');
const { StorageRegistry } = require('../system-agents/lib/storage-registry.cjs');
const homepageDocument = require('../system-agents/homepage/document.cjs');
const { NO_RELEASE_TAGS, extractTree, releaseTags } = require('./git-tree.cjs');
const { loadOidcState } = require('../suite-manager/backend/src/oidc/oidc-state.cjs');

const repoRoot = path.resolve(__dirname, '..');
const CHECK_REVISION = 'release-state-check';
const NOT_RELEASE_CONTENT = /^(site|image-builder|branding\/screens)\//u;

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? null : process.argv[index + 1];
}

function git(args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function previousRelease() {
  const ref = argument('--ref') || releaseTags().at(-1);
  if (!ref) throw new Error(NO_RELEASE_TAGS);
  const commit = git(['rev-parse', `${ref}^{commit}`]);
  return { commit, name: /^v\d/u.test(ref) ? ref : `commit-${commit.slice(0, 12)}` };
}

function readRecord(cacheDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(cacheDir, 'record.json'), 'utf8'));
  } catch {
    return null;
  }
}

function recordPreviousRelease({ commit, name }, cacheDir) {
  const started = Date.now();
  const source = path.join(cacheDir, 'src');
  process.stdout.write(`Recording the state ${name} leaves behind (once per machine; the first run installs its dependencies and takes a minute or two).\n`);
  fs.rmSync(cacheDir, { force: true, recursive: true });
  extractTree(commit, '', source, { keep: (file) => !NOT_RELEASE_CONTENT.test(file) });
  const install = spawnSync('npm ci --ignore-scripts --no-audit --no-fund', { cwd: source, shell: true, stdio: 'inherit' });
  if (install.status !== 0) throw new Error(`npm ci failed in the ${name} checkout.`);
  const shipped = path.join(source, 'scripts', 'release-state-record.cjs');
  const recorder = fs.existsSync(shipped) ? shipped : path.join(__dirname, 'release-state-record.cjs');
  const recorded = spawnSync(process.execPath, [recorder, '--repo', source, '--commit', commit, '--out', cacheDir], { stdio: 'inherit' });
  if (recorded.status !== 0) throw new Error(`The ${name} state could not be recorded, so it cannot be opened. The recorder's own message is above.`);
  process.stdout.write(`Recorded ${name} in ${((Date.now() - started) / 1000).toFixed(0)}s.\n`);
}

// The recorded state names its own absolute root in database values, so a copy
// elsewhere is told where it now lives. This is test harness, not product code.
function relocate(databasePath, from, to) {
  const database = new DatabaseSync(databasePath);
  const escaped = (value) => JSON.stringify(value).slice(1, -1);
  const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  for (const { name } of tables) {
    for (const column of database.prepare(`PRAGMA table_info("${name}")`).all().filter((entry) => entry.type.toUpperCase() === 'TEXT')) {
      database.prepare(`UPDATE "${name}" SET "${column.name}" = replace(replace("${column.name}", ?, ?), ?, ?)`)
        .run(escaped(from), escaped(to), from, to);
    }
  }
  database.close();
}

function freshCopy(cacheDir, record, name) {
  const root = path.join(repoRoot, '.tmp', 'release-state', name);
  fs.rmSync(root, { force: true, recursive: true });
  fs.mkdirSync(root, { recursive: true });
  const stateRoot = path.join(root, 'state');
  fs.cpSync(path.join(cacheDir, 'state'), stateRoot, { recursive: true });
  relocate(path.join(stateRoot, 'suite-manager.sqlite'), record.stateRoot, stateRoot);
  return { root, stateRoot };
}

function createAgent(apps) {
  const copyCandidate = (input) => {
    const target = path.join(path.dirname(apps.snapshotRoot(input.instanceId)), 'candidate');
    fs.rmSync(target, { force: true, recursive: true });
    fs.cpSync(input.candidatePath, target, { recursive: true });
    return target;
  };
  return {
    async activatePackageUpdate(input) { assertPackageUpdateActivateRequest(input); return { status: 'candidate-healthy' }; },
    async apply(input) {
      try { assertRuntimeRequest(input); } catch (error) { apps.rejections.set(input.packageId, error.message); throw error; }
      return { appHost: input.appHost, publicUrl: input.publicUrl, status: 'applied', steps: [] };
    },
    async buildPackageUpdate(input) { assertRuntimeRequest(input, { allowExpectedInstalledDigest: true }); return { status: 'built' }; },
    async checkHealth() { return { status: 'healthy' }; },
    async waitForAddress() { return { seconds: 0, status: 'ready' }; },
    async connectNetwork() { return { status: 'connected' }; },
    async containerStates() { return { packages: {} }; },
    async promotePackageUpdate(input) {
      const installed = apps.snapshotRoot(input.instanceId);
      fs.rmSync(installed, { force: true, recursive: true });
      fs.renameSync(path.join(path.dirname(installed), 'candidate'), installed);
      return { snapshotPath: installed, status: 'snapshot-promoted' };
    },
    async rollbackPackageUpdate(input) { assertPackageUpdateActivateRequest(input); return { status: 'installed-restored' }; },
    async stagePackageUpdate(input) { return { snapshotPath: copyCandidate(input), status: 'staged' }; },
    async status() { return { contractVersion: APP_AGENT_CONTRACT_VERSION, platformRevision: CHECK_REVISION }; },
    async stop() { return { status: 'stopped', steps: [] }; },
    async storageInventory() {
      return { drives: [{ apps: [], connected: true, holdsAppFoldersFormat: true, id: apps.driveId, kind: 'drive', name: 'Recorded drive', state: 'ready', usable: true }] };
    },
  };
}

function createHomepage(templatePath) {
  const { addEntry, reconcileManagedUrls, revisionFor } = homepageDocument;
  const content = () => fs.readFileSync(templatePath, 'utf8');
  const write = (mutation) => {
    fs.writeFileSync(templatePath, mutation.content);
    return { changed: mutation.changed, file: 'services.template.yaml', revision: revisionFor(mutation.content) };
  };
  return {
    async addManagedApp({ entry, requestId }) { return write(addEntry(content(), entry, { id: requestId, managed: true })); },
    async read() { return { content: content(), file: 'services.template.yaml', revision: revisionFor(content()) }; },
    async reconcileUrls({ entries }) { return write(reconcileManagedUrls(content(), entries)); },
  };
}


// An app answers on its route's host, which is not always its package id.
const addressOf = (host) => ({ appHost: `${host}.check.test`, baseHost: 'check.test', publicUrl: `https://${host}.check.test/`, scheme: 'https' });

async function openWithCurrentCode({ appsDir = path.join(repoRoot, 'apps'), record, stateRoot }) {
  const failures = [];
  const updated = [];
  const attempt = async (subject, stage, work) => {
    try {
      await work();
    } catch (error) {
      failures.push(`${subject}: ${stage}: ${[error.message, ...(error.details || [])].join(' ')}`);
    }
  };

  const store = new SuiteManagerStore(stateRoot);
  try {
    const storage = new StorageRegistry({ registryPath: path.join(stateRoot, 'storage.json') });
    let driveId = null;
    await attempt('storage.json', 'read the drive and bucket record', async () => {
      const read = storage.read();
      driveId = Object.keys(read.drives)[0] ?? null;
      if (!driveId || !Object.keys(read.buckets).length) throw new Error('The recorded drive or bucket is missing.');
    });
    const apps = { driveId, rejections: new Map(), snapshotRoot: (instanceId) => path.join(stateRoot, 'app-packages', instanceId, 'installed') };
    const agent = createAgent(apps);
    const service = new AppPackageService({ agent, appsDir, platformReapply: { platformRevision: CHECK_REVISION }, store });
    const homepageService = createHomepage(path.join(stateRoot, record.homepageTemplate));
    const publicUrlFor = (packageId) => addressOf(service.publicRouteHostFor(packageId) || packageId);
    const context = { homepageService, publicUrlFor };

    await attempt('all apps', 'recover half-done updates', async () => {
      const results = await service.recoverInterruptedUpdates(context);
      const classified = results.filter((result) => result.status === 'recovery-required').length;
      if (classified !== record.stalledUpdates.length) throw new Error(`${record.stalledUpdates.length} updates were left half done and ${classified} were classified.`);
    });

    await attempt('all apps', 're-apply every runtime', async () => {
      const result = await service.reapplyPlatformRuntimes(context);
      for (const app of result.apps.filter((entry) => entry.state === 'failed')) failures.push(`${app.packageId}: re-apply its runtime: ${apps.rejections.get(app.packageId) || app.error}`);
      if (result.status === 'skipped') throw new Error(result.reason);
    });

    await attempt('all apps', 'render every Homepage tile', async () => {
      const { homepage, homepageEntryFailures } = await service.reconcileHomepageUrls(homepageService, context);
      if (homepage.status === 'failed') throw new Error(homepage.errorCode);
      for (const failure of homepageEntryFailures) failures.push(`${failure.packageId}: render its Homepage tile: ${failure.errorCode}`);
    });

    for (const instance of store.getAppInstances()) {
      const offered = JSON.parse(fs.readFileSync(path.join(appsDir, instance.packageId, 'manifest.json'), 'utf8')).version;
      if (!['none', null, undefined, 'retry-safe'].includes(instance.updateRecoveryState) || instance.status !== 'installed' || compareSemver(offered, instance.packageVersion) <= 0) continue;
      await attempt(instance.packageId, `update ${instance.packageVersion} to ${offered}`, async () => {
        const comparison = await service.preparePackageUpdate(instance.packageId);
        await service.stagePackageUpdate(instance.packageId, { confirmationToken: comparison.confirmationToken }, publicUrlFor(instance.packageId));
        updated.push(instance.packageId);
      });
    }

    await attempt('oidc-provider.json', 'open the sign-in state', async () => {
      const subject = loadOidcState(stateRoot).subject;
      if (record.oidcSubject && subject !== record.oidcSubject) throw new Error('The owner subject changed.');
      if (!subject || !fs.existsSync(path.join(stateRoot, 'oidc-provider.json'))) throw new Error('The sign-in state was not created.');
      if (fs.readdirSync(stateRoot).some((file) => file.includes('.damaged-'))) throw new Error('The file was set aside as damaged.');
    });
  } finally {
    store.close();
  }
  return { failures, updated };
}

async function main() {
  const release = previousRelease();
  const cacheDir = path.join(repoRoot, '.cache', 'release-state', release.name);
  if (readRecord(cacheDir)?.commit !== release.commit) recordPreviousRelease(release, cacheDir);
  const record = readRecord(cacheDir);
  const started = Date.now();
  const { stateRoot } = freshCopy(cacheDir, record, release.name);
  const { failures, updated } = await openWithCurrentCode({ record, stateRoot });
  if (failures.length) {
    process.stderr.write(`\nThe state ${release.name} leaves behind does not open under the current code:\n${failures.join('\n')}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`The state ${release.name} leaves behind (${record.instances.length} apps, ${record.stalledUpdates.length} half-done updates) opens under the current code (updates staged to the activate validator: ${updated.join(', ') || 'none'}) in ${((Date.now() - started) / 1000).toFixed(1)}s.\n`);
}

if (require.main === module) {
  main().then(() => process.exit(process.exitCode || 0), (error) => {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  });
}

module.exports = { freshCopy, openWithCurrentCode, readRecord };
