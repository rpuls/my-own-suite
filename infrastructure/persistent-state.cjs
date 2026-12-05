// Canonical persistent-state contract for MOS backup and recovery.
//
// This module is the single answer to "what state does MOS own, and how is it
// recognized?". The backup agent, the apps agent, and Suite Manager all derive
// resource names, ownership labels, and backup coverage from here so that a
// new app or feature participates in recovery by declaration alone — never by
// adding backup code.
//
// State classes:
// - authoritative-persistent: cannot be regenerated; the backup payload.
// - reproducible-software:    recreatable from recorded identities; carried in
//                             bundles only so restore does not depend on any
//                             remote being reachable.
// - generated-runtime:        projections (containers, routes, Homepage
//                             entries); restore rebuilds and verifies them.
// - machine-local:            policy or scratch state that stays with the
//                             machine (agent journals, rescue copies, claim
//                             tokens).
// - excluded:                 regenerable caches never worth carrying.

const { easyDoorIdPath } = require('../shared/easy-door.cjs');

const APP_VOLUME_PREFIX = 'mos-app-';
const SUITE_MANAGER_DATABASE_FILENAME = 'suite-manager.sqlite';

// Docker object labels that mark a resource as MOS-owned. `owned` is the
// authoritative marker; `resource` is the stable logical identity; `package`
// and `instance` tie the resource to the installation that created it so a
// later installation can never silently adopt another installation's data.
const OWNERSHIP_LABELS = Object.freeze({
  instance: 'mos.instance',
  owned: 'mos.owned',
  package: 'mos.package',
  resource: 'mos.resource',
});

// Backup schema. Version 4 stores every backup as snapshots in an encrypted,
// deduplicating repository on the destination. The unencrypted tar bundles of
// versions 2 and 3 are no longer readable: their restore path was removed once
// the repository path was drill-verified, so a pre-4 backup is refused by
// validation before any mutation rather than half-restored.
//
// Within a generation this list only ever grows. A backup is readable by the
// MOS that wrote it and by every MOS after it, so raising the written version
// means appending the new one, never replacing the old. Dropping a version is
// a generation break: a major platform event that keeps the last release able
// to read it installable for good, rather than migrating forward from it.
const BACKUP_SCHEMA_VERSION = 4;
const RESTORE_COMPATIBLE_SCHEMA_VERSIONS = Object.freeze([4]);

// Beta ceiling for total raw authoritative state in one backup. Deliberately
// conservative: the streaming and space-accounting behavior beyond this size
// is unproven, and a refused backup is safer than an unrestorable one.
const BACKUP_BETA_MAX_TOTAL_BYTES = 256 * 1024 * 1024 * 1024;

function appVolumeName(packageId, volumeName) {
  return `${APP_VOLUME_PREFIX}${packageId}-${volumeName}`;
}

function appVolumeLabels({ instanceId, name, packageId }) {
  const labels = {
    [OWNERSHIP_LABELS.owned]: 'true',
    [OWNERSHIP_LABELS.resource]: `docker-volume:${name}`,
  };
  if (packageId) labels[OWNERSHIP_LABELS.package] = packageId;
  if (instanceId) labels[OWNERSHIP_LABELS.instance] = instanceId;
  return labels;
}

// Ownership evidence for one Docker volume, strongest first:
// - labeled: carries the MOS ownership label written at creation.
// - derived: unlabeled (created before labeling existed) but named
//   `mos-app-<packageId>-…` for a package this installation or the backup
//   being restored actually knows.
// - ambiguous: wears the prefix but matches no known package. Reported, never
//   destructively touched — a bare name prefix is not authority.
function volumeOwnership(volume, knownPackageIds) {
  const labels = volume.labels || {};
  if (labels[OWNERSHIP_LABELS.owned] === 'true') {
    return {
      instanceId: labels[OWNERSHIP_LABELS.instance] || null,
      ownership: 'labeled',
      packageId: labels[OWNERSHIP_LABELS.package] || null,
    };
  }
  if (!String(volume.name || '').startsWith(APP_VOLUME_PREFIX)) return null;
  for (const packageId of knownPackageIds || []) {
    if (volume.name.startsWith(`${APP_VOLUME_PREFIX}${packageId}-`)) {
      return { instanceId: null, ownership: 'derived', packageId };
    }
  }
  return { instanceId: null, ownership: 'ambiguous', packageId: null };
}

function classifyVolumes(volumes, knownPackageIds) {
  const ambiguous = [];
  const owned = [];
  for (const volume of volumes || []) {
    const evidence = volumeOwnership(volume, knownPackageIds);
    if (!evidence) continue;
    if (evidence.ownership === 'ambiguous') ambiguous.push(volume.name);
    else owned.push({ instanceId: evidence.instanceId, name: volume.name, ownership: evidence.ownership, packageId: evidence.packageId });
  }
  return {
    ambiguous: ambiguous.sort(),
    owned: owned.sort((left, right) => left.name.localeCompare(right.name)),
  };
}

