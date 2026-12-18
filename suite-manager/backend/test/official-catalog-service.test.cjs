const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { OfficialCatalogService, githubRepository } = require('../src/apps/official-catalog-service.cjs');
const { digestAppPackage } = require('../src/apps/package-contracts.cjs');
const { generateSigningKeyPair, signCatalogBytes } = require('../src/apps/catalog-signature.cjs');

// A publisher key for the tests, standing in for the one that ships in `trust/`.
const publisher = generateSigningKeyPair();

const revision = 'a'.repeat(40);
const digest = `sha256:${'1'.repeat(64)}`;
const catalog = {
  packages: {
    immich: {
      appVersion: '3.1.0',
      minimumMosVersion: '0.1.0',
      packageDigest: digest,
      packageVersion: '1.2.0',
      path: 'apps/immich',
      privacy: { status: 'reviewed' },
    },
  },
  schemaVersion: 1,
};

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'mos-catalog-')); }
function jsonResponse(value, options = {}) { return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json', ...options.headers }, status: options.status || 200 }); }

function catalogService(options = {}) {
  return new OfficialCatalogService({ signingPublicKey: publisher.publicKey, ...options });
}

// A fixture is signed over exactly the bytes it serves, so it is trusted here for
// the same reason a real catalog is and for no other reason.
function signedResponse(value, key = publisher.privateKey) {
  return new Response(`${signCatalogBytes(JSON.stringify(value), key)}\n`);
}

// A repository publishing a signed catalog, and optionally a signed advisory
// feed, at one revision.
function serveRepo({ advisories = null, key = publisher.privateKey, value = catalog } = {}) {
  return async (url) => {
    if (url.includes('/commits/')) return new Response(revision);
    if (url.endsWith('/apps/catalog.json')) return jsonResponse(value);
    if (url.endsWith('/apps/catalog.json.sig')) return signedResponse(value, key);
    if (url.endsWith('/apps/advisories.json')) return advisories ? jsonResponse(advisories) : new Response('Not Found', { status: 404 });
    if (url.endsWith('/apps/advisories.json.sig')) return signedResponse(advisories, key);
    throw new Error(`unexpected ${url}`);
  };
}

// The cache as a verified refresh leaves it: the signed bytes and the signature,
// never the parsed result.
function writeVerifiedCache(stateDir, value = catalog) {
  const catalogText = JSON.stringify(value);
  fs.writeFileSync(path.join(stateDir, 'official-app-catalog.json'), JSON.stringify({
    catalogText,
    fetchedAt: new Date().toISOString(),
    // The ref the cache was fetched for. A cache from another ref is another
    // ref's answer and is discarded rather than served.
    ref: 'main',
    revision,
    signature: signCatalogBytes(catalogText, publisher.privateKey),
  }));
  return stateDir;
}

test('official source accepts only a narrow uncredentialed GitHub repository URL', () => {
  assert.deepEqual(githubRepository('https://github.com/rpuls/my-own-suite'), { owner: 'rpuls', repo: 'my-own-suite' });
  for (const value of ['http://github.com/rpuls/my-own-suite', 'https://token@github.com/rpuls/my-own-suite', 'https://gitlab.com/rpuls/my-own-suite', 'https://github.com/rpuls/my-own-suite/tree/main']) {
    assert.throws(() => githubRepository(value), { code: 'CATALOG_SOURCE_INVALID' });
  }
});

test('refresh resolves the branch once and downloads catalog content from that immutable revision', async () => {
  const calls = [];
  const serve = serveRepo();
  const service = catalogService({
    fetchImpl: async (url, options) => { calls.push({ options, url }); return serve(url); },
    now: () => new Date('2026-07-14T10:00:00.000Z'),
    stateDir: tempDir(),
  });
  const result = await service.refresh();
  assert.equal(calls[0].url, 'https://api.github.com/repos/rpuls/my-own-suite/commits/main');
  assert.equal(calls[1].url, `https://raw.githubusercontent.com/rpuls/my-own-suite/${revision}/apps/catalog.json`);
  // The signature comes from the same immutable revision as what it signs.
  assert.equal(calls[2].url, `https://raw.githubusercontent.com/rpuls/my-own-suite/${revision}/apps/catalog.json.sig`);
  assert.equal(calls[0].options.redirect, 'manual');
  assert.equal(result.status.revision, revision);
  assert.equal(result.status.freshness, 'fresh');
});

// Measured on a stable droplet on 2026-10-08: the full commit for main's tip,
// a release merge, was 1,247,962 bytes.
test('a release merge on main does not stop the catalog from refreshing', async () => {
  const serve = serveRepo();
  const service = catalogService({
    fetchImpl: async (url, options) => {
      if (!url.includes('/commits/')) return serve(url);
      return options.headers.Accept === 'application/vnd.github.sha'
        ? new Response(revision)
        : jsonResponse({ files: [{ patch: 'x'.repeat(1_247_962) }], sha: revision });
    },
    stateDir: tempDir(),
  });
  const result = await service.refresh();
  assert.equal(result.status.error, null);
  assert.equal(result.status.revision, revision);
});

test('refresh treats a 304 on the conditional catalog request as unchanged, not a redirect', async () => {
  const stateDir = tempDir();
  // Seed the cache a prior successful refresh leaves behind: signed bytes, the
  // matching revision, and the etag that arms the next conditional request.
  const catalogText = JSON.stringify(catalog);
  fs.writeFileSync(path.join(stateDir, 'official-app-catalog.json'), JSON.stringify({
    catalogText,
    etag: '"seed-etag"',
    fetchedAt: new Date('2026-07-14T09:00:00.000Z').toISOString(),
    ref: 'main',
    revision,
    signature: signCatalogBytes(catalogText, publisher.privateKey),
  }));
  let conditional = false;
  const service = catalogService({
    fetchImpl: async (url, options) => {
      if (url.includes('/commits/')) return new Response(revision);
      if (url.endsWith('/apps/catalog.json')) {
        // Main is unchanged, so the refresh sends If-None-Match and GitHub answers
        // 304 — a Location-less 3xx that must not be read as a redirect.
        assert.equal(options.headers['If-None-Match'], '"seed-etag"');
        conditional = true;
        return new Response(null, { status: 304 });
      }
      if (url.endsWith('/apps/advisories.json')) return new Response('Not Found', { status: 404 });
      throw new Error(`unexpected ${url}`);
    },
    now: () => new Date('2026-07-14T10:00:00.000Z'),
    stateDir,
  });
  const result = await service.refresh();
  assert.equal(conditional, true);
  assert.equal(result.status.error, null);
  assert.equal(result.status.revision, revision);
  assert.equal(result.status.freshness, 'fresh');
});

test('refresh still refuses an actual redirect', async () => {
  const service = catalogService({
    // A 3xx that carries a Location is a real redirect off the pinned URL, and
    // stays refused; only the Location-less 304 above is allowed through.
    fetchImpl: async () => new Response(null, { headers: { location: 'https://evil.example.com/catalog.json' }, status: 302 }),
    now: () => new Date('2026-07-14T10:00:00.000Z'),
    stateDir: tempDir(),
  });
  await assert.rejects(service.refresh(), (error) => {
    assert.equal(error.code, 'CATALOG_REDIRECT_REJECTED');
    return true;
  });
});

test('refresh fetches the advisory feed from the same revision and exposes applicable advisories', async () => {
  const advisories = {
    advisories: [
      { affectedVersions: '>=1.0.0 <2.0.0', id: 'MOS-1', packageId: 'immich', publishedAt: '2026-07-01T00:00:00Z', remediation: 'Update.', schemaVersion: 1, severity: 'high', summary: 'Review invalidated.', type: 'privacy-review-invalidated' },
    ],
    schemaVersion: 1,
  };
  const calls = [];
  const serve = serveRepo({ advisories });
  const service = catalogService({
    fetchImpl: async (url) => { calls.push(url); return serve(url); },
    stateDir: tempDir(),
  });
  await service.refresh();
  assert.ok(calls.some((url) => url === `https://raw.githubusercontent.com/rpuls/my-own-suite/${revision}/apps/advisories.json`));
  assert.equal(service.status().advisories.count, 1);
  assert.deepEqual(service.advisoriesFor('immich', '1.2.0').map((advisory) => advisory.id), ['MOS-1']);
  assert.deepEqual(service.advisoriesFor('immich', '2.0.0'), []);
  assert.deepEqual(service.advisoriesFor('unknown', '1.2.0'), []);
});

test('a missing or malformed advisory feed never fails the catalog refresh', async () => {
  const missing = catalogService({ fetchImpl: serveRepo(), stateDir: tempDir() });
  const result = await missing.refresh();
  assert.equal(result.status.freshness, 'fresh');
  assert.deepEqual(missing.advisoriesFor('immich', '1.2.0'), []);

  // Properly signed and structurally invalid: the signature says the publisher
  // wrote it, which is not the same as it being usable.
  const malformed = catalogService({
    fetchImpl: serveRepo({ advisories: { advisories: [{ id: '' }], schemaVersion: 1 } }),
    stateDir: tempDir(),
  });
  assert.equal((await malformed.refresh()).status.revision, revision);
  assert.deepEqual(malformed.advisoriesFor('immich', '1.2.0'), []);
});

test('failed refresh preserves last-known-good catalog and records a secret-free status error', async () => {
  const stateDir = tempDir();
  const good = catalogService({ fetchImpl: serveRepo(), now: () => new Date('2026-07-14T10:00:00.000Z'), stateDir });
  await good.refresh();
  const offline = catalogService({
    fetchImpl: async () => { throw new Error('network included secret-token'); },
    now: () => new Date('2026-07-14T11:00:00.000Z'), // past the reuse window, so this really fetches
    stateDir,
  });
  await assert.rejects(() => offline.refresh(), { code: 'CATALOG_FETCH_FAILED' });
  assert.equal(offline.catalog().packages.immich.packageVersion, '1.2.0');
  assert.equal(offline.status().error.message, 'MOS could not reach api.github.com. Check that this server is online.');
  assert.doesNotMatch(JSON.stringify(offline.status()), /secret-token/u);
});

test('a refresh inside the reuse window answers from the catalog just fetched, without calling GitHub again', async () => {
  const serve = serveRepo();
  const clock = { at: new Date('2026-07-14T10:00:00.000Z') };
  let calls = 0;
  const service = catalogService({
    fetchImpl: async (url) => { calls += 1; return serve(url); },
    now: () => clock.at,
    stateDir: tempDir(),
  });
  await service.refresh();
  const afterFirst = calls;

  clock.at = new Date('2026-07-14T10:00:10.000Z');
  const reused = await service.refresh();
  assert.equal(calls, afterFirst, 'reuse must not spend another GitHub call');
  assert.ok(reused.reusedForMs > 0);
  assert.equal(reused.status.error, null);
  assert.equal(reused.status.revision, revision);
  assert.equal(reused.catalog.packages.immich.packageVersion, '1.2.0');

  clock.at = new Date('2026-07-14T10:01:00.000Z');
  assert.equal((await service.refresh()).reusedForMs, 0);
  assert.ok(calls > afterFirst, 'past the window the catalog is fetched again');
});

test('a refresh after a failed one retries immediately instead of reusing the failure', async () => {
  const serve = serveRepo();
  const clock = { at: new Date('2026-07-14T10:00:00.000Z') };
  let calls = 0;
  let online = false;
  const service = catalogService({
    fetchImpl: async (url) => {
      calls += 1;
      if (!online) throw new Error('network down');
      return serve(url);
    },
    now: () => clock.at,
    stateDir: tempDir(),
  });
  await assert.rejects(() => service.refresh(), { code: 'CATALOG_FETCH_FAILED' });
  const afterFailure = calls;

  online = true;
  clock.at = new Date('2026-07-14T10:00:02.000Z');
  const recovered = await service.refresh();
  assert.ok(calls > afterFailure, 'a failed refresh must not hold back the next attempt');
  assert.equal(recovered.status.error, null);
  assert.equal(recovered.status.revision, revision);
});

test('a restart reports the refresh failure the cache recorded, not a clean slate', async () => {
  const stateDir = writeVerifiedCache(tempDir());
  const before = catalogService({
    fetchImpl: async () => { throw new Error('network down'); },
    now: () => new Date('2026-07-14T10:00:00.000Z'),
    stateDir,
  });
  await assert.rejects(() => before.refresh(), { code: 'CATALOG_FETCH_FAILED' });

  const restarted = catalogService({ fetchImpl: serveRepo(), now: () => new Date('2026-07-14T10:00:05.000Z'), stateDir });
  assert.equal(restarted.status().error.code, 'CATALOG_FETCH_FAILED');
  assert.equal((await restarted.refresh()).status.error, null); // inside the window, but the recorded attempt failed
});

test('a failed check says when, at which step and how many times in a row, and keeps the last success', async () => {
  const serve = serveRepo();
  const clock = { at: new Date('2026-07-14T10:00:00.000Z') };
  let catalogDown = false;
  const stateDir = tempDir();
  const service = catalogService({
    fetchImpl: async (url) => (catalogDown && url.endsWith('/apps/catalog.json') ? new Response('gone', { status: 500 }) : serve(url)),
    now: () => clock.at,
    stateDir,
  });
  await service.refresh();
  assert.equal(service.status().changedAt, '2026-07-14T10:00:00.000Z');
  assert.equal(service.status().packageCount, 1);

  catalogDown = true;
  for (const at of ['2026-07-14T11:00:00.000Z', '2026-07-14T12:00:00.000Z']) {
    clock.at = new Date(at);
    await assert.rejects(() => service.refresh(), { code: 'CATALOG_FETCH_FAILED' });
  }
  const failing = service.status();
  assert.deepEqual(failing.error, {
    at: '2026-07-14T12:00:00.000Z',
    code: 'CATALOG_FETCH_FAILED',
    failures: 2,
    message: 'Official catalog request failed with HTTP 500.',
    retryAt: null,
    step: 'downloading the catalog',
  });
  assert.equal(failing.checkedAt, '2026-07-14T12:00:00.000Z');
  assert.equal(failing.fetchedAt, '2026-07-14T10:00:00.000Z');
  assert.equal(catalogService({ fetchImpl: serve, now: () => clock.at, stateDir }).status().error.failures, 2);
});

test('an unchanged catalog moves the last success but not when it last changed', async () => {
  const clock = { at: new Date('2026-07-14T10:00:00.000Z') };
  const service = catalogService({ fetchImpl: serveRepo(), now: () => clock.at, stateDir: tempDir() });
  await service.refresh();
  clock.at = new Date('2026-07-14T16:00:00.000Z');
  const later = (await service.refresh()).status;
  assert.equal(later.fetchedAt, '2026-07-14T16:00:00.000Z');
  assert.equal(later.changedAt, '2026-07-14T10:00:00.000Z');
});

test('a GitHub rate limit is named as one, and the next check waits for it to reset', async () => {
  const now = new Date('2026-07-14T10:00:00.000Z');
  const resetAt = new Date('2026-07-14T10:40:00.000Z');
  const service = catalogService({
    fetchImpl: async () => new Response('rate limited', {
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetAt.getTime() / 1000) },
      status: 403,
    }),
    now: () => now,
    random: () => 0.5,
    stateDir: tempDir(),
  });
  await assert.rejects(() => service.refresh(), { code: 'CATALOG_RATE_LIMITED' });
  assert.equal(service.status().error.retryAt, resetAt.toISOString());
  assert.equal(service.status().error.step, 'asking GitHub for the newest commit on main');

  service.schedule();
  service.stop();
  assert.equal(service.status().nextCheckAt, resetAt.toISOString());
});

