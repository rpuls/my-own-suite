const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const YAML = require('yaml');

const {
  AppPackageService,
  digestFor,
  homepageProjectionApplied,
  renderDryRunProjections,
} = require('../src/apps/app-package-service.cjs');
const { addEntry, reconcileManagedUrls, revisionFor } = require('../../../system-agents/homepage/document.cjs');
const { APP_AGENT_CONTRACT_VERSION } = require('../../../shared/app-agent-contract.cjs');
const { readAppPackageManifest } = require('../src/apps/package-manifest.cjs');
const { digestAppPackage } = require('../src/apps/package-contracts.cjs');
const { buildSourceRecord, withRevision, withStatus } = require('../src/apps/external-source-registry.cjs');
const { SuiteManagerStore } = require('../src/state/suite-manager-store.cjs');

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const v2AppsDir = path.join(repoRoot, 'apps');
// The install form's own value for Stirling PDF's one setup field.
const STIRLING_SETUP = { config: { adminUsername: 'owner@example.test' } };

// These tests build update candidates out of the real apps/ packages, so a
// literal candidate version silently stops being an upgrade the moment a real
// package reaches it â€” which is exactly what a catalog-wide version bump did.
// Kept deliberately above any version a shipped package will plausibly reach.
const CANDIDATE_VERSION = '99.0.0';

// The same trap on the other side: these candidates are real packages, so a
// literal platform version stops satisfying their minimumMosVersion the moment
// the catalog is re-stamped for a release. Nothing here tests the version gate
// — app-package-contracts.test.cjs does — so the host is simply newer than any
// package will ask for.
const PLATFORM_VERSION = '99.0.0';


function snapshotResult(input) {
  return { snapshotPath: path.join(v2AppsDir, input.packageId) };
}

async function tempStateDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'mos-app-service-'));
}

function requestContext() {
  return {
    publicUrlFor(packageId) {
      return {
        appHost: `${packageId}.example.test`,
        baseHost: 'example.test',
        publicUrl: `https://${packageId}.example.test/`,
        scheme: 'https',
      };
    },
  };
}

// A downloaded external candidate shaped the way ExternalSourceClient returns
// one: a real package folder plus the namespaced identity and recorded source.
async function externalCandidate(root, overrides = {}, dirName = 'ext-abc') {
  const packageDir = path.join(root, 'app-candidates', dirName);
  await fsp.mkdir(packageDir, { recursive: true });
  const manifest = {
    manifestVersion: 1,
    category: 'test', health: { type: 'http', url: 'http://notes:8080/health' }, id: 'community-notes',
    minimumMosVersion: '0.1.0', name: 'Community Notes',
    resources: { services: { notes: { dockerfile: 'Dockerfile', internalPort: 8080, volumes: ['notes-data:/data'] } } },
    routes: [{ host: 'notes', port: 8080, service: 'notes' }], setup: { fields: [] }, summary: 'Notes.', version: '1.0.0',
    ...overrides,
  };
  await fsp.writeFile(path.join(packageDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await fsp.writeFile(path.join(packageDir, 'Dockerfile'), 'FROM scratch\n');
  if (manifest.icon) await fsp.writeFile(path.join(packageDir, manifest.icon), '<svg xmlns="http://www.w3.org/2000/svg" />\n');
  const source = { kind: 'external-git', path: '.mos', repository: 'https://github.com/community/notes', revision: 'b'.repeat(40), trust: 'unverified' };
  return {
    manifest: readAppPackageManifest(packageDir).manifest,
    namespacedPackageId: `x-abcdef01-${manifest.id}`,
    packageDigest: digestAppPackage(packageDir),
    packageDir,
    packageId: manifest.id,
    permissions: ['route:notes', 'volume:notes-data'],
    source,
    trust: 'unverified',
  };
}

function externalAgent(root, calls = []) {
  return {
    async snapshotExternalPackage(input) {
      calls.push(input);
      const snapshotPath = path.join(root, 'snapshots', input.instanceId, 'installed');
      await fsp.cp(input.candidatePath, snapshotPath, { recursive: true });
      return { snapshotPath };
    },
    async status() {
      return agentStatus();
    },
  };
}

test('a staged external install saves its selected drive before starting the runtime', async (t) => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  t.after(() => store.close());
  const candidate = await externalCandidate(root, {
    minimumMosVersion: '0.25.0',
    storage: { required: true, folders: [{ name: 'Media', service: 'notes', path: '/files', access: 'write' }] },
  });
  const drives = ['1A2B-3C4D', '5E6F-7A8B'].map((id) => ({
    id, connected: true, usable: true, holdsAppFoldersFormat: true,
  }));
  const runtimes = [];
  const agent = {
    ...externalAgent(root),
    async storageInventory() { return { drives }; },
    async apply(runtime) { runtimes.push(runtime); return { status: 'applied' }; },
  };
  const service = new AppPackageService({ agent, appsDir: v2AppsDir, platformVersion: PLATFORM_VERSION, store });
  const packageId = candidate.namespacedPackageId;
  await service.installExternalPackage({ candidate });
  await assert.rejects(() => service.startPackageRuntime(packageId, requestContext()), { code: 'APP_STORAGE_DRIVE_REQUIRED' });
  assert.equal(runtimes.length, 0);

  await service.installPackage(packageId, { drive: drives[0].id });
  await service.installPackage(packageId, { drive: drives[0].id });
  await assert.rejects(() => service.installPackage(packageId, { drive: drives[1].id }), { code: 'APP_STORAGE_ALREADY_PLACED' });
  const instance = store.getAppInstanceByPackageId(packageId);
  assert.deepEqual(store.getAppInstanceFolders(instance.id), [{ name: 'Media', driveId: drives[0].id, locationKind: 'drive' }]);

  await service.startPackageRuntime(packageId, requestContext());
  assert.equal(runtimes.length, 1);
  assert.equal(runtimes[0].compose.services[0].folders[0].drive, drives[0].id);
});

// Every fixture agent answers with the contract this MOS ships: both ends move
// in one managed update, so an agent on another version is not a scenario a test
// can set up, only a broken update.
function agentStatus(extra = {}) {
  return { contractVersion: APP_AGENT_CONTRACT_VERSION, ...extra };
}

// An app agent that can run the whole update transaction for an external app.
function externalUpdateAgent(root, calls = [], promotedSnapshotPath = null) {
  return {
    ...externalAgent(root),
    async activatePackageUpdate(input) { calls.push(['activate', input]); return { status: 'candidate-healthy' }; },
    async buildPackageUpdate(input) { calls.push(['build', input]); return { status: 'built' }; },
    async promotePackageUpdate(input) { calls.push(['promote', input]); return { snapshotPath: promotedSnapshotPath, status: 'snapshot-promoted' }; },
    async remove(input) { calls.push(['remove', input]); return { status: 'removed' }; },
    async rollbackPackageUpdate(input) { calls.push(['rollback', input]); return { status: 'installed-restored' }; },
    async stagePackageUpdate(input) { calls.push(['stage', input]); return { snapshotPath: '/state/candidate', status: 'staged' }; },
    async status() { return agentStatus(); },
  };
}

// An installed external app and the newer package its source now offers, with
// the update ready to apply.
async function updatableExternalApp(root, store, calls) {
  const installedPackage = await externalCandidate(root);
  const next = await externalCandidate(root, { version: '1.1.0' }, 'ext-next');
  // The update is published from a later commit than the one running, so a
  // promotion told the candidate's revision cannot pass as telling the truth.
  next.source = { ...next.source, revision: 'c'.repeat(40) };
  const service = new AppPackageService({
    agent: externalUpdateAgent(root, calls, next.packageDir),
    appsDir: v2AppsDir,
    externalClient: externalClientStub(next),
    store,
  });
  await service.installExternalPackage({ candidate: installedPackage });
  registerSource(store);
  return { comparison: await service.preparePackageUpdate('x-abcdef01-community-notes'), service };
}

// The external client as the package service uses it for updates: re-resolve the
// source's commit, then hand back the candidate that commit publishes.
function externalClientStub(candidate) {
  return {
    platformVersion: PLATFORM_VERSION,
    async downloadCandidate() { return { ...candidate, cleanup() {} }; },
    async resolveRevision(source) { return withRevision(source, candidate.source.revision); },
  };
}

function registerSource(store, repository = 'https://github.com/community/notes', revision = 'b'.repeat(40)) {
  return store.insertAppSource(withRevision(buildSourceRecord({ repository }), revision));
}

test('an external package installs through the shared snapshot pipeline under its namespaced, unverified identity', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const calls = [];
  const candidate = await externalCandidate(root);
  const service = new AppPackageService({ agent: externalAgent(root, calls), appsDir: v2AppsDir, store });

  const instance = await service.installExternalPackage({ candidate });

  const installed = store.getAppInstanceByPackageId('x-abcdef01-community-notes');
  assert.equal(instance.packageId, 'x-abcdef01-community-notes');
  assert.equal(installed.status, 'installed');
  assert.equal(installed.packageDigest, candidate.packageDigest);
  assert.equal(installed.sourceKind, 'external-git');
  assert.equal(installed.sourceRepository, 'https://github.com/community/notes');
  assert.equal(installed.sourceRevision, 'b'.repeat(40));
  assert.equal(installed.sourceTrust, 'unverified');
  // MOS has not reviewed it, and the package cannot talk itself into a review.
  // The row records the state of the review bound to this package; that no MOS
  // review of it is coming at all is derived from the source when it is shown.
  assert.equal(installed.privacyStatus, 'review-required');

  // The agent is asked to snapshot from the confined candidate path, never a repo folder.
  assert.deepEqual(calls.map((call) => [call.candidatePath, call.packageId]), [[candidate.packageDir, 'x-abcdef01-community-notes']]);

  // Runtime identity is namespaced, so it cannot collide with an official package.
  const compose = service.renderedProjections(installed).find((projection) => projection.kind === 'compose');
  assert.deepEqual(compose.content.services.map((item) => item.build.context), ['apps/x-abcdef01-community-notes']);

  const listed = service.listPackages().find((item) => item.id === 'x-abcdef01-community-notes');
  assert.equal(listed.external, true);
  assert.equal(listed.mosReviewed, false);
  assert.equal(listed.trust, 'unverified');
  assert.equal(listed.name, 'Community Notes');
  // Presented as out of scope, never as pending: MOS assesses the packages it
  // publishes, so 'review-required' here would promise a review that is not
  // coming and the Apps UI would render it as a queue.
  assert.equal(listed.privacy.status, 'not-assessed');
  store.close();
});

// Every URL an installed app's card hands back is addressed by the id the app is
// installed as. For an external app that is the namespaced id, not the id its
// manifest claims: nothing is installed under the claimed id, so an icon
// addressed by it resolves to no app at all.
test('an installed external app serves its icon under the id it is installed as', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const candidate = await externalCandidate(root, { icon: 'icon.svg' });
  const service = new AppPackageService({ agent: externalAgent(root), appsDir: v2AppsDir, store });

  await service.installExternalPackage({ candidate });

  const listed = service.listPackages().find((item) => item.id === 'x-abcdef01-community-notes');
  assert.equal(listed.iconUrl, '/suite-manager/api/apps/packages/x-abcdef01-community-notes/icon');
  // And that id is what the icon route resolves against, so the URL is reachable.
  assert.equal(path.basename(service.iconPath('x-abcdef01-community-notes')), 'icon.svg');
  store.close();
});

// An added source's apps have to reach the Apps list before anything is installed,
// and they have to do it early enough to take part in "works with" — a package that
// declares it consumes a capability an installed app exports is matched while it is
// still only an offer.
test('apps an added source offers join the package list and take part in compatibility matching', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const offered = {
    capabilities: {
      exports: [],
      integrations: [{ accepts: [{ interfaceVersion: 1, protocol: 'onlyoffice-docs-api', type: 'document-editor' }], id: 'documentEditor', title: 'Document editing' }],
      usefulness: { emptyState: '', requiresOneOf: [] },
    },
    external: true,
    id: 'x-abcdef01-scan-bridge',
    installStatus: 'external-available',
    instance: null,
    mosReviewed: false,
    name: 'Scan Bridge',
    packageErrors: [],
    privacy: { dimensions: null, posture: null, reviewedAt: null, status: 'review-required' },
    source: { id: 'src-1', publisher: 'community', repository: 'https://github.com/community/apps' },
    trust: 'unverified',
  };
  const service = new AppPackageService({
    agent: externalAgent(root),
    appsDir: v2AppsDir,
    externalCatalog: () => [offered],
    store,
  });

  const listed = service.listPackages();
  const card = listed.find((item) => item.id === 'x-abcdef01-scan-bridge');
  assert.equal(card.external, true);
  assert.equal(card.installStatus, 'external-available');
  assert.equal(card.privacy.status, 'review-required');
  // ONLYOFFICE is in the official package set this test's appsDir carries and
  // exports the capability this offered package consumes, so the match is found
  // across the official/external boundary rather than only among official apps.
  const connection = card.compatibility.connections.find((item) => item.provider.id === 'onlyoffice');
  assert.ok(connection, 'an offered external package should match an official provider');
  assert.equal(connection.slotId, 'documentEditor');
  assert.equal(connection.ready, false); // nothing is installed, so nothing can be wired yet
  store.close();
});

test('an app installed from an added source is offered the newer version its source already published', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const candidate = await externalCandidate(root);
  let published = '1.0.0';
  const card = () => ({
    appVersion: null,
    capabilities: { exports: [], integrations: [], usefulness: { emptyState: '', requiresOneOf: [] } },
    external: true,
    id: 'x-abcdef01-community-notes',
    installStatus: 'external-available',
    minimumMosVersion: '0.1.0',
    name: 'Community Notes',
    packageDigest: `sha256:${'1'.repeat(64)}`,
    source: { checkedAt: '2026-09-27T09:00:00.000Z', id: 'src-1', publisher: null, repository: 'https://github.com/community/notes', revision: 'c'.repeat(40) },
    version: published,
  });
  const service = new AppPackageService({
    agent: externalAgent(root),
    appsDir: v2AppsDir,
    externalCatalog: () => [card()],
    store,
  });
  await service.installExternalPackage({ candidate });

  const current = service.listPackages().find((item) => item.id === 'x-abcdef01-community-notes');
  assert.equal(current.catalogUpdate.status, 'external-source');
  assert.equal(current.catalogUpdate.available, null);
  assert.equal(current.catalogUpdate.sourceCheckedAt, '2026-09-27T09:00:00.000Z');

  published = '1.1.0';
  const offered = service.listPackages().find((item) => item.id === 'x-abcdef01-community-notes');
  assert.equal(offered.catalogUpdate.status, 'update-available');
  assert.equal(offered.catalogUpdate.available.packageVersion, '1.1.0');
  assert.equal(offered.catalogUpdate.installed.packageVersion, '1.0.0');
  assert.equal(offered.catalogUpdate.available.sourceChannel, 'added-source');
  assert.equal(offered.catalogUpdate.available.sourceRevision, 'c'.repeat(40));
  assert.equal(offered.catalogUpdate.available.privacy.status, 'not-assessed');
  assert.equal(service.listPackages().filter((item) => item.id === 'x-abcdef01-community-notes').length, 1);
  store.close();
});

test('a published package MOS refuses is never offered as an update to the app installed from it', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const candidate = await externalCandidate(root);
  const service = new AppPackageService({
    agent: externalAgent(root),
    appsDir: v2AppsDir,
    externalCatalog: () => [{
      capabilities: { exports: [], integrations: [], usefulness: { emptyState: '', requiresOneOf: [] } },
      external: true,
      id: 'x-abcdef01-community-notes',
      installStatus: 'external-unavailable',
      name: 'Community Notes',
      packageErrors: ['manifest.routes[0].host is required.'],
      source: { checkedAt: '2026-09-27T09:00:00.000Z', id: 'src-1', publisher: null, repository: 'https://github.com/community/notes', revision: 'c'.repeat(40) },
      version: '2.0.0',
    }],
    store,
  });
  await service.installExternalPackage({ candidate });

  const listed = service.listPackages().find((item) => item.id === 'x-abcdef01-community-notes');
  assert.equal(listed.catalogUpdate.status, 'external-source');
  assert.equal(listed.catalogUpdate.available, null);
  store.close();
});

test('an app whose newer package would provide a capability is reported as an update to do first', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const candidate = await externalCandidate(root);
  const service = new AppPackageService({
    agent: externalAgent(root),
    appsDir: v2AppsDir,
    externalCatalog: () => [{
      capabilities: { exports: [{ id: 'documentArchive', type: 'document-archive' }], integrations: [], usefulness: { emptyState: '', requiresOneOf: [] } },
      external: true,
      id: 'x-abcdef01-community-notes',
      installStatus: 'external-available',
      name: 'Community Notes',
      source: { checkedAt: null, id: 'src-1', publisher: null, repository: 'https://github.com/community/notes', revision: 'c'.repeat(40) },
      version: '1.1.0',
    }],
    store,
  });
  // Installed at 1.0.0, whose manifest exports nothing.
  await service.installExternalPackage({ candidate });

  const peers = service.capabilityPeersFor('some-other-app');
  assert.equal(peers.providedTypes.includes('document-archive'), false);
  // Paperless publishes the same capability in this box's checkout, uninstalled.
  assert.deepEqual(peers.providersByType['document-archive'].map((item) => [item.action, item.id]), [
    ['install', 'paperless-ngx'],
    ['update', 'x-abcdef01-community-notes'],
  ]);
  assert.equal(peers.providersByType['document-archive'].find((item) => item.id === 'x-abcdef01-community-notes').version, '1.1.0');
  assert.deepEqual(peers.providersByType['document-editor'].map((item) => [item.action, item.id]), [['install', 'onlyoffice']]);
  store.close();
});

test('a capability an installed app already exports is reported as provided, never as something to install', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const candidate = await externalCandidate(root, {
    exports: { documentArchive: { interfaceVersion: 1, internalBaseUrl: 'http://notes:8080', protocol: 'notes-rest', title: 'Notes archive', type: 'document-archive' } },
  });
  const service = new AppPackageService({ agent: externalAgent(root), appsDir: v2AppsDir, store });
  await service.installExternalPackage({ candidate });

  const peers = service.capabilityPeersFor('some-other-app');
  assert.equal(peers.providedTypes.includes('document-archive'), true);
  assert.equal(peers.providersByType['document-archive'], undefined);
  store.close();
});

