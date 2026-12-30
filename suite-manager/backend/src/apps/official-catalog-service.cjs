const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { CodedError } = require('../../../../shared/coded-error.cjs');
const { CATALOG_REFRESH_POLICY, DEFAULT_PACKAGE_LIMITS, PACKAGE_TESTS_DIR, advisoriesForVersion, canonicalPackagePath, compareSemver, digestAppPackage, validateAdvisoryIndex, validateCatalog } = require('./package-contracts.cjs');
const { readAppPackageManifest } = require('./package-manifest.cjs');
const { AppOperationLimiter } = require('./app-operation-limits.cjs');
const { createCandidateDir, releaseCandidateDir } = require('./candidate-storage.cjs');
const { readSigningPublicKey, verifyCatalogSignature } = require('./catalog-signature.cjs');
const { rateLimit } = require('./git-host-rate-limit.cjs');

const DEFAULT_LIMITS = Object.freeze({ catalogBytes: 1024 * 1024, timeoutMs: 10_000, ...DEFAULT_PACKAGE_LIMITS });
const COMMIT_PATTERN = /^[a-f0-9]{40}$/u;

class OfficialCatalogError extends CodedError {}

function githubRepository(repository) {
  let url;
  try { url = new URL(repository); } catch { throw new OfficialCatalogError('CATALOG_SOURCE_INVALID', 'Official catalog repository must be a valid HTTPS URL.'); }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password || url.port || url.search || url.hash) {
    throw new OfficialCatalogError('CATALOG_SOURCE_INVALID', 'Official catalog repository must be an uncredentialed github.com HTTPS URL.');
  }
  const parts = url.pathname.replace(/\/$/u, '').split('/').filter(Boolean);
  if (parts.length !== 2 || !parts.every((part) => /^[A-Za-z0-9_.-]+$/u.test(part))) {
    throw new OfficialCatalogError('CATALOG_SOURCE_INVALID', 'Official catalog repository must identify one GitHub owner and repository.');
  }
  return { owner: parts[0], repo: parts[1].replace(/\.git$/u, '') };
}

function httpFailure(response) {
  const limited = rateLimit(response);
  if (!limited) return new OfficialCatalogError('CATALOG_FETCH_FAILED', `Official catalog request failed with HTTP ${response.status}.`);
  const error = new OfficialCatalogError('CATALOG_RATE_LIMITED', 'GitHub is limiting how often this server may ask without an account. MOS tries again by itself once the limit resets.');
  return Object.assign(error, { retryAt: limited.retryAt });
}

async function boundedResponse(response, maximumBytes) {
  if (!response.ok) throw httpFailure(response);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maximumBytes) throw new OfficialCatalogError('CATALOG_TOO_LARGE', 'Official catalog response exceeds the byte limit.');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > maximumBytes) throw new OfficialCatalogError('CATALOG_TOO_LARGE', 'Official catalog response exceeds the byte limit.');
  return bytes;
}

class OfficialCatalogService {
  constructor({
    fetchImpl = globalThis.fetch,
    limiter = new AppOperationLimiter(),
    limits = DEFAULT_LIMITS,
    logger = null,
    now = () => new Date(),
    // Called after a refresh that produced a verified cache. The host-patch hold
    // list rides on this: a package the project needs to stop installing has to
    // reach every server within the hour, which is this loop, not a MOS release.
    onRefreshed = () => {},
    platformVersion = '0.0.0',
    random = Math.random,
    recordSecurityEvent = () => {},
    repository = 'https://github.com/rpuls/my-own-suite',
    // Which ref to read the catalog from. Resolved per refresh rather than once,
    // because an owner can change the update track without restarting.
    resolveCatalogRef = async () => 'main',
    signingPublicKey,
    stateDir,
  }) {
    this.resolveCatalogRef = resolveCatalogRef;
    this.fetch = fetchImpl;
    this.limiter = limiter;
    this.limits = limits;
    this.logger = logger;
    this.onRefreshed = onRefreshed;
    this.recordSecurityEvent = recordSecurityEvent;
    this.stateDir = stateDir;
    this.now = now;
    this.platformVersion = platformVersion;
    this.random = random;
    this.repository = repository;
    this.github = githubRepository(repository);
    // A MOS with no publisher key has no way to tell a catalog its publisher
    // produced from one anybody else did, and this catalog decides which
    // packages are treated as reviewed. There is no safe way to carry on
    // without it, so a release missing its key fails here rather than quietly
    // trusting whatever it is handed.
    if (!signingPublicKey) throw new OfficialCatalogError('CATALOG_SIGNING_KEY_MISSING', 'This MOS release is missing the official catalog signing key.');
    this.signingPublicKey = readSigningPublicKey(signingPublicKey);
    this.cachePath = path.join(stateDir, 'official-app-catalog.json');
    // The failure state the log already carries, so a repeated failure stays
    // quiet and a change of state does not.
    this.loggedErrorCode = null;
    this.timer = null;
    this.nextCheckAt = null;
    this.refreshing = null;
    this.trackRef = null;
    this.cache = this.readCache();
    this.failures = this.cache?.error?.failures || 0;
    this.lastAttemptedAt = this.cache?.attemptedAt || null;
    this.lastError = this.cache?.error || null;
  }