// A fresh install refreshes before its network is up; that is not a security event.
test('a catalog that cannot be fetched is not recorded as security activity', async () => {
  const events = [];
  const service = catalogService({
    fetchImpl: async () => { throw new Error('offline'); },
    recordSecurityEvent: (event) => events.push(event),
    stateDir: tempDir(),
  });

  await assert.rejects(() => service.refresh(), { code: 'CATALOG_FETCH_FAILED' });
  assert.equal(service.status().error.message, 'MOS could not reach api.github.com. Check that this server is online.');
  assert.deepEqual(events, []);
});

test('a signature event is recorded without where the catalog is fetched from', async () => {
  const events = [];
  const service = catalogService({
    fetchImpl: serveRepo({ key: generateSigningKeyPair().privateKey }),
    now: () => new Date('2026-07-14T10:00:00.000Z'),
    recordSecurityEvent: (event) => events.push(event),
    repository: 'https://github.com/rpuls/my-own-suite',
    stateDir: tempDir(),
  });

  await assert.rejects(() => service.refresh(), { code: 'CATALOG_SIGNATURE_INVALID' });
  assert.deepEqual(events, [{ at: '2026-07-14T10:00:00.000Z', eventType: 'app-catalog-signature-invalid', subject: events[0]?.subject }]);
  assert.match(events[0].subject, /^[a-f0-9]{12}$/u);
  assert.doesNotMatch(JSON.stringify(events), /github\.com|rpuls/u);
});