// An installed external app already has its own row, built from its snapshot. The
// offered card for the same package must not add a second one.
test('an installed external app is not listed twice when its source still offers it', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const candidate = await externalCandidate(root);
  const service = new AppPackageService({
    agent: externalAgent(root),
    appsDir: v2AppsDir,
    externalCatalog: () => [{
      capabilities: { exports: [], integrations: [], usefulness: { emptyState: '', requiresOneOf: [] } },
      external: true,
      id: 'x-abcdef01-community-notes',
      installStatus: 'external-available',
      instance: null,
      name: 'Community Notes',
      privacy: { dimensions: null, posture: null, reviewedAt: null, status: 'review-required' },
      source: { id: 'src-1', publisher: null, repository: 'https://github.com/community/notes' },
    }],
    store,
  });
  await service.installExternalPackage({ candidate });

  const rows = service.listPackages().filter((item) => item.id === 'x-abcdef01-community-notes');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].installStatus, 'installed');
  assert.ok(rows[0].instance, 'the installed row wins over the offered card');
  store.close();
});

test('an external package cannot present its own privacy review as a MOS review', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const candidate = await externalCandidate(root);
  await fsp.writeFile(path.join(candidate.packageDir, 'privacy-review.json'), `${JSON.stringify({
    appId: 'community-notes', posture: 'excellent', reviewedAt: '2026-07-01T00:00:00.000Z',
    provenance: { method: 'self' }, schemaVersion: 1, scope: { packageVersion: '1.0.0' },
  }, null, 2)}\n`);
  const republished = { ...candidate, manifest: readAppPackageManifest(candidate.packageDir).manifest, packageDigest: digestAppPackage(candidate.packageDir) };
  const service = new AppPackageService({ agent: externalAgent(root), appsDir: v2AppsDir, store });

  await service.installExternalPackage({ candidate: republished });

  const listed = service.listPackages().find((item) => item.id === 'x-abcdef01-community-notes');
  assert.equal(listed.privacy.status, 'not-assessed');
  assert.equal(listed.privacy.posture, null);
  assert.equal(listed.mosReviewed, false);
  store.close();
});

test('an external package asking for an official app web address is served under the reserved prefix instead', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const service = new AppPackageService({
    agent: {
      ...externalAgent(root),
      async snapshotPackage(input) { return snapshotResult(input); },
      async status() { return agentStatus(); },
    },
    appsDir: v2AppsDir,
    store,
  });
  await service.installPackage('stirling-pdf', STIRLING_SETUP);
  const installedHost = service.renderedProjections(store.getAppInstanceByPackageId('stirling-pdf'))
    .find((projection) => projection.kind === 'caddy').content.routes[0].host;
  const candidate = await externalCandidate(root, { routes: [{ host: installedHost, port: 8080, service: 'notes' }] });

  // The package asks for the exact address an official app answers on. It does
  // not need to be refused, because it cannot be given it: external route hosts
  // are placed under `ext-`, which no official app may use.
  await service.installExternalPackage({ candidate });

  const hostFor = (packageId) => service.renderedProjections(store.getAppInstanceByPackageId(packageId))
    .find((projection) => projection.kind === 'caddy').content.routes[0].host;
  assert.equal(hostFor('x-abcdef01-community-notes'), `ext-${installedHost}`);
  assert.equal(hostFor('stirling-pdf'), installedHost);
  store.close();
});

test('two external packages cannot serve the same web address', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const service = new AppPackageService({
    agent: {
      ...externalAgent(root),
      async snapshotPackage(input) { return snapshotResult(input); },
      async status() { return agentStatus(); },
    },
    appsDir: v2AppsDir,
    store,
  });
  await service.installExternalPackage({ candidate: await externalCandidate(root) });

  // The reserved prefix keeps external packages away from official addresses; it
  // does not hand out the same one twice. Route hosts stay global.
  const rival = await externalCandidate(root, { id: 'rival-notes' }, 'ext-rival');
  await assert.rejects(() => service.installExternalPackage({ candidate: rival }), { code: 'APP_ROUTE_HOST_TAKEN' });
  assert.equal(store.getAppInstanceByPackageId('x-abcdef01-rival-notes'), null);
  store.close();
});

// An agent on another contract version is a managed update that applied half of
// itself, so nothing is snapshotted, installed, or recorded under it.
test('an install is refused when the app agent is not the one this MOS shipped with', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const candidate = await externalCandidate(root);
  const service = new AppPackageService({
    agent: {
      async snapshotExternalPackage() { throw new Error('should not be called'); },
      async status() { return agentStatus({ contractVersion: APP_AGENT_CONTRACT_VERSION - 1 }); },
    },
    appsDir: v2AppsDir,
    store,
  });

  await assert.rejects(() => service.installExternalPackage({ candidate }), { code: 'APP_AGENT_CONTRACT_MISMATCH' });
  assert.equal(store.getAppInstanceByPackageId('x-abcdef01-community-notes'), null);
  store.close();
});

// A package's base images are pinned by digest, so one that names an
// architecture this host is not cannot pull them: the install would get as far
// as `docker build` and die there, having already snapshotted and taken an
// instance row. Nothing is left behind because nothing was started.
test('an app that does not run on this host is refused before anything is installed', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const candidate = await externalCandidate(root, { architectures: ['amd64'] });
  const service = new AppPackageService({
    agent: {
      ...externalAgent(root),
      async snapshotExternalPackage() { throw new Error('should not be called'); },
      async status() { return agentStatus({ hostArchitecture: 'arm64' }); },
    },
    appsDir: v2AppsDir,
    store,
  });

  await assert.rejects(() => service.installExternalPackage({ candidate }), (error) => error.code === 'APP_HOST_REQUIREMENT_UNMET'
    && error.statusCode === 409
    && /amd64.*arm64/u.test(error.message));
  assert.equal(store.getAppInstanceByPackageId('x-abcdef01-community-notes'), null);
  store.close();
});

// This check exists to explain a build failure that was already coming, so it
// must never invent one. An agent too old to name its host, one that does not
// recognise the host it is on, and one that cannot be asked at all are the same
// answer: no constraint is enforced and the install behaves as it always did.
test('an app is installed as before when nothing can say what this host is', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const agent = externalAgent(root);
  const service = new AppPackageService({ agent, appsDir: v2AppsDir, store });

  await service.installExternalPackage({ candidate: await externalCandidate(root, { architectures: ['amd64'] }) });
  assert.ok(store.getAppInstanceByPackageId('x-abcdef01-community-notes'));

  const unrecognised = new AppPackageService({
    agent: { ...agent, async status() { return agentStatus({ hostArchitecture: 'sparc' }); } },
    appsDir: v2AppsDir,
    store: new SuiteManagerStore(path.join(root, 'state-2')),
  });
  await unrecognised.installExternalPackage({ candidate: await externalCandidate(root, { architectures: ['amd64'] }, 'ext-two') });
  assert.ok(unrecognised.store.getAppInstanceByPackageId('x-abcdef01-community-notes'));
  unrecognised.store.close();
  store.close();
});

// The one package in the repo that actually declares this. Its base images are
// pinned to amd64 manifests, so an arm64 host could never have built it; before
// the declaration the only thing that said so was a sentence in its README.
test('the amd64-only package in the catalog is refused on an arm64 host', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const service = new AppPackageService({
    agent: {
      async snapshotPackage() { throw new Error('should not be called'); },
      async status() { return agentStatus({ hostArchitecture: 'arm64' }); },
    },
    appsDir: v2AppsDir,
    store,
  });

  await assert.rejects(() => service.installPackage('immich'), { code: 'APP_HOST_REQUIREMENT_UNMET' });
  assert.equal(store.getAppInstanceByPackageId('immich'), null);
  store.close();
});

test('an app that needs HTTPS is refused on a suite served over http and installs on one served over https', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const suiteAddress = { scheme: 'http', readOrNull() { return { scheme: this.scheme }; } };
  const service = new AppPackageService({ agent: externalAgent(root), appsDir: v2AppsDir, store, suiteAddress });
  const candidate = await externalCandidate(root, { requirements: { https: true } });

  await assert.rejects(() => service.installExternalPackage({ candidate }), (error) => error.code === 'APP_HOST_REQUIREMENT_UNMET'
    && /HTTPS/u.test(error.message));
  assert.equal(store.getAppInstanceByPackageId('x-abcdef01-community-notes'), null);

  suiteAddress.scheme = 'https';
  await service.installExternalPackage({ candidate });
  assert.ok(store.getAppInstanceByPackageId('x-abcdef01-community-notes'));
  store.close();
});

test('the Apps list says why an app cannot be installed on this server, and says nothing when the server is unknown', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const service = new AppPackageService({ appsDir: v2AppsDir, store });
  const unmetFor = (host, id) => service.listPackages(host).find((app) => app.id === id).unmetRequirements.map((unmet) => unmet.id);

  assert.deepEqual(unmetFor({ architecture: 'arm64', https: false }, 'vaultwarden'), ['https']);
  assert.deepEqual(unmetFor({ architecture: 'arm64', https: false }, 'immich'), ['architecture']);
  assert.deepEqual(unmetFor({ architecture: 'amd64', https: true }, 'vaultwarden'), []);
  assert.deepEqual(unmetFor({}, 'vaultwarden'), []);
  store.close();
});

test('an app whose address a Homepage link serves is refused before anything is installed, and the Apps list names the link', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const homeLinks = new Map([['immich', 'NAS photos']]);
  const service = new AppPackageService({
    agent: {
      async snapshotPackage() { throw new Error('should not be called'); },
      async status() { return agentStatus(); },
    },
    appsDir: v2AppsDir,
    homeLinks: async () => homeLinks,
    store,
  });
  const unmetFor = (id) => service.listPackages({ baseHost: 'mos.example.com', homeLinks }).find((app) => app.id === id).unmetRequirements;

  assert.deepEqual(unmetFor('immich'), [{ id: 'address', reason: 'immich.mos.example.com is used by your Homepage link NAS photos. Rename or remove that link first.' }]);
  assert.deepEqual(unmetFor('vaultwarden'), []);
  await assert.rejects(() => service.installPackage('immich'), (error) => error.code === 'APP_ROUTE_HOST_TAKEN' && /NAS photos/u.test(error.message));
  assert.equal(store.getAppInstanceByPackageId('immich'), null);
  store.close();
});

test('an installed app names itself on its web address, for keeping Homepage links off it', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const service = new AppPackageService({
    agent: { async snapshotPackage(input) { return snapshotResult(input); }, async status() { return agentStatus(); } },
    appsDir: v2AppsDir,
    store,
  });
  await service.installPackage('stirling-pdf', STIRLING_SETUP);

  assert.deepEqual([...service.appRouteHosts()], [['stirling-pdf', 'Stirling PDF']]);
  store.close();
});

test('an external app updates from its own source through the same update transaction, and its access increase needs consent', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const installedPackage = await externalCandidate(root);
  // The published update wants a second web address it does not have today.
  const next = await externalCandidate(root, {
    routes: [{ host: 'notes', port: 8080, service: 'notes' }, { host: 'notes-admin', port: 8081, service: 'notes' }],
    version: '1.1.0',
  }, 'ext-next');
  const calls = [];
  const service = new AppPackageService({
    // Promotion leaves the candidate's contents as the installed snapshot.
    agent: externalUpdateAgent(root, calls, next.packageDir),
    appsDir: v2AppsDir,
    externalClient: externalClientStub(next),
    store,
  });
  await service.installExternalPackage({ candidate: installedPackage });
  registerSource(store);

  const comparison = await service.preparePackageUpdate('x-abcdef01-community-notes');

  assert.equal(comparison.updateStatus, 'update-available');
  assert.deepEqual(comparison.permissions.installed, ['route:ext-notes', 'volume:notes-data']);
  assert.deepEqual(comparison.permissions.added, ['route:ext-notes-admin']);
  // MOS did not review this widening, so it cannot be applied as routine.
  assert.equal(comparison.compatibility, 'owner-action-required');
  assert.equal(comparison.changes.find((change) => change.area === 'permissions').classification, 'operator-action-required');
  // Previewing an external update stays side-effect-free.
  assert.equal(store.getAppInstanceByPackageId('x-abcdef01-community-notes').packageVersion, '1.0.0');

  const result = await service.stagePackageUpdate(
    'x-abcdef01-community-notes',
    { confirmationToken: comparison.confirmationToken },
    requestContext().publicUrlFor('notes'),
    (stage) => calls.push(['stage-reached', stage]),
  );

  assert.equal(result.operation.status, 'succeeded');
  // The owner's progress names each stage before the agent starts on it.
  assert.deepEqual(
    calls.filter(([kind]) => ['stage-reached', 'stage', 'activate', 'promote'].includes(kind)).map(([kind, input]) => (kind === 'stage-reached' ? input : kind)),
    ['build', 'stage', 'switch', 'activate', 'finish', 'promote'],
  );
  const updated = store.getAppInstanceByPackageId('x-abcdef01-community-notes');
  assert.equal(updated.packageVersion, '1.1.0');
  assert.equal(updated.packageDigest, next.packageDigest);
  // Updating never launders trust: the app stays external and unreviewed.
  assert.equal(updated.sourceTrust, 'unverified');
  assert.equal(updated.sourceRevision, 'b'.repeat(40));
  assert.equal(updated.privacyStatus, 'review-required');
  assert.equal(service.listPackages().find((item) => item.id === 'x-abcdef01-community-notes').mosReviewed, false);
  // Every agent stage addresses the app by its namespaced identity, never by the
  // bare id the package's manifest declares.
  const addressed = calls.filter(([kind]) => ['stage', 'build', 'promote'].includes(kind)).map(([, input]) => input.packageId);
  assert.deepEqual([...new Set(addressed)], ['x-abcdef01-community-notes']);
  assert.equal(addressed.length, 3);
  store.close();
});

test('an external app whose source is gone or compromised keeps running and refuses to update', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const installedPackage = await externalCandidate(root);
  const next = await externalCandidate(root, { version: '1.1.0' }, 'ext-next');
  const service = new AppPackageService({
    agent: externalUpdateAgent(root),
    appsDir: v2AppsDir,
    externalClient: externalClientStub(next),
    store,
  });
  await service.installExternalPackage({ candidate: installedPackage });

  // No source record at all: the app was installed, then the source was removed.
  await assert.rejects(() => service.preparePackageUpdate('x-abcdef01-community-notes'), { code: 'APP_SOURCE_UNAVAILABLE' });

  const record = registerSource(store);
  store.updateAppSourceStatus({ at: new Date().toISOString(), id: record.id, ...withStatus(record, 'compromised', 'Reported compromised.') });
  await assert.rejects(() => service.preparePackageUpdate('x-abcdef01-community-notes'), { code: 'APP_SOURCE_NOT_INSTALLABLE' });

  // Neither refusal touches the installed app.
  const instance = store.getAppInstanceByPackageId('x-abcdef01-community-notes');
  assert.equal(instance.status, 'installed');
  assert.equal(instance.packageVersion, '1.0.0');
  store.close();
});

test('an external repository that starts publishing a different package cannot update the installed app', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const installedPackage = await externalCandidate(root);
  // Same repository, same source record, but the package it publishes is now a
  // different app entirely.
  const impostor = await externalCandidate(root, { id: 'community-tasks', name: 'Community Tasks', version: '2.0.0' }, 'ext-next');
  const service = new AppPackageService({
    agent: externalUpdateAgent(root),
    appsDir: v2AppsDir,
    externalClient: externalClientStub({ ...impostor, namespacedPackageId: 'x-abcdef01-community-tasks' }),
    store,
  });
  await service.installExternalPackage({ candidate: installedPackage });
  registerSource(store);

  await assert.rejects(() => service.preparePackageUpdate('x-abcdef01-community-notes'), { code: 'APP_SOURCE_PACKAGE_CHANGED' });

  const instance = store.getAppInstanceByPackageId('x-abcdef01-community-notes');
  assert.equal(instance.packageVersion, '1.0.0');
  assert.equal(instance.status, 'installed');
  assert.equal(store.getAppInstanceByPackageId('x-abcdef01-community-tasks'), null);
  store.close();
});

test('an external update cannot take a web address another installed app already serves', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const installedPackage = await externalCandidate(root);
  const service = new AppPackageService({
    agent: { ...externalUpdateAgent(root), async snapshotPackage(input) { return snapshotResult(input); } },
    appsDir: v2AppsDir,
    store,
  });
  await service.installExternalPackage({ candidate: installedPackage });
  // Another external app, because an external package can only ever contend for
  // an address with something else under the `ext-` prefix.
  await service.installExternalPackage({
    candidate: await externalCandidate(root, { id: 'rival-notes', routes: [{ host: 'rival', port: 8080, service: 'notes' }] }, 'ext-rival'),
  });
  registerSource(store);
  const takenHost = 'rival';
  const next = await externalCandidate(root, { routes: [{ host: takenHost, port: 8080, service: 'notes' }], version: '1.1.0' }, 'ext-next');
  service.externalClient = externalClientStub(next);

  const comparison = await service.preparePackageUpdate('x-abcdef01-community-notes');
  await assert.rejects(
    () => service.stagePackageUpdate('x-abcdef01-community-notes', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('notes')),
    { code: 'APP_ROUTE_HOST_TAKEN' },
  );
  assert.equal(store.getAppInstanceByPackageId('x-abcdef01-community-notes').packageVersion, '1.0.0');
  store.close();
});

// An app running a newer package than its source now offers, which is what a
// force-push, a reverted tag, or a repository takeover looks like from here.
async function rolledBackSource(root, store, calls = []) {
  const installedPackage = await externalCandidate(root, { version: '2.0.0' }, 'ext-installed');
  const older = await externalCandidate(root, { version: '1.0.0' }, 'ext-older');
  const service = new AppPackageService({
    agent: externalUpdateAgent(root, calls, older.packageDir),
    appsDir: v2AppsDir,
    externalClient: externalClientStub(older),
    store,
  });
  await service.installExternalPackage({ candidate: installedPackage });
  registerSource(store);
  return { comparison: await service.preparePackageUpdate('x-abcdef01-community-notes'), older, service };
}

