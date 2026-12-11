const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  CATALOG_REFRESH_POLICY,
  advisoriesForVersion,
  hostHeldPackages,
  advisoryAffectsVersion,
  canonicalPackagePath,
  collectPackageFiles,
  compareSemver,
  describeRequestedPermissions,
  diffRequestedPermissions,
  derivePrivacyPosture,
  digestAppPackage,
  namespacedPackageId,
  parseNamespacedPackageId,
  validateAdvisory,
  validateAdvisoryIndex,
  validateHostAdvisorySection,
  validateArchitectureCompatibility,
  validateCatalog,
  validateConstrainedCapabilities,
  validateExternalIdentity,
  validatePlatformCompatibility,
  validatePrivacyAssessment,
  validatePrivacyAssessmentDocument,
  validatePrivacyBinding,
  validateSourceIdentity,
  verifySnapshotIdentity,
} = require('../src/apps/package-contracts.cjs');

test('semver comparison orders prereleases and ignores build metadata', () => {
  assert.equal(compareSemver('1.4.0-rc.1', '1.4.0'), -1);
  assert.equal(compareSemver('1.4.0-rc.2', '1.4.0-rc.10'), -1);
  assert.equal(compareSemver('1.4.0-alpha', '1.4.0-beta'), -1);
  assert.equal(compareSemver('1.4.0+build.1', '1.4.0+build.2'), 0);
});

const contractFixtures = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'app-package-contracts.json'), 'utf8'));