  // Signed bytes in, parsed result out. A parsed catalog cannot be re-verified —
  // re-serializing it does not reproduce what was signed — so the cache keeps the
  // text and the signature and derives everything else from them.
  verifiedText(text, signature, validate) {
    if (!verifyCatalogSignature({ bytes: text, publicKey: this.signingPublicKey, signature })) return null;
    try {
      const value = JSON.parse(text);
      return validate(value).length === 0 ? value : null;
    } catch {
      return null;
    }
  }

  // This cache is what an offline MOS decides trust from for as long as it stays
  // offline, and it sits in state rather than in the release, so it is verified
  // on the way in exactly as it was on the way out. A cache that no longer
  // verifies — tampered with, or signed by a key this release no longer carries —
  // is discarded rather than served.
  readCache() {
    try {
      const cache = JSON.parse(fs.readFileSync(this.cachePath, 'utf8'));
      if (!COMMIT_PATTERN.test(cache.revision)) return null;
      const catalog = this.verifiedText(cache.catalogText, cache.signature, validateCatalog);
      if (!catalog) return null;
      // Advisories ride alongside the catalog but must never make a valid catalog
      // cache unusable; drop them if they no longer verify or validate.
      const advisories = cache.advisoriesText
        ? this.verifiedText(cache.advisoriesText, cache.advisoriesSignature, validateAdvisoryIndex)
        : null;
      if (advisories) return { ...cache, advisories, catalog };
      const { advisoriesRevision, advisoriesSignature, advisoriesText, ...rest } = cache;
      return { ...rest, catalog };
    } catch {}
    return null;
  }

  // The parsed catalog and advisories are derived from the signed text, so only
  // the text and its signature are persisted: writing the parsed copy too would
  // let the two disagree, and the copy nobody verified would be the convenient
  // one to read.
  writeCache(cache) {
    const { advisories, catalog, ...persistable } = cache;
    fs.mkdirSync(path.dirname(this.cachePath), { recursive: true });
    const temporary = `${this.cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(persistable, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, this.cachePath);
  }

  async fetchSignature(revision, name) {
    const url = `https://raw.githubusercontent.com/${this.github.owner}/${this.github.repo}/${revision}/apps/${name}.sig`;
    const response = await this.request(url);
    if (response.status === 404) {
      throw new OfficialCatalogError(
        name === 'advisories.json' ? 'ADVISORIES_SIGNATURE_MISSING' : 'CATALOG_SIGNATURE_MISSING',
        `Official ${name} signature is missing.`,
      );
    }
    return (await boundedResponse(response, 1024)).toString('utf8');
  }

  noteSecurityEvent(eventType, at) {
    try {
      this.recordSecurityEvent({
        at,
        eventType,
        subject: crypto.createHash('sha256').update(this.repository).digest('hex').slice(0, 12),
      });
    } catch {}
  }

