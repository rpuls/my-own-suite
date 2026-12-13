#!/usr/bin/env node
'use strict';

// Produces the Suite Manager state a release leaves on a server, using that
// release's own backend modules and a fake app agent. `release-state-check.cjs`
// opens the result with the code being pushed.
//
//   node scripts/release-state-record.cjs --repo <checkout of a release> --commit <its commit> --out <directory>
//
// Everything stateful is required from <checkout>, never from this repository.
// A feature the release lacks is recorded as absent, found by its module being
// there, never by a version number. The agent contract number is read from the
// checkout's own shared module.
const fs = require('node:fs');
const path = require('node:path');

const DRIVE_ID = 'RECORDED-DRIVE';
const BUCKET_ID = 'recorded-bucket';
const UPDATE_STAGES = [
  { agentCall: 'buildPackageUpdate', stage: 'candidate-staged' },
  { agentCall: 'activatePackageUpdate', stage: 'candidate-built' },
  { agentCall: 'promotePackageUpdate', stage: 'candidate-healthy' },
];

function argument(name) {
  const index = process.argv.indexOf(name);
  if (index < 0 || !process.argv[index + 1]) throw new Error(`${name} is required.`);
  return process.argv[index + 1];
}

const repo = path.resolve(argument('--repo'));
const out = path.resolve(argument('--out'));
const commit = argument('--commit');
const stateRoot = path.join(out, 'state');
const load = (relativePath) => require(path.join(repo, relativePath));

// An app answers on its route's host, which is not always its package id.
function addressOf(host) {
  return { appHost: `${host}.recorded.test`, baseHost: 'recorded.test', publicUrl: `https://${host}.recorded.test/`, scheme: 'https' };
}

function setupAnswers(manifest) {
  const answers = {};
  for (const field of manifest.setup?.fields || []) {
    if (field.generated) continue;
    const ownerDefault = typeof field.default === 'string' && field.default.includes('${owner.');
    if (field.default !== undefined && !ownerDefault) continue;
    if (field.type === 'email') answers[field.id] = 'owner@recorded.test';
    else if (field.type === 'boolean') answers[field.id] = true;
    else if (Array.isArray(field.options) && field.options.length) answers[field.id] = field.options[0].value ?? field.options[0];
    else answers[field.id] = `recorded-${field.id}`;
  }
  return answers;
}

function copyPackage(from, to) {
  fs.rmSync(to, { force: true, recursive: true });
  fs.cpSync(from, to, { filter: (source) => path.basename(source) !== 'e2e', recursive: true });
}

function createAgent({ contractVersion, platformRevision }) {
  const agent = {
    hangOn: null,
    async activatePackageUpdate() { return agent.hang('activatePackageUpdate') || { status: 'candidate-healthy' }; },
    async apply(input) { return { appHost: input.appHost, publicUrl: input.publicUrl, status: 'applied', steps: [] }; },
    async buildPackageUpdate() { return agent.hang('buildPackageUpdate') || { status: 'built' }; },
    async checkHealth() { return { status: 'healthy' }; },
    async connectNetwork() { return { status: 'connected' }; },
    async containerStates() { return { packages: {} }; },
    hang(call) { return agent.hangOn === call ? new Promise(() => {}) : null; },
    async promotePackageUpdate(input) { return agent.hang('promotePackageUpdate') || { snapshotPath: path.join(stateRoot, 'app-packages', input.instanceId, 'installed'), status: 'snapshot-promoted' }; },
    async rollbackPackageUpdate() { return { status: 'installed-restored' }; },
    async snapshotPackage(input) {
      const snapshotPath = path.join(stateRoot, 'app-packages', input.instanceId, 'installed');
      copyPackage(path.join(repo, 'apps', input.packageId), snapshotPath);
      return { snapshotPath };
    },
    async stagePackageUpdate(input) {
      const snapshotPath = path.join(stateRoot, 'app-packages', input.instanceId, 'candidate');
      copyPackage(input.candidatePath, snapshotPath);
      return { snapshotPath, status: 'staged' };
    },
    async status() { return { contractVersion, platformRevision }; },
    async stop() { return { status: 'stopped', steps: [] }; },
    async storageInventory() {
      return { drives: [{ apps: [], connected: true, holdsAppFoldersFormat: true, id: DRIVE_ID, kind: 'drive', name: 'Recorded drive', state: 'ready', usable: true }] };
    },
  };
  return agent;
}