test('a source that offers an older package than the one running cannot update it', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const calls = [];
  const { comparison, service } = await rolledBackSource(root, store, calls);

  assert.equal(comparison.updateStatus, 'installed-newer');
  await assert.rejects(
    () => service.stagePackageUpdate('x-abcdef01-community-notes', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('notes')),
    (error) => error.code === 'APP_UPDATE_DOWNGRADE_BLOCKED' && error.statusCode === 409,
  );
  // The installed version keeps running, and the downgrade never reached the
  // agent: nothing was staged, built, or promoted.
  assert.equal(store.getAppInstanceByPackageId('x-abcdef01-community-notes').packageVersion, '2.0.0');
  assert.deepEqual(calls.filter(([kind]) => ['stage', 'build', 'promote'].includes(kind)), []);
  store.close();
});

test('an update tells an agent that can reclaim which images the outgoing package was built into', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const calls = [];
  const { comparison, service } = await updatableExternalApp(root, store, calls);
  const outgoing = store.getAppInstanceByPackageId('x-abcdef01-community-notes');

  const result = await service.stagePackageUpdate(
    'x-abcdef01-community-notes',
    { confirmationToken: comparison.confirmationToken },
    requestContext().publicUrlFor('notes'),
  );

  assert.equal(result.operation.status, 'succeeded');
  const [, promote] = calls.find(([kind]) => kind === 'promote');
  // The revision of the package being replaced, not the one replacing it: it is
  // what names the images that are now unreachable.
  assert.equal(promote.installedSourceRevision, outgoing.sourceRevision);
  assert.equal(promote.expectedInstalledDigest, outgoing.packageDigest);
  assert.equal(store.getAppInstanceByPackageId('x-abcdef01-community-notes').sourceRevision, 'c'.repeat(40));
  store.close();
});

test('an uninstall tells an agent that can reclaim what the app leaves behind before the row naming it is gone', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const calls = [];
  const { service } = await updatableExternalApp(root, store, calls);
  const installed = store.getAppInstanceByPackageId('x-abcdef01-community-notes');

  const result = await service.uninstallPackage('x-abcdef01-community-notes');

  assert.equal(result.instance, null);
  const [, remove] = calls.find(([kind]) => kind === 'remove');
  // Both halves of the only reference to this app's disk footprint: the instance
  // directory, and the revision naming the images built from it.
  assert.equal(remove.instanceId, installed.id);
  assert.equal(remove.installedSourceRevision, installed.sourceRevision);
  assert.equal(store.getAppInstanceByPackageId('x-abcdef01-community-notes'), null);
  store.close();
});

test('an owner can still recover deliberately by confirming an explicit downgrade', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const { comparison, older, service } = await rolledBackSource(root, store);

  const result = await service.stagePackageUpdate(
    'x-abcdef01-community-notes',
    { allowDowngrade: true, confirmationToken: comparison.confirmationToken },
    requestContext().publicUrlFor('notes'),
  );

  assert.equal(result.operation.status, 'succeeded');
  const updated = store.getAppInstanceByPackageId('x-abcdef01-community-notes');
  assert.equal(updated.packageVersion, '1.0.0');
  assert.equal(updated.packageDigest, older.packageDigest);
  store.close();
});

test('consenting to a downgrade does not consent to whatever the source offers next', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const { comparison, service } = await rolledBackSource(root, store);
  // The owner reviewed one downgrade; the source then swaps in a different
  // older package. The token is bound to the exact pair that was reviewed, so
  // consent cannot carry over to a package nobody looked at.
  const swapped = await externalCandidate(root, { summary: 'Different notes.', version: '1.0.0' }, 'ext-swapped');
  service.externalClient = externalClientStub(swapped);

  await assert.rejects(
    () => service.stagePackageUpdate(
      'x-abcdef01-community-notes',
      { allowDowngrade: true, confirmationToken: comparison.confirmationToken },
      requestContext().publicUrlFor('notes'),
    ),
    { code: 'APP_UPDATE_IDENTITY_CHANGED' },
  );
  assert.equal(store.getAppInstanceByPackageId('x-abcdef01-community-notes').packageVersion, '2.0.0');
  store.close();
});

test('an app whose source offers exactly what it already runs has nothing to update', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const installedPackage = await externalCandidate(root);
  const calls = [];
  const service = new AppPackageService({
    agent: externalUpdateAgent(root, calls, installedPackage.packageDir),
    appsDir: v2AppsDir,
    externalClient: externalClientStub(installedPackage),
    store,
  });
  await service.installExternalPackage({ candidate: installedPackage });
  registerSource(store);

  const comparison = await service.preparePackageUpdate('x-abcdef01-community-notes');
  assert.equal(comparison.updateStatus, 'current');
  // Re-running the whole transaction to arrive back where it started is a
  // needless swap of a healthy runtime, so it is refused rather than performed.
  await assert.rejects(
    () => service.stagePackageUpdate('x-abcdef01-community-notes', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('notes')),
    (error) => error.code === 'APP_UPDATE_NOT_AVAILABLE' && error.statusCode === 409,
  );
  assert.deepEqual(calls.filter(([kind]) => ['stage', 'build', 'promote'].includes(kind)), []);
  store.close();
});

test('an app cannot run two update transactions at once', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const installedPackage = await externalCandidate(root);
  const next = await externalCandidate(root, { version: '1.1.0' }, 'ext-next');
  const calls = [];
  let releaseStage;
  const staging = new Promise((resolve) => { releaseStage = resolve; });
  const agent = externalUpdateAgent(root, calls, next.packageDir);
  const service = new AppPackageService({
    agent: {
      ...agent,
      // Hold the first update inside the agent, where a real one spends its time.
      async stagePackageUpdate(input) { calls.push(['stage', input]); await staging; return { snapshotPath: '/state/candidate', status: 'staged' }; },
    },
    appsDir: v2AppsDir,
    externalClient: externalClientStub(next),
    store,
  });
  await service.installExternalPackage({ candidate: installedPackage });
  registerSource(store);
  const comparison = await service.preparePackageUpdate('x-abcdef01-community-notes');

  const first = service.stagePackageUpdate('x-abcdef01-community-notes', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('notes'));
  // The owner double-clicks Update. The second attempt must not download and
  // build the same candidate again alongside the first.
  await assert.rejects(
    () => service.stagePackageUpdate('x-abcdef01-community-notes', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('notes')),
    (error) => error.code === 'APP_OPERATION_IN_PROGRESS' && error.statusCode === 409,
  );

  releaseStage();
  assert.equal((await first).operation.status, 'succeeded');
  assert.equal(calls.filter(([kind]) => kind === 'stage').length, 1);
  assert.equal(store.getAppInstanceByPackageId('x-abcdef01-community-notes').packageVersion, '1.1.0');
  // The app is updatable again once the first transaction has finished.
  await assert.rejects(
    () => service.stagePackageUpdate('x-abcdef01-community-notes', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('notes')),
    (error) => error.code !== 'APP_OPERATION_IN_PROGRESS',
  );
  store.close();
});

test('a second start while the first is still building is refused, not run alongside it', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const installedPackage = await externalCandidate(root);
  const calls = [];
  let releaseBuild;
  const building = new Promise((resolve) => { releaseBuild = resolve; });
  const service = new AppPackageService({
    agent: {
      ...externalUpdateAgent(root, calls, installedPackage.packageDir),
      async apply(input) { calls.push(['apply', input]); await building; return { publicUrl: input.publicUrl, status: 'applied', steps: [] }; },
      async stop() { calls.push(['stop']); return { status: 'stopped', steps: [] }; },
      async checkHealth() { return { status: 'healthy' }; },
      async status() { return agentStatus(); },
    },
    appsDir: v2AppsDir,
    store,
  });
  await service.installExternalPackage({ candidate: installedPackage });

  const first = service.startPackageRuntime('x-abcdef01-community-notes', requestContext().publicUrlFor('notes'));
  await assert.rejects(
    () => service.startPackageRuntime('x-abcdef01-community-notes', requestContext().publicUrlFor('notes')),
    (error) => error.code === 'APP_OPERATION_IN_PROGRESS' && error.statusCode === 409,
  );
  await service.disablePackage('x-abcdef01-community-notes');

  releaseBuild();
  await first.catch(() => {});
  assert.equal(calls.filter(([kind]) => kind === 'apply').length, 1);
  store.close();
});

test('lifecycle operations are refused while an update transaction holds the app', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const installedPackage = await externalCandidate(root);
  const next = await externalCandidate(root, { version: '1.1.0' }, 'ext-next');
  const calls = [];
  let releaseStage;
  const staging = new Promise((resolve) => { releaseStage = resolve; });
  const agent = externalUpdateAgent(root, calls, next.packageDir);
  const service = new AppPackageService({
    agent: {
      ...agent,
      async stagePackageUpdate(input) { calls.push(['stage', input]); await staging; return { snapshotPath: '/state/candidate', status: 'staged' }; },
    },
    appsDir: v2AppsDir,
    externalClient: externalClientStub(next),
    store,
  });
  await service.installExternalPackage({ candidate: installedPackage });
  registerSource(store);
  const comparison = await service.preparePackageUpdate('x-abcdef01-community-notes');

  const update = service.stagePackageUpdate('x-abcdef01-community-notes', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('notes'));
  // A restart mid-update would re-apply the old runtime over the
  // candidate runtime; an uninstall would delete the instance row out from
  // under the transaction. They hold the same per-app key as the update, so
  // they are refused instead of interleaved.
  for (const blocked of [
    () => service.restartPackageRuntime('x-abcdef01-community-notes', requestContext().publicUrlFor('notes')),
    () => service.enablePackage('x-abcdef01-community-notes', requestContext().publicUrlFor('notes')),
    () => service.disablePackage('x-abcdef01-community-notes'),
    () => service.uninstallPackage('x-abcdef01-community-notes', null),
  ]) {
    await assert.rejects(blocked, (error) => error.code === 'APP_OPERATION_IN_PROGRESS' && error.statusCode === 409);
  }

  releaseStage();
  assert.equal((await update).operation.status, 'succeeded');
  assert.equal(store.getAppInstanceByPackageId('x-abcdef01-community-notes').status, 'installed');
  store.close();
});

test('a stopped app refuses updates instead of being started by one', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const installedPackage = await externalCandidate(root);
  const next = await externalCandidate(root, { version: '1.1.0' }, 'ext-next');
  const calls = [];
  const service = new AppPackageService({
    agent: { ...externalUpdateAgent(root, calls, next.packageDir), async stop() { return { status: 'stopped', steps: [] }; } },
    appsDir: v2AppsDir,
    externalClient: externalClientStub(next),
    store,
  });
  await service.installExternalPackage({ candidate: installedPackage });
  registerSource(store);
  const comparison = await service.preparePackageUpdate('x-abcdef01-community-notes');
  await service.disablePackage('x-abcdef01-community-notes');

  // Activation starts the candidate's containers, so updating a disabled app
  // would end with containers running while the store says disabled.
  await assert.rejects(
    () => service.stagePackageUpdate('x-abcdef01-community-notes', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('notes')),
    (error) => error.code === 'APP_UPDATE_APP_DISABLED' && error.statusCode === 409,
  );
  assert.deepEqual(calls.filter(([kind]) => ['stage', 'build', 'activate', 'promote'].includes(kind)), []);
  assert.equal(store.getAppInstanceByPackageId('x-abcdef01-community-notes').status, 'disabled');
  store.close();
});

// A failure while the candidate is already serving traffic (activation itself
// rolls back inside the agent; this is the window after `candidate-healthy`).
test('a failure after activation rolls the old runtime back and closes the update operation', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const installedPackage = await externalCandidate(root);
  const next = await externalCandidate(root, { version: '1.1.0' }, 'ext-next');
  const calls = [];
  const service = new AppPackageService({
    agent: {
      ...externalUpdateAgent(root, calls, next.packageDir),
      async apply(input) { calls.push(['apply', input]); return { publicUrl: input.publicUrl, status: 'applied', steps: [] }; },
      async checkHealth() { return { status: 'healthy' }; },
      async promotePackageUpdate(input) {
        calls.push(['promote', input]);
        throw Object.assign(new Error('The app package snapshot could not be promoted.'), {
          code: 'APP_UPDATE_PROMOTION_FAILED',
          details: ['mv for the candidate snapshot exited with code 1.', 'Last output:\n  mv: cannot move: No space left on device\n  NOTES_API_TOKEN=notes-token-9f8e7d6c5b4a'],
          statusCode: 502,
        });
      },
      async status() { return agentStatus(); },
    },
    appsDir: v2AppsDir,
    externalClient: externalClientStub(next),
    store,
  });
  await service.installExternalPackage({ candidate: installedPackage });
  registerSource(store);
  await service.applyPackageRuntime('x-abcdef01-community-notes', requestContext().publicUrlFor('notes'));
  await service.savePackageEnvironment('x-abcdef01-community-notes', {
    entries: [{ name: 'NOTES_API_TOKEN', secret: true, value: 'notes-token-9f8e7d6c5b4a' }],
  }, requestContext().publicUrlFor('notes'));
  const installed = store.getAppInstanceByPackageId('x-abcdef01-community-notes');
  const comparison = await service.preparePackageUpdate('x-abcdef01-community-notes');

  await assert.rejects(
    () => service.stagePackageUpdate('x-abcdef01-community-notes', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('notes')),
    (error) => error.code === 'APP_UPDATE_PROMOTION_FAILED',
  );

  // The closed operation keeps the agent's reason, with the owner's secret
  // masked before it reached the record.
  const failure = store.latestFailedAppOperation(installed.id);
  assert.equal(failure.kind, 'update');
  assert.equal(failure.errorCode, 'APP_UPDATE_PROMOTION_FAILED');
  assert.match(failure.diagnostics, /The app package snapshot could not be promoted\./u);
  assert.match(failure.diagnostics, /No space left on device/u);
  assert.ok(!failure.diagnostics.includes('notes-token-9f8e7d6c5b4a'));
  assert.match(failure.diagnostics, /NOTES_API_TOKEN=\[redacted\]/u);

  // The agent was asked to restore exactly the runtime that was serving before.
  const [, rollback] = calls.find(([kind]) => kind === 'rollback');
  assert.equal(rollback.installed.packageDigest, installed.packageDigest);
  assert.equal(rollback.candidate.packageDigest, next.packageDigest);
  // Identity never moved to the candidate, and no recovery flag is left behind
  // because the rollback restored the old runtime.
  const after = store.getAppInstanceByPackageId('x-abcdef01-community-notes');
  assert.equal(after.packageVersion, '1.0.0');
  assert.equal(after.packageDigest, installed.packageDigest);
  assert.ok(!after.updateRecoveryState || after.updateRecoveryState === 'none');
  // The failed operation is closed: a retry runs a fresh transaction instead of
  // hitting "already running".
  await assert.rejects(
    () => service.stagePackageUpdate('x-abcdef01-community-notes', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('notes')),
    (error) => error.code === 'APP_UPDATE_PROMOTION_FAILED',
  );
  assert.equal(calls.filter(([kind]) => kind === 'stage').length, 2);
  store.close();
});

// The S1 regression pin: integration env is rendered into projections, never
// patched into them, so an update of the consumer activates a candidate that
// already carries the env, and the post-commit reconcile re-applies the NEW
// runtime instead of painting the old compose back over it.
test('updating an integration consumer keeps its integration env and reconciles the new runtime', async () => {
  const root = await tempStateDir();
  const candidateDir = path.join(root, 'candidate');
  await fsp.cp(path.join(v2AppsDir, 'seafile'), candidateDir, { recursive: true });
  const manifestPath = path.join(candidateDir, 'manifest.json');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  await fsp.writeFile(manifestPath, `${JSON.stringify({ ...manifest, version: CANDIDATE_VERSION }, null, 2)}\n`);
  await fsp.rm(path.join(candidateDir, 'privacy-review.json'), { force: true });
  const candidatePackage = readAppPackageManifest(candidateDir);
  const candidateDigest = digestAppPackage(candidateDir);
  const source = { kind: 'official-git', path: 'apps/seafile', repository: 'https://github.com/rpuls/my-own-suite', revision: 'c'.repeat(40), trust: 'mos-reviewed' };
  const calls = [];
  const agent = {
    async activatePackageUpdate(input) { calls.push(['activate', input]); return { status: 'candidate-healthy' }; },
    async apply(input) { calls.push(['apply', input]); return { status: 'applied', steps: [] }; },
    async buildPackageUpdate(input) { calls.push(['build', input]); return { status: 'built' }; },
    async checkHealth() { return { status: 'healthy' }; },
    async connectNetwork(input) { calls.push(['connectNetwork', input]); return { status: 'connected' }; },
    async promotePackageUpdate(input) { calls.push(['promote', input]); return { snapshotPath: candidateDir, status: 'snapshot-promoted' }; },
    async rollbackPackageUpdate(input) { calls.push(['rollback', input]); return { status: 'installed-restored' }; },
    async snapshotPackage(input) { return snapshotResult(input); },
    async waitForAddress(input) { calls.push(['address', input]); return { status: 'ready' }; },
    async stagePackageUpdate(input) { calls.push(['stage', input]); return { snapshotPath: '/state/candidate', status: 'staged' }; },
    async status() { return agentStatus(); },
  };
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const service = new AppPackageService({
    agent,
    appsDir: v2AppsDir,
    catalogService: { platformVersion: PLATFORM_VERSION, async downloadCandidate() { return { ...candidatePackage, cleanup() {}, packageDigest: candidateDigest, source }; } },
    store,
  });
  await service.installPackage('seafile', { adminEmail: 'owner@example.test', adminPassword: 'not-a-real-secret' });
  await service.installPackage('onlyoffice');
  await service.applyPackageRuntime('seafile', requestContext().publicUrlFor('seafile'));
  await service.applyPackageRuntime('onlyoffice', requestContext().publicUrlFor('onlyoffice'));
  await service.connectPackages({
    consumerPackageId: 'seafile',
    providerCapabilityId: 'documentEditor',
    providerPackageId: 'onlyoffice',
    requestContext: requestContext(),
    slotId: 'documentEditor',
  });
  const seafile = store.getAppInstanceByPackageId('seafile');
  const envReference = '${integration.documentEditorOnlyofficeApijsUrl}';
  const composeEnv = () => service.renderedProjections(store.getAppInstanceByPackageId('seafile')).find((projection) => projection.kind === 'compose')
    .content.services.find((item) => item.id === 'seafile').environment;
  assert.equal(composeEnv().ONLYOFFICE_APIJS_URL, envReference);

  const comparison = await service.preparePackageUpdate('seafile');
  const result = await service.stagePackageUpdate('seafile', { confirmationToken: comparison.confirmationToken }, {
    ...requestContext().publicUrlFor('seafile'),
    publicUrlFor: requestContext().publicUrlFor,
  });

  assert.equal(result.operation.status, 'succeeded');
  // The candidate the agent activated already carried the integration env,
  // resolved against the provider the app is actually connected to.
  const [, activate] = calls.find(([kind]) => kind === 'activate');
  const activatedEnv = activate.candidate.compose.services.find((item) => item.id === 'seafile').environment;
  assert.match(String(activatedEnv.ONLYOFFICE_APIJS_URL), /onlyoffice\.example\.test/u);
  assert.equal(activatedEnv.ONLYOFFICE_FORCE_SAVE, 'true');
  // The render still holds the env as a reference to the connection, so any
  // later restart reads it from the provider again.
  assert.equal(composeEnv().ONLYOFFICE_APIJS_URL, envReference);
  // The relationship was reconciled after the commit against the new runtime,
  // not before it against the old one.
  assert.equal(store.getAppIntegrations()[0].status, 'active');
  assert.equal(result.integrations.every((item) => item.status === 'active'), true);
  const applyCalls = calls.filter(([kind]) => kind === 'apply');
  const [, reconciledApply] = applyCalls[applyCalls.length - 1];
  assert.equal(reconciledApply.packageId, 'seafile');
  assert.equal(reconciledApply.packageVersion, CANDIDATE_VERSION);
  assert.equal(reconciledApply.packageDigest, candidateDigest);
  assert.ok(calls.findIndex(([kind]) => kind === 'promote') < calls.lastIndexOf(applyCalls[applyCalls.length - 1]));
  assert.match(String(reconciledApply.compose.services.find((item) => item.id === 'seafile').environment.ONLYOFFICE_APIJS_URL), /onlyoffice\.example\.test/u);
  store.close();
});

