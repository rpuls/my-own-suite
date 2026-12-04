const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { CodedError } = require('../../shared/coded-error.cjs');
const { FOLDER_WRITERS_GID } = require('../../shared/storage-contract.cjs');
const {storagePolicyDigest} = require('../../shared/storage-sharing.cjs');
const { StorageRegistry } = require('../lib/storage-registry.cjs');
const { appFolderPath } = require('./storage.cjs');

const TYPE = 'shared-storage';
const ID = /^[a-z][A-Za-z0-9]*$/u;
const UUID = /^[a-f0-9-]{36}$/u;
const PACKAGE = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const DIGEST = /^sha256:[a-f0-9]{64}$/u;

function refused(message) {
  return new CodedError('APP_STORAGE_SHARING_REFUSED', message, {statusCode: 409});
}

function subpathParts(value = '') {
  if (typeof value !== 'string' || value.length > 512 || value.includes('\\')) throw refused('The shared folder path is not valid.');
  if (value === '') return [];
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[\x00-\x1f,:]/u.test(part))) throw refused('The shared folder path is not valid.');
  return parts;
}

function declarations(provider, capabilityId, consumer, slotId) {
  const capability = provider?.exports?.[capabilityId];
  const slot = consumer?.integrations?.[slotId];
  const apply = slot?.apply;
  const folder = provider?.storage?.folders?.find(item => item.name === capability?.folder);
  if (capability?.type !== TYPE || capability.interfaceVersion !== 1 || !folder) throw refused('The app does not offer that shared folder.');
  subpathParts(capability.subpath);
  if (!['read', 'write'].includes(capability.access) || !['read', 'write'].includes(apply?.access)
      || (apply.access === 'write' && (capability.access !== 'write' || folder.access !== 'write'))) throw refused('That file access is not offered by the app.');
  if (apply.kind !== TYPE || !consumer.resources?.services?.[apply.service]
      || !/^\/[A-Za-z0-9][A-Za-z0-9_./-]*$/u.test(apply.path || '')
      || path.posix.normalize(apply.path) !== apply.path || apply.path.endsWith('/')) throw refused('The app has no valid mount for that connection.');
  if (!slot.accepts?.some(item => item.type === TYPE && item.interfaceVersion === 1 && (!item.protocol || item.protocol === capability.protocol))) throw refused('These storage connections are not compatible.');
  const targets = consumer.resources.services[apply.service].volumes || [];
  const mounts = [...targets.map(value => value.split(':')[1]), ...(consumer.storage?.folders || []).filter(item => item.service === apply.service).map(item => item.path), ...Object.entries(consumer.integrations || {}).filter(([id, value]) => id !== slotId && value.apply?.kind === TYPE && value.apply.service === apply.service).map(([, value]) => value.apply.path)];
  if (mounts.some(target => target === apply.path || target.startsWith(apply.path + '/') || apply.path.startsWith(target + '/'))) throw refused('The shared mount overlaps another app mount.');
  return {apply, capability, folder};
}

function validateIdentity(identity) {
  if (!identity || !PACKAGE.test(identity.packageId) || !UUID.test(identity.instanceId) || !DIGEST.test(identity.packageDigest)
      || Object.keys(identity).some(key => !['packageId', 'instanceId', 'packageDigest'].includes(key))) throw refused('The installed app identity is not valid.');
}

function sameIdentity(left, right) {
  return ['packageId', 'instanceId', 'packageDigest'].every(key => left[key] === right[key]);
}

class GrantRegistry extends StorageRegistry {
  update(change) {
    const answer = super.update(change);
    for (const target of [this.registryPath, path.dirname(this.registryPath)]) {
      const descriptor = fs.openSync(target, fs.constants.O_RDONLY);
      try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
    }
    return answer;
  }