test('a served catalog with a missing signature is recorded as a signature event', async () => {
  const events = [];
  const serve = serveRepo();
  const service = catalogService({
    fetchImpl: async (url) => (url.endsWith('/apps/catalog.json.sig') ? new Response('', { status: 404 }) : serve(url)),
    recordSecurityEvent: (event) => events.push(event),
    stateDir: tempDir(),
  });

  await assert.rejects(() => service.refresh(), { code: 'CATALOG_SIGNATURE_MISSING' });
  assert.deepEqual(events.map((event) => event.eventType), ['app-catalog-signature-invalid']);
});

// The count is an observation of the failure, not part of handling it: the
// refresh must still fail the way it always did, with its own error.
test('a failing event recorder cannot change how a refused catalog reports', async () => {
  const service = catalogService({
    fetchImpl: serveRepo({ key: generateSigningKeyPair().privateKey }),
    recordSecurityEvent: () => { throw new Error('database is gone'); },
    stateDir: tempDir(),
  });

  await assert.rejects(() => service.refresh(), { code: 'CATALOG_SIGNATURE_INVALID' });
  assert.equal(service.status().error.code, 'CATALOG_SIGNATURE_INVALID');
});

// The point of the whole exercise: being able to push to the repository, or to
// convince this box that you are GitHub, is no longer enough to decide which
// packages it treats as reviewed. Only the publisher's key is.
test('a catalog signed by anyone else is refused and never becomes the cache', async () => {
  const impostor = generateSigningKeyPair();
  const events = [];
  const stateDir = tempDir();
  const service = catalogService({
    fetchImpl: serveRepo({ key: impostor.privateKey }),
    now: () => new Date('2026-07-14T10:00:00.000Z'),
    recordSecurityEvent: (event) => events.push(event),
    stateDir,
  });

  await assert.rejects(() => service.refresh(), { code: 'CATALOG_SIGNATURE_INVALID' });
  assert.equal(service.catalog(), null);
  assert.equal(fs.existsSync(path.join(stateDir, 'official-app-catalog.json')), false);
  // Kept apart from a refresh that merely did not happen: one says the network is
  // down, the other says something served this box a catalog nobody trusts.
  assert.deepEqual(events.map((event) => event.eventType), ['app-catalog-signature-invalid']);
});