function createHomepage(templatePath, { addEntry, reconcileManagedUrls, revisionFor }) {
  fs.mkdirSync(path.dirname(templatePath), { recursive: true });
  fs.writeFileSync(templatePath, '- Apps: []\n');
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

function bumpedCopies(catalogIds, directory) {
  fs.rmSync(directory, { force: true, recursive: true });
  for (const packageId of catalogIds) {
    const target = path.join(directory, packageId);
    copyPackage(path.join(repo, 'apps', packageId), target);
    fs.rmSync(path.join(target, 'privacy-review.json'), { force: true });
    const manifestPath = path.join(target, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const [major, minor, patch] = manifest.version.split('.').map(Number);
    manifest.version = `${major}.${minor}.${patch + 1}`;
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }
}

async function until(condition, what) {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

async function main() {
  for (const leftover of [stateRoot, path.join(out, 'record.json')]) fs.rmSync(leftover, { force: true, recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });

  const { SuiteManagerStore } = load('suite-manager/backend/src/state/suite-manager-store.cjs');
  const { AppPackageService } = load('suite-manager/backend/src/apps/app-package-service.cjs');
  const { readAppPackageManifest } = load('suite-manager/backend/src/apps/package-manifest.cjs');
  const { APP_AGENT_CONTRACT_VERSION } = load('shared/app-agent-contract.cjs');
  const { StorageRegistry } = load('system-agents/lib/storage-registry.cjs');
  const oidcModule = 'suite-manager/backend/src/oidc/oidc-state.cjs';
  const loadOidcState = fs.existsSync(path.join(repo, oidcModule)) ? load(oidcModule).loadOidcState : null;
  const homepageDocument = load('system-agents/homepage/document.cjs');

  const agent = createAgent({ contractVersion: APP_AGENT_CONTRACT_VERSION, platformRevision: commit });
  const store = new SuiteManagerStore(stateRoot);
  const service = new AppPackageService({ agent, appsDir: path.join(repo, 'apps'), store });
  const publicUrlFor = (packageId) => addressOf(manifests[packageId].routes[0].host);
  const requestContext = { publicUrlFor };
  const homepageTemplate = path.join(stateRoot, 'homepage', 'services.template.yaml');
  const homepage = createHomepage(homepageTemplate, homepageDocument);

  const catalog = JSON.parse(fs.readFileSync(path.join(repo, 'apps', 'catalog.json'), 'utf8'));
  const packageIds = Object.keys(catalog.packages).sort();
  const manifests = Object.fromEntries(packageIds.map((id) => [id, readAppPackageManifest(path.join(repo, 'apps', id)).manifest]));
  const keepsFolders = (id) => (manifests[id].storage?.folders || []).length > 0;

  for (const packageId of packageIds) {
    await service.installPackage(packageId, { config: setupAnswers(manifests[packageId]), ...(keepsFolders(packageId) ? { drive: DRIVE_ID } : {}) });
    await service.applyPackageRuntime(packageId, publicUrlFor(packageId));
    if (manifests[packageId].homepage) await service.addPackageToHomepage(packageId, homepage, publicUrlFor(packageId));
  }

  for (const [consumerId, consumer] of Object.entries(manifests)) {
    for (const slotId of Object.keys(consumer.integrations || {})) {
      for (const [providerId, provider] of Object.entries(manifests)) {
        for (const providerCapabilityId of Object.keys(provider.exports || {})) {
          if (providerId === consumerId) continue;
          await service.connectPackages({ consumerPackageId: consumerId, providerCapabilityId, providerPackageId: providerId, requestContext, slotId }).catch((error) => {
            if (error.code !== 'APP_INTEGRATION_NOT_COMPATIBLE') throw error;
          });
        }
      }
    }
  }

  const at = new Date().toISOString();
  for (const packageId of loadOidcState ? packageIds.filter((id) => manifests[id].oidc) : []) {
    store.setAppSignIn({ at, enabled: true, instanceId: store.getAppInstanceByPackageId(packageId).id });
  }

  const plain = packageIds.filter((id) => !keepsFolders(id));
  const [envApp, disabledApp] = [plain[0], plain.at(-1)];
  await service.savePackageEnvironment(envApp, {
    entries: [{ name: 'MOS_RECORDED_VARIABLE', secret: false, value: 'recorded' }, { name: 'MOS_RECORDED_SECRET', secret: true, value: 'recorded secret' }],
  }, publicUrlFor(envApp));
  await service.disablePackage(disabledApp);

  const updating = plain.filter((id) => id !== disabledApp).slice(0, UPDATE_STAGES.length);
  const nextAppsDir = path.join(out, 'next-apps');
  bumpedCopies(updating, nextAppsDir);
  const updater = new AppPackageService({ agent, appsDir: nextAppsDir, store });
  const stalled = [];
  for (const [index, packageId] of updating.entries()) {
    const { agentCall, stage } = UPDATE_STAGES[index];
    const comparison = await updater.preparePackageUpdate(packageId);
    agent.hangOn = agentCall;
    updater.stagePackageUpdate(packageId, { confirmationToken: comparison.confirmationToken }, publicUrlFor(packageId)).catch(() => {});
    const instance = store.getAppInstanceByPackageId(packageId);
    await until(() => store.latestAppUpdateOperation(instance.id)?.stage === stage, `${packageId} to reach ${stage}`);
    stalled.push({ instanceId: instance.id, packageId, stage });
  }
  agent.hangOn = null;
  fs.rmSync(nextAppsDir, { force: true, recursive: true });

  const registry = new StorageRegistry({ registryPath: path.join(stateRoot, 'storage.json') });
  registry.update((record) => {
    record.drives[DRIVE_ID] = { apps: packageIds.filter(keepsFolders), fileSystem: 'ntfs', label: 'Recorded drive', name: 'Recorded drive', sizeBytes: 1e12, transport: 'usb' };
    record.buckets[BUCKET_ID] = {
      accessKeyId: 'RECORDEDKEY', bucket: 'recorded', createdAt: at, endpoint: 'https://objects.recorded.test', folder: '', id: BUCKET_ID, label: 'Recorded bucket', region: 'auto', secretAccessKey: 'recorded secret key',
    };
  });
  const oidcSubject = loadOidcState ? loadOidcState(stateRoot).subject : null;

  const instances = store.getAppInstances().map((instance) => ({ id: instance.id, packageId: instance.packageId, packageVersion: instance.packageVersion, status: instance.status }));
  store.close();
  fs.writeFileSync(path.join(out, 'record.json'), `${JSON.stringify({
    commit,
    homepageTemplate: path.relative(stateRoot, homepageTemplate),
    instances,
    oidcSubject,
    stalledUpdates: stalled,
    stateRoot,
  }, null, 2)}\n`);
  process.stdout.write(`Recorded ${instances.length} apps at ${commit.slice(0, 12)}: ${stalled.map((item) => `${item.packageId} at ${item.stage}`).join(', ')}.\n`);
  process.exit(0);
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exit(1);
});
