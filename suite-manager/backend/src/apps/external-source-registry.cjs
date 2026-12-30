const crypto = require('node:crypto');

const { CodedError } = require('../../../../shared/coded-error.cjs');
const {
  describeRequestedPermissions,
  namespacedPackageId,
  validateConstrainedCapabilities,
  validateExternalIdentity,
  validateSourceIdentity,
} = require('./package-contracts.cjs');

// Owner-added package sources are always non-official and therefore never
// mos-reviewed. Trust is recorded independently of the package's own metadata
// (a package cannot promote its own trust).
//
// `publisher-signed` is a claim MOS cannot yet check: there is no publisher key
// to check a signature against, because nothing registers or pins one. Accepting
// it on the strength of a signature nobody verified would put a "signed by the
// publisher" label on a source whose signature could be any string at all, which
// is worse than the unverified label it replaces — an owner reads that label and
// decides to install. Until publisher keys exist, the claim is refused rather
// than displayed, and every external source is unverified.
const COMMIT_PATTERN = /^[a-f0-9]{40}$/u;
const SOURCE_KINDS = new Set(['external-git', 'local']);
const SOURCE_TRUST = new Set(['unverified']);
const SOURCE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/u;
const SOURCE_STATUSES = new Set(['active', 'unavailable', 'compromised', 'removed']);
// New installs are only allowed from an active source. Every other status keeps
// existing installs manageable from their snapshots but blocks new installs.
const INSTALL_BLOCKING_STATUSES = new Set(['unavailable', 'compromised', 'removed']);
// A source that is confirmed compromised or removed is terminal; it must not be
// silently re-activated. Unavailability is recoverable once the owner
// re-confirms the source.
const STATUS_TRANSITIONS = Object.freeze({
  active: new Set(['unavailable', 'compromised', 'removed']),
  compromised: new Set(['removed']),
  removed: new Set([]),
  unavailable: new Set(['active', 'compromised', 'removed']),
});

// Anything not listed is a validation failure and answers 400.
const EXTERNAL_SOURCE_STATUS = Object.freeze({
  CANDIDATE_CONTENTS_INVALID: 422,
  CANDIDATE_INVALID: 422,
  CANDIDATE_PATH_INVALID: 422,
  CANDIDATE_REJECTED: 422,
  CANDIDATE_SOURCE_INVALID: 422,
  CANDIDATE_TOO_LARGE: 422,
  SOURCE_ALREADY_ADDED: 409,
  SOURCE_FETCH_FAILED: 502,
  SOURCE_FOLLOWS_OTHER_BRANCH: 409,
  SOURCE_INSTALL_UNAVAILABLE: 503,
  SOURCE_NOT_FOUND: 404,
  SOURCE_NOT_INSTALLABLE: 409,
  SOURCE_REDIRECT_REJECTED: 502,
  SOURCE_STATUS_TRANSITION_INVALID: 409,
  SOURCE_TOO_LARGE: 502,
});

class ExternalSourceError extends CodedError {
  constructor(code, message) {
    const statusCode = EXTERNAL_SOURCE_STATUS[code] || 400;
    // A git host that failed the request is the owner's to act on, so its sentence
    // reaches them; only MOS being unable to install is a fault of MOS's own.
    super(code, message, { internal: code === 'SOURCE_INSTALL_UNAVAILABLE', statusCode });
  }
}

// External sources must be uncredentialed HTTPS. `local`/`file` sources exist
// only for deterministic development and tests and are rejected unless the
// caller explicitly opts in.
function validateSourceUrl(repository, { allowLocalSources = false } = {}) {
  let url;
  try { url = new URL(String(repository)); } catch { return ['source repository must be a valid URL.']; }
  const localHost = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
  if (url.protocol === 'file:' || (url.protocol === 'http:' && localHost)) {
    return allowLocalSources ? [] : ['local and file sources are development-only.'];
  }
  const errors = [];
  if (url.protocol !== 'https:') errors.push('source repository must use HTTPS.');
  if (url.username || url.password) errors.push('source repository must not embed credentials.');
  if (url.hash) errors.push('source repository must not contain a fragment.');
  return errors;
}

function sourceId(repository, catalogPath) {
  const normalized = `${String(repository).trim().toLowerCase().replace(/\.git$/u, '').replace(/\/+$/u, '')}\n${String(catalogPath).trim().toLowerCase()}`;
  return `src-${crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 12)}`;
}