// A commit only writes bookkeeping, so recovering a promoted provider update at
// startup used to leave every app integrated with it still running the runtime
// the superseded provider produced. The owner-clicked recovery reconciled and
// the ordinary update path reconciled; only the one a restart performs did not,
// which made an integration surviving an update depend on who noticed first.
test('a provider update recovered at startup re-applies its integration consumers', async (t) => {
  const root = await tempStateDir();
  const candidateDir = path.join(root, 'candidate');
  await fsp.cp(path.join(v2AppsDir, 'onlyoffice'), candidateDir, { recursive: true });
  const manifestPath = path.join(candidateDir, 'manifest.json');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  await fsp.writeFile(manifestPath, `${JSON.stringify({ ...manifest, version: CANDIDATE_VERSION }, null, 2)}\n`);
  await fsp.rm(path.join(candidateDir, 'privacy-review.json'), { force: true });
  const candidatePackage = readAppPackageManifest(candidateDir);
  const candidateDigest = digestAppPackage(candidateDir);
  const source = { kind: 'official-git', path: 'apps/onlyoffice', repository: 'https://github.com/rpuls/my-own-suite', revision: 'c'.repeat(40), trust: 'mos-reviewed' };
  // Production-shaped snapshots: a stable installed directory per app whose
  // CONTENT the promote swaps, exactly like the system adapter.
  const snapshotDirFor = (packageId) => path.join(root, 'snapshots', packageId);
  const calls = [];
  const agent = {
    async activatePackageUpdate() { return { status: 'candidate-healthy' }; },
    async apply(input) { calls.push(['apply', input]); return { status: 'applied', steps: [] }; },
    async buildPackageUpdate() { return { status: 'built' }; },
    async checkHealth() { return { status: 'healthy' }; },
    async connectNetwork(input) { calls.push(['connectNetwork', input]); return { status: 'connected' }; },
    async promotePackageUpdate() {
      const snapshotDir = snapshotDirFor('onlyoffice');
      await fsp.rm(snapshotDir, { force: true, recursive: true });
      await fsp.cp(candidateDir, snapshotDir, { recursive: true });
      return { snapshotPath: snapshotDir, status: 'snapshot-promoted' };
    },
    async rollbackPackageUpdate() { throw new Error('rollback must never run for a promoted snapshot'); },
    async snapshotPackage(input) {
      const snapshotDir = snapshotDirFor(input.packageId);
      await fsp.cp(path.join(v2AppsDir, input.packageId), snapshotDir, { recursive: true });
      return { snapshotPath: snapshotDir };
    },
    async stagePackageUpdate() { return { snapshotPath: '/state/candidate', status: 'staged' }; },
    async status() { return agentStatus(); },
  };
  const store = new SuiteManagerStore(path.join(root, 'state'));
  t.after(() => store.close());
  const service = new AppPackageService({
    agent,
    appsDir: v2AppsDir,
    catalogService: { advisoriesFor: () => [], platformVersion: PLATFORM_VERSION, async downloadCandidate() { return { ...candidatePackage, cleanup() {}, packageDigest: candidateDigest, source }; }, updateFor: () => null },
    store,
  });
  await service.installPackage('seafile', { adminEmail: 'owner@example.test', adminPassword: 'not-a-real-secret' });
  await service.installPackage('onlyoffice');
  await service.applyPackageRuntime('seafile', requestContext().publicUrlFor('seafile'));
  await service.applyPackageRuntime('onlyoffice', requestContext().publicUrlFor('onlyoffice'));
  await service.connectPackages({
    consumerPackageId: 'seafile',
    providerCapabilityId: 'documentEditor',
    providerPackageId: 'onlyoffice',
    requestContext: requestContext(),
    slotId: 'documentEditor',
  });

  // Suite Manager "dies" at the durable commit of the provider's update: the
  // promote has happened on disk, the store write never does.
  const comparison = await service.preparePackageUpdate('onlyoffice');
  const realComplete = store.completeAppUpdate.bind(store);
  store.completeAppUpdate = () => { throw new Error('suite manager terminated'); };
  await assert.rejects(
    () => service.stagePackageUpdate('onlyoffice', { confirmationToken: comparison.confirmationToken }, {
      ...requestContext().publicUrlFor('onlyoffice'),
      publicUrlFor: requestContext().publicUrlFor,
    }),
    (error) => error.code === 'APP_UPDATE_STAGE_FAILED',
  );
  store.completeAppUpdate = realComplete;
  assert.equal(store.getAppInstanceByPackageId('onlyoffice').updateRecoveryState, 'commit-required');

  // The restart: recovery commits the promoted provider AND puts the consumer
  // back on a runtime rendered against it.
  calls.length = 0;
  const [recovery] = await service.recoverInterruptedUpdates({ publicUrlFor: requestContext().publicUrlFor });

  assert.equal(recovery.status, 'committed');
  assert.equal(store.getAppInstanceByPackageId('onlyoffice').packageVersion, CANDIDATE_VERSION);
  assert.deepEqual(recovery.integrations.map((item) => item.status), ['active']);
  assert.equal(store.getAppIntegrations()[0].status, 'active');
  const consumerApplies = calls.filter(([kind, input]) => kind === 'apply' && input.packageId === 'seafile');
  assert.equal(consumerApplies.length, 1, 'the dependent consumer runtime is re-applied by startup recovery');
  assert.match(
    String(consumerApplies[0][1].compose.services.find((item) => item.id === 'seafile').environment.ONLYOFFICE_APIJS_URL),
    /onlyoffice\.example\.test/u,
  );
});

// The S2 pin: a snapshot promotion whose durable commit never happened is
// finished by startup recovery â€” the disk proves the promote, the operation row
// carries what the commit needs â€” and one wedged app never takes the Apps API
// down while it waits.
test('a crash between snapshot promotion and the durable commit is committed by startup recovery', async () => {
  const root = await tempStateDir();
  const candidateDir = path.join(root, 'candidate');
  await fsp.cp(path.join(v2AppsDir, 'stirling-pdf'), candidateDir, { recursive: true });
  const manifestPath = path.join(candidateDir, 'manifest.json');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  await fsp.writeFile(manifestPath, `${JSON.stringify({ ...manifest, version: CANDIDATE_VERSION }, null, 2)}\n`);
  await fsp.rm(path.join(candidateDir, 'privacy-review.json'), { force: true });
  const candidatePackage = readAppPackageManifest(candidateDir);
  const candidateDigest = digestAppPackage(candidateDir);
  const source = { kind: 'official-git', path: 'apps/stirling-pdf', repository: 'https://github.com/rpuls/my-own-suite', revision: 'c'.repeat(40), trust: 'mos-reviewed' };
  // Production-shaped snapshots: install snapshots into a stable installed
  // directory whose CONTENT the promote swaps, exactly like the system adapter.
  const snapshotDir = path.join(root, 'snapshots', 'installed');
  const agent = {
    async activatePackageUpdate() { return { status: 'candidate-healthy' }; },
    async buildPackageUpdate() { return { status: 'built' }; },
    async promotePackageUpdate() {
      await fsp.rm(snapshotDir, { force: true, recursive: true });
      await fsp.cp(candidateDir, snapshotDir, { recursive: true });
      return { snapshotPath: snapshotDir, status: 'snapshot-promoted' };
    },
    async rollbackPackageUpdate() { throw new Error('rollback must never run for a promoted snapshot'); },
    async snapshotPackage() {
      await fsp.cp(path.join(v2AppsDir, 'stirling-pdf'), snapshotDir, { recursive: true });
      return { snapshotPath: snapshotDir };
    },
    async stagePackageUpdate() { return { snapshotPath: '/state/candidate', status: 'staged' }; },
    async status() { return agentStatus(); },
  };
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const service = new AppPackageService({
    agent,
    appsDir: v2AppsDir,
    catalogService: { advisoriesFor: () => [], platformVersion: PLATFORM_VERSION, async downloadCandidate() { return { ...candidatePackage, cleanup() {}, packageDigest: candidateDigest, source }; }, updateFor: () => null },
    store,
  });
  await service.installPackage('stirling-pdf', STIRLING_SETUP);
  const installed = store.getAppInstanceByPackageId('stirling-pdf');
  const homepageDigest = service.renderedProjections(installed).find((projection) => projection.kind === 'homepage').digest;
  store.applyAppProjections({ applied: [{ digest: homepageDigest, kind: 'homepage' }], at: new Date().toISOString(), instanceId: installed.id, operationId: 'homepage-applied' });
  const comparison = await service.preparePackageUpdate('stirling-pdf');

  // Suite Manager "dies" at the durable commit: the promote has happened on
  // disk, the store write never does.
  const realComplete = store.completeAppUpdate.bind(store);
  store.completeAppUpdate = () => { throw new Error('suite manager terminated'); };
  await assert.rejects(
    () => service.stagePackageUpdate('stirling-pdf', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('stirling-pdf')),
    (error) => error.code === 'APP_UPDATE_STAGE_FAILED',
  );
  store.completeAppUpdate = realComplete;

  const wedged = store.getAppInstanceByPackageId('stirling-pdf');
  assert.equal(wedged.updateRecoveryState, 'commit-required');
  assert.equal(wedged.packageVersion, manifest.version);
  // One wedged app degrades to its own recovery card instead of failing the list.
  const listed = service.listPackages().find((item) => item.id === 'stirling-pdf');
  assert.equal(listed.instance.updateRecovery.state, 'commit-required');
  assert.equal(listed.validation.valid, false);
  // A new update is refused while the pending commit exists.
  await assert.rejects(
    () => service.stagePackageUpdate('stirling-pdf', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('stirling-pdf')),
    (error) => error.code === 'APP_UPDATE_RECOVERY_REQUIRED',
  );

  // Startup recovery finishes the commit from the operation row and the disk.
  const recoveries = await service.recoverInterruptedUpdates();
  assert.deepEqual(recoveries, [{ instanceId: installed.id, integrations: [], recoveryState: 'none', status: 'committed' }]);
  const committed = store.getAppInstanceByPackageId('stirling-pdf');
  assert.equal(committed.packageVersion, CANDIDATE_VERSION);
  assert.equal(committed.packageDigest, candidateDigest);
  assert.equal(committed.sourceRevision, 'c'.repeat(40));
  assert.equal(committed.updateRecoveryState, 'none');
  assert.equal(committed.snapshotPath, snapshotDir);
  assert.equal(store.latestAppUpdateOperation(installed.id).status, 'succeeded');
  const healthy = service.listPackages().find((item) => item.id === 'stirling-pdf');
  assert.equal(healthy.instance.updateRecovery, null);
  assert.equal(healthy.version, CANDIDATE_VERSION);
  store.close();
});

// The M1 pin: rollback-required is an action, not a badge. The recovery action
// renders the candidate runtime from the candidate the agent staged, asks the
// agent to restore the recorded runtime, and reopens the road to a retry.
test('the recovery action restores the recorded runtime after a failed rollback', async () => {
  const root = await tempStateDir();
  const candidateDir = path.join(root, 'candidate');
  await fsp.cp(path.join(v2AppsDir, 'stirling-pdf'), candidateDir, { recursive: true });
  const manifestPath = path.join(candidateDir, 'manifest.json');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  await fsp.writeFile(manifestPath, `${JSON.stringify({ ...manifest, version: CANDIDATE_VERSION }, null, 2)}\n`);
  await fsp.rm(path.join(candidateDir, 'privacy-review.json'), { force: true });
  const candidatePackage = readAppPackageManifest(candidateDir);
  const candidateDigest = digestAppPackage(candidateDir);
  const source = { kind: 'official-git', path: 'apps/stirling-pdf', repository: 'https://github.com/rpuls/my-own-suite', revision: 'c'.repeat(40), trust: 'mos-reviewed' };
  const calls = [];
  const instanceRoot = path.join(root, 'instance');
  const stagedDir = path.join(instanceRoot, 'candidate');
  let promoteAttempts = 0;
  let rollbackAttempts = 0;
  const agent = {
    async activatePackageUpdate(input) { calls.push(['activate', input]); return { status: 'candidate-healthy' }; },
    async apply(input) { calls.push(['apply', input]); return { status: 'applied', steps: [] }; },
    async buildPackageUpdate() { return { status: 'built' }; },
    async promotePackageUpdate() {
      promoteAttempts += 1;
      if (promoteAttempts === 1) throw Object.assign(new Error('The app package snapshot could not be promoted.'), { code: 'APP_UPDATE_PROMOTION_FAILED', statusCode: 502 });
      return { snapshotPath: candidateDir, status: 'snapshot-promoted' };
    },
    async rollbackPackageUpdate(input) {
      rollbackAttempts += 1;
      calls.push(['rollback', input]);
      if (rollbackAttempts === 1) {
        throw Object.assign(new Error('The previous runtime could not be restored.'), {
          code: 'APP_UPDATE_ROLLBACK_FAILED',
          details: ['docker run for service "stirling-pdf" exited with code 125.', 'Last output:\n  Bind for 127.0.0.1:18101 failed: port is already allocated.'],
          statusCode: 502,
        });
      }
      return { status: 'installed-restored' };
    },
    async snapshotPackage(input) {
      const installedDir = path.join(instanceRoot, 'installed');
      await fsp.cp(path.join(v2AppsDir, input.packageId), installedDir, { recursive: true });
      return { snapshotPath: installedDir };
    },
    async stagePackageUpdate() {
      await fsp.rm(stagedDir, { force: true, recursive: true });
      await fsp.cp(candidateDir, stagedDir, { recursive: true });
      return { snapshotPath: stagedDir, status: 'staged' };
    },
    async status() { return agentStatus(); },
  };
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const service = new AppPackageService({
    agent,
    appsDir: v2AppsDir,
    catalogService: { platformVersion: PLATFORM_VERSION, async downloadCandidate() { return { ...candidatePackage, cleanup() {}, packageDigest: candidateDigest, source }; } },
    store,
  });
  await service.installPackage('stirling-pdf', STIRLING_SETUP);
  const installed = store.getAppInstanceByPackageId('stirling-pdf');
  const comparison = await service.preparePackageUpdate('stirling-pdf');

  await assert.rejects(
    () => service.stagePackageUpdate('stirling-pdf', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('stirling-pdf')),
    (error) => error.code === 'APP_UPDATE_ROLLBACK_FAILED',
  );
  assert.equal(store.getAppInstanceByPackageId('stirling-pdf').updateRecoveryState, 'rollback-required');
  // A failed rollback replaced the error but not the reason: the record reads
  // why the update failed, then why the restore did.
  const rollbackFailure = store.latestFailedAppOperation(installed.id);
  assert.equal(rollbackFailure.errorCode, 'APP_UPDATE_ROLLBACK_FAILED');
  assert.equal(rollbackFailure.diagnostics, [
    'The app update failed and the previous runtime could not be restored. Recovery is required.',
    '',
    'Details:',
    '- The app package snapshot could not be promoted.',
    '- Restoring the previous version then failed too:',
    '- The previous runtime could not be restored.',
    '- docker run for service "stirling-pdf" exited with code 125.',
    '- Last output:',
    '    Bind for 127.0.0.1:18101 failed: port is already allocated.',
  ].join('\n'));
  await assert.rejects(
    () => service.stagePackageUpdate('stirling-pdf', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('stirling-pdf')),
    (error) => error.code === 'APP_UPDATE_RECOVERY_REQUIRED',
  );
  // Startup does not restart containers on its own; the snapshot on disk is
  // still the recorded one, so this stays an owner action.
  assert.deepEqual(await service.recoverInterruptedUpdates(), []);
  assert.equal(store.getAppInstanceByPackageId('stirling-pdf').updateRecoveryState, 'rollback-required');

  const recoverUrls = { ...requestContext().publicUrlFor('stirling-pdf'), publicUrlFor: requestContext().publicUrlFor };
  await fsp.rename(stagedDir, `${stagedDir}-gone`);
  await assert.rejects(() => service.recoverPackageUpdate('stirling-pdf', recoverUrls), (error) => error.code === 'APP_UPDATE_CANDIDATE_UNREADABLE');
  await fsp.writeFile(path.join(`${stagedDir}-gone`, 'notes.txt'), 'changed');
  await fsp.rename(`${stagedDir}-gone`, stagedDir);
  await assert.rejects(() => service.recoverPackageUpdate('stirling-pdf', recoverUrls), (error) => error.code === 'APP_UPDATE_CANDIDATE_UNREADABLE');
  await fsp.rm(path.join(stagedDir, 'notes.txt'));
  assert.equal(store.getAppInstanceByPackageId('stirling-pdf').updateRecoveryState, 'rollback-required');

  const recovered = await service.recoverPackageUpdate('stirling-pdf', recoverUrls);

  assert.equal(recovered.action, 'rolled-back');
  // The runtimes the agent was asked to swap carry the exact recorded
  // identities, with the candidate rendered from the staged copy.
  const [, rollback] = calls.filter(([kind]) => kind === 'rollback')[1];
  assert.equal(rollback.installed.packageDigest, installed.packageDigest);
  assert.equal(rollback.installed.packageVersion, manifest.version);
  assert.equal(rollback.candidate.packageDigest, candidateDigest);
  assert.equal(rollback.candidate.packageVersion, CANDIDATE_VERSION);
  assert.ok(rollback.candidate.compose.services.length >= 1);
  const after = store.getAppInstanceByPackageId('stirling-pdf');
  assert.equal(after.updateRecoveryState, 'none');
  assert.equal(after.packageVersion, manifest.version);
  assert.equal(after.packageDigest, installed.packageDigest);

  // The road is open again: the same update now runs to completion.
  const retried = await service.stagePackageUpdate('stirling-pdf', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('stirling-pdf'));
  assert.equal(retried.operation.status, 'succeeded');
  assert.equal(store.getAppInstanceByPackageId('stirling-pdf').packageVersion, CANDIDATE_VERSION);
  store.close();
});