  read() {
    let record;
    try { record = JSON.parse(fs.readFileSync(this.registryPath, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return {version: 1, grants: {}}; throw refused('The storage grant record cannot be read.'); }
    if (record.version !== 1 || !record.grants || typeof record.grants !== 'object' || Array.isArray(record.grants)) throw refused('The storage grant record is not supported.');
    for (const [id, grant] of Object.entries(record.grants)) {
      validateIdentity(grant.provider);
      validateIdentity(grant.consumer);
      if (!/^[a-f0-9]{64}$/u.test(id) || id !== grant.id || !['active', 'revoked'].includes(grant.status)
          || !PACKAGE.test(grant.source?.packageId || '') || !/^[^/\\\x00]+$/u.test(grant.source?.folder || '')
          || ['.', '..'].includes(grant.source.folder) || !Array.isArray(grant.serviceIds)) throw refused('The storage grant record contains an invalid entry.');
      subpathParts(grant.source.subpath);
    }
    return record;
  }
}

// Directory handles pin the checked inode until Docker has mounted it; a name swapped
// for a symlink after the check cannot redirect the daemon to another host folder.
function pinDirectory(absolutePath, {create = false, writable = false} = {}) {
  let descriptor = fs.openSync('/', fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    for (const part of absolutePath.split('/').filter(Boolean)) {
      if (part === '.' || part === '..') throw refused('The shared folder path is not canonical.');
      const next = `/proc/self/fd/${descriptor}/${part}`;
      let created = false;
      if (create) {
        try { fs.mkdirSync(next); created = true; } catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      const child = fs.openSync(next, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      fs.closeSync(descriptor);
      descriptor = child;
      if (created) {
        fs.fchownSync(descriptor, -1, FOLDER_WRITERS_GID);
        fs.fchmodSync(descriptor, 0o2775);
      }
    }
    if (writable) {
      const current = fs.fstatSync(descriptor);
      fs.fchownSync(descriptor, -1, FOLDER_WRITERS_GID);
      fs.fchmodSync(descriptor, (current.mode & 0o777) | 0o2770);
      const prepared = fs.fstatSync(descriptor);
      if (prepared.gid !== FOLDER_WRITERS_GID || !(prepared.mode & 0o020)) throw refused('This filesystem cannot prepare shared write permissions.');
    }
    return {source: `/proc/${process.pid}/fd/${descriptor}`, close: () => fs.closeSync(descriptor)};
  } catch (error) {
    fs.closeSync(descriptor);
    throw refused('The shared folder is missing, inaccessible or contains a symbolic link.');
  }
}

class SharedStorage {
  constructor({registryPath, storage, snapshotFor, stopConsumer, removeMount = async () => {}}) {
    this.registry = new GrantRegistry({registryPath});
    this.storage = storage;
    this.snapshotFor = snapshotFor;
    this.stopConsumer = stopConsumer;
    this.removeMount = removeMount;
    this.pending = new Map();
  }

  async lock(instanceId) {
    const prior = this.pending.get(instanceId) || Promise.resolve();
    let done;
    const held = new Promise(resolve => { done = resolve; });
    const queued = prior.then(() => held);
    this.pending.set(instanceId, queued);
    await prior;
    return () => { done(); if (this.pending.get(instanceId) === queued) this.pending.delete(instanceId); };
  }

  list() {
    return Object.values(this.registry.read().grants).map(({source, ...grant}) => grant);
  }

  async connect(input) {
    if (!input || Object.keys(input).some(key => !['provider', 'consumer', 'capabilityId', 'slotId', 'driveId'].includes(key))) throw refused('Only declared storage connections are accepted.');
    const {provider, consumer, capabilityId, slotId, driveId} = input;
    validateIdentity(provider);
    validateIdentity(consumer);
    if (!ID.test(capabilityId) || !ID.test(slotId) || provider.instanceId === consumer.instanceId) throw refused('Choose a storage connection between two installed apps.');
    const unlock = await this.lock(consumer.instanceId);
    try {
    const providerManifest = await this.snapshotFor(provider);
    const consumerManifest = await this.snapshotFor(consumer);
    const {apply, capability, folder} = declarations(providerManifest, capabilityId, consumerManifest, slotId);
    const [{source}] = await this.storage.prepareFolders(provider.packageId, [{access: folder.access || 'read', drive: driveId, name: folder.name, path: folder.path}]);
    const sourcePath = path.posix.join(source, ...subpathParts(capability.subpath));
    const pinned = pinDirectory(sourcePath, {create: true, writable: apply.access === 'write'});
    pinned.close();
    const id = crypto.createHash('sha256').update(`${consumer.instanceId}\n${slotId}`).digest('hex');
    const grant = {id, provider, consumer, approvedPackageDigest: consumer.packageDigest, consumerPolicyDigest: storagePolicyDigest(consumerManifest.integrations[slotId]), providerName: providerManifest.name || 'Storage app', folderLabel: capability.title || [folder.name, capability.subpath].filter(Boolean).join('/'), capabilityId, slotId, driveId, source: {packageId: provider.packageId, folder: folder.name, subpath: capability.subpath || ''}, service: apply.service, serviceIds: Object.keys(consumerManifest.resources.services), path: apply.path, access: apply.access, status: 'active'};
    const prior = this.registry.read().grants[id];
    if (JSON.stringify(prior) !== JSON.stringify(grant)) {
      await this.stopConsumer(consumer, Object.keys(consumerManifest.resources.services));
      await this.removeMount(id);
      this.registry.update(record => { record.grants[id] = grant; });
    }
    return this.list().find(item => item.id === id);
    } finally { unlock(); }
  }

  async revoke(id) {
    if (!/^[a-f0-9]{64}$/u.test(id || '')) throw refused('The storage connection id is not valid.');
    const grant = this.registry.read().grants[id];
    if (!grant || grant.status === 'revoked') return {status: 'revoked'};
    const unlock = await this.lock(grant.consumer.instanceId);
    try {
    await this.stopConsumer(grant.consumer, grant.serviceIds);
    this.registry.update(record => { record.grants[id].status = 'revoked'; });
    await this.removeMount(id);
    return {status: 'revoked'};
    } finally { unlock(); }
  }

  async mounts(consumer, serviceIds) {
    const unlock = await this.lock(consumer.instanceId);
    const mounted = [];
    try {
      const grants = Object.values(this.registry.read().grants).filter(grant => grant.consumer.instanceId === consumer.instanceId && grant.status === 'active');
      if (!grants.length) { unlock(); return []; }
      const manifest = await this.snapshotFor(consumer);
      for (const grant of grants) {
        if (!sameIdentity(grant.consumer, consumer) && (!grant.consumerPolicyDigest || grant.consumerPolicyDigest !== storagePolicyDigest(manifest.integrations?.[grant.slotId]))) throw refused('This app changed its file access. Disconnect its shared files before updating, then approve the new access.');
        const apply = manifest.integrations?.[grant.slotId]?.apply;
        if (apply?.kind !== TYPE || apply.service !== grant.service || apply.path !== grant.path || apply.access !== grant.access || !serviceIds.includes(grant.service)) throw refused('The approved mount no longer matches the installed app.');
        if (!sameIdentity(grant.consumer, consumer)) {
          this.registry.update(record => {
            record.grants[grant.id].consumer = consumer;
            record.grants[grant.id].serviceIds = Object.keys(manifest.resources.services);
          });
        }
        const {drive, readOnly} = await this.storage.attach(grant.driveId);
        if (readOnly && grant.access === 'write') throw refused('The shared drive is read-only, so this app stays stopped.');
        const source = appFolderPath(grant.driveId, grant.source.packageId, grant.source.folder, this.storage.mountRoot);
        const pinned = pinDirectory(path.posix.join(source, ...subpathParts(grant.source.subpath)));
        this.storage.claim(grant.driveId, consumer.packageId, drive);
        mounted.push({...grant, source: pinned.source, group: FOLDER_WRITERS_GID, close: pinned.close});
      }
      let released = false;
      mounted.release = () => { if (!released) { released = true; for (const mount of mounted) mount.close(); unlock(); } };
      return mounted;
    } catch (error) {
      for (const mount of mounted) mount.close();
      unlock();
      throw error;
    }
  }

  checkCandidate(consumer, manifest) {
    for (const grant of Object.values(this.registry.read().grants).filter(grant => grant.status === 'active' && grant.consumer.instanceId === consumer.instanceId)) {
      if (!grant.consumerPolicyDigest || grant.consumerPolicyDigest !== storagePolicyDigest(manifest.integrations?.[grant.slotId])) throw refused('Disconnect this app\'s shared files before updating its file access, then approve its new access.');
    }
  }
}

module.exports = {SharedStorage, declarations, pinDirectory, subpathParts};