test('a catalog whose contents no longer match its signature is refused', async () => {
  const service = catalogService({
    fetchImpl: async (url) => {
      if (url.includes('/commits/')) return new Response(revision);
      // Signed as one thing, served as another: a single flipped version.
      if (url.endsWith('/apps/catalog.json')) return jsonResponse({ ...catalog, packages: { ...catalog.packages, immich: { ...catalog.packages.immich, packageVersion: '9.9.9' } } });
      return signedResponse(catalog);
    },
    stateDir: tempDir(),
  });

  await assert.rejects(() => service.refresh(), { code: 'CATALOG_SIGNATURE_INVALID' });
  assert.equal(service.catalog(), null);
});

// An advisory feed nobody trusts is not one MOS may act on, but a feed is only
// ever a reason to warn, so failing to trust it must not take the catalog down
// with it.
test('an advisory feed signed by anyone else is dropped without failing the refresh', async () => {
  const impostor = generateSigningKeyPair();
  const events = [];
  const advisories = { advisories: [{ affectedVersions: '*', id: 'FAKE-1', packageId: 'immich', publishedAt: '2026-07-01T00:00:00Z', remediation: 'Install this.', schemaVersion: 1, severity: 'critical', summary: 'Update immediately.', type: 'security' }], schemaVersion: 1 };
  const serve = serveRepo({ advisories });
  const service = catalogService({
    fetchImpl: async (url) => (url.endsWith('/apps/advisories.json.sig') ? signedResponse(advisories, impostor.privateKey) : serve(url)),
    recordSecurityEvent: (event) => events.push(event),
    stateDir: tempDir(),
  });

  assert.equal((await service.refresh()).status.revision, revision);
  assert.deepEqual(service.advisoriesFor('immich', '1.2.0'), []);
  assert.deepEqual(events.map((event) => event.eventType), ['app-catalog-signature-invalid']);
});