test('packages without Homepage metadata render no Homepage projection', () => {
  const { manifest } = readAppPackageManifest(path.join(v2AppsDir, 'onlyoffice'));
  const projections = renderDryRunProjections(manifest, []);

  assert.equal(manifest.role, 'capability-provider');
  assert.equal(manifest.homepage, undefined);
  assert.deepEqual(projections.map((projection) => projection.kind).sort(), ['caddy', 'compose', 'health']);
});

test('new installs snapshot package contents before persisting configuration and identity', async () => {
  const stateDir = await tempStateDir();
  const store = new SuiteManagerStore(stateDir);
  const calls = [];
  const agent = {
    async snapshotPackage(input) {
      calls.push(['snapshot', store.getAppInstanceByPackageId(input.packageId)]);
      return snapshotResult(input);
    },
    async status() { return agentStatus(); },
  };
  const service = new AppPackageService({ agent, appsDir: v2AppsDir, store });

  await service.installPackage('stirling-pdf', STIRLING_SETUP);

  const installed = store.getAppInstanceByPackageId('stirling-pdf');
  assert.deepEqual(calls, [['snapshot', null]]);
  assert.match(installed.packageDigest, /^sha256:[a-f0-9]{64}$/u);
  assert.equal(installed.sourceKind, 'official-git');
  assert.equal(installed.sourcePath, 'apps/stirling-pdf');
  assert.equal(installed.sourceRevision, 'ef5027cc1528b516edbd03c6a7e65349adbcc4b4');
  assert.equal(installed.sourceTrust, 'mos-reviewed');
  assert.equal(installed.snapshotPath, path.join(v2AppsDir, 'stirling-pdf'));
  assert.equal(installed.privacyStatus, 'reviewed');
  assert.equal(installed.privacyPosture, 'external-dependency');

  store.close();
});

test('an app that needs a drive is refused without one and records its folders on the drive it was given', async () => {
  const stateDir = await tempStateDir();
  const store = new SuiteManagerStore(stateDir);
  const drives = [{ connected: true, holdsAppFoldersFormat: true, id: '1A2B-3C4D', usable: true }, { connected: true, holdsAppFoldersFormat: false, id: 'e1e1-linux', reason: 'This drive is formatted as ext4.', usable: false }];
  const agent = {
    async snapshotPackage(input) { return snapshotResult(input); },
    async status() { return agentStatus(); },
    async storageInventory() { return { drives }; },
  };
  const service = new AppPackageService({ agent, appsDir: v2AppsDir, store });
  const config = { adminName: 'Owner', adminPassword: 'jellyfin-test-password' };

  await assert.rejects(() => service.installPackage('jellyfin', { config }), (error) => error.code === 'APP_STORAGE_DRIVE_REQUIRED');
  await assert.rejects(() => service.installPackage('jellyfin', { config, drive: 'e1e1-linux' }), (error) => error.code === 'APP_STORAGE_DRIVE_UNAVAILABLE' && /ext4/u.test(error.message));
  assert.equal(store.getAppInstanceByPackageId('jellyfin'), null);

  const view = await service.installPackage('jellyfin', { config, drive: '1A2B-3C4D' });
  assert.deepEqual(view.folders, [
    { driveId: '1A2B-3C4D', locationKind: 'drive', name: 'Movies' },
    { driveId: '1A2B-3C4D', locationKind: 'drive', name: 'Series' },
  ]);
  const compose = service.renderedProjections(store.getAppInstanceByPackageId('jellyfin')).find((projection) => projection.kind === 'compose').content;
  assert.deepEqual(compose.services[0].folders.map((folder) => folder.path), ['/media/movies', '/media/series']);
  assert.equal(compose.volumes.some((volume) => /movies|series/u.test(volume)), false);
  store.close();
});

test('a plugged-in drive that needs a check opens the install, where the picker says why it waits', async () => {
  const store = new SuiteManagerStore(await tempStateDir());
  const drives = [{ connected: true, holdsAppFoldersFormat: true, id: '1A2B-3C4D', state: 'read-only', usable: false }];
  const service = new AppPackageService({ agent: { async status() { return agentStatus(); }, async storageInventory() { return { drives }; } }, appsDir: v2AppsDir, store });
  assert.equal((await service.hostFacts()).storageDrives, 1);
  await assert.rejects(() => service.installPackage('jellyfin', { config: { adminName: 'Owner', adminPassword: 'jellyfin-test-password' }, drive: '1A2B-3C4D' }), (error) => error.code === 'APP_STORAGE_DRIVE_UNAVAILABLE');
  store.close();
});

test('the Apps list blocks an app that needs a drive on a server without one', async () => {
  const store = new SuiteManagerStore(await tempStateDir());
  const service = new AppPackageService({ appsDir: v2AppsDir, store });
  const unmetFor = (host, id) => service.listPackages(host).find((app) => app.id === id).unmetRequirements.map((unmet) => unmet.id);
  assert.deepEqual(unmetFor({ storageDrives: 0 }, 'jellyfin'), ['storage']);
  assert.deepEqual(unmetFor({ storageDrives: 1 }, 'jellyfin'), []);
  assert.deepEqual(unmetFor({ storageDrives: 0 }, 'immich'), []);
  store.close();
});

test('installed package details and icons remain bound to the snapshot when the candidate changes or disappears', async () => {
  const root = await tempStateDir();
  const appsDir = path.join(root, 'apps');
  const candidateDir = path.join(appsDir, 'stirling-pdf');
  const snapshotDir = path.join(root, 'snapshots', 'stirling-pdf');
  await fsp.cp(path.join(v2AppsDir, 'stirling-pdf'), candidateDir, { recursive: true });
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const service = new AppPackageService({
    agent: {
      async snapshotPackage() {
        await fsp.cp(candidateDir, snapshotDir, { recursive: true });
        return { snapshotPath: snapshotDir };
      },
      async status() { return agentStatus(); },
    },
    appsDir,
    store,
  });

  await service.installPackage('stirling-pdf', STIRLING_SETUP);
  const installedBefore = service.listPackages().find((item) => item.id === 'stirling-pdf');
  const installedIcon = await fsp.readFile(service.iconPath('stirling-pdf'));
  const candidateManifestPath = path.join(candidateDir, 'manifest.json');
  const candidateManifest = JSON.parse(await fsp.readFile(candidateManifestPath, 'utf8'));
  await fsp.writeFile(candidateManifestPath, `${JSON.stringify({ ...candidateManifest, name: 'Moving candidate', version: '99.0.0' }, null, 2)}\n`);
  await fsp.rm(candidateDir, { recursive: true });

  const installedAfter = service.listPackages().find((item) => item.id === 'stirling-pdf');
  assert.equal(installedAfter.name, installedBefore.name);
  assert.equal(installedAfter.version, installedBefore.version);
  assert.deepEqual(await fsp.readFile(service.iconPath('stirling-pdf')), installedIcon);

  store.close();
});

test('listPackages exposes privacy from the installed snapshot rather than the moving repo candidate', async () => {
  const root = await tempStateDir();
  const appsDir = path.join(root, 'apps');
  const candidateDir = path.join(appsDir, 'stirling-pdf');
  const snapshotDir = path.join(root, 'snapshots', 'stirling-pdf');
  await fsp.cp(path.join(v2AppsDir, 'stirling-pdf'), candidateDir, { recursive: true });
  const manifest = JSON.parse(await fsp.readFile(path.join(candidateDir, 'manifest.json'), 'utf8'));
  // Two-pass authoring: the review participates in the package digest with
  // its scope.packageDigest normalized to a placeholder, so write the review
  // first, digest the package, then bind the real digest without changing it.
  const review = {
    appId: manifest.id,
    dimensions: { accountDependency: 'local-only', confidence: 'verified', dataProcessing: 'local', externalServices: 'none-required', policyExposure: 'self-hosted-software-only', telemetry: 'none-observed' },
    evidence: [],
    openQuestions: [],
    policies: [],
    lastHumanReview: { appVersion: manifest.version, date: '2026-07-01', reviewer: 'Test Reviewer' },
    posture: 'private-by-default',
    provenance: { method: 'human', model: 'manual-review', modelIdentifierSource: 'user-supplied', repositoryCommit: 'test-commit', skill: 'assess-app-privacy', skillRevision: '1' },
    reviewedAt: '2026-07-01T00:00:00.000Z',
    schemaVersion: 1,
    scope: {
      components: [{ artifact: 'docker.io/stirling-tools/stirling-pdf:test', name: 'stirling-pdf', version: manifest.version }],
      packageDigest: 'sha256:<package-digest>',
      packageVersion: manifest.version,
      source: { kind: 'official-git', path: `apps/${manifest.id}`, repository: 'https://github.com/rpuls/my-own-suite', revision: 'test-commit', trust: 'mos-reviewed' },
    },
  };
  const reviewPath = path.join(candidateDir, 'privacy-review.json');
  await fsp.writeFile(reviewPath, `${JSON.stringify(review, null, 2)}\n`);
  review.scope.packageDigest = digestAppPackage(candidateDir);
  await fsp.writeFile(reviewPath, `${JSON.stringify(review, null, 2)}\n`);
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const service = new AppPackageService({
    agent: {
      async snapshotPackage() {
        await fsp.cp(candidateDir, snapshotDir, { recursive: true });
        return { snapshotPath: snapshotDir };
      },
      async status() { return agentStatus(); },
    },
    appsDir,
    store,
  });

  const available = service.listPackages().find((item) => item.id === 'stirling-pdf');
  assert.equal(available.privacy.status, 'reviewed');
  assert.equal(available.privacy.posture, 'private-by-default');
  assert.equal(available.privacy.dimensions.telemetry, 'none-observed');

  await service.installPackage('stirling-pdf', STIRLING_SETUP);
  const installed = service.listPackages().find((item) => item.id === 'stirling-pdf');
  assert.equal(installed.privacy.status, 'reviewed');
  assert.equal(installed.privacy.dimensions.dataProcessing, 'local');
  // Installed assessment provenance travels from the snapshot review.
  assert.equal(installed.privacy.provenance.method, 'human');
  assert.deepEqual(installed.privacy.provenance.lastHumanReview, { appVersion: manifest.version, date: '2026-07-01', reviewer: 'Test Reviewer' });
  assert.equal(installed.privacy.provenance.sourceRevision, 'test-commit');
  // No catalog service wired in this test, so there are no current advisories.
  assert.deepEqual(installed.advisories, []);

  await fsp.rm(candidateDir, { recursive: true });
  const afterRemoval = service.listPackages().find((item) => item.id === 'stirling-pdf');
  assert.equal(afterRemoval.privacy.status, 'reviewed');
  assert.equal(afterRemoval.privacy.posture, 'private-by-default');
  assert.equal(afterRemoval.privacy.dimensions.telemetry, 'none-observed');

  store.close();
});

test('listPackages surfaces current advisories for the installed version separately from the stored review', async () => {
  const root = await tempStateDir();
  const appsDir = path.join(root, 'apps');
  const candidateDir = path.join(appsDir, 'stirling-pdf');
  const snapshotDir = path.join(root, 'snapshots', 'stirling-pdf');
  await fsp.cp(path.join(v2AppsDir, 'stirling-pdf'), candidateDir, { recursive: true });
  const manifest = JSON.parse(await fsp.readFile(path.join(candidateDir, 'manifest.json'), 'utf8'));
  const advisory = { affectedVersions: '*', id: 'MOS-PRIV-1', packageId: 'stirling-pdf', publishedAt: '2026-07-10T00:00:00Z', remediation: 'Update the app.', schemaVersion: 1, severity: 'medium', summary: 'New evidence invalidates the installed review.', type: 'privacy-review-invalidated' };
  // Advisories are keyed to the version an owner actually runs, so the stub
  // only returns the advisory for the installed manifest version.
  const catalogService = {
    advisoriesFor: (packageId, version) => (packageId === 'stirling-pdf' && version === manifest.version ? [advisory] : []),
    updateFor: () => null,
  };
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const service = new AppPackageService({
    agent: {
      async snapshotPackage() {
        await fsp.cp(candidateDir, snapshotDir, { recursive: true });
        return { snapshotPath: snapshotDir };
      },
      async status() { return agentStatus(); },
    },
    appsDir,
    catalogService,
    store,
  });

  await service.installPackage('stirling-pdf', STIRLING_SETUP);
  const installed = service.listPackages().find((item) => item.id === 'stirling-pdf');
  assert.deepEqual(installed.advisories.map((entry) => entry.id), ['MOS-PRIV-1']);
  // The advisory does not mutate the stored installed review state.
  assert.equal(installed.privacy.status, 'reviewed');

  store.close();
});

// Regression: the candidate review was read raw while staging, and was only
// safe because the candidate's digest happens to parse the same file first. A
// candidate directory is host state that outlives that digest, so a review that
// becomes unreadable afterwards must fail the update as a classified conflict
// rather than an unclassified 500. The preview must degrade instead of
// aborting, or nothing downstream ever gets to classify it.
test('a candidate whose privacy review is unreadable fails the update as a classified conflict', async (t) => {
  const root = await tempStateDir();
  const candidateDir = path.join(root, 'candidate');
  await fsp.cp(path.join(v2AppsDir, 'stirling-pdf'), candidateDir, { recursive: true });
  const manifestPath = path.join(candidateDir, 'manifest.json');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  await fsp.writeFile(manifestPath, `${JSON.stringify({ ...manifest, version: CANDIDATE_VERSION }, null, 2)}\n`);
  const candidatePackage = readAppPackageManifest(candidateDir);
  // The digest is taken while the review still parses, exactly as the download
  // path takes it, and only then does the on-disk file go bad.
  const candidateDigest = digestAppPackage(candidateDir);
  await fsp.writeFile(path.join(candidateDir, 'privacy-review.json'), '{ not json');
  const source = { kind: 'official-git', path: 'apps/stirling-pdf', repository: 'https://github.com/rpuls/my-own-suite', revision: 'b'.repeat(40), trust: 'mos-reviewed' };
  const agent = {
    async activatePackageUpdate() { return { status: 'candidate-healthy' }; },
    async buildPackageUpdate() { return { steps: ['candidate-built'] }; },
    async promotePackageUpdate() { return { snapshotPath: candidateDir, status: 'snapshot-promoted' }; },
    async rollbackPackageUpdate() { return { status: 'installed-restored' }; },
    async snapshotPackage(input) { return snapshotResult(input); },
    async stagePackageUpdate() { return { snapshotPath: '/state/candidate', steps: ['staged'] }; },
    async status() { return agentStatus(); },
  };
  const catalogService = {
    platformVersion: PLATFORM_VERSION,
    async downloadCandidate() { return { ...candidatePackage, cleanup() {}, packageDigest: candidateDigest, source }; },
  };
  const store = new SuiteManagerStore(path.join(root, 'state'));
  t.after(() => store.close());
  const service = new AppPackageService({ agent, appsDir: v2AppsDir, catalogService, store });
  await service.installPackage('stirling-pdf', STIRLING_SETUP);

  // The preview survives an unreadable review and reports it, rather than
  // throwing a raw SyntaxError out of the comparison.
  const comparison = await service.preparePackageUpdate('stirling-pdf');
  assert.equal(comparison.candidate.privacy.status, 'invalid');
  assert.deepEqual(comparison.candidate.privacy.errors, ['privacy review is not valid JSON.']);

  await assert.rejects(
    () => service.stagePackageUpdate('stirling-pdf', { confirmationToken: comparison.confirmationToken }, requestContext()),
    (error) => error.code === 'APP_PRIVACY_REVIEW_INVALID' && error.statusCode === 409,
  );
  // The refusal lands before any durable update work begins.
  assert.equal(store.getAppInstanceByPackageId('stirling-pdf').packageVersion, manifest.version);
});