function packageFixture(lineEnding = '\n') {
  const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-package-contract-'));
  const manifest = {
    manifestVersion: 1,
    category: 'test',
    health: { type: 'http', url: 'http://example:8080/health' },
    id: 'example',
    minimumMosVersion: '0.1.0',
    name: 'Example',
    resources: { services: { example: { dockerfile: 'Dockerfile', internalPort: 8080 } } },
    routes: [{ host: 'example', port: 8080, service: 'example' }],
    setup: { fields: [] },
    summary: 'Example package.',
    version: '1.0.0',
  };
  fs.writeFileSync(path.join(packageDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2).replace(/\n/gu, lineEnding)}${lineEnding}`);
  fs.writeFileSync(path.join(packageDir, 'Dockerfile'), `FROM scratch${lineEnding}`);
  return packageDir;
}

test('package digest is stable across LF and CRLF checkouts', (t) => {
  const lf = packageFixture('\n');
  const crlf = packageFixture('\r\n');
  t.after(() => {
    fs.rmSync(lf, { force: true, recursive: true });
    fs.rmSync(crlf, { force: true, recursive: true });
  });
  assert.equal(digestAppPackage(lf), digestAppPackage(crlf));
});

test('package digest binds file paths and contents', (t) => {
  const packageDir = packageFixture();
  t.after(() => fs.rmSync(packageDir, { force: true, recursive: true }));
  const before = digestAppPackage(packageDir);
  fs.appendFileSync(path.join(packageDir, 'Dockerfile'), '# changed\n');
  assert.notEqual(digestAppPackage(packageDir), before);
});

test('a package e2e folder is never package content, so editing a test keeps the digest', (t) => {
  const packageDir = packageFixture();
  t.after(() => fs.rmSync(packageDir, { force: true, recursive: true }));
  const before = digestAppPackage(packageDir);
  fs.mkdirSync(path.join(packageDir, 'e2e', 'fixtures'), { recursive: true });
  fs.writeFileSync(path.join(packageDir, 'e2e', 'index.mjs'), 'export default {};\n');
  fs.writeFileSync(path.join(packageDir, 'e2e', 'fixtures', 'note.txt'), 'test data\n');
  assert.equal(digestAppPackage(packageDir), before);
  fs.appendFileSync(path.join(packageDir, 'e2e', 'index.mjs'), '// changed\n');
  assert.equal(digestAppPackage(packageDir), before);
  assert.deepEqual(collectPackageFiles(packageDir).map((file) => file.relativePath), ['Dockerfile', 'manifest.json']);
});

test('only a top-level e2e directory is set aside', (t) => {
  const packageDir = packageFixture();
  t.after(() => fs.rmSync(packageDir, { force: true, recursive: true }));
  fs.mkdirSync(path.join(packageDir, 'assets', 'e2e'), { recursive: true });
  fs.writeFileSync(path.join(packageDir, 'assets', 'e2e', 'hidden.sh'), 'echo\n');
  const refusedFor = (relativePath) => (error) => error.details.some((detail) => detail.endsWith(`packageFiles: ${relativePath}.`));
  assert.throws(() => digestAppPackage(packageDir), refusedFor('assets/e2e/hidden.sh'));
  fs.rmSync(path.join(packageDir, 'assets'), { force: true, recursive: true });
  fs.writeFileSync(path.join(packageDir, 'e2e'), 'a file, not the tests folder\n');
  assert.throws(() => digestAppPackage(packageDir), refusedFor('e2e'));
});

test('snapshot identity verification resolves bare and namespaced package ids to the manifest id', (t) => {
  const packageDir = packageFixture();
  t.after(() => fs.rmSync(packageDir, { force: true, recursive: true }));
  const expectedDigest = digestAppPackage(packageDir);

  assert.equal(verifySnapshotIdentity(packageDir, { expectedDigest, packageId: 'example' }).id, 'example');
  assert.equal(verifySnapshotIdentity(packageDir, { expectedDigest, packageId: 'x-abcdef01-example' }).id, 'example');
  assert.throws(() => verifySnapshotIdentity(packageDir, { expectedDigest, packageId: 'other' }), /PACKAGE_SNAPSHOT_MISMATCH/u);
  assert.throws(() => verifySnapshotIdentity(packageDir, { expectedDigest, packageId: 'x-abcdef01-other' }), /PACKAGE_SNAPSHOT_MISMATCH/u);
  assert.throws(
    () => verifySnapshotIdentity(packageDir, { errorMessage: 'INSTALLED_PACKAGE_CHANGED', expectedDigest: `sha256:${'0'.repeat(64)}`, packageId: 'example' }),
    /INSTALLED_PACKAGE_CHANGED/u,
  );
});

test('package validation rejects undeclared files and symlinks', (t) => {
  const packageDir = packageFixture();
  t.after(() => fs.rmSync(packageDir, { force: true, recursive: true }));
  fs.writeFileSync(path.join(packageDir, 'unexpected.bin'), 'not declared');
  assert.throws(() => digestAppPackage(packageDir), (error) => {
    assert.equal(error.code, 'INVALID_APP_PACKAGE_CONTENTS');
    assert.match(error.details.join('\n'), /not allowed or declared/u);
    return true;
  });
});

test('canonical package paths reject traversal and platform ambiguity', () => {
  assert.equal(canonicalPackagePath('assets/config.json'), 'assets/config.json');
  assert.equal(canonicalPackagePath('../secret'), null);
  assert.equal(canonicalPackagePath('assets\\config.json'), null);
  assert.equal(canonicalPackagePath('assets/../manifest.json'), null);
});

test('source trust is derived from the configured official source', () => {
  const officialRepository = contractFixtures.officialSource.repository;
  assert.deepEqual(validateSourceIdentity(contractFixtures.officialSource, { officialRepository }), []);
  assert.deepEqual(validateSourceIdentity(contractFixtures.externalUnverifiedSource, { officialRepository }), []);
  assert.deepEqual(validateSourceIdentity(contractFixtures.malformedSource, { officialRepository }), [
    'source.path must be a canonical package-local path.',
    'mos-reviewed trust is derived only from the configured official repository.',
    'external sources cannot claim mos-reviewed trust.',
  ]);
});

test('platform minimum version rejects incompatible candidates', () => {
  assert.deepEqual(validatePlatformCompatibility(contractFixtures.incompatibleManifest, '0.11.0'), [
    'Package requires MOS 99.0.0 or newer; current version is 0.11.0.',
  ]);
  assert.deepEqual(validatePlatformCompatibility({ minimumMosVersion: '0.10.0' }, '0.11.0'), []);
});

test('a package is refused on a host it says it does not run on', () => {
  assert.deepEqual(validateArchitectureCompatibility({ architectures: ['amd64'] }, 'arm64'), [
    'This app runs only on amd64 processors, and this server is arm64.',
  ]);
  assert.deepEqual(validateArchitectureCompatibility({ architectures: ['amd64'] }, 'amd64'), []);
  assert.deepEqual(validateArchitectureCompatibility({ architectures: ['amd64', 'arm64'] }, 'arm64'), []);
});

// The check explains a build failure that was already coming. Neither unknown is
// evidence of one, so neither may invent a refusal: `architectures` is optional,
// and an unidentified host would otherwise have every declaring package blocked
// on it.
test('nothing is refused for an architecture no one has named', () => {
  assert.deepEqual(validateArchitectureCompatibility({ id: 'example' }, 'arm64'), []);
  assert.deepEqual(validateArchitectureCompatibility({ architectures: ['amd64'] }, null), []);
  assert.deepEqual(validateArchitectureCompatibility({ architectures: ['amd64'] }, 'riscv64'), []);
});

// A declaration MOS cannot read is not a declaration it may ignore: ignoring it
// would silently drop the constraint the package meant to state.
test('an unreadable architecture declaration is refused rather than skipped', () => {
  const expected = ['Package architectures must be a non-empty list of amd64, arm64.'];
  assert.deepEqual(validateArchitectureCompatibility({ architectures: [] }, 'amd64'), expected);
  assert.deepEqual(validateArchitectureCompatibility({ architectures: 'amd64' }, 'amd64'), expected);
  assert.deepEqual(validateArchitectureCompatibility({ architectures: ['amd64', 'sparc'] }, 'amd64'), expected);
  // Refused even when the host is unknown: the declaration is broken either way.
  assert.deepEqual(validateArchitectureCompatibility({ architectures: ['sparc'] }, null), expected);
});

test('catalog validation fails closed on malformed identity and privacy metadata', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  assert.deepEqual(validateCatalog({
    packages: {
      'Bad_App': { minimumMosVersion: 'future', packageDigest: 'sha256:nope', packageVersion: 'moving', path: '../escape', privacy: { status: 'certified' } },
      example: { appVersion: '1.0', minimumMosVersion: '0.1.0', packageDigest: digest, packageVersion: '1.0.0', path: 'apps/example', privacy: { status: 'review-required' } },
    },
    schemaVersion: 1,
  }), [
    'catalog.packages.Bad_App uses an invalid package id.',
    'catalog.packages.Bad_App.path must match its official package id.',
    'catalog.packages.Bad_App.packageVersion must be semver-like.',
    'catalog.packages.Bad_App.minimumMosVersion must be semver-like.',
    'catalog.packages.Bad_App.packageDigest must be a SHA-256 digest.',
    'catalog.packages.Bad_App.privacy.status is invalid.',
    'catalog.packages.Bad_App.appVersion must be a non-empty string.',
  ]);
});

// The rules below were previously expressed in a committed JSON Schema file
// interpreted by a partial evaluator that silently passed any keyword it did
// not implement. Each case here is a defect that evaluator could wave through,
// so the suite fails if the replacement ever stops enforcing one.
test('privacy assessment document validation accepts an authored review', () => {
  assert.deepEqual(validatePrivacyAssessmentDocument(contractFixtures.validPrivacyReview), []);
});

test('privacy assessment document validation rejects every class of authoring defect', () => {
  const cases = [
    ['a misspelled top-level property', (review) => { review.postrue = review.posture; }, 'review.postrue is not a known property.'],
    ['an unknown dimension value', (review) => { review.dimensions.control = 'sorta'; }, 'review.dimensions.control must be one of nothing-to-decide, disabled-by-mos, left-to-owner, accepted-by-mos.'],
    ['a missing review date', (review) => { delete review.reviewedAt; }, 'review.reviewedAt is required.'],
    ['an unparseable review date', (review) => { review.reviewedAt = 'last tuesday'; }, 'review.reviewedAt must be an ISO date-time.'],
    ['incomplete provenance', (review) => { delete review.provenance.skillRevision; }, 'review.provenance.skillRevision is required.'],
    ['a human review with no version', (review) => { delete review.lastHumanReview.appVersion; }, 'review.lastHumanReview.appVersion is required.'],
    ['a human review dated with a time', (review) => { review.lastHumanReview.date = '2026-01-05T00:00:00Z'; }, 'review.lastHumanReview.date must be a date as YYYY-MM-DD.'],
    ['a finding awaiting review that says nothing', (review) => { review.awaitingHumanReview = [{ appVersion: '1.1.0', date: '2026-02-01', finding: ' ' }]; }, 'review.awaitingHumanReview[0].finding must be a non-empty string.'],
    ['a posture outside the vocabulary', (review) => { review.posture = 'totally-private'; }, 'review.posture must be one of private-by-default, privacy-configured, owner-disableable, external-dependency.'],
    ['an assessment scoped to no components', (review) => { review.scope.components = []; }, 'review.scope.components must contain at least 1 item(s).'],
    ['a malformed package digest', (review) => { review.scope.packageDigest = 'sha256:nope'; }, 'review.scope.packageDigest must be a SHA-256 digest.'],
    ['evidence with no source', (review) => { delete review.evidence[0].source; }, 'review.evidence[0].source is required.'],
    ['a trust level MOS cannot verify', (review) => { review.scope.source.trust = 'publisher-signed'; }, 'review.scope.source.trust must be one of mos-reviewed, unverified.'],
    ['no outbound list', (review) => { delete review.outbound; }, 'review.outbound is required.'],
    ['an outbound URL instead of a host', (review) => { review.outbound = [{ from: 'server', host: 'example.com/api', purpose: 'Checks.', receiver: 'Example' }]; }, 'review.outbound[0].host must be a lowercase host name, *. and a domain, or *.'],
    ['an outbound request from nowhere known', (review) => { review.outbound = [{ from: 'cloud', host: 'example.com', purpose: 'Checks.', receiver: 'Example' }]; }, 'review.outbound[0].from must be one of server, browser.'],
    ['an outbound host nobody explains', (review) => { review.outbound = [{ from: 'browser', host: 'example.com', purpose: ' ', receiver: 'Example' }]; }, 'review.outbound[0].purpose must be a non-empty string.'],
  ];
  for (const [description, mutate, expected] of cases) {
    const review = structuredClone(contractFixtures.validPrivacyReview);
    mutate(review);
    assert.ok(
      validatePrivacyAssessmentDocument(review).includes(expected),
      `expected ${description} to be rejected with: ${expected}`,
    );
  }
});

test('privacy binding rejects review metadata from a different package source', () => {
  const source = contractFixtures.officialSource;
  const manifest = { id: 'example-app', version: '1.0.0' };
  const packageDigest = `sha256:${'b'.repeat(64)}`;
  const review = {
    appId: 'example-app',
    provenance: { model: 'gpt-5' },
    schemaVersion: 1,
    scope: { components: [{ name: 'Example', version: '1.0.0' }], packageDigest, packageVersion: '1.0.0', source: contractFixtures.externalUnverifiedSource },
  };
  assert.ok(validatePrivacyBinding(review, { manifest, packageDigest, source }).some((error) => error.includes('does not match the resolved source')));
});

// The posture comes from exactly two dimensions, and only the four pairs that
// describe a state an app can actually be in derive anything at all. Any other
// pair is a contradiction: a derivation with a fallthrough is how "reviewed"
// packages used to end up publishing "not yet reviewed".
test('posture derivation is total over the legal dimension pairs and refuses every other pair', () => {
  const local = {
    accountDependency: 'local-only',
    confidence: 'verified',
    control: 'nothing-to-decide',
    dataProcessing: 'local',
    defaultEgress: 'none',
    policyExposure: 'self-hosted-software-only',
  };
  assert.equal(derivePrivacyPosture(local), 'private-by-default');
  assert.equal(derivePrivacyPosture({ ...local, control: 'disabled-by-mos' }), 'privacy-configured');
  assert.equal(derivePrivacyPosture({ ...local, control: 'left-to-owner', defaultEgress: 'external-contact' }), 'owner-disableable');
  assert.equal(derivePrivacyPosture({ ...local, control: 'accepted-by-mos', defaultEgress: 'external-contact' }), 'external-dependency');

  // Nothing leaves, yet there is something to switch off; and something leaves,
  // yet nothing was decided. Neither describes a real app.
  assert.equal(derivePrivacyPosture({ ...local, control: 'left-to-owner' }), null);
  assert.equal(derivePrivacyPosture({ ...local, control: 'accepted-by-mos' }), null);
  assert.equal(derivePrivacyPosture({ ...local, defaultEgress: 'external-contact' }), null);
  assert.equal(derivePrivacyPosture({ ...local, control: 'disabled-by-mos', defaultEgress: 'external-contact' }), null);

  // The descriptive dimensions never move the posture, so no reviewer has to
  // bend one of them to reach a defensible badge.
  for (const dimension of ['accountDependency', 'confidence', 'dataProcessing', 'policyExposure']) {
    assert.equal(derivePrivacyPosture({ ...local, [dimension]: 'anything-at-all' }), 'private-by-default');
  }

  // An absent review is a status, not a posture, and never reaches here.
  assert.equal(derivePrivacyPosture(undefined), null);
  assert.equal(derivePrivacyPosture({ ...local, control: 'unknown' }), null);
});

test('assessment validation rejects postures its dimensions do not derive and postures without evidence', () => {
  const dimensions = {
    accountDependency: 'local-only',
    confidence: 'verified',
    control: 'nothing-to-decide',
    dataProcessing: 'local',
    defaultEgress: 'none',
    policyExposure: 'self-hosted-software-only',
  };
  const evidence = [{ claim: 'No outbound requests observed at runtime.', source: 'apps/example/Dockerfile', type: 'observed' }];
  assert.deepEqual(validatePrivacyAssessment({ dimensions, evidence, posture: 'private-by-default' }), []);
  assert.ok(validatePrivacyAssessment({ dimensions, evidence, posture: 'external-dependency' })
    .some((error) => error.includes('expected private-by-default')));
  assert.ok(validatePrivacyAssessment({ dimensions: { ...dimensions, control: 'left-to-owner' }, evidence, posture: 'owner-disableable' })
    .some((error) => error.includes('describe no reviewable state')));
  assert.ok(validatePrivacyAssessment({ dimensions, evidence: [], posture: 'private-by-default' })
    .some((error) => error.includes('at least one evidence entry')));
  assert.ok(validatePrivacyAssessment({ dimensions, evidence: [{ claim: ' ', source: '' }], posture: 'private-by-default' })
    .some((error) => error.includes('at least one evidence entry')));
  // Every posture now needs evidence: there is no longer an evidence-free
  // posture to fall back to.
  assert.ok(validatePrivacyAssessment({ dimensions: {}, evidence: [], posture: 'private-by-default' }).length >= 2);
});

test('an outbound list must agree with whether anything leaves by default', () => {
  const dimensions = { accountDependency: 'local-only', confidence: 'verified', control: 'nothing-to-decide', dataProcessing: 'local', defaultEgress: 'none', policyExposure: 'self-hosted-software-only' };
  const evidence = [{ claim: 'A capture saw nothing leave.', source: 'capture', type: 'observed' }];
  const tiles = { from: 'browser', host: 'tiles.example.net', purpose: 'Map tiles.', receiver: 'Example' };
  const leaving = { ...dimensions, control: 'accepted-by-mos', defaultEgress: 'external-contact' };
  assert.deepEqual(validatePrivacyAssessment({ dimensions, evidence, outbound: [], posture: 'private-by-default' }), []);
  assert.deepEqual(validatePrivacyAssessment({ dimensions: leaving, evidence, outbound: [tiles], posture: 'external-dependency' }), []);
  assert.ok(validatePrivacyAssessment({ dimensions, evidence, outbound: [tiles], posture: 'private-by-default' })
    .some((error) => error.includes('says nothing leaves by default')));
  assert.ok(validatePrivacyAssessment({ dimensions: leaving, evidence, outbound: [], posture: 'external-dependency' })
    .some((error) => error.includes('lists no outbound host')));
  // A review written before the list existed stays valid on the servers that installed it.
  assert.deepEqual(validatePrivacyAssessment({ dimensions: leaving, evidence, posture: 'external-dependency' }), []);
});

test('privacy-invalidated advisories apply only to their bounded package versions', () => {
  const advisory = contractFixtures.privacyInvalidatedAdvisory;
  assert.deepEqual(validateAdvisory(advisory), []);
  assert.equal(advisoryAffectsVersion(advisory, '1.4.0'), true);
  assert.equal(advisoryAffectsVersion(advisory, '2.0.0'), false);
});

test('advisory validation requires an id, a valid publishedAt, and an HTTPS evidence URL', () => {
  const base = contractFixtures.privacyInvalidatedAdvisory;
  assert.deepEqual(validateAdvisory({ ...base, evidenceUrl: 'https://example.com/e' }), []);
  assert.ok(validateAdvisory({ ...base, id: '' }).some((error) => error.includes('advisory.id')));
  assert.ok(validateAdvisory({ ...base, publishedAt: 'not-a-date' }).some((error) => error.includes('publishedAt')));
  assert.ok(validateAdvisory({ ...base, evidenceUrl: 'http://example.com/e' }).some((error) => error.includes('evidenceUrl')));
});

test('advisory index validation rejects malformed entries and duplicate ids', () => {
  const advisory = contractFixtures.privacyInvalidatedAdvisory;
  assert.deepEqual(validateAdvisoryIndex({ advisories: [advisory], schemaVersion: 1 }), []);
  assert.deepEqual(validateAdvisoryIndex({ advisories: [], schemaVersion: 1 }), []);
  assert.ok(validateAdvisoryIndex({ advisories: advisory, schemaVersion: 1 }).some((error) => error.includes('must be an array')));
  assert.ok(validateAdvisoryIndex({ advisories: [advisory, advisory], schemaVersion: 1 }).some((error) => error.includes('duplicates advisory id')));
  assert.ok(validateAdvisoryIndex({ advisories: [{ ...advisory, severity: 'nope' }], schemaVersion: 1 }).some((error) => error.startsWith('advisories[0]')));
});

test('advisoriesForVersion returns applicable advisories most severe first', () => {
  const index = {
    advisories: [
      { affectedVersions: '*', id: 'A', packageId: 'example-app', publishedAt: '2026-01-01T00:00:00Z', remediation: 'x', schemaVersion: 1, severity: 'low', summary: 's', type: 'policy-change' },
      { affectedVersions: '>=1.0.0 <2.0.0', id: 'B', packageId: 'example-app', publishedAt: '2026-02-01T00:00:00Z', remediation: 'x', schemaVersion: 1, severity: 'critical', summary: 's', type: 'security' },
      { affectedVersions: '*', id: 'C', packageId: 'other-app', publishedAt: '2026-01-01T00:00:00Z', remediation: 'x', schemaVersion: 1, severity: 'high', summary: 's', type: 'security' },
    ],
    schemaVersion: 1,
  };
  const applicable = advisoriesForVersion(index, 'example-app', '1.4.0');
  assert.deepEqual(applicable.map((advisory) => advisory.id), ['B', 'A']);
  assert.deepEqual(advisoriesForVersion(index, 'example-app', '2.5.0').map((advisory) => advisory.id), ['A']);
  assert.deepEqual(advisoriesForVersion(null, 'example-app', '1.4.0'), []);
});

test('the constrained profile permits declared routes and named volumes but rejects host escalation', () => {
  const source = contractFixtures.externalUnverifiedSource;
  assert.deepEqual(validateConstrainedCapabilities(contractFixtures.constrainedManifest, { trust: source.trust }), []);
  assert.deepEqual(validateConstrainedCapabilities(contractFixtures.constrainedManifest, { trust: 'mos-reviewed' }), []);
  const footage = { folders: [{ access: 'write', name: 'Footage', path: '/footage', service: 'notes' }] };
  assert.deepEqual(validateConstrainedCapabilities({ ...contractFixtures.constrainedManifest, storage: footage }, { trust: source.trust }), [], 'its own folders are the one host path MOS places for it');
  const errors = validateConstrainedCapabilities(contractFixtures.escalatingManifest, { trust: 'unverified' });
  assert.ok(errors.some((error) => error.includes('manifest.privileged')));
  assert.ok(errors.some((error) => error.includes('networkMode')));
  assert.ok(errors.some((error) => error.includes('host path or bind mounts')));
  assert.ok(errors.some((error) => error.includes('Docker socket')));
});

test('an mos-reviewed package is exempt from the constrained profile', () => {
  assert.deepEqual(validateConstrainedCapabilities(contractFixtures.escalatingManifest, { trust: 'mos-reviewed' }), []);
});

test('namespaced identity keeps official ids bare and isolates external sources by repository and path', () => {
  assert.equal(namespacedPackageId(contractFixtures.officialSource, 'immich'), 'immich');
  const external = namespacedPackageId(contractFixtures.externalUnverifiedSource, 'immich');
  assert.match(external, /^x-[a-f0-9]{8}-immich$/u);
  const otherPath = { ...contractFixtures.externalUnverifiedSource, path: 'apps/other' };
  assert.notEqual(namespacedPackageId(otherPath, 'immich'), external);
  assert.equal(namespacedPackageId(contractFixtures.externalUnverifiedSource, 'immich'), external);
  assert.deepEqual(parseNamespacedPackageId(external), { namespace: external.slice(2, 10), namespaced: true, packageId: 'immich' });
  assert.deepEqual(parseNamespacedPackageId('immich'), { namespace: null, namespaced: false, packageId: 'immich' });
});

test('external identity blocks official impersonation and self-asserted trust', () => {
  const source = contractFixtures.externalUnverifiedSource;
  const officialPackageIds = ['immich', 'seafile'];
  assert.deepEqual(validateExternalIdentity(contractFixtures.constrainedManifest, source, { officialPackageIds }), []);
  assert.deepEqual(validateExternalIdentity({ id: 'immich' }, source, { officialPackageIds }), ['external package id collides with an official package id.']);
  assert.ok(validateExternalIdentity({ id: 'mos-secrets' }, source, { officialPackageIds }).some((error) => error.includes('reserved official prefix')));
  assert.ok(validateExternalIdentity({ id: 'community-notes', verified: true }, source, { officialPackageIds }).some((error) => error.includes('self-assert verified')));
  assert.deepEqual(validateExternalIdentity({ id: 'immich' }, contractFixtures.officialSource, { officialPackageIds }), []);
});

test('requested permissions summarize routes, volumes, and integrations and expose increases', () => {
  const installed = describeRequestedPermissions(contractFixtures.constrainedManifest);
  assert.deepEqual(installed, ['route:notes', 'volume:notes-data']);
  const candidate = describeRequestedPermissions({
    ...contractFixtures.constrainedManifest,
    integrations: { postgres: {} },
    resources: { services: { notes: { volumes: ['notes-data:/data', 'notes-uploads:/uploads'] } } },
    routes: [{ host: 'notes' }, { host: 'notes-admin' }],
  });
  assert.deepEqual(diffRequestedPermissions(installed, candidate), ['integration:postgres', 'route:notes-admin', 'volume:notes-uploads']);
  assert.deepEqual(diffRequestedPermissions(candidate, installed), []);
});

test('a folder the app starts writing to is asked for as more access', () => {
  const reading = { storage: { folders: [{ name: 'Footage', path: '/footage', service: 'studio' }] } };
  const writing = { storage: { folders: [{ access: 'write', name: 'Footage', path: '/footage', service: 'studio' }] } };
  assert.deepEqual(describeRequestedPermissions(reading), ['folder:Footage']);
  assert.deepEqual(diffRequestedPermissions(describeRequestedPermissions(reading), describeRequestedPermissions(writing)), ['folder-write:Footage']);
});

test('a folder another service starts writing to is asked for as more access', () => {
  const folder = { additionalMounts: [{ path: '/in', service: 'downloader' }], name: 'Media', path: '/media', service: 'library' };
  const writing = { ...folder, additionalMounts: [{ access: 'write', path: '/in', service: 'downloader' }] };
  assert.deepEqual(diffRequestedPermissions(describeRequestedPermissions({ storage: { folders: [folder] } }), describeRequestedPermissions({ storage: { folders: [writing] } })), ['folder-write:Media']);
});

test('catalog refresh policy keeps a bounded retry cadence and last-known-good cache window', () => {
  assert.equal(CATALOG_REFRESH_POLICY.catalogIntervalMs, 6 * 60 * 60 * 1000);
  assert.equal(CATALOG_REFRESH_POLICY.advisoryIntervalMs, 60 * 60 * 1000);
  assert.ok(CATALOG_REFRESH_POLICY.backoffInitialMs < CATALOG_REFRESH_POLICY.backoffMaximumMs);
  assert.ok(CATALOG_REFRESH_POLICY.cacheStaleAfterMs > CATALOG_REFRESH_POLICY.catalogIntervalMs);
  assert.equal(CATALOG_REFRESH_POLICY.jitterRatio, 0.1);
});

// Every catalog package names the app's own version, so an update can be named
// in the owner's terms before anything is downloaded. Free-form, because apps do
// not all use semver.
test('a catalog entry must carry the app version', () => {
  const entry = (appVersion) => ({
    packages: {
      example: {
        ...(appVersion === undefined ? {} : { appVersion }),
        minimumMosVersion: '0.19.0',
        packageDigest: `sha256:${'a'.repeat(64)}`,
        packageVersion: '1.0.0',
        path: 'apps/example',
        privacy: { status: 'reviewed' },
      },
    },
    schemaVersion: 1,
  });
  assert.deepEqual(validateCatalog(entry('26.8.1')), []);
  for (const missing of [undefined, '', 3]) {
    assert.deepEqual(validateCatalog(entry(missing)), ['catalog.packages.example.appVersion must be a non-empty string.']);
  }
});

// The advisory feed's host section: Ubuntu packages MOS must stop installing on
// every server within the hour. It is empty on day one and expected to stay
// empty, which is exactly why the shape has to be checked rather than assumed.
test('the advisory host section is optional and validated when it is there', () => {
  const held = { package: 'linux-image-generic', publishedAt: '2026-09-16T00:00:00.000Z', reason: 'Breaks Docker on 6.8.0-48.' };
  assert.deepEqual(validateHostAdvisorySection(undefined), []);
  assert.deepEqual(validateHostAdvisorySection({}), []);
  assert.deepEqual(validateHostAdvisorySection({ heldPackages: [] }), []);
  assert.deepEqual(validateHostAdvisorySection({ heldPackages: [held] }), []);
  assert.ok(validateHostAdvisorySection({ heldPackages: [{ ...held, package: 'Linux Image; rm -rf /' }] }).some((error) => error.includes('package is invalid')));
  assert.ok(validateHostAdvisorySection({ heldPackages: [{ ...held, reason: '' }] }).some((error) => error.includes('reason is required')));
  assert.ok(validateHostAdvisorySection({ heldPackages: held }).some((error) => error.includes('must be an array')));
  assert.ok(validateAdvisoryIndex({ advisories: [], host: { heldPackages: [{ package: '' }] }, schemaVersion: 1 }).some((error) => error.startsWith('advisory index host.heldPackages[0]')));
});

test('held package names come out deduplicated, sorted and free of anything unnameable', () => {
  assert.deepEqual(hostHeldPackages({ host: { heldPackages: [
    { package: 'linux-image-generic' },
    { package: 'systemd' },
    { package: 'linux-image-generic' },
    { package: '../../etc/passwd' },
  ] } }), ['linux-image-generic', 'systemd']);
  assert.deepEqual(hostHeldPackages({ advisories: [], schemaVersion: 1 }), []);
});
