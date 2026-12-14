const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { APP_AGENT_CONTRACT_VERSION } = require('../../../shared/app-agent-contract.cjs');
const { compareAppPackages } = require('../src/apps/app-update-comparison.cjs');
const { digestAppPackage } = require('../src/apps/package-contracts.cjs');

// A package is only as trusted as the source it resolved from, and only a
// MOS-reviewed source has had its shipped privacy review reviewed by MOS. The
// fixture defaults to that source; external packages pass EXTERNAL_SOURCE.
const OFFICIAL_SOURCE = Object.freeze({ kind: 'official-git', path: 'apps/example', repository: 'https://github.com/rpuls/my-own-suite', revision: 'a'.repeat(40), trust: 'mos-reviewed' });
const EXTERNAL_SOURCE = Object.freeze({ kind: 'external-git', path: '.mos', repository: 'https://github.com/someone/example', revision: 'b'.repeat(40), trust: 'unverified' });

function appPackage(version, mutate = (manifest) => manifest, source = OFFICIAL_SOURCE) {
  const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-update-compare-'));
  const manifest = mutate({
    manifestVersion: 1,
    category: 'test',
    health: { type: 'http', url: 'http://example:8080/health' },
    id: 'example',
    minimumMosVersion: '0.1.0',
    name: 'Example',
    resources: { services: { example: { dockerfile: 'Dockerfile', internalPort: 8080, volumes: ['data:/data'] } }, },
    routes: [{ host: 'example', port: 8080, service: 'example' }],
    setup: { fields: [{ id: 'account', label: 'Account', redactedLabel: 'Stored on the server', required: true, secret: false, type: 'text' }] },
    summary: 'Example package.',
    version,
  });
  fs.writeFileSync(path.join(packageDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(packageDir, 'Dockerfile'), 'FROM scratch\n');
  return { manifest, packageDigest: digestAppPackage(packageDir), packageDir, source };
}

function writePrivacyReview(appPkg, posture, dimensions, outbound) {
  fs.writeFileSync(path.join(appPkg.packageDir, 'privacy-review.json'), `${JSON.stringify({
    appId: appPkg.manifest.id,
    dimensions,
    evidence: [],
    openQuestions: [],
    ...(outbound ? { outbound } : {}),
    policies: [],
    posture,
    provenance: { method: 'human', model: 'manual-review', modelIdentifierSource: 'user-supplied', repositoryCommit: 'test', skill: 'assess-app-privacy', skillRevision: '1' },
    reviewedAt: '2026-07-01T00:00:00.000Z',
    schemaVersion: 1,
    scope: {
      components: [{ artifact: 'docker.io/example/example:1.0.0', name: 'example', version: '1.0.0' }],
      packageDigest: appPkg.packageDigest,
      packageVersion: appPkg.manifest.version,
      source: appPkg.source,
    },
  }, null, 2)}\n`);
}

// An update is free to drop an architecture, and the host is not something the
// owner can change in response. The preview has to say so, because the only
// other place it surfaces is a build that cannot pull its images.
test('an update that drops this host architecture is unsupported before it is staged', (t) => {
  const installed = appPackage('1.0.0');
  const candidate = appPackage('2.0.0', (manifest) => ({ ...manifest, architectures: ['amd64'] }));
  t.after(() => [installed, candidate].forEach((item) => fs.rmSync(item.packageDir, { force: true, recursive: true })));
  const input = { agentContractVersion: APP_AGENT_CONTRACT_VERSION, candidate, installed, platformVersion: '0.11.0' };
  const refused = compareAppPackages({ ...input, host: { architecture: 'arm64' } });
  assert.equal(refused.compatibility, 'unsupported');
  assert.deepEqual(refused.validation.errors, ['This app runs only on amd64 processors, and this server is arm64.']);
  assert.equal(compareAppPackages({ ...input, host: { architecture: 'amd64' } }).compatibility, 'compatible');
  // An agent that does not recognise its own host leaves the update exactly as
  // it was before this check existed, rather than blocking every declaring
  // package.
  assert.equal(compareAppPackages(input).compatibility, 'compatible');
});

const dropsEverything = (retired) => (manifest) => {
  manifest.setup.fields = [];
  manifest.resources.services.example.volumes = [];
  if (retired) manifest.update = { retired };
  return manifest;
};
const dropped = (comparison) => comparison.changes.filter((change) => ['setup', 'volumes'].includes(change.area));

test('a reviewed update that drops a stored value and a volume applies, and says what happens to each', (t) => {
  const installed = appPackage('1.0.0');
  const candidate = appPackage('2.0.0', dropsEverything([{ note: 'Your sign-in stays as it is.', setup: 'account' }]));
  t.after(() => [installed, candidate].forEach((item) => fs.rmSync(item.packageDir, { force: true, recursive: true })));
  const input = { agentContractVersion: APP_AGENT_CONTRACT_VERSION, candidate, installed, platformVersion: '0.11.0' };
  const comparison = compareAppPackages(input);
  assert.deepEqual(comparison, compareAppPackages(input));
  assert.equal(comparison.compatibility, 'compatible');
  assert.deepEqual(comparison.validation.errors, []);
  assert.deepEqual(dropped(comparison), [
    { area: 'setup', classification: 'automatically-handled', summary: 'Account is no longer used by the new version, so MOS deletes the value it stored. Your sign-in stays as it is.' },
    { area: 'volumes', classification: 'automatically-handled', summary: 'The new version no longer uses the volume data. What is in it stays on this server.' },
  ]);
});

test('an unreviewed update answers for a drop by retiring it, and otherwise the owner is asked', (t) => {
  const installed = appPackage('1.0.0', (manifest) => manifest, EXTERNAL_SOURCE);
  const silent = appPackage('2.0.0', dropsEverything(null), EXTERNAL_SOURCE);
  const retiring = appPackage('2.0.0', dropsEverything([{ setup: 'account' }, { volume: 'data' }]), EXTERNAL_SOURCE);
  t.after(() => [installed, silent, retiring].forEach((item) => fs.rmSync(item.packageDir, { force: true, recursive: true })));
  const compare = (candidate) => compareAppPackages({ agentContractVersion: APP_AGENT_CONTRACT_VERSION, candidate, installed, platformVersion: '0.11.0' });
  assert.equal(compare(silent).compatibility, 'owner-action-required');
  assert.deepEqual(dropped(compare(silent)).map((change) => change.classification), ['operator-action-required', 'operator-action-required']);
  assert.deepEqual(dropped(compare(retiring)).map((change) => change.classification), ['automatically-handled', 'automatically-handled']);
});

test('a volume mounted somewhere else is the same volume, not a dropped one', (t) => {
  const installed = appPackage('1.0.0');
  const candidate = appPackage('2.0.0', (manifest) => {
    manifest.resources.services.example.volumes = ['data:/var/lib/example'];
    return manifest;
  });
  t.after(() => [installed, candidate].forEach((item) => fs.rmSync(item.packageDir, { force: true, recursive: true })));
  const comparison = compareAppPackages({ agentContractVersion: APP_AGENT_CONTRACT_VERSION, candidate, installed, platformVersion: '0.11.0' });
  assert.deepEqual(dropped(comparison), []);
});

test('a field that keeps its id but changes how its value is stored is refused, whatever the package declares', (t) => {
  const installed = appPackage('1.0.0');
  const candidate = appPackage('2.0.0', (manifest) => {
    manifest.setup.fields[0].secret = true;
    manifest.update = { breakingChanges: ['setup'] };
    return manifest;
  });
  t.after(() => [installed, candidate].forEach((item) => fs.rmSync(item.packageDir, { force: true, recursive: true })));
  const comparison = compareAppPackages({ agentContractVersion: APP_AGENT_CONTRACT_VERSION, candidate, installed, platformVersion: '0.11.0' });
  assert.equal(comparison.compatibility, 'unsupported');
  assert.deepEqual(comparison.validation.errors, ['The new version stores Account differently, and MOS cannot carry the value it holds across.']);
});

test('privacy assessments carry their dimensions into both sides of the comparison', (t) => {
  const installed = appPackage('1.0.0');
  const candidate = appPackage('1.1.0');
  writePrivacyReview(installed, 'private-by-default', { accountDependency: 'local-only', confidence: 'verified', dataProcessing: 'local', externalServices: 'none-required', policyExposure: 'self-hosted-software-only', telemetry: 'none-observed' });
  writePrivacyReview(candidate, 'external-dependency', { accountDependency: 'local-only', confidence: 'verified', dataProcessing: 'optional-external', externalServices: 'required', policyExposure: 'upstream-services-involved', telemetry: 'optional' });
  t.after(() => [installed, candidate].forEach((item) => fs.rmSync(item.packageDir, { force: true, recursive: true })));
  const comparison = compareAppPackages({ agentContractVersion: APP_AGENT_CONTRACT_VERSION, candidate, installed, platformVersion: '0.11.0' });
  assert.equal(comparison.installed.privacy.status, 'reviewed');
  assert.equal(comparison.installed.privacy.posture, 'private-by-default');
  assert.equal(comparison.installed.privacy.dimensions.telemetry, 'none-observed');
  assert.equal(comparison.candidate.privacy.status, 'reviewed');
  assert.equal(comparison.candidate.privacy.dimensions.externalServices, 'required');
  const change = comparison.changes.find((item) => item.area === 'privacy');
  assert.match(change.summary, /from private-by-default to external-dependency/u);
});

const LEAVING = { accountDependency: 'local-only', confidence: 'verified', control: 'accepted-by-mos', dataProcessing: 'local', defaultEgress: 'external-contact', policyExposure: 'upstream-services-involved' };
const TILES = { from: 'browser', host: 'tiles.example.net', purpose: 'Map tiles.', receiver: 'Example Maps' };
const MODELS = { from: 'server', host: 'models.example.org', purpose: 'Model downloads.', receiver: 'Example Models' };

test('an update that starts contacting a new outside host carries both lists and asks the owner to review it', (t) => {
  const installed = appPackage('1.0.0');
  const candidate = appPackage('1.1.0');
  writePrivacyReview(installed, 'external-dependency', LEAVING, [TILES]);
  writePrivacyReview(candidate, 'external-dependency', LEAVING, [TILES, MODELS]);
  t.after(() => [installed, candidate].forEach((item) => fs.rmSync(item.packageDir, { force: true, recursive: true })));
  const comparison = compareAppPackages({ agentContractVersion: APP_AGENT_CONTRACT_VERSION, candidate, installed, platformVersion: '0.11.0' });
  assert.deepEqual(comparison.installed.privacy.outbound, [TILES]);
  assert.deepEqual(comparison.candidate.privacy.outbound, [TILES, MODELS]);
  const network = comparison.changes.find((item) => item.area === 'network');
  assert.equal(network.classification, 'operator-action-required');
  assert.match(network.summary, /starts contacting models\.example\.org\./u);
  assert.equal(comparison.compatibility, 'owner-action-required');
});

test('a dropped outside host, or an installed review written before the list, asks nothing of the owner', (t) => {
  const installed = appPackage('1.0.0');
  const dropping = appPackage('1.1.0');
  const listing = appPackage('1.1.0');
  writePrivacyReview(installed, 'external-dependency', LEAVING, [TILES, MODELS]);
  writePrivacyReview(dropping, 'external-dependency', LEAVING, [TILES]);
  t.after(() => [installed, dropping, listing].forEach((item) => fs.rmSync(item.packageDir, { force: true, recursive: true })));
  assert.ok(!compareAppPackages({ agentContractVersion: APP_AGENT_CONTRACT_VERSION, candidate: dropping, installed, platformVersion: '0.11.0' }).changes.some((item) => item.area === 'network'));

  writePrivacyReview(installed, 'external-dependency', LEAVING);
  writePrivacyReview(listing, 'external-dependency', LEAVING, [TILES]);
  const comparison = compareAppPackages({ agentContractVersion: APP_AGENT_CONTRACT_VERSION, candidate: listing, installed, platformVersion: '0.11.0' });
  assert.equal(comparison.installed.privacy.outbound, null, 'an older review never claimed to contact nothing');
  assert.ok(!comparison.changes.some((item) => item.area === 'network'));
});

test('an unverified package cannot present its own privacy review as a MOS review', (t) => {
  const dimensions = { accountDependency: 'local-only', confidence: 'verified', dataProcessing: 'local', externalServices: 'none-required', policyExposure: 'self-hosted-software-only', telemetry: 'none-observed' };
  const installed = appPackage('1.0.0', (manifest) => manifest, EXTERNAL_SOURCE);
  const candidate = appPackage('1.1.0', (manifest) => manifest, EXTERNAL_SOURCE);
  // Both sides ship a review that binds correctly to their own contents and
  // source. The binding is honest; what it is not is a MOS review.
  writePrivacyReview(installed, 'private-by-default', dimensions);
  writePrivacyReview(candidate, 'private-by-default', dimensions);
  t.after(() => [installed, candidate].forEach((item) => fs.rmSync(item.packageDir, { force: true, recursive: true })));
  const comparison = compareAppPackages({ agentContractVersion: APP_AGENT_CONTRACT_VERSION, candidate, installed, platformVersion: '0.11.0' });
  // Out of scope on both sides rather than pending on both sides, so the update
  // preview has no assessment to compare and says so instead of implying one is
  // on its way.
  for (const side of [comparison.installed.privacy, comparison.candidate.privacy]) {
    assert.equal(side.status, 'not-assessed');
    assert.equal(side.posture, null);
    assert.equal(side.dimensions, null);
  }
  assert.equal(comparison.changes.find((item) => item.area === 'privacy'), undefined);
});

test('an unverified update that widens the access it asks for needs explicit consent', (t) => {
  const installed = appPackage('1.0.0', (manifest) => manifest, EXTERNAL_SOURCE);
  const candidate = appPackage('1.1.0', (manifest) => {
    manifest.routes.push({ host: 'example-admin', port: 8081, service: 'example' });
    manifest.resources.services.example.volumes = ['data:/data', 'extra:/extra'];
    return manifest;
  }, EXTERNAL_SOURCE);
  t.after(() => [installed, candidate].forEach((item) => fs.rmSync(item.packageDir, { force: true, recursive: true })));
  const comparison = compareAppPackages({ agentContractVersion: APP_AGENT_CONTRACT_VERSION, candidate, installed, platformVersion: '0.11.0' });
  assert.equal(comparison.updateStatus, 'update-available');
  assert.deepEqual(comparison.permissions.installed, ['route:ext-example', 'volume:data']);
  assert.deepEqual(comparison.permissions.added, ['route:ext-example-admin', 'volume:extra']);
  assert.deepEqual(comparison.permissions.removed, []);
  assert.equal(comparison.compatibility, 'owner-action-required');
  const change = comparison.changes.find((item) => item.area === 'permissions');
  assert.equal(change.classification, 'operator-action-required');
  assert.match(change.summary, /route:ext-example-admin/u);
});

test('the same access increase from the reviewed catalog is reported without demanding consent', (t) => {
  const installed = appPackage('1.0.0');
  const candidate = appPackage('1.1.0', (manifest) => {
    manifest.routes.push({ host: 'example-admin', port: 8081, service: 'example' });
    return manifest;
  });
  t.after(() => [installed, candidate].forEach((item) => fs.rmSync(item.packageDir, { force: true, recursive: true })));
  const comparison = compareAppPackages({ agentContractVersion: APP_AGENT_CONTRACT_VERSION, candidate, installed, platformVersion: '0.11.0' });
  assert.deepEqual(comparison.permissions.added, ['route:example-admin']);
  assert.equal(comparison.changes.find((item) => item.area === 'permissions').classification, 'automatically-handled');
  assert.equal(comparison.compatibility, 'compatible');
});

// Differing contents under the installed version number is not an update and is
// never applied as one, but it is also not a fault to report: the installed
// package came from this box's checkout rather than from the catalog, so the two
// digests were never contracted to match. Downloaded candidate bytes are still
// verified against the signed catalog digest before anything is applied.
test('a candidate that reuses the installed version number is current, and is not offered as an update', (t) => {
  const installed = appPackage('1.0.0');
  const candidate = appPackage('1.0.0', (manifest) => {
    manifest.summary = 'Same version number, different package.';
    return manifest;
  });
  t.after(() => [installed, candidate].forEach((item) => fs.rmSync(item.packageDir, { force: true, recursive: true })));
  const comparison = compareAppPackages({ agentContractVersion: APP_AGENT_CONTRACT_VERSION, candidate, installed, platformVersion: '0.11.0' });
  assert.notEqual(installed.packageDigest, candidate.packageDigest);
  assert.equal(comparison.updateStatus, 'current');
  assert.equal(comparison.compatibility, 'compatible');
  assert.deepEqual(comparison.validation.errors, []);
});

test('an unchanged candidate reports as current rather than as an update', (t) => {
  const installed = appPackage('1.0.0');
  const candidate = appPackage('1.0.0');
  t.after(() => [installed, candidate].forEach((item) => fs.rmSync(item.packageDir, { force: true, recursive: true })));
  const comparison = compareAppPackages({ agentContractVersion: APP_AGENT_CONTRACT_VERSION, candidate, installed, platformVersion: '0.11.0' });
  assert.equal(comparison.updateStatus, 'current');
  assert.deepEqual(comparison.permissions.added, []);
  assert.equal(comparison.compatibility, 'compatible');
});

// The package version says nothing about whether the software the owner uses is
// changing, so the preview carries each manifest's appVersion on both sides. A
// package that moves while the app stays put reports the same version twice; a
// package that declares none reports null, never the package version.
test('an update preview carries the app version each manifest declares on both sides', (t) => {
  const withApp = (appVersion) => (manifest) => ({ ...manifest, appVersion });
  const installed = appPackage('1.0.0', withApp('3.1.0'));
  const moved = appPackage('2.0.0', withApp('3.2.0'));
  const repackaged = appPackage('1.1.0', withApp('3.1.0'));
  const undeclared = appPackage('1.2.0');
  t.after(() => [installed, moved, repackaged, undeclared].forEach((item) => fs.rmSync(item.packageDir, { force: true, recursive: true })));
  const compare = (candidate) => compareAppPackages({ agentContractVersion: APP_AGENT_CONTRACT_VERSION, candidate, installed, platformVersion: '0.19.0' });

  assert.equal(compare(moved).installed.appVersion, '3.1.0');
  assert.equal(compare(moved).candidate.appVersion, '3.2.0');
  assert.equal(compare(repackaged).candidate.appVersion, '3.1.0');
  assert.equal(compare(undeclared).candidate.appVersion, null);
});

test('an update that starts requiring an absent capability is owner-action-required and names what would provide it', () => {
  const installed = appPackage('1.0.0');
  const candidate = appPackage('1.1.0', (manifest) => ({
    ...manifest,
    integrations: { documentArchive: { accepts: [{ protocol: 'paperless-rest', type: 'document-archive' }], title: 'Document archive' } },
    usefulness: { emptyState: 'Connect a document archive.', requiresOneOf: ['document-archive'] },
  }));
  const comparison = compareAppPackages({
    agentContractVersion: APP_AGENT_CONTRACT_VERSION,
    candidate,
    installed,
    peers: {
      providedTypes: ['document-editor'],
      providersByType: { 'document-archive': [{ action: 'update', id: 'paperless-ngx', name: 'Paperless-ngx', version: '2.19.5' }] },
    },
    platformVersion: '0.20.0',
  });

  assert.deepEqual(comparison.requirements, [{
    providers: [{ action: 'update', id: 'paperless-ngx', name: 'Paperless-ngx', version: '2.19.5' }],
    type: 'document-archive',
  }]);
  // Not `unsupported`: the update applies; the missing app is the owner's to deal with.
  assert.equal(comparison.compatibility, 'owner-action-required');
  assert.equal(comparison.updateStatus, 'update-available');
});

test('a requirement an installed app already provides is not reported, and one the installed version already had does not flag the update', () => {
  const requiresArchive = (manifest) => ({
    ...manifest,
    usefulness: { emptyState: 'Connect a document archive.', requiresOneOf: ['document-archive'] },
  });
  const satisfied = compareAppPackages({
    agentContractVersion: APP_AGENT_CONTRACT_VERSION,
    candidate: appPackage('1.1.0', requiresArchive),
    installed: appPackage('1.0.0'),
    peers: { providedTypes: ['document-archive'], providersByType: {} },
    platformVersion: '0.20.0',
  });
  assert.deepEqual(satisfied.requirements, []);
  assert.equal(satisfied.compatibility, 'compatible');

  // Already unmet before the update: still reported, but updating is not what broke it.
  const alreadyUnmet = compareAppPackages({
    agentContractVersion: APP_AGENT_CONTRACT_VERSION,
    candidate: appPackage('1.1.0', requiresArchive),
    installed: appPackage('1.0.0', requiresArchive),
    peers: { providedTypes: [], providersByType: {} },
    platformVersion: '0.20.0',
  });
  assert.deepEqual(alreadyUnmet.requirements, [{ providers: [], type: 'document-archive' }]);
  assert.equal(alreadyUnmet.compatibility, 'compatible');
});

test('a comparison with no peer facts reports no requirements at all', () => {
  const comparison = compareAppPackages({
    agentContractVersion: APP_AGENT_CONTRACT_VERSION,
    candidate: appPackage('1.1.0', (manifest) => ({ ...manifest, usefulness: { emptyState: '', requiresOneOf: ['document-archive'] } })),
    installed: appPackage('1.0.0'),
    platformVersion: '0.20.0',
  });
  assert.deepEqual(comparison.requirements, []);
  assert.equal(comparison.compatibility, 'compatible');
});

test('an update needing a newer MOS is refused unless its minimum is already met', (t) => {
  const installed = appPackage('1.0.0');
  const candidate = appPackage('2.0.0', (manifest) => ({ ...manifest, minimumMosVersion: '0.12.0' }));
  t.after(() => [installed, candidate].forEach((item) => fs.rmSync(item.packageDir, { force: true, recursive: true })));
  const input = { agentContractVersion: APP_AGENT_CONTRACT_VERSION, candidate, installed, platformVersion: '0.11.0' };
  const refused = compareAppPackages(input);
  assert.equal(refused.compatibility, 'unsupported');
  assert.deepEqual(refused.validation.errors, ['Package requires MOS 0.12.0 or newer; current version is 0.11.0.']);
  assert.equal(compareAppPackages({ ...input, minimumMosMet: true }).compatibility, 'compatible');
});

test('a retirement names one thing, and only one this version no longer declares', (t) => {
  const { validateManifestSemantics } = require('../src/apps/manifest-semantics.cjs');
  const withRetired = (retired) => {
    const item = appPackage('2.0.0', (manifest) => ({ ...manifest, update: { retired } }));
    t.after(() => fs.rmSync(item.packageDir, { force: true, recursive: true }));
    return validateManifestSemantics(item.manifest, { packageDir: item.packageDir });
  };
  assert.deepEqual(withRetired([{ note: 'Gone.', setup: 'oldToken' }, { volume: 'cache' }]), []);
  assert.deepEqual(withRetired([{ setup: 'account' }, { volume: 'data' }, { note: 'Nothing named.' }, { setup: 'oldToken' }, { setup: 'oldToken' }]), [
    'update.retired[0] retires the setup "account", which this version still declares.',
    'update.retired[1] retires the volume "data", which this version still declares.',
    'update.retired[2] must name exactly one of: setup, volume.',
    'update.retired[4] retires the setup "oldToken" twice.',
  ]);
});