  status() {
    const fetchedAt = this.cache?.fetchedAt || null;
    const ageMs = fetchedAt ? Math.max(0, this.now().getTime() - Date.parse(fetchedAt)) : null;
    const advisoriesFetchedAt = this.cache?.advisoriesFetchedAt || null;
    const advisoriesAgeMs = advisoriesFetchedAt ? Math.max(0, this.now().getTime() - Date.parse(advisoriesFetchedAt)) : null;
    return {
      advisories: {
        count: this.cache?.advisories?.advisories?.length ?? null,
        error: this.cache?.advisoriesError || null,
        fetchedAt: advisoriesFetchedAt,
        freshness: !advisoriesFetchedAt ? 'unavailable' : advisoriesAgeMs > CATALOG_REFRESH_POLICY.cacheStaleAfterMs ? 'stale' : 'fresh',
        revision: this.cache?.advisoriesRevision || null,
      },
      // When this server first read the revision it holds, unlike `fetchedAt`,
      // which every successful check moves whether or not anything changed.
      changedAt: this.cache?.changedAt || null,
      checkedAt: this.lastAttemptedAt,
      error: this.lastError,
      fetchedAt,
      ref: this.cache?.ref || null,
      freshness: !fetchedAt ? 'unavailable' : ageMs > CATALOG_REFRESH_POLICY.cacheStaleAfterMs ? 'stale' : 'fresh',
      nextCheckAt: this.nextCheckAt,
      packageCount: this.cache?.catalog ? Object.keys(this.cache.catalog.packages || {}).length : null,
      repository: this.repository,
      revision: this.cache?.revision || null,
    };
  }

  catalog() { return this.cache?.catalog || null; }

  // The verified advisory bytes and their signature, for a consumer that must
  // re-verify them itself rather than trust this process. The parsed copy is
  // deliberately not offered: re-serializing it does not reproduce what was
  // signed, so only the text can be checked again.
  signedAdvisories() {
    const signature = this.cache?.advisoriesSignature || null;
    const text = this.cache?.advisoriesText || null;
    return signature && text ? { revision: this.cache?.advisoriesRevision || null, signature, text } : null;
  }

  // Applicable official advisories for an installed/candidate version. Advisories
  // are current source-trusted metadata; they never mutate installed snapshots.
  advisoriesFor(packageId, packageVersion) {
    if (!packageId || !packageVersion) return [];
    return advisoriesForVersion(this.cache?.advisories, packageId, packageVersion);
  }

  // A revision that publishes no feed at all still means "nothing to warn about",
  // as it did before this was signed. That is the honest limit of a signature: it
  // proves who wrote what MOS was given, never that MOS was given everything, and
  // withholding a feed cannot be told apart from never having published one.
  async fetchAdvisories(revision) {
    const url = `https://raw.githubusercontent.com/${this.github.owner}/${this.github.repo}/${revision}/apps/advisories.json`;
    const response = await this.request(url);
    if (response.status === 404) return { advisories: { advisories: [], schemaVersion: 1 }, advisoriesSignature: null, advisoriesText: null };
    const advisoriesText = (await boundedResponse(response, this.limits.catalogBytes)).toString('utf8');
    const advisoriesSignature = await this.fetchSignature(revision, 'advisories.json');
    if (!verifyCatalogSignature({ bytes: advisoriesText, publicKey: this.signingPublicKey, signature: advisoriesSignature })) {
      throw new OfficialCatalogError('ADVISORIES_SIGNATURE_INVALID', 'Official advisory feed is not signed by the key this MOS release trusts.');
    }
    const index = JSON.parse(advisoriesText);
    const errors = validateAdvisoryIndex(index);
    if (errors.length) {
      throw new OfficialCatalogError(
        'ADVISORIES_VERSION_SKEW',
        `The published advisory feed is not what MOS ${this.platformVersion} reads, so it was not used: ${errors.join(' ')}`,
      );
    }
    return { advisories: index, advisoriesSignature, advisoriesText };
  }

  async downloadCandidate(packageId) {
    const entry = this.catalog()?.packages?.[packageId];
    if (!entry || !this.cache?.revision) throw new OfficialCatalogError('CANDIDATE_UNAVAILABLE', 'That package is not available in the verified catalog cache.');
    // Bounded per package: reviewed or not, a candidate download is still one
    // file-by-file walk of a GitHub tree and a package written to disk.
    return this.limiter.runDownload(`${this.repository}#${packageId}`, () => this.performDownload(packageId, entry));
  }