// The complete classification of MOS-managed state on a host. Entries with
// `backedUp: true` and a `stagePath` are staged into the bundle's state tree
// at that relative path and restored back to `path`, or left as they are when
// `keptWhenAbsent` and the backup has none; entries with
// `emptyContent` are reset to it before a restore rebuilds them. The backup
// engine stages and resets exactly this list, so adding a managed location
// means adding an entry here, not editing engine code. Volumes are enumerated
// dynamically via `classifyVolumes` and appear here as the contract entry
// `app-volumes`.
function managedStateTargets({ caddyDir = '/etc/caddy', easyDoorIdFile = easyDoorIdPath(), secretsDir = '/etc/mos/secrets', stateDir, stateRoot }) {
  return [
    {
      backedUp: true,
      class: 'authoritative-persistent',
      // The SQLite database is excluded from the tree copy and captured as a
      // consistent snapshot instead; the candidate cache and upload staging are transient.
      exclude: ['app-candidates', 'file-uploads', SUITE_MANAGER_DATABASE_FILENAME, `${SUITE_MANAGER_DATABASE_FILENAME}-shm`, `${SUITE_MANAGER_DATABASE_FILENAME}-wal`],
      id: 'suite-manager-state',
      kind: 'directory',
      path: stateDir,
      sqliteDatabase: SUITE_MANAGER_DATABASE_FILENAME,
      stagePath: 'var-lib-mos/suite-manager',
    },
    {
      backedUp: true,
      class: 'reproducible-software',
      id: 'app-package-snapshots',
      kind: 'directory',
      path: `${stateRoot}/app-packages`,
      stagePath: 'var-lib-mos/app-packages',
    },
    {
      backedUp: true,
      class: 'authoritative-persistent',
      id: 'shared-storage-grants',
      kind: 'file',
      path: `${stateRoot}/shared-storage-grants.json`,
      stagePath: 'var-lib-mos/shared-storage-grants.json',
    },
    {
      backedUp: true,
      class: 'authoritative-persistent',
      id: 'homepage-config',
      kind: 'directory',
      path: `${stateRoot}/homepage/config`,
      stagePath: 'var-lib-mos/homepage/config',
    },
    // The id in this install's Easy Door name, carried so a restored suite can take
    // its old name back and every device set up with it works again. Moving onto
    // it is still the owner's step, under the address below. A backup without
    // one, from a cloud server, leaves this machine's own id in place.
    {
      backedUp: true,
      class: 'authoritative-persistent',
      id: 'easy-door-id',
      keptWhenAbsent: true,
      kind: 'file',
      path: easyDoorIdFile,
      stagePath: 'var-lib-mos-easy-door/id',
    },
    // The address this suite publishes on. Never backed up and never restored:
    // it belongs to the machine, and a restore that carried it would move the
    // suite off the address its owner is standing on.
    {
      backedUp: false,
      class: 'machine-local',
      id: 'suite-address',
      kind: 'directory',
      path: `${stateRoot}/suite-address`,
    },
    // Written by the installer and rewritten by the domain module; it survives
    // a restore untouched because it belongs to this machine's address.
    {
      backedUp: false,
      class: 'machine-local',
      id: 'caddy-Caddyfile',
      kind: 'file',
      path: `${caddyDir}/Caddyfile`,
    },
    // Projections of the restored database and Homepage config. A restore resets
    // each to its empty content and rebuilds it, so nothing this machine served
    // before the restore can survive beside what the backup names.
    {
      backedUp: false,
      class: 'generated-runtime',
      emptyContent: '# No user-managed Homepage routes.\n',
      id: 'caddy-mos-homepage-routes.caddy',
      kind: 'file',
      path: `${caddyDir}/mos-homepage-routes.caddy`,
    },
    {
      backedUp: false,
      class: 'generated-runtime',
      emptyContent: '# No app runtime routes.\n',
      id: 'caddy-mos-app-routes.caddy',
      kind: 'file',
      path: `${caddyDir}/mos-app-routes.caddy`,
    },
    {
      backedUp: true,
      class: 'authoritative-persistent',
      id: 'https-provider-secret',
      kind: 'file',
      // Restored to `parkedPath`, never to `path`: the live file is read by
      // Caddy at process start, so a restore that wrote it would leave the
      // running Caddy holding a token it cannot see — which is exactly how a
      // successful restore once came back serving nothing. Only the domain
      // module writes the live file, and it restarts Caddy when it does.
      parkedPath: `${secretsDir}/caddy-cloudflare.env.parked`,
      path: `${secretsDir}/caddy-cloudflare.env`,
      stagePath: 'etc/mos/secrets/caddy-cloudflare.env',
    },
    {
      backedUp: true,
      class: 'authoritative-persistent',
      id: 'app-volumes',
      kind: 'docker-volumes',
      path: `docker-volume:${APP_VOLUME_PREFIX}*`,
    },
    {
      backedUp: false,
      class: 'machine-local',
      id: 'agent-state',
      kind: 'directory',
      path: `${stateRoot}/{backup,https,homepage,update}-agent`,
    },
    // The ChatGPT tunnel's copy of its keys. Suite Manager keeps the originals in
    // the backup; another machine restored from it leaves the tunnel off until the
    // owner turns it on, so two servers never answer for one tunnel.
    {
      backedUp: false,
      class: 'machine-local',
      id: 'ai-tunnel',
      kind: 'directory',
      path: `${stateRoot}/ai-tunnel`,
    },
    {
      backedUp: false,
      class: 'machine-local',
      id: 'owner-claim-secret',
      kind: 'file',
      path: `${secretsDir}/owner-claim.env`,
    },
    {
      backedUp: false,
      class: 'excluded',
      id: 'app-candidate-cache',
      kind: 'directory',
      path: `${stateDir}/app-candidates`,
    },
    {
      backedUp: false,
      class: 'excluded',
      id: 'file-upload-staging',
      kind: 'directory',
      path: `${stateDir}/file-uploads`,
    },
    {
      backedUp: false,
      class: 'generated-runtime',
      id: 'docker-runtime',
      kind: 'docker-objects',
      path: 'docker:containers,images,networks',
    },
  ];
}

module.exports = {
  appVolumeLabels,
  appVolumeName,
  BACKUP_BETA_MAX_TOTAL_BYTES,
  BACKUP_SCHEMA_VERSION,
  classifyVolumes,
  managedStateTargets,
  OWNERSHIP_LABELS,
  RESTORE_COMPATIBLE_SCHEMA_VERSIONS,
};