test('confirmed app updates are re-compared and durably staged against exact identities', async () => {
  const root = await tempStateDir();
  const candidateDir = path.join(root, 'candidate');
  await fsp.cp(path.join(v2AppsDir, 'stirling-pdf'), candidateDir, { recursive: true });
  const manifestPath = path.join(candidateDir, 'manifest.json');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  await fsp.writeFile(manifestPath, `${JSON.stringify({ ...manifest, version: CANDIDATE_VERSION }, null, 2)}\n`);
  await fsp.rm(path.join(candidateDir, 'privacy-review.json'), { force: true });
  const candidatePackage = readAppPackageManifest(candidateDir);
  const candidateDigest = digestAppPackage(candidateDir);
  const source = { kind: 'official-git', path: 'apps/stirling-pdf', repository: 'https://github.com/rpuls/my-own-suite', revision: 'b'.repeat(40), trust: 'mos-reviewed' };
  const stagedCalls = [];
  const builtCalls = [];
  const agent = {
    async activatePackageUpdate() { return { status: 'candidate-healthy' }; },
    async buildPackageUpdate(input) { builtCalls.push(input); return { steps: ['candidate-built'] }; },
    async promotePackageUpdate() { return { snapshotPath: candidateDir, status: 'snapshot-promoted' }; },
    async rollbackPackageUpdate() { return { status: 'installed-restored' }; },
    async snapshotPackage(input) { return snapshotResult(input); },
    async stagePackageUpdate(input) { stagedCalls.push(input); return { snapshotPath: '/state/candidate', steps: ['staged'] }; },
    async status() { return agentStatus(); },
  };
  const catalogService = {
    platformVersion: PLATFORM_VERSION,
    async downloadCandidate() { return { ...candidatePackage, cleanup() {}, packageDigest: candidateDigest, source }; },
  };
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const service = new AppPackageService({ agent, appsDir: v2AppsDir, catalogService, store });
  await service.installPackage('stirling-pdf', STIRLING_SETUP);
  const installedDigest = store.getAppInstanceByPackageId('stirling-pdf').packageDigest;
  const comparison = await service.preparePackageUpdate('stirling-pdf');

  await assert.rejects(() => service.stagePackageUpdate('stirling-pdf', { confirmationToken: '0'.repeat(64) }), (error) => error.code === 'APP_UPDATE_IDENTITY_CHANGED');
  const result = await service.stagePackageUpdate('stirling-pdf', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('stirling-pdf'));

  assert.equal(result.operation.stage, 'completed');
  assert.equal(result.operation.status, 'succeeded');
  assert.equal(result.operation.candidateDigest, candidateDigest);
  assert.equal(stagedCalls.length, 1);
  assert.equal(stagedCalls[0].candidatePath, candidateDir);
  assert.equal(stagedCalls[0].expectedInstalledDigest, installedDigest);
  assert.equal(builtCalls.length, 1);
  assert.equal(builtCalls[0].packageDigest, candidateDigest);
  assert.equal(builtCalls[0].expectedInstalledDigest, installedDigest);
  assert.equal(builtCalls[0].publicUrl, 'https://stirling-pdf.example.test/');
  store.close();
});

// An update abandoned mid-transaction used to leave the operation row running
// forever and every later update refused until restart. An agent Suite Manager
// did not ship with is the state that produced it, so it is refused before any
// durable update work begins.
test('an agent on another contract version is refused before any update work begins', async () => {
  const root = await tempStateDir();
  const candidateDir = path.join(root, 'candidate');
  await fsp.cp(path.join(v2AppsDir, 'stirling-pdf'), candidateDir, { recursive: true });
  const manifestPath = path.join(candidateDir, 'manifest.json');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  await fsp.writeFile(manifestPath, `${JSON.stringify({ ...manifest, version: CANDIDATE_VERSION }, null, 2)}\n`);
  const candidatePackage = readAppPackageManifest(candidateDir);
  const candidateDigest = digestAppPackage(candidateDir);
  const source = { kind: 'official-git', path: 'apps/stirling-pdf', repository: 'https://github.com/rpuls/my-own-suite', revision: 'b'.repeat(40), trust: 'mos-reviewed' };
  const stagedCalls = [];
  // Installed by a matching pair, then left behind by an update that applied
  // Suite Manager without its agent — the only way this state is reachable. The
  // client methods all exist; none of them may be reached.
  let contractVersion = APP_AGENT_CONTRACT_VERSION;
  const agent = {
    async activatePackageUpdate() { throw new Error('should not be called'); },
    async buildPackageUpdate() { throw new Error('should not be called'); },
    async promotePackageUpdate() { throw new Error('should not be called'); },
    async rollbackPackageUpdate() { throw new Error('should not be called'); },
    async snapshotPackage(input) { return snapshotResult(input); },
    async stagePackageUpdate(input) { stagedCalls.push(input); return { snapshotPath: '/state/candidate', steps: ['staged'] }; },
    async status() { return agentStatus({ contractVersion }); },
  };
  const catalogService = {
    platformVersion: PLATFORM_VERSION,
    async downloadCandidate() { return { ...candidatePackage, cleanup() {}, packageDigest: candidateDigest, source }; },
  };
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const service = new AppPackageService({ agent, appsDir: v2AppsDir, catalogService, store });
  await service.installPackage('stirling-pdf', STIRLING_SETUP);
  const comparison = await service.preparePackageUpdate('stirling-pdf');
  contractVersion = APP_AGENT_CONTRACT_VERSION - 1;

  await assert.rejects(
    () => service.stagePackageUpdate('stirling-pdf', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('stirling-pdf')),
    (error) => error.code === 'APP_AGENT_CONTRACT_MISMATCH' && error.statusCode === 503,
  );
  assert.equal(stagedCalls.length, 0);
  assert.equal(store.getAppInstanceByPackageId('stirling-pdf').packageVersion, manifest.version);
  // No operation row was left running: retrying reports the same refusal, not a
  // permanently "already running" update.
  await assert.rejects(
    () => service.stagePackageUpdate('stirling-pdf', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('stirling-pdf')),
    (error) => error.code === 'APP_AGENT_CONTRACT_MISMATCH',
  );
  store.close();
});

test('app updates activate, promote, and commit candidate identity as one operation', async () => {
  const root = await tempStateDir();
  const candidateDir = path.join(root, 'candidate');
  await fsp.cp(path.join(v2AppsDir, 'stirling-pdf'), candidateDir, { recursive: true });
  const manifestPath = path.join(candidateDir, 'manifest.json');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  await fsp.writeFile(manifestPath, `${JSON.stringify({ ...manifest, update: { ...manifest.update, rollback: 'safe' }, version: CANDIDATE_VERSION }, null, 2)}\n`);
  await fsp.rm(path.join(candidateDir, 'privacy-review.json'), { force: true });
  const candidatePackage = readAppPackageManifest(candidateDir);
  const candidateDigest = digestAppPackage(candidateDir);
  const source = { kind: 'official-git', path: 'apps/stirling-pdf', repository: 'https://github.com/rpuls/my-own-suite', revision: 'b'.repeat(40), trust: 'mos-reviewed' };
  const calls = [];
  const agent = {
    async activatePackageUpdate(input) { calls.push(['activate', input]); return { status: 'candidate-healthy' }; },
    async buildPackageUpdate() { return { status: 'built' }; },
    async promotePackageUpdate(input) { calls.push(['promote', input]); return { snapshotPath: candidateDir, status: 'snapshot-promoted' }; },
    async rollbackPackageUpdate(input) { calls.push(['rollback', input]); return { status: 'installed-restored' }; },
    async snapshotPackage(input) { return snapshotResult(input); },
    async stagePackageUpdate() { return { snapshotPath: '/state/candidate', status: 'staged' }; },
    async status() { return agentStatus(); },
  };
  const catalogService = { platformVersion: PLATFORM_VERSION, async downloadCandidate() { return { ...candidatePackage, cleanup() {}, packageDigest: candidateDigest, source }; } };
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const service = new AppPackageService({ agent, appsDir: v2AppsDir, catalogService, store });
  await service.installPackage('stirling-pdf', STIRLING_SETUP);
  const comparison = await service.preparePackageUpdate('stirling-pdf');
  const result = await service.stagePackageUpdate('stirling-pdf', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('stirling-pdf'));
  assert.equal(result.operation.status, 'succeeded');
  assert.equal(result.operation.stage, 'completed');
  assert.equal(store.getAppInstanceByPackageId('stirling-pdf').packageVersion, CANDIDATE_VERSION);
  assert.equal(store.getAppInstanceByPackageId('stirling-pdf').packageDigest, candidateDigest);
  assert.equal(calls[0][0], 'activate');
  assert.equal(calls[1][0], 'promote');
  assert.equal(calls[1][1].rollbackSafe, true);
  store.close();
});

// Every other update test in this file deletes the candidate's privacy review
// before updating, which is exactly what hid this: a reviewed official candidate
// could never be staged. The review names the commit it was authored against,
// while the update path resolves the catalog branch for real, and the binding
// required the two to be equal â€” impossible for a file that lives inside the
// commit it would have to name. This keeps the review, and gives the candidate a
// source revision that differs from the one the review declares, which is the
// only shape the catalog can ever produce.
test('an official candidate that ships a privacy review updates and keeps its reviewed posture', async () => {
  const root = await tempStateDir();
  const candidateDir = path.join(root, 'candidate');
  await fsp.cp(path.join(v2AppsDir, 'stirling-pdf'), candidateDir, { recursive: true });
  const manifestPath = path.join(candidateDir, 'manifest.json');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  await fsp.writeFile(manifestPath, `${JSON.stringify({ ...manifest, version: CANDIDATE_VERSION }, null, 2)}\n`);
  // Re-stamp the review the way publishing a package does: packageVersion is
  // hashed, packageDigest is placeholdered before hashing and so settles in one
  // pass. The declared revision is left alone on purpose.
  const reviewPath = path.join(candidateDir, 'privacy-review.json');
  const review = JSON.parse(await fsp.readFile(reviewPath, 'utf8'));
  review.scope.packageVersion = CANDIDATE_VERSION;
  await fsp.writeFile(reviewPath, `${JSON.stringify(review, null, 2)}\n`);
  review.scope.packageDigest = digestAppPackage(candidateDir);
  await fsp.writeFile(reviewPath, `${JSON.stringify(review, null, 2)}\n`);
  const candidatePackage = readAppPackageManifest(candidateDir);
  const candidateDigest = digestAppPackage(candidateDir);
  assert.notEqual(review.scope.source.revision, 'c'.repeat(40));
  const source = { kind: 'official-git', path: 'apps/stirling-pdf', repository: 'https://github.com/rpuls/my-own-suite', revision: 'c'.repeat(40), trust: 'mos-reviewed' };
  const snapshotDir = path.join(root, 'snapshots', 'installed');
  const agent = {
    async activatePackageUpdate() { return { status: 'candidate-healthy' }; },
    async buildPackageUpdate() { return { status: 'built' }; },
    async promotePackageUpdate() {
      await fsp.rm(snapshotDir, { force: true, recursive: true });
      await fsp.cp(candidateDir, snapshotDir, { recursive: true });
      return { snapshotPath: snapshotDir, status: 'snapshot-promoted' };
    },
    async rollbackPackageUpdate() { throw new Error('rollback must not run for a healthy candidate'); },
    async snapshotPackage() {
      await fsp.cp(path.join(v2AppsDir, 'stirling-pdf'), snapshotDir, { recursive: true });
      return { snapshotPath: snapshotDir };
    },
    async stagePackageUpdate() { return { snapshotPath: '/state/candidate', status: 'staged' }; },
    async status() { return agentStatus(); },
  };
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const service = new AppPackageService({
    agent,
    appsDir: v2AppsDir,
    catalogService: { advisoriesFor: () => [], platformVersion: PLATFORM_VERSION, async downloadCandidate() { return { ...candidatePackage, cleanup() {}, packageDigest: candidateDigest, source }; }, updateFor: () => null },
    store,
  });
  await service.installPackage('stirling-pdf', STIRLING_SETUP);

  const comparison = await service.preparePackageUpdate('stirling-pdf');
  assert.equal(comparison.updateStatus, 'update-available');
  // The candidate's posture is read from its own shipped review, not degraded to
  // review-required because the revision differs.
  assert.equal(comparison.candidate.privacy.status, 'reviewed');
  assert.equal(comparison.candidate.privacy.posture, review.posture);

  const result = await service.stagePackageUpdate('stirling-pdf', { confirmationToken: comparison.confirmationToken }, requestContext().publicUrlFor('stirling-pdf'));
  assert.equal(result.operation.status, 'succeeded');
  const updated = store.getAppInstanceByPackageId('stirling-pdf');
  assert.equal(updated.packageVersion, CANDIDATE_VERSION);
  assert.equal(updated.packageDigest, candidateDigest);
  assert.equal(updated.privacyStatus, 'reviewed');
  assert.equal(updated.privacyPosture, review.posture);
  store.close();
});

// Homepage on the agent's own services document, where adding a tile that
// already exists changes nothing, exactly as on a server.
function homepageOnRealDocument() {
  const homepage = {
    content: '- Office: []\n',
    outage: null,
    async read() { return { content: homepage.content, file: 'services.template.yaml', revision: revisionFor(homepage.content) }; },
    async addManagedApp({ entry, requestId }) { return homepage.write(addEntry(homepage.content, entry, { id: requestId, managed: true })); },
    async reconcileUrls({ entries }) { return homepage.write(reconcileManagedUrls(homepage.content, entries)); },
    write(mutation) {
      if (homepage.outage) throw homepage.outage;
      homepage.content = mutation.content;
      return { changed: mutation.changed, file: 'services.template.yaml', revision: revisionFor(mutation.content) };
    },
    tiles() {
      return YAML.parse(homepage.content).flatMap((group) => Object.values(group).flat()).map((service) => {
        const [name, config] = Object.entries(service)[0];
        return { name, ...config };
      });
    },
  };
  return homepage;
}

// Radicale on Homepage, with a published update that changes only its calendar widget.
async function radicaleUpdateOnHomepage(homepage) {
  const root = await tempStateDir();
  const candidateDir = path.join(root, 'candidate');
  await fsp.cp(path.join(v2AppsDir, 'radicale'), candidateDir, { recursive: true });
  const manifestPath = path.join(candidateDir, 'manifest.json');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  const candidateWidget = { ...manifest.homepage.widget, maxEvents: manifest.homepage.widget.maxEvents + 1 };
  await fsp.writeFile(manifestPath, `${JSON.stringify({ ...manifest, homepage: { ...manifest.homepage, widget: candidateWidget }, version: CANDIDATE_VERSION }, null, 2)}\n`);
  await fsp.rm(path.join(candidateDir, 'privacy-review.json'), { force: true });
  const candidatePackage = readAppPackageManifest(candidateDir);
  const candidateDigest = digestAppPackage(candidateDir);
  const source = { kind: 'official-git', path: 'apps/radicale', repository: 'https://github.com/rpuls/my-own-suite', revision: 'c'.repeat(40), trust: 'mos-reviewed' };
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const service = new AppPackageService({
    agent: {
      async activatePackageUpdate() { return { status: 'candidate-healthy' }; },
      async apply(input) { return { appHost: input.appHost, publicUrl: input.publicUrl, status: 'applied', steps: [] }; },
      async buildPackageUpdate() { return { status: 'built' }; },
      async checkHealth() { return { status: 'healthy' }; },
      async promotePackageUpdate() { return { snapshotPath: candidateDir, status: 'snapshot-promoted' }; },
      async rollbackPackageUpdate() { throw new Error('rollback must not run for a healthy candidate'); },
      async snapshotPackage(input) { return snapshotResult(input); },
      async stagePackageUpdate() { return { snapshotPath: '/state/candidate', status: 'staged' }; },
      async status() { return agentStatus(); },
    },
    appsDir: v2AppsDir,
    catalogService: { platformVersion: PLATFORM_VERSION, async downloadCandidate() { return { ...candidatePackage, cleanup() {}, packageDigest: candidateDigest, source }; } },
    store,
  });
  const urls = { ...requestContext().publicUrlFor('radicale'), homepageService: homepage };
  await service.installPackage('radicale', { config: { adminPassword: 'calendar passphrase', adminUsername: 'owner', calendarName: 'Family' } });
  await service.applyPackageRuntime('radicale', urls);
  await service.addPackageToHomepage('radicale', homepage, urls);
  const { id } = store.getAppInstanceByPackageId('radicale');
  const comparison = await service.preparePackageUpdate('radicale');
  return {
    candidateWidget,
    id,
    service,
    store,
    tiles: () => homepage.tiles().filter((tile) => tile.mos.id === id),
    update: () => service.stagePackageUpdate('radicale', { confirmationToken: comparison.confirmationToken }, urls),
  };
}

test('an app update refreshes its Homepage widget', async (t) => {
  const radicale = await radicaleUpdateOnHomepage(homepageOnRealDocument());
  t.after(() => radicale.store.close());

  const result = await radicale.update();

  assert.deepEqual(result.homepage, { status: 'applied' });
  const [tile, ...duplicates] = radicale.tiles();
  assert.equal(duplicates.length, 0);
  assert.equal(tile.widget.maxEvents, radicale.candidateWidget.maxEvents);
  assert.match(tile.widget.integrations[0].url, /^https:\/\/radicale\.example\.test\/__mos\/ical\/[A-Za-z0-9_-]{40,}$/u);
  assert.equal(homepageProjectionApplied(radicale.service.renderedProjections(radicale.store.getAppInstanceByPackageId('radicale'))), true);
});

test('a Homepage outage does not roll back a healthy update', async (t) => {
  const homepage = homepageOnRealDocument();
  const radicale = await radicaleUpdateOnHomepage(homepage);
  t.after(() => radicale.store.close());
  const tilesBefore = radicale.tiles();
  homepage.outage = Object.assign(new Error('Homepage system agent is unavailable.'), { code: 'HOMEPAGE_AGENT_UNAVAILABLE', statusCode: 503 });

  const result = await radicale.update();

  assert.equal(result.operation.status, 'succeeded');
  assert.deepEqual(result.homepage, { errorCode: 'HOMEPAGE_AGENT_UNAVAILABLE', status: 'failed' });
  const updated = radicale.store.getAppInstanceByPackageId('radicale');
  assert.equal(updated.packageVersion, CANDIDATE_VERSION);
  assert.equal(updated.updateRecoveryState, 'none');
  assert.deepEqual(radicale.tiles(), tilesBefore);
});