test('a served advisory feed with a missing signature is visible and counted', async () => {
  const events = [];
  const serve = serveRepo({ advisories: { advisories: [], schemaVersion: 1 } });
  const service = catalogService({
    fetchImpl: async (url) => (url.endsWith('/apps/advisories.json.sig') ? new Response('', { status: 404 }) : serve(url)),
    recordSecurityEvent: (event) => events.push(event),
    stateDir: tempDir(),
  });

  const result = await service.refresh();
  assert.equal(result.status.revision, revision);
  assert.equal(result.status.advisories.error.code, 'ADVISORIES_SIGNATURE_MISSING');
  assert.equal(result.status.advisories.freshness, 'unavailable');
  assert.deepEqual(events.map((event) => event.eventType), ['app-catalog-signature-invalid']);
});

// The cache decides trust for as long as a box stays offline, and it lives in
// state rather than in the release, so it is verified on the way in too.
test('a cache edited on disk is discarded rather than served', async () => {
  const stateDir = writeVerifiedCache(tempDir());
  const cachePath = path.join(stateDir, 'official-app-catalog.json');
  assert.ok(catalogService({ stateDir }).catalog());

  const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  const tampered = JSON.parse(cache.catalogText);
  tampered.packages.immich.packageDigest = `sha256:${'9'.repeat(64)}`;
  fs.writeFileSync(cachePath, JSON.stringify({ ...cache, catalogText: JSON.stringify(tampered) }));

  assert.equal(catalogService({ stateDir }).catalog(), null);
});