  async performDownload(packageId, entry) {
    const revision = this.cache.revision;
    const candidateDir = createCandidateDir(this.stateDir, `${packageId}-`);
    let fileCount = 0;
    let packageBytes = 0;
    const visit = async (repositoryPath) => {
      const apiUrl = `https://api.github.com/repos/${this.github.owner}/${this.github.repo}/contents/${repositoryPath}?ref=${revision}`;
      const listing = JSON.parse((await boundedResponse(await this.request(apiUrl), this.limits.catalogBytes)).toString('utf8'));
      if (!Array.isArray(listing)) throw new OfficialCatalogError('CANDIDATE_CONTENTS_INVALID', 'GitHub returned invalid candidate directory metadata.');
      for (const item of listing) {
        const relativePath = String(item.path || '').slice(`${entry.path}/`.length);
        const canonical = canonicalPackagePath(relativePath);
        if (!canonical || item.path !== `${entry.path}/${canonical}`) throw new OfficialCatalogError('CANDIDATE_PATH_INVALID', 'Candidate contains a non-canonical path.');
        if (item.type === 'dir') {
          if (canonical === PACKAGE_TESTS_DIR) continue;
          await visit(item.path);
          continue;
        }
        if (item.type !== 'file') throw new OfficialCatalogError('CANDIDATE_CONTENTS_INVALID', 'Candidate contains an unsupported repository entry.');
        fileCount += 1;
        if (fileCount > this.limits.maxFiles) throw new OfficialCatalogError('CANDIDATE_TOO_LARGE', 'Candidate exceeds the file-count limit.');
        if (!Number.isInteger(item.size) || item.size < 0 || item.size > this.limits.maxFileBytes) throw new OfficialCatalogError('CANDIDATE_TOO_LARGE', 'Candidate file exceeds the byte limit.');
        packageBytes += item.size;
        if (packageBytes > this.limits.maxPackageBytes) throw new OfficialCatalogError('CANDIDATE_TOO_LARGE', 'Candidate exceeds the package byte limit.');
        const expectedUrl = `https://raw.githubusercontent.com/${this.github.owner}/${this.github.repo}/${revision}/${item.path}`;
        if (item.download_url !== expectedUrl) throw new OfficialCatalogError('CANDIDATE_SOURCE_INVALID', 'Candidate file URL is not bound to the resolved source revision.');
        const bytes = await boundedResponse(await this.request(expectedUrl), this.limits.maxFileBytes);
        const destination = path.join(candidateDir, ...canonical.split('/'));
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, bytes, { mode: 0o600 });
      }
    };
    try {
      await visit(entry.path);
      const packageDigest = digestAppPackage(candidateDir);
      if (packageDigest !== entry.packageDigest) throw new OfficialCatalogError('CANDIDATE_DIGEST_MISMATCH', 'Downloaded candidate does not match the verified catalog digest.');
      const appPackage = readAppPackageManifest(candidateDir);
      if (appPackage.manifest.id !== packageId || appPackage.manifest.version !== entry.packageVersion) throw new OfficialCatalogError('CANDIDATE_IDENTITY_MISMATCH', 'Downloaded candidate identity does not match the verified catalog.');
      return {
        ...appPackage,
        cleanup: () => releaseCandidateDir(candidateDir),
        packageDigest,
        source: { kind: 'official-git', path: entry.path, repository: this.repository, revision, trust: 'mos-reviewed' },
      };
    } catch (error) {
      releaseCandidateDir(candidateDir);
      if (error instanceof OfficialCatalogError) throw error;
      throw new OfficialCatalogError('CANDIDATE_INVALID', 'Downloaded candidate failed package validation.');
    }
  }

  // Catalog URLs are exact and pinned, so a redirect means GitHub is steering the
  // request somewhere it was not asked to go, and it is refused rather than
  // followed. A redirect is a 3xx carrying a Location, though — `304 Not Modified`
  // is a 3xx without one, and it is the expected answer to the conditional catalog
  // fetch, so it is handed back to the caller rather than mistaken for a redirect.
  async request(url, headers = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.limits.timeoutMs);
    try {
      const response = await this.fetch(url, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'mos-catalog', ...headers }, redirect: 'manual', signal: controller.signal });
      if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
        throw new OfficialCatalogError('CATALOG_REDIRECT_REJECTED', 'Official catalog requests must not redirect.');
      }
      return response;
    } catch (error) {
      if (error instanceof OfficialCatalogError) throw error;
      const { host } = new URL(url);
      throw new OfficialCatalogError('CATALOG_FETCH_FAILED', error?.name === 'AbortError'
        ? `${host} did not answer in time.`
        : `MOS could not reach ${host}. Check that this server is online.`);
    } finally { clearTimeout(timer); }
  }

  // Milliseconds a freshly fetched catalog stays reusable. Zero once the window
  // has passed, and zero if the last attempt failed so a retry is never blocked.
  reusableForMs() {
    if (!this.lastAttemptedAt || this.lastError) return 0; // a failed attempt must never block its retry
    const elapsed = this.now().getTime() - Date.parse(this.lastAttemptedAt);
    if (!Number.isFinite(elapsed) || elapsed < 0) return 0;
    return Math.max(0, CATALOG_REFRESH_POLICY.reuseWindowMs - elapsed);
  }

  // Fetches the catalog from GitHub and always answers with one: joining an
  // in-flight fetch, or reusing a recent success, rather than failing.
  async refresh() {
    if (this.refreshing) return this.refreshing;
    const reusedForMs = this.reusableForMs();
    if (reusedForMs > 0) return { catalog: this.catalog(), reusedForMs, status: this.status() };
    this.refreshing = this.performRefresh().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async performRefresh() {
    const attemptedAt = this.now().toISOString();
    this.lastAttemptedAt = attemptedAt;
    let step = 'working out which update track this server follows';
    try {
      // The catalog is read from the ref this box's own code came from, so a
      // release can never be handed a catalog older than the validator reading
      // it. Nothing here names a branch: a track answers with its own ref and a
      // release tag answers with `main`, which is ahead of it by construction
      // and is what lets an app update without a platform update.
      const catalogRef = await this.resolveTrack();
      if (!catalogRef) {
        throw new OfficialCatalogError('CATALOG_REF_UNRESOLVED', 'MOS could not establish which update track this server follows, so it did not fetch the app catalog.');
      }
      // A catalog fetched for another ref is not this ref's answer, and its etag
      // would make a conditional request return 304 for the wrong document.
      if (this.cache && this.cache.ref !== catalogRef) this.cache = null;
      step = `asking GitHub for the newest commit on ${catalogRef}`;
      const refUrl = `https://api.github.com/repos/${this.github.owner}/${this.github.repo}/commits/${encodeURIComponent(catalogRef)}`;
      // The commit id alone: the full commit carries its whole diff, and a release
      // merge on `main` made that 1.2 MB, over the limit for every stable server.
      const revision = (await boundedResponse(await this.request(refUrl, { Accept: 'application/vnd.github.sha' }), 1024)).toString('utf8').trim();
      if (!COMMIT_PATTERN.test(revision)) throw new OfficialCatalogError('CATALOG_REVISION_INVALID', 'GitHub did not resolve the catalog branch to an immutable commit.');
      step = 'downloading the catalog';
      const catalogUrl = `https://raw.githubusercontent.com/${this.github.owner}/${this.github.repo}/${revision}/apps/catalog.json`;
      const response = await this.request(catalogUrl, this.cache?.revision === revision && this.cache?.etag ? { 'If-None-Match': this.cache.etag } : {});
      if (response.status === 304 && this.cache) {
        this.cache = { ...this.cache, attemptedAt, error: null, fetchedAt: attemptedAt, ref: catalogRef, revision };
      } else {
        const catalogText = (await boundedResponse(response, this.limits.catalogBytes)).toString('utf8');
        // Before it is parsed, let alone believed. Whoever served these bytes had
        // to hold the publisher's key to have MOS act on them, so being able to
        // push to the repository, or to convince this box that you are GitHub, is
        // no longer enough to decide what it treats as reviewed.
        step = 'downloading the catalog signature';
        const signature = await this.fetchSignature(revision, 'catalog.json');
        step = 'checking the catalog against its signature';
        if (!verifyCatalogSignature({ bytes: catalogText, publicKey: this.signingPublicKey, signature })) {
          throw new OfficialCatalogError('CATALOG_SIGNATURE_INVALID', 'Official catalog is not signed by the key this MOS release trusts.');
        }
        step = 'reading the catalog';
        const catalog = JSON.parse(catalogText);
        const errors = validateCatalog(catalog);
        // The signature verified, so the publisher wrote this document and meant
        // it. A field this release requires and the document does not carry is
        // therefore version skew between code and catalog, not a broken catalog
        // and not something the owner can fix: MOS is released from a branch,
        // the catalog is published on `main`, and a release that adds a required
        // field reads the older published catalog until its own catalog lands
        // there. Apps keep updating from this box's own checkout meanwhile.
        if (errors.length) {
          throw new OfficialCatalogError(
            'CATALOG_VERSION_SKEW',
            `The published app catalog is not what MOS ${this.platformVersion} reads, so it was not used: ${errors.join(' ')}`,
          );
        }
        const changedAt = this.cache?.revision === revision ? this.cache.changedAt || null : attemptedAt;
        this.cache = { attemptedAt, catalog, catalogText, changedAt, error: null, etag: response.headers.get('etag') || null, fetchedAt: attemptedAt, ref: catalogRef, revision, signature };
      }
      this.failures = 0;
      this.lastError = null;
      if (this.loggedErrorCode) {
        this.logger?.info('app-catalog-refresh-recovered', { previousErrorCode: this.loggedErrorCode, ref: catalogRef, revision });
        this.loggedErrorCode = null;
      }
      // Advisories are fetched from the same immutable revision, so they only
      // change when the revision does. A malformed or unreachable feed keeps the
      // last-known-good advisories and never fails the catalog refresh.
      if (this.cache.advisoriesRevision !== revision) {
        try {
          this.cache = { ...this.cache, ...await this.fetchAdvisories(revision), advisoriesError: null, advisoriesFetchedAt: attemptedAt, advisoriesRevision: revision };
        } catch (error) {
          // An advisory feed that does not verify is not a feed MOS may act on,
          // but withholding advisories is exactly what suppressing them looks
          // like, so it is counted rather than only swallowed.
          const safeError = { code: error.code || 'ADVISORIES_FETCH_FAILED', message: error.message || 'Official advisory refresh failed.' };
          this.cache = { ...this.cache, advisoriesError: safeError };
          if (['ADVISORIES_SIGNATURE_INVALID', 'ADVISORIES_SIGNATURE_MISSING'].includes(error?.code)) {
            this.noteSecurityEvent('app-catalog-signature-invalid', attemptedAt);
          }
        }
      }
      this.writeCache(this.cache);
      // Fire-and-forget: whatever acts on a refresh is downstream of it, and a
      // consumer that throws must not turn a good catalog into a failed refresh.
      try { Promise.resolve(this.onRefreshed({ advisoriesRevision: this.cache.advisoriesRevision || null })).catch(() => {}); } catch {}
      return { catalog: this.catalog(), reusedForMs: 0, status: this.status() };
    } catch (error) {
      this.failures += 1;
      const safeError = {
        at: attemptedAt,
        code: error.code || 'CATALOG_FETCH_FAILED',
        failures: this.failures,
        message: error.message || 'Official catalog refresh failed.',
        retryAt: error.retryAt || null,
        step,
      };
      this.lastError = safeError;
      // Only a catalog its publisher did not sign is a security signal. A refresh
      // that merely did not happen is network timing, and stays in `lastError` and the log.
      if (['CATALOG_SIGNATURE_INVALID', 'CATALOG_SIGNATURE_MISSING'].includes(error?.code)) {
        this.noteSecurityEvent('app-catalog-signature-invalid', attemptedAt);
      }
      // A refresh failure used to reach `lastError`, the cache file and the
      // security-event counter but never the log, so the journal and the
      // diagnostics file showed a healthy server whose catalog had not refreshed
      // once. Logged on a change of state rather than per attempt: the owner
      // path retries on every Apps screen mount with no backoff, and the same
      // failure repeated is not new information for whoever reads the journal.
      if (safeError.code !== this.loggedErrorCode) {
        this.loggedErrorCode = safeError.code;
        this.logger?.warn('app-catalog-refresh-failed', { errorCode: safeError.code, reason: safeError.message, ref: this.cache?.ref || null, revision: this.cache?.revision || null });
      }
      if (this.cache) {
        this.cache = { ...this.cache, attemptedAt, error: safeError };
        this.writeCache(this.cache);
      }
      throw Object.assign(error, { catalogStatus: this.status() });
    }
  }

  // Asked of the update agent, never read off the catalog cache: a fresh server has
  // no cache, and a failed download must not change which rule a package is held to.
  async resolveTrack() {
    const ref = await this.resolveCatalogRef().catch(() => null);
    if (ref) this.trackRef = ref;
    return ref;
  }

  // A server on a branch runs code ahead of its VERSION, so there a minimum MOS version
  // names the release that will first carry a package. An unknown track is held to the release rule.
  meetsMinimumMos(minimum) {
    return Boolean(this.trackRef && this.trackRef !== 'main') || compareSemver(this.platformVersion, minimum || '0.0.0') >= 0;
  }

  updateFor(packageId, instance) {
    const candidate = this.catalog()?.packages?.[packageId] || null;
    if (!candidate) return { available: null, installed: instance ? { packageDigest: instance.packageDigest, packageVersion: instance.packageVersion } : null, status: instance ? 'not-in-catalog' : 'unavailable' };
    const available = {
      ...candidate,
      compatibility: this.meetsMinimumMos(candidate.minimumMosVersion) ? 'compatible' : 'requires-platform-update',
      // Named because it is no longer the only channel an update can arrive on:
      // a package newer than this in the box's own checkout wins instead, and
      // the owner should never have to guess which one answered.
      sourceChannel: 'catalog',
      sourceRevision: this.cache.revision,
    };
    if (!instance) return { available, installed: null, status: 'installable' };
    const installed = { packageDigest: instance.packageDigest, packageVersion: instance.packageVersion };
    // Version alone decides this, never the digest. An official app is installed
    // from the checkout on this box, not downloaded from the catalog, so the
    // installed digest describes whatever contents that checkout held while the
    // catalog digest describes the catalog branch's tip. The two are equal only
    // when the checkout happens to sit exactly on that tip, which is false for
    // every box pinned to a release tag and every box tracking a branch. Reading
    // their inequality as a tampering signal reported the ordinary case as a
    // fault. The digest is still what an update is verified against, at the point
    // MOS actually downloads candidate bytes to apply (see downloadCandidate),
    // where there is a real reference to compare to.
    const comparison = compareSemver(candidate.packageVersion, instance.packageVersion);
    const status = comparison > 0 ? 'update-available'
      : comparison < 0 ? 'installed-newer'
        : 'current';
    return { available, installed, status };
  }

  schedule() {
    if (this.timer) return;
    const base = this.failures ? Math.min(CATALOG_REFRESH_POLICY.backoffInitialMs * (2 ** (this.failures - 1)), CATALOG_REFRESH_POLICY.backoffMaximumMs) : CATALOG_REFRESH_POLICY.catalogIntervalMs;
    const jittered = Math.round(base * (1 + ((this.random() * 2) - 1) * CATALOG_REFRESH_POLICY.jitterRatio));
    // A rate limit names the moment it lifts; asking before then is refused again.
    const untilRetry = this.lastError?.retryAt ? Date.parse(this.lastError.retryAt) - this.now().getTime() : 0;
    const delay = Math.max(jittered, Number.isFinite(untilRetry) ? untilRetry : 0);
    this.nextCheckAt = new Date(this.now().getTime() + delay).toISOString();
    this.timer = setTimeout(async () => {
      this.timer = null;
      try { await this.refresh(); } catch {}
      this.schedule();
    }, delay);
    this.timer.unref?.();
  }

  stop() { if (this.timer) clearTimeout(this.timer); this.timer = null; }
}

module.exports = { OfficialCatalogError, OfficialCatalogService, githubRepository };