test('startup classifies every interrupted update boundary into an actionable recovery state', async () => {
  const cases = [
    ['candidate-verified', 'retry-safe'],
    ['candidate-staged', 'retry-safe'],
    // The runtime swap happens between the candidate-built and candidate-healthy
    // writes, so a crash at candidate-built may already have the candidate
    // serving. Restoring the recorded runtime is safe in either case; calling it
    // retry-safe was only sometimes true.
    ['candidate-built', 'rollback-required'],
    ['candidate-healthy', 'rollback-required'],
    ['snapshot-promoted', 'commit-required'],
  ];
  for (const [stage, expectedState] of cases) {
    const root = await tempStateDir();
    const store = new SuiteManagerStore(root);
    const service = new AppPackageService({ agent: { async snapshotPackage(input) { return snapshotResult(input); }, async status() { return agentStatus(); } }, appsDir: v2AppsDir, store });
    await service.installPackage('stirling-pdf', STIRLING_SETUP);
    const instance = store.getAppInstanceByPackageId('stirling-pdf');
    const operationId = `interrupted-${stage}`;
    store.beginAppUpdate({
      at: '2026-07-14T00:00:00.000Z',
      candidateDigest: `sha256:${'b'.repeat(64)}`,
      expectedInstalledDigest: instance.packageDigest,
      instanceId: instance.id,
      operationId,
    });
    if (stage !== 'candidate-verified') store.advanceAppUpdate({ instanceId: instance.id, operationId, stage });

    const [recovery] = await service.recoverInterruptedUpdates();
    assert.equal(recovery.recoveryState, expectedState);
    assert.equal(store.getAppOperation(operationId).status, 'failed');
    assert.equal(store.getAppInstanceByPackageId('stirling-pdf').updateRecoveryState, expectedState);
    store.close();
  }
});

test('a malformed privacy review refuses the install with a 409', async (t) => {
  const root = await tempStateDir();
  const appsDir = path.join(root, 'apps');
  await fsp.cp(path.join(v2AppsDir, 'stirling-pdf'), path.join(appsDir, 'stirling-pdf'), { recursive: true });
  await fsp.writeFile(path.join(appsDir, 'stirling-pdf', 'privacy-review.json'), '{ not json');
  const store = new SuiteManagerStore(path.join(root, 'state'));
  t.after(() => store.close());
  const service = new AppPackageService({ agent: { async snapshotPackage(input) { return snapshotResult(input); }, async status() { return agentStatus(); } }, appsDir, store });
  await assert.rejects(
    () => service.installPackage('stirling-pdf', STIRLING_SETUP),
    (error) => error.code === 'APP_PACKAGE_INVALID' && error.statusCode === 409,
  );
});

test('snapshot failure leaves no app configuration or install record', async () => {
  const stateDir = await tempStateDir();
  const store = new SuiteManagerStore(stateDir);
  const service = new AppPackageService({
    agent: {
      async snapshotPackage() {
        throw Object.assign(new Error('digest mismatch'), { code: 'APP_PACKAGE_DIGEST_MISMATCH' });
      },
      async status() { return agentStatus(); },
    },
    appsDir: v2AppsDir,
    store,
  });

  await assert.rejects(service.installPackage('seafile', {
    adminEmail: 'owner@example.test',
    adminPassword: 'not-a-real-secret',
  }), { code: 'APP_PACKAGE_DIGEST_MISMATCH' });
  assert.equal(store.getAppInstanceByPackageId('seafile'), null);
  assert.deepEqual(await fsp.readdir(path.join(stateDir, 'app-secrets')).catch(() => []), []);

  store.close();
});

test('a package without health.page is checked by its health URL and address alone, as before', async () => {
  const checks = [];
  const appAgent = {
    async snapshotPackage(input) { return snapshotResult(input); },
    async checkHealth(input) { checks.push(input); return { status: 'healthy' }; },
    async status() { return agentStatus(); },
  };
  const store = new SuiteManagerStore(await tempStateDir());
  const service = new AppPackageService({ agent: appAgent, appsDir: v2AppsDir, store });
  await service.installPackage('stirling-pdf', STIRLING_SETUP);

  await service.probeHealth('stirling-pdf');
  assert.deepEqual(Object.keys(checks[0]).sort(), ['health', 'packageId']);
  assert.deepEqual(service.readinessAddressOf('stirling-pdf', 'https://stirling-pdf.example.test/'), { publicUrl: 'https://stirling-pdf.example.test/' });

  store.close();
});

test('a package with health.page is ready only once that page loads at the app\'s own address', async () => {
  const store = new SuiteManagerStore(await tempStateDir());
  const address = { host: 'home.example.test', kind: 'domain', scheme: 'https' };
  const suiteAddress = { read: () => address, readOrNull: () => address };
  const service = new AppPackageService({ agent: { async snapshotPackage(input) { return snapshotResult(input); }, async status() { return agentStatus(); } }, appsDir: v2AppsDir, store, suiteAddress });
  await service.installPackage('stirling-pdf', STIRLING_SETUP);
  const instance = store.getAppInstanceByPackageId('stirling-pdf');
  const installed = service.installedPackageFor(instance);
  const withPage = { ...installed, manifest: { ...installed.manifest, health: { ...installed.manifest.health, page: '/login' } } };

  assert.equal(service.readinessCheck(instance, withPage).page, 'https://stirling-pdf.example.test/login');
  assert.equal(service.landingPageOf('stirling-pdf', withPage.manifest, 'http://pdf.mos.home/'), 'http://pdf.mos.home/login');

  store.close();
});

test('public URL reconciliation reapplies installed app routes and Homepage app entries', async () => {
  const calls = [];
  const appAgent = {
    async snapshotPackage(input) { return snapshotResult(input); },
    async apply(input) {
      calls.push(input);
      return { appHost: input.appHost, publicUrl: input.publicUrl, status: 'applied', steps: [] };
    },
    async checkHealth() {
      return { status: 'healthy' };
    },
    async status() { return agentStatus(); },
  };
  const homepageCalls = [];
  const homepageService = {
    async addManagedApp(body) {
      homepageCalls.push(['add', body.entry]);
      return { changed: true, revision: 'sha256:next' };
    },
    async read() {
      return { content: '[]', revision: 'sha256:current' };
    },
    async reconcileUrls(body) {
      homepageCalls.push(['reconcile', body.entries]);
      return { changed: true, revision: 'sha256:reconciled' };
    },
  };
  const store = new SuiteManagerStore(await tempStateDir());
  const service = new AppPackageService({ agent: appAgent, appsDir: v2AppsDir, store });

  await service.installPackage('stirling-pdf', STIRLING_SETUP);
  await service.applyPackageRuntime('stirling-pdf', {
    appHost: 'stirling-pdf.mos.home',
    baseHost: 'mos.home',
    publicUrl: 'http://stirling-pdf.mos.home/',
    scheme: 'http',
  });
  await service.addPackageToHomepage('stirling-pdf', homepageService, {
    appHost: 'stirling-pdf.mos.home',
    baseHost: 'mos.home',
    publicUrl: 'http://stirling-pdf.mos.home/',
    scheme: 'http',
  });

  await service.reconcilePublicUrls(homepageService, requestContext());

  assert.equal(calls.at(-1).appHost, 'stirling-pdf.example.test');
  assert.equal(calls.at(-1).publicUrl, 'https://stirling-pdf.example.test/');
  // No href travels with a reconciled tile: it is derived from the entry id, so
  // the dashboard is correct through whichever door the visitor arrives by.
  assert.deepEqual(homepageCalls.at(-1)[1], [{ id: store.getAppInstanceByPackageId('stirling-pdf').id }]);
  assert.deepEqual(service.appTileIconMoves(), [{
    from: 'stirling-pdf',
    id: store.getAppInstanceByPackageId('stirling-pdf').id,
    to: '/suite-manager/api/apps/packages/stirling-pdf/icon',
  }], 'the move to the package icon comes from the snapshot, whatever the re-apply has done');

  store.close();
});

test('public URL reconciliation keeps Homepage regeneration separate from per-app runtime failures', async () => {
  const appAgent = {
    async snapshotPackage(input) { return snapshotResult(input); },
    async apply(input) {
      if (input.packageId === 'vaultwarden' && input.publicUrl.startsWith('https://')) {
        throw Object.assign(new Error('missing secret'), { code: 'APP_SECRET_UNAVAILABLE' });
      }
      return { appHost: input.appHost, publicUrl: input.publicUrl, status: 'applied', steps: [] };
    },
    async checkHealth() {
      return { status: 'healthy' };
    },
    async status() { return agentStatus(); },
  };
  const homepageCalls = [];
  const homepageService = {
    async addManagedApp(body) {
      return { changed: true, revision: 'sha256:next', requestId: body.requestId };
    },
    async read() {
      return { content: '[]', revision: 'sha256:current' };
    },
    async reconcileUrls(body) {
      homepageCalls.push(body.entries);
      return { changed: true, revision: 'sha256:reconciled' };
    },
  };
  const store = new SuiteManagerStore(await tempStateDir());
  const service = new AppPackageService({ agent: appAgent, appsDir: v2AppsDir, store });

  for (const packageId of ['stirling-pdf', 'vaultwarden']) {
    await service.installPackage(packageId, packageId === 'stirling-pdf' ? STIRLING_SETUP : {});
    await service.applyPackageRuntime(packageId, {
      appHost: `${packageId}.mos.home`,
      baseHost: 'mos.home',
      publicUrl: `http://${packageId}.mos.home/`,
      scheme: 'http',
    });
    await service.addPackageToHomepage(packageId, homepageService, {
      appHost: `${packageId}.mos.home`,
      baseHost: 'mos.home',
      publicUrl: `http://${packageId}.mos.home/`,
      scheme: 'http',
    });
  }

  const queues = [];
  const result = await service.reconcilePublicUrls(homepageService, requestContext(), { onApp: (queue) => queues.push(queue) });

  assert.equal(result.status, 'partial');
  assert.deepEqual(queues.map((queue) => queue.map((entry) => entry.state)), [['rebuilding', 'waiting'], ['done', 'rebuilding'], ['done', 'failed']]);
  assert.deepEqual(homepageCalls.at(-1).map((entry) => entry.id).sort(), ['stirling-pdf', 'vaultwarden']
    .map((packageId) => store.getAppInstanceByPackageId(packageId).id).sort());
  assert.equal(result.runtime.find((item) => item.packageId === 'stirling-pdf').status, 'applied');
  assert.equal(result.runtime.find((item) => item.packageId === 'vaultwarden').status, 'failed');
  assert.equal(result.runtime.find((item) => item.packageId === 'vaultwarden').errorCode, 'APP_SECRET_UNAVAILABLE');

  store.close();
});

test('public URL reconciliation keeps disabled apps out of runtime reapply', async () => {
  const calls = [];
  const appAgent = {
    async snapshotPackage(input) { return snapshotResult(input); },
    async apply(input) {
      calls.push(input);
      return { status: 'applied', steps: [] };
    },
    async status() { return agentStatus(); },
    async stop() {
      return { status: 'stopped', steps: [] };
    },
  };
  const homepageService = {
    async read() {
      return { content: '[]', revision: 'sha256:current' };
    },
    async reconcileUrls(body) {
      return { changed: false, entries: body.entries };
    },
  };
  const store = new SuiteManagerStore(await tempStateDir());
  const service = new AppPackageService({ agent: appAgent, appsDir: v2AppsDir, store });

  await service.installPackage('stirling-pdf', STIRLING_SETUP);
  await service.disablePackage('stirling-pdf', homepageService);
  await service.reconcilePublicUrls(homepageService, requestContext());

  assert.equal(calls.length, 0);

  store.close();
});

test('integration lifecycle recovers provider restart and reports disabled/uninstalled relationships truthfully', async () => {
  const calls = [];
  const appAgent = {
    async snapshotPackage(input) { return snapshotResult(input); },
    async apply(input) {
      calls.push(['apply', input.packageId]);
      return { status: 'applied', steps: [] };
    },
    async checkHealth() {
      return { status: 'healthy' };
    },
    async connectNetwork(input) {
      calls.push(['connectNetwork', input.consumerPackageId, input.providerPackageId, input.providerServices]);
      return { status: 'connected' };
    },
    async remove(input) {
      calls.push(['remove', input.packageId]);
      return { status: 'removed', steps: [] };
    },
    async status() { return agentStatus(); },
    async stop(input) {
      calls.push(['stop', input.packageId]);
      return { status: 'stopped', steps: [] };
    },
  };
  const homepageService = {
    async read() {
      return { content: '[]', revision: 'sha256:current' };
    },
    async removeLink() {
      throw new Error('OnlyOffice should not have a Homepage shortcut to remove.');
    },
  };

  const store = new SuiteManagerStore(await tempStateDir());
  const service = new AppPackageService({ agent: appAgent, appsDir: v2AppsDir, store });

  await service.installPackage('seafile', {
    adminEmail: 'owner@example.test',
    adminPassword: 'not-a-real-secret',
  });
  await service.installPackage('onlyoffice');
  await service.applyPackageRuntime('seafile', requestContext().publicUrlFor('seafile'));
  await service.applyPackageRuntime('onlyoffice', requestContext().publicUrlFor('onlyoffice'));
  await service.connectPackages({
    consumerPackageId: 'seafile',
    providerCapabilityId: 'documentEditor',
    providerPackageId: 'onlyoffice',
    requestContext: requestContext(),
    slotId: 'documentEditor',
  });

  assert.equal(store.getAppIntegrations()[0].status, 'active');
  assert.equal(calls.filter((call) => call[0] === 'connectNetwork').length, 1);

  await service.restartPackageRuntime('onlyoffice', requestContext());
  assert.equal(store.getAppIntegrations()[0].status, 'active');
  assert.equal(calls.filter((call) => call[0] === 'connectNetwork').length, 2);
  assert.deepEqual(
    calls.filter((call) => call[0] === 'apply').map((call) => call[1]).slice(-2),
    ['onlyoffice', 'seafile'],
  );

  await service.disablePackage('onlyoffice', homepageService);
  assert.equal(store.getAppIntegrations()[0].status, 'degraded');
  assert.equal(store.getAppIntegrations()[0].lastErrorCode, 'APP_INTEGRATION_APP_DISABLED');
  assert.equal(store.getAppInstanceByPackageId('seafile').status, 'installed');

  await service.enablePackage('onlyoffice', requestContext());
  assert.equal(store.getAppIntegrations()[0].status, 'active');

  const uninstalled = await service.uninstallPackage('onlyoffice', homepageService);
  assert.equal(uninstalled.homepage.skipped, true);
  assert.equal(uninstalled.instance, null);
  assert.equal(store.getAppIntegrations().length, 0);
  assert.equal(store.getAppInstanceByPackageId('onlyoffice'), null);
  assert.equal(store.getAppInstanceByPackageId('seafile').status, 'installed');
  assert.doesNotMatch(JSON.stringify(store.getAppIntegrations()), /not-a-real-secret/u);

  store.close();
});


// --- the two update channels -------------------------------------------------
//
// An official app installs from `apps/<id>` in this box's own checkout, so these
// build a checkout of their own and vary what it holds against what the catalog
// offers. `appsDir` is the whole of the local channel: no branch is named
// anywhere, which is what makes the behaviour identical on every update track.

async function checkoutAppsDir(root, { version = '1.1.0', id = 'notes', broken = false } = {}) {
  const appsDir = path.join(root, 'checkout-apps');
  const packageDir = path.join(appsDir, id);
  await fsp.mkdir(packageDir, { recursive: true });
  const manifest = {
    manifestVersion: 1,
    category: 'test',
    health: { type: 'http', url: 'http://notes:8080/health' },
    id,
    minimumMosVersion: '0.1.0',
    name: 'Notes',
    resources: { services: { notes: { dockerfile: 'Dockerfile', internalPort: 8080, volumes: ['notes-data:/data'] } } },
    routes: [{ host: 'notes', service: 'notes' }],
    setup: { fields: [] },
    summary: 'Notes.',
    version,
    // A manifest missing its required services is the "broken package" case: the
    // app list already reports it, and it must never be offered as an update.
    ...(broken ? { resources: { services: {} } } : {}),
  };
  await fsp.writeFile(path.join(packageDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await fsp.writeFile(path.join(packageDir, 'Dockerfile'), 'FROM scratch\n');
  return { appsDir, packageDir };
}

function checkoutAgent(appsDir) {
  return {
    async activatePackageUpdate() { return { status: 'candidate-healthy' }; },
    async buildPackageUpdate() { return { steps: ['candidate-built'] }; },
    async promotePackageUpdate() { return { snapshotPath: path.join(appsDir, 'notes'), status: 'snapshot-promoted' }; },
    async rollbackPackageUpdate() { return { status: 'installed-restored' }; },
    async snapshotPackage(input) { return { snapshotPath: path.join(appsDir, input.packageId) }; },
    async stagePackageUpdate() { return { snapshotPath: '/state/candidate', steps: ['staged'] }; },
    async status() { return agentStatus(); },
  };
}

// A catalog answering the way OfficialCatalogService does, for a package it
// offers at `catalogVersion`. `null` is a catalog that has never been fetched.
function catalogStub(catalogVersion, downloads = []) {
  return {
    advisoriesFor: () => [],
    platformVersion: PLATFORM_VERSION,
    async downloadCandidate(packageId) {
      downloads.push(packageId);
      throw new Error('the catalog channel should not have been asked for these bytes');
    },
    updateFor(packageId, instance) {
      if (!catalogVersion) return { available: null, installed: null, status: 'unavailable' };
      return {
        available: {
          compatibility: 'compatible',
          minimumMosVersion: '0.1.0',
          packageDigest: 'sha256:catalog',
          packageVersion: catalogVersion,
          path: `apps/${packageId}`,
          privacy: { status: 'reviewed' },
          sourceChannel: 'catalog',
          sourceRevision: 'a'.repeat(40),
        },
        installed: instance ? { packageDigest: instance.packageDigest, packageVersion: instance.packageVersion } : null,
        status: 'update-available',
      };
    },
  };
}

// Installs the checkout's package at `installedVersion`, then moves the checkout
// on to `version`, which is what a platform update to a branch ahead of the
// catalog does to a box.
async function installedFromCheckout(root, store, { installedVersion = '1.0.0', version = '1.1.0', catalogVersion = null, broken = false } = {}) {
  const downloads = [];
  const { appsDir, packageDir } = await checkoutAppsDir(root, { version: installedVersion });
  const service = new AppPackageService({
    agent: checkoutAgent(appsDir),
    appsDir,
    catalogService: catalogStub(catalogVersion, downloads),
    store,
  });
  await service.installPackage('notes');
  const manifestPath = path.join(packageDir, 'manifest.json');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  const moved = broken ? { ...manifest, version, resources: { services: {} } } : { ...manifest, appVersion: '2.0', version };
  await fsp.writeFile(manifestPath, `${JSON.stringify(moved, null, 2)}\n`);
  return { downloads, service };
}

test('a package newer in this box’s checkout than in the published catalog is what gets offered, and its bytes never come from the network', async (t) => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  t.after(() => store.close());
  // The catalog is behind, exactly as `main` is behind a branch under test.
  const { downloads, service } = await installedFromCheckout(root, store, { catalogVersion: '1.0.0', installedVersion: '1.0.0', version: '1.1.0' });

  const app = service.listPackages().find((entry) => entry.id === 'notes');
  assert.equal(app.catalogUpdate.status, 'update-available');
  assert.equal(app.catalogUpdate.available.packageVersion, '1.1.0');
  assert.equal(app.catalogUpdate.available.appVersion, '2.0');
  assert.equal(app.catalogUpdate.available.sourceChannel, 'checkout');
  // No fetched revision exists for bytes that were already here.
  assert.equal(app.catalogUpdate.available.sourceRevision, null);

  const candidate = await service.downloadUpdateCandidate(store.getAppInstanceByPackageId('notes'));
  t.after(() => candidate.cleanup());
  assert.equal(candidate.manifest.version, '1.1.0');
  assert.equal(candidate.source.trust, 'mos-reviewed');
  // The candidate is a copy, not the checkout itself, so a platform update
  // landing mid-transaction cannot move the bytes under a recorded digest.
  assert.notEqual(candidate.packageDir, path.join(root, 'checkout-apps', 'notes'));
  assert.equal(candidate.packageDigest, digestAppPackage(candidate.packageDir));
  assert.deepEqual(downloads, []);
});

test('a checkout level with the catalog changes nothing: the catalog still answers and still supplies the bytes', async (t) => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  t.after(() => store.close());
  // Equal versions are the ordinary case on the main and stable tracks. Ties go
  // to the catalog so those boxes keep the path they already had.
  const { downloads, service } = await installedFromCheckout(root, store, { catalogVersion: '1.1.0', installedVersion: '1.0.0', version: '1.1.0' });

  const app = service.listPackages().find((entry) => entry.id === 'notes');
  assert.equal(app.catalogUpdate.available.sourceChannel, 'catalog');
  assert.equal(app.catalogUpdate.available.sourceRevision, 'a'.repeat(40));

  // The stub refuses to serve bytes, which is how this proves which channel was
  // asked: reaching it at all is the assertion.
  await assert.rejects(() => service.downloadUpdateCandidate(store.getAppInstanceByPackageId('notes')));
  assert.deepEqual(downloads, ['notes']);
});