// A release with no key cannot tell its publisher's catalog from anyone else's,
// and this catalog decides what counts as reviewed. There is no version of
// carrying on that is not simply trusting whatever arrives.
test('a release missing its publisher key refuses to run a catalog at all', () => {
  assert.throws(() => new OfficialCatalogService({ stateDir: tempDir() }), { code: 'CATALOG_SIGNING_KEY_MISSING' });
  assert.throws(() => new OfficialCatalogService({ signingPublicKey: 'not a key', stateDir: tempDir() }), { code: 'CATALOG_SIGNATURE_INVALID' });
});

// An official app is installed from the checkout on the box, so its digest is
// whatever that checkout held, while the catalog's is its branch tip's. They
// differ on every box not sitting exactly on that tip, which is the normal case,
// so only the version may decide whether an update exists.
test('update classification is decided by version alone, not by digest', () => {
  const service = catalogService({ stateDir: writeVerifiedCache(tempDir()) });
  assert.equal(service.updateFor('immich', { packageDigest: `sha256:${'2'.repeat(64)}`, packageVersion: '1.1.0' }).status, 'update-available');
  assert.equal(service.updateFor('immich', { packageDigest: `sha256:${'2'.repeat(64)}`, packageVersion: '1.3.0' }).status, 'installed-newer');
  assert.equal(service.updateFor('immich', { packageDigest: `sha256:${'2'.repeat(64)}`, packageVersion: '1.2.0' }).status, 'current');
  assert.equal(service.updateFor('immich', { packageDigest: digest, packageVersion: '1.2.0' }).status, 'current');
});

test('an offered candidate carries the catalog app version', () => {
  const service = catalogService({ stateDir: writeVerifiedCache(tempDir()) });
  assert.equal(service.updateFor('immich', { packageDigest: `sha256:${'2'.repeat(64)}`, packageVersion: '1.1.0' }).available.appVersion, '3.1.0');
});