// Build a normalized, persistable source record from owner input. Source URL,
// revision, publisher, signature, and trust are stored separately from any
// package metadata the source later serves.
function buildSourceRecord(input, { allowLocalSources = false, now = () => new Date() } = {}) {
  const kind = input?.kind || 'external-git';
  if (!SOURCE_KINDS.has(kind)) throw new ExternalSourceError('SOURCE_KIND_INVALID', 'Unsupported source kind.');
  if (kind === 'local' && !allowLocalSources) throw new ExternalSourceError('SOURCE_KIND_INVALID', 'Local sources are development-only.');
  const repository = String(input?.repository || '').trim();
  if (!repository) throw new ExternalSourceError('SOURCE_URL_INVALID', 'A source repository URL is required.');
  const urlErrors = validateSourceUrl(repository, { allowLocalSources });
  if (urlErrors.length) throw new ExternalSourceError('SOURCE_URL_INVALID', urlErrors.join(' '));
  // External packages live in a `.mos/` folder at the repository root, so the
  // catalog path is fixed by convention rather than supplied by the owner.
  const catalogPath = String(input?.catalogPath || '.mos').trim();
  if (catalogPath.includes('..') || catalogPath.startsWith('/')) throw new ExternalSourceError('SOURCE_PATH_INVALID', 'Source catalog path must be repository-local.');
  const trust = input?.trust || 'unverified';
  if (!SOURCE_TRUST.has(trust)) throw new ExternalSourceError('SOURCE_TRUST_INVALID', 'External package sources are recorded as unverified; MOS cannot yet verify a publisher signature.');
  // Kept, because a source that offers one has said something about itself worth
  // storing, and pinning it is what a later publisher-key check would compare
  // against. It buys no trust in the meantime: nothing has verified it.
  const signature = input?.signature ? String(input.signature) : null;
  // The branch or tag the source follows; null follows the repository's default branch.
  const ref = input?.ref ? String(input.ref).trim() : null;
  if (ref && (!SOURCE_REF_PATTERN.test(ref) || ref.includes('..'))) throw new ExternalSourceError('SOURCE_REF_INVALID', 'That branch or tag name is not valid.');
  const at = now().toISOString();
  return {
    addedAt: at,
    catalogPath,
    id: sourceId(repository, catalogPath),
    kind,
    publisher: input?.publisher ? String(input.publisher) : null,
    ref,
    repository,
    revision: null,
    signature,
    status: 'active',
    statusReason: null,
    trust,
    updatedAt: at,
  };
}

function sourceInstallable(record) {
  return record?.status === 'active';
}

// Bind the immutable revision resolved from the source. Kept out of
// buildSourceRecord so a stored record cannot claim a revision it never
// resolved to.
function withRevision(record, revision) {
  if (!COMMIT_PATTERN.test(String(revision))) throw new ExternalSourceError('SOURCE_REVISION_INVALID', 'Source revision must be an immutable commit.');
  return { ...record, revision };
}

function withStatus(record, status, reason = null) {
  if (!SOURCE_STATUSES.has(status)) throw new ExternalSourceError('SOURCE_STATUS_INVALID', 'Unsupported source status.');
  const allowed = STATUS_TRANSITIONS[record?.status] || new Set();
  if (status !== record?.status && !allowed.has(status)) {
    throw new ExternalSourceError('SOURCE_STATUS_TRANSITION_INVALID', `A ${record?.status} source cannot transition to ${status}.`);
  }
  return { ...record, status, statusReason: reason };
}

// The one mapping from an installed instance's recorded source fields back to
// the identity of the source that installed it. Production installs record the
// source's catalog path (`.mos`) as the instance's sourcePath — not a
// per-package subpath — so a source and its instances are tied together by this
// identity, never by path prefixing. Shared by removalPlan below and the
// update-candidate lookup in app-package-service so the two cannot drift.
function instanceSourceId(instance) {
  return sourceId(instance?.sourceRepository, instance?.sourcePath);
}

// Removing a source is metadata-only: it never uninstalls a snapshot. Installed
// instances whose source matches the removed record become source-orphaned but
// remain fully manageable from their preserved snapshots.
function removalPlan(record, instances = []) {
  const removedSourceId = sourceId(record?.repository, record?.catalogPath);
  const orphanedInstanceIds = (Array.isArray(instances) ? instances : [])
    .filter((instance) => instance?.sourceKind === 'external-git' && instanceSourceId(instance) === removedSourceId)
    .map((instance) => instance.id);
  return { keepsSnapshots: true, orphanedInstanceIds, removedRecord: withStatus(record, 'removed', 'Removed by owner.') };
}

// Collision-safe instance identity for a package served by this source.
function instanceNamespaceId(record, packageId) {
  return namespacedPackageId({ kind: record?.kind, path: `${record?.catalogPath}/${packageId}`, repository: record?.repository, trust: record?.trust }, packageId);
}

// One fail-closed gate every external candidate must pass before build/apply:
// source identity, non-impersonation, and the constrained capability profile.
// A minimum MOS this server lacks is not a fault of the package: it is a host
// requirement (host-requirements.cjs), so the card can say so. Returns the requested-permission surface for owner
// consent alongside any blocking errors.
function validateExternalCandidate({ manifest, officialPackageIds = [], source }) {
  const errors = [
    ...validateSourceIdentity(source, { officialRepository: null }),
    ...validateExternalIdentity(manifest, source, { officialPackageIds }),
    ...validateConstrainedCapabilities(manifest, { trust: source?.trust }),
  ];
  // Every candidate reaching this gate is external by construction, so the
  // permissions an owner is shown name the `ext-` addresses it will really serve.
  return { errors: [...new Set(errors)], permissions: describeRequestedPermissions(manifest, { external: true }) };
}

module.exports = {
  ExternalSourceError,
  INSTALL_BLOCKING_STATUSES,
  buildSourceRecord,
  instanceNamespaceId,
  instanceSourceId,
  removalPlan,
  sourceId,
  sourceInstallable,
  validateExternalCandidate,
  validateSourceUrl,
  withRevision,
  withStatus,
};