test('a box that has never reached the catalog can still update to what it is carrying', async (t) => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  t.after(() => store.close());
  // catalogVersion null is an empty catalog cache: a fresh install, or a box
  // with no route to GitHub. Before the checkout channel existed this offered
  // nothing at all.
  const { downloads, service } = await installedFromCheckout(root, store, { catalogVersion: null, installedVersion: '1.0.0', version: '1.1.0' });

  const app = service.listPackages().find((entry) => entry.id === 'notes');
  assert.equal(app.catalogUpdate.status, 'update-available');
  assert.equal(app.catalogUpdate.available.packageVersion, '1.1.0');
  assert.deepEqual(downloads, []);
});

test('a checkout package whose manifest does not validate is offered by neither channel', async (t) => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  t.after(() => store.close());
  // Newer by version, and broken, so only the validity check can be what stops
  // it. Replacing a working app with one MOS has said it cannot read is worse
  // than offering no update.
  const { service } = await installedFromCheckout(root, store, { broken: true, catalogVersion: null, installedVersion: '1.0.0', version: '2.0.0' });

  const app = service.listPackages().find((entry) => entry.id === 'notes');
  assert.notEqual(app.catalogUpdate.status, 'update-available');
  assert.equal(service.checkoutUpdateCandidate(store.getAppInstanceByPackageId('notes')), null);
});

test('a checkout behind what is installed never proposes a downgrade', async (t) => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  t.after(() => store.close());
  // Rolling the checkout back - switching to an older branch, or restoring an
  // older release - must not read as an update.
  const { service } = await installedFromCheckout(root, store, { catalogVersion: null, installedVersion: '2.0.0', version: '1.0.0' });

  const app = service.listPackages().find((entry) => entry.id === 'notes');
  assert.notEqual(app.catalogUpdate.status, 'update-available');
  assert.equal(service.checkoutUpdateCandidate(store.getAppInstanceByPackageId('notes')), null);
});

// The version an owner needs is the one the app calls itself, which the manifest
// declares as appVersion. The app list carries it straight from the manifest, so
// every official package shows one and it is never the MOS package version.
test('the app list carries each package\'s declared app version', async () => {
  const root = await tempStateDir();
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const service = new AppPackageService({ agent: externalAgent(root), appsDir: v2AppsDir, store });

  const immich = service.listPackages().find((item) => item.id === 'immich');
  const manifest = JSON.parse(await fsp.readFile(path.join(v2AppsDir, 'immich', 'manifest.json'), 'utf8'));

  assert.equal(immich.appVersion, manifest.appVersion);
  assert.notEqual(immich.appVersion, immich.version);
  store.close();
});

test('an HTTPS-only app on the Easy Door says its certificate is on its way, and elsewhere says where HTTPS comes from', () => {
  const { unmetHostRequirements } = require('../src/apps/host-requirements.cjs');
  const [pending] = unmetHostRequirements({ architectures: null, https: true }, { https: false, httpsPending: true });
  assert.match(pending.reason, /on its way/u);
  const [elsewhere] = unmetHostRequirements({ architectures: null, https: true }, { https: false, httpsPending: false });
  assert.match(elsewhere.reason, /Easy Door or your own domain/u);
});

test('only a package from an added source is held to its minimum MOS, and this server decides whether it meets it', () => {
  const { declaredHostRequirements, unmetHostRequirements } = require('../src/apps/host-requirements.cjs');
  const manifest = { minimumMosVersion: '9.9.9' };
  assert.equal(declaredHostRequirements(manifest).minimumMosVersion, null);
  const external = declaredHostRequirements(manifest, { external: true });
  const [tooOld] = unmetHostRequirements(external, { meetsMinimumMos: () => false });
  assert.equal(tooOld.id, 'mos-version');
  assert.match(tooOld.reason, /needs MOS 9\.9\.9 or newer/u);
  assert.deepEqual(unmetHostRequirements(external, { meetsMinimumMos: () => true }), []);
});

test('a server on a branch track installs an added-source package that names the release it is building toward', async () => {
  const root = await tempStateDir();
  const candidate = await externalCandidate(root, { minimumMosVersion: '9.9.9' });
  const stable = new SuiteManagerStore(path.join(root, 'stable'));
  const onStable = new AppPackageService({ agent: externalAgent(root), appsDir: v2AppsDir, catalogService: { meetsMinimumMos: () => false, platformVersion: PLATFORM_VERSION }, store: stable });
  await assert.rejects(() => onStable.installExternalPackage({ candidate }), (error) => error.code === 'APP_HOST_REQUIREMENT_UNMET' && /needs MOS 9\.9\.9/u.test(error.message));
  stable.close();

  const staging = new SuiteManagerStore(path.join(root, 'staging'));
  const onStaging = new AppPackageService({ agent: externalAgent(root), appsDir: v2AppsDir, catalogService: { meetsMinimumMos: () => true, platformVersion: PLATFORM_VERSION }, store: staging });
  const instance = await onStaging.installExternalPackage({ candidate });
  assert.equal(instance.packageId, 'x-abcdef01-community-notes');
  staging.close();
});

// What a consumer imports from its provider is read on every apply, so a move
// hands it the provider's new address (seen on the lab before: Seafile loading
// ONLYOFFICE's editor from the pre-move host after DNS-01, blocked as mixed content).
test('moving the suite re-resolves what a connected app imports from its provider', async () => {
  const applies = [];
  let connects = 0;
  const agent = {
    async apply(input) { applies.push(input); return { status: 'applied', steps: [] }; },
    async connectNetwork() { connects += 1; return { status: 'connected' }; },
    async snapshotPackage(input) { return snapshotResult(input); },
    async status() { return agentStatus(); },
  };
  const homepageService = {
    async read() { return { content: '[]', revision: 'sha256:current' }; },
    async reconcileUrls(body) { return { changed: false, entries: body.entries }; },
  };
  const store = new SuiteManagerStore(await tempStateDir());
  const service = new AppPackageService({ agent, appsDir: v2AppsDir, store });
  await service.installPackage('seafile', { adminEmail: 'owner@example.test', adminPassword: 'not-a-real-secret' });
  await service.installPackage('onlyoffice');
  await service.applyPackageRuntime('seafile', requestContext().publicUrlFor('seafile'));
  await service.applyPackageRuntime('onlyoffice', requestContext().publicUrlFor('onlyoffice'));
  await service.connectPackages({
    consumerPackageId: 'seafile',
    providerCapabilityId: 'documentEditor',
    providerPackageId: 'onlyoffice',
    requestContext: requestContext(),
    slotId: 'documentEditor',
  });
  const editorUrl = (input) => input.compose.services.find((item) => item.id === 'seafile').environment.ONLYOFFICE_APIJS_URL;
  assert.equal(editorUrl(applies.at(-1)), 'https://onlyoffice.example.test/web-apps/apps/api/documents/api.js');

  const moved = {
    publicUrlFor: (packageId) => ({ appHost: `${packageId}.moved.test`, baseHost: 'moved.test', publicUrl: `https://${packageId}.moved.test/`, scheme: 'https' }),
  };
  const result = await service.reconcilePublicUrls(homepageService, moved);

  assert.equal(result.status, 'applied');
  const seafileApply = applies.filter((input) => input.packageId === 'seafile').at(-1);
  assert.equal(seafileApply.publicUrl, 'https://seafile.moved.test/');
  assert.equal(editorUrl(seafileApply), 'https://onlyoffice.moved.test/web-apps/apps/api/documents/api.js');
  // Re-applying recreated both apps' containers, so the pair is joined again.
  assert.equal(connects, 2);
  assert.deepEqual(result.integrations.map((item) => item.status), ['active']);
  assert.equal(store.getAppIntegrations()[0].status, 'active');
  store.close();
});

// Torture test 2026-12-15: removing ONLYOFFICE left Seafile holding a copy of its
// editor address and a reference to its JWT file, so Seafile kept serving a dead
// editor and every later start failed on the deleted secret.
test('uninstalling a provider re-applies its consumer without the connection, and the consumer keeps starting', async () => {
  const applies = [];
  const agent = {
    async apply(input) { applies.push(input); return { status: 'applied', steps: [] }; },
    async connectNetwork() { return { status: 'connected' }; },
    async remove() { return { status: 'removed', steps: [] }; },
    async snapshotPackage(input) { return snapshotResult(input); },
    async status() { return agentStatus(); },
  };
  const homepageService = { async read() { return { content: '[]', revision: 'sha256:current' }; } };
  const store = new SuiteManagerStore(await tempStateDir());
  const service = new AppPackageService({ agent, appsDir: v2AppsDir, store });
  await service.installPackage('seafile', { adminEmail: 'owner@example.test', adminPassword: 'not-a-real-secret' });
  await service.installPackage('onlyoffice');
  await service.applyPackageRuntime('seafile', requestContext().publicUrlFor('seafile'));
  await service.applyPackageRuntime('onlyoffice', requestContext().publicUrlFor('onlyoffice'));
  await service.connectPackages({ consumerPackageId: 'seafile', providerCapabilityId: 'documentEditor', providerPackageId: 'onlyoffice', requestContext: requestContext(), slotId: 'documentEditor' });
  const seafileEnv = (input) => input.compose.services.find((item) => item.id === 'seafile').environment;
  const connected = seafileEnv(applies.at(-1));
  assert.equal(connected.ONLYOFFICE_APIJS_URL, 'https://onlyoffice.example.test/web-apps/apps/api/documents/api.js');
  assert.ok(connected.ONLYOFFICE_JWT_SECRET);
  const seafile = store.getAppInstanceByPackageId('seafile');
  assert.equal(store.getAppConfig(seafile.id).some((row) => row.key.startsWith('integration')), false, 'nothing of the provider is copied into the consumer');

  const uninstalled = await service.uninstallPackage('onlyoffice', homepageService, requestContext());

  assert.deepEqual(uninstalled.consumers, [{ packageId: 'seafile', status: 'applied' }]);
  const reapplied = seafileEnv(applies.at(-1));
  assert.equal(applies.at(-1).packageId, 'seafile');
  assert.equal(Object.keys(reapplied).some((name) => name.startsWith('ONLYOFFICE_')), false);
  await service.restartPackageRuntime('seafile', requestContext());
  assert.equal(applies.at(-1).packageId, 'seafile');
  store.close();
});

// Stirling PDF as a release that kept a password, updated to the package that retires it.
async function retiringPasswordUpdate(root, agentChanges = {}) {
  const installedDir = path.join(root, 'apps', 'stirling-pdf');
  await fsp.cp(path.join(v2AppsDir, 'stirling-pdf'), installedDir, { recursive: true });
  await fsp.rm(path.join(installedDir, 'privacy-review.json'), { force: true });
  const manifest = JSON.parse(await fsp.readFile(path.join(installedDir, 'manifest.json'), 'utf8'));
  const password = { generated: { bytes: 16, encoding: 'base64url', kind: 'random' }, id: 'adminPassword', label: 'Admin password', required: true, secret: true, type: 'password' };
  await fsp.writeFile(path.join(installedDir, 'manifest.json'), `${JSON.stringify({ ...manifest, setup: { ...manifest.setup, fields: [...manifest.setup.fields, password] } }, null, 2)}\n`);
  const candidateDir = path.join(root, 'candidate');
  await fsp.cp(path.join(v2AppsDir, 'stirling-pdf'), candidateDir, { recursive: true });
  await fsp.rm(path.join(candidateDir, 'privacy-review.json'), { force: true });
  await fsp.writeFile(path.join(candidateDir, 'manifest.json'), `${JSON.stringify({ ...manifest, update: { ...manifest.update, retired: [{ note: 'Your sign-in stays as it is.', setup: 'adminPassword' }] }, version: CANDIDATE_VERSION }, null, 2)}\n`);
  const candidatePackage = readAppPackageManifest(candidateDir);
  const candidateDigest = digestAppPackage(candidateDir);
  const source = { kind: 'official-git', path: 'apps/stirling-pdf', repository: 'https://github.com/rpuls/my-own-suite', revision: 'c'.repeat(40), trust: 'mos-reviewed' };
  const agent = {
    async activatePackageUpdate() { return { status: 'candidate-healthy' }; },
    async buildPackageUpdate() { return { status: 'built' }; },
    async promotePackageUpdate() {
      await fsp.rm(installedDir, { force: true, recursive: true });
      await fsp.cp(candidateDir, installedDir, { recursive: true });
      return { snapshotPath: installedDir, status: 'snapshot-promoted' };
    },
    async rollbackPackageUpdate() { return { status: 'installed-restored' }; },
    async snapshotPackage() { return { snapshotPath: installedDir }; },
    async stagePackageUpdate() { return { snapshotPath: '/state/candidate', status: 'staged' }; },
    async status() { return agentStatus(); },
    ...agentChanges,
  };
  const store = new SuiteManagerStore(path.join(root, 'state'));
  const service = new AppPackageService({
    agent,
    appsDir: path.join(root, 'apps'),
    catalogService: { advisoriesFor: () => [], platformVersion: PLATFORM_VERSION, async downloadCandidate() { return { ...candidatePackage, cleanup() {}, packageDigest: candidateDigest, source }; }, updateFor: () => null },
    store,
  });
  await service.installPackage('stirling-pdf', STIRLING_SETUP);
  const instance = store.getAppInstanceByPackageId('stirling-pdf');
  const secretFile = path.join(service.secretDir, instance.id, 'adminPassword.secret');
  const keys = () => store.getAppConfig(instance.id).map((row) => row.key).sort();
  const update = async () => service.stagePackageUpdate('stirling-pdf', { confirmationToken: (await service.preparePackageUpdate('stirling-pdf')).confirmationToken }, requestContext().publicUrlFor('stirling-pdf'));
  return { instance, keys, secretFile, service, store, update };
}

test('an update that retires a stored password deletes its config row and secret file', async () => {
  const app = await retiringPasswordUpdate(await tempStateDir());
  assert.ok(fs.existsSync(app.secretFile));
  assert.equal((await app.update()).operation.status, 'succeeded');
  assert.deepEqual(app.keys(), ['adminUsername']);
  assert.equal(fs.existsSync(app.secretFile), false);
  app.store.close();
});

test('a rolled-back update keeps the stored password it would have retired', async () => {
  const app = await retiringPasswordUpdate(await tempStateDir(), { async activatePackageUpdate() { throw new Error('candidate did not start'); } });
  await assert.rejects(() => app.update());
  assert.ok(app.keys().includes('adminPassword'));
  assert.ok(fs.existsSync(app.secretFile));
  app.store.close();
});

test('an update finished by startup recovery deletes the stored password it retires', async () => {
  const app = await retiringPasswordUpdate(await tempStateDir());
  const realComplete = app.store.completeAppUpdate.bind(app.store);
  app.store.completeAppUpdate = () => { throw new Error('suite manager terminated'); };
  await assert.rejects(() => app.update());
  app.store.completeAppUpdate = realComplete;
  assert.ok(app.keys().includes('adminPassword'));
  const [recovery] = await app.service.recoverInterruptedUpdates();
  assert.equal(recovery.status, 'committed');
  assert.deepEqual(app.keys(), ['adminUsername']);
  assert.equal(fs.existsSync(app.secretFile), false);
  app.store.close();
});