test('candidate download is revision-bound and verifies the complete digest before returning package inputs', async (t) => {
  const fixture = tempDir();
  const manifest = { manifestVersion: 1, category: 'test', health: { type: 'http', url: 'http://example:8080/health' }, id: 'example', minimumMosVersion: '0.1.0', name: 'Example', resources: { services: { example: { dockerfile: 'Dockerfile', internalPort: 8080 } } }, routes: [{ host: 'example', port: 8080, service: 'example' }], setup: { fields: [] }, summary: 'Example.', version: '1.1.0' };
  fs.writeFileSync(path.join(fixture, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(fixture, 'Dockerfile'), 'FROM scratch\n');
  const candidateDigest = digestAppPackage(fixture);
  const stateDir = writeVerifiedCache(tempDir(), {
    packages: { example: { appVersion: '1.0', minimumMosVersion: '0.1.0', packageDigest: candidateDigest, packageVersion: '1.1.0', path: 'apps/example', privacy: { status: 'review-required' } } },
    schemaVersion: 1,
  });
  const raw = Object.fromEntries(['Dockerfile', 'manifest.json'].map((name) => [name, fs.readFileSync(path.join(fixture, name))]));
  const service = catalogService({
    fetchImpl: async (url) => {
      if (url.includes('/contents/apps/example?')) return jsonResponse(Object.entries(raw).map(([name, bytes]) => ({ download_url: `https://raw.githubusercontent.com/rpuls/my-own-suite/${revision}/apps/example/${name}`, path: `apps/example/${name}`, size: bytes.length, type: 'file' })));
      const name = url.split('/').at(-1);
      return new Response(raw[name]);
    },
    platformVersion: '0.11.0',
    stateDir,
  });
  const candidate = await service.downloadCandidate('example');
  t.after(() => { candidate.cleanup(); fs.rmSync(fixture, { force: true, recursive: true }); });
  assert.equal(candidate.packageDigest, candidateDigest);
  assert.equal(candidate.manifest.version, '1.1.0');
  assert.equal(candidate.source.revision, revision);
});

test('candidate download never fetches the package e2e folder', async (t) => {
  const fixture = tempDir();
  const manifest = { manifestVersion: 1, category: 'test', health: { type: 'http', url: 'http://example:8080/health' }, id: 'example', minimumMosVersion: '0.1.0', name: 'Example', resources: { services: { example: { dockerfile: 'Dockerfile', internalPort: 8080 } } }, routes: [{ host: 'example', port: 8080, service: 'example' }], setup: { fields: [] }, summary: 'Example.', version: '1.1.0' };
  fs.writeFileSync(path.join(fixture, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(fixture, 'Dockerfile'), 'FROM scratch\n');
  const candidateDigest = digestAppPackage(fixture);
  const stateDir = writeVerifiedCache(tempDir(), {
    packages: { example: { appVersion: '1.0', minimumMosVersion: '0.1.0', packageDigest: candidateDigest, packageVersion: '1.1.0', path: 'apps/example', privacy: { status: 'review-required' } } },
    schemaVersion: 1,
  });
  const raw = Object.fromEntries(['Dockerfile', 'manifest.json'].map((name) => [name, fs.readFileSync(path.join(fixture, name))]));
  const requested = [];
  const service = catalogService({
    fetchImpl: async (url) => {
      requested.push(url);
      if (url.includes('/contents/apps/example?')) {
        return jsonResponse([
          ...Object.entries(raw).map(([name, bytes]) => ({ download_url: `https://raw.githubusercontent.com/rpuls/my-own-suite/${revision}/apps/example/${name}`, path: `apps/example/${name}`, size: bytes.length, type: 'file' })),
          { path: 'apps/example/e2e', type: 'dir' },
        ]);
      }
      return new Response(raw[url.split('/').at(-1)]);
    },
    platformVersion: '0.11.0',
    stateDir,
  });
  const candidate = await service.downloadCandidate('example');
  t.after(() => { candidate.cleanup(); fs.rmSync(fixture, { force: true, recursive: true }); });
  assert.equal(candidate.packageDigest, candidateDigest);
  assert.equal(requested.filter((url) => url.includes('/e2e')).length, 0);
});

// The failure that took a month to name: a release that adds a required catalog
// field reads the catalog already published on `main` until its own lands there,
// and `CATALOG_INVALID` described that as a broken catalog the owner should do
// something about. The signature verified, so the publisher wrote this document
// and meant it; the two are simply not the same version.
test('a signed catalog missing what this release requires reports skew, not a broken catalog', async () => {
  const published = { packages: { immich: { ...catalog.packages.immich } }, schemaVersion: 1 };
  delete published.packages.immich.appVersion;
  const service = catalogService({ fetchImpl: serveRepo({ value: published }), platformVersion: '0.20.0', stateDir: tempDir() });

  await assert.rejects(() => service.refresh(), (error) => {
    assert.equal(error.code, 'CATALOG_VERSION_SKEW');
    // Names the version that could not read it and what was missing, because
    // that pair is the whole diagnosis.
    assert.match(error.message, /MOS 0\.20\.0/u);
    assert.match(error.message, /appVersion/u);
    return true;
  });
  // Not a signature event: nothing was served that anybody distrusts.
  assert.equal(service.status().error.code, 'CATALOG_VERSION_SKEW');
});

// The reason a failed refresh was invisible: it reached `lastError` and the cache
// file but never the log, so the journal showed a healthy server whose catalog
// had not refreshed once.
test('a refresh failure is logged once per state, not once per attempt', async () => {
  const records = [];
  const logger = { info: (event, fields) => records.push(['info', event, fields]), warn: (event, fields) => records.push(['warn', event, fields]) };
  let serve = async () => { throw new Error('offline'); };
  const service = catalogService({ fetchImpl: (...args) => serve(...args), logger, stateDir: tempDir() });

  // The owner path retries on every Apps screen mount with no backoff, so the
  // same failure three times must not be three log lines.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await assert.rejects(() => service.refresh(), { code: 'CATALOG_FETCH_FAILED' });
    service.lastAttemptedAt = null; // the 30s reuse window, not what is under test
  }
  assert.deepEqual(records.map((record) => record[1]), ['app-catalog-refresh-failed']);
  assert.equal(records[0][2].errorCode, 'CATALOG_FETCH_FAILED');

  // A different failure is new information and says so.
  serve = serveRepo({ key: generateSigningKeyPair().privateKey });
  await assert.rejects(() => service.refresh(), { code: 'CATALOG_SIGNATURE_INVALID' });
  assert.deepEqual(records.map((record) => record[2].errorCode), ['CATALOG_FETCH_FAILED', 'CATALOG_SIGNATURE_INVALID']);

  // And so is recovery, which is what tells a reader the earlier lines are over.
  serve = serveRepo();
  await service.refresh();
  assert.deepEqual(records.map((record) => record[1]).slice(-1), ['app-catalog-refresh-recovered']);
  assert.equal(records.at(-1)[2].previousErrorCode, 'CATALOG_SIGNATURE_INVALID');
});

// The reason this exists: a branch track must be able to publish an app version
// and have the boxes following that branch see it, without a platform update and
// without merging to `main` first. Nothing here names a branch — the track
// answers with its own ref — so a new track needs no new code.
test('a branch track reads its own branch, and a release tag reads main', async () => {
  const asked = [];
  const serveRef = async (url) => {
    if (url.includes('/commits/')) { asked.push(decodeURIComponent(url.split('/commits/')[1])); return new Response(revision); }
    return serveRepo()(url);
  };

  for (const [track, expected] of [
    [{ ref: 'staging', type: 'branch' }, 'staging'],
    [{ ref: 'main', type: 'branch' }, 'main'],
    [{ ref: 'main', type: 'stable' }, 'main'],
  ]) {
    const service = catalogService({
      fetchImpl: serveRef,
      resolveCatalogRef: async () => (track.type === 'branch' ? track.ref : 'main'),
      stateDir: tempDir(),
    });
    await service.refresh();
    assert.equal(asked.at(-1), expected);
    assert.equal(service.status().ref, expected);
  }
});

// A cache is one ref's answer. Serving it after a track change would show the
// other branch's app versions, and its etag would make the conditional request
// answer 304 for a document this ref never fetched.
test('a catalog cached for another ref is discarded rather than served', async () => {
  const stateDir = tempDir();
  const conditional = [];
  const fetchImpl = async (url, options) => {
    if (options?.headers?.['If-None-Match']) conditional.push(url);
    return serveRepo()(url);
  };
  let ref = 'main';
  const service = catalogService({ fetchImpl, resolveCatalogRef: async () => ref, stateDir });

  await service.refresh();
  assert.equal(service.status().ref, 'main');

  ref = 'staging';
  service.lastAttemptedAt = null; // the 30s reuse window, not what is under test
  await service.refresh();
  assert.equal(service.status().ref, 'staging');
  assert.deepEqual(conditional, [], 'the other ref\'s etag must not be reused');
});

// Deriving the ref from the update track means the track has to be knowable. It
// is read from the update agent, which can be unreachable — a permanent state,
// not a version problem — and guessing `main` there would silently read the
// wrong branch on every box that follows another one.
test('a ref that cannot be resolved refuses the fetch instead of guessing a branch', async () => {
  const service = catalogService({
    fetchImpl: async () => { throw new Error('should never be reached'); },
    resolveCatalogRef: async () => { throw new Error('Update system agent is unavailable.'); },
    stateDir: tempDir(),
  });

  await assert.rejects(() => service.refresh(), { code: 'CATALOG_REF_UNRESOLVED' });
  assert.equal(service.catalog(), null);
});

test('a stable server is held to a package minimum MOS version, a server on a branch is not', async () => {
  let ref = null;
  const service = catalogService({ platformVersion: '0.22.0', resolveCatalogRef: async () => ref, stateDir: tempDir() });
  assert.equal(service.meetsMinimumMos('0.23.0'), false, 'an unknown track is held to the release rule');
  ref = 'main';
  await service.resolveTrack();
  assert.equal(service.meetsMinimumMos('0.23.0'), false);
  assert.equal(service.meetsMinimumMos('0.22.0'), true);
  ref = 'staging';
  await service.resolveTrack();
  assert.equal(service.meetsMinimumMos('0.23.0'), true);
});

test('a branch server with no catalog yet, or a failed download, still knows its track', async () => {
  const service = catalogService({
    fetchImpl: async () => { throw new Error('offline'); },
    platformVersion: '0.22.0',
    resolveCatalogRef: async () => 'staging',
    stateDir: tempDir(),
  });
  await assert.rejects(() => service.refresh());
  assert.equal(service.catalog(), null);
  assert.equal(service.meetsMinimumMos('0.23.0'), true);
});
