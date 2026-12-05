const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {SharedStorage, declarations, pinDirectory, subpathParts} = require('./shared-storage.cjs');

const provider = {packageId: 'fixture-provider', instanceId: '11111111-1111-4111-8111-111111111111', packageDigest: `sha256:${'a'.repeat(64)}`};
const consumer = {packageId: 'fixture-consumer', instanceId: '22222222-2222-4222-8222-222222222222', packageDigest: `sha256:${'b'.repeat(64)}`};
const providerManifest = {
  storage: {folders: [{name: 'Data', service: 'web', path: '/data', access: 'write'}]},
  exports: {files: {type: 'shared-storage', interfaceVersion: 1, folder: 'Data', subpath: '', access: 'write'}},
};
const consumerManifest = {
  resources: {services: {web: {}}},
  integrations: {files: {accepts: [{type: 'shared-storage', interfaceVersion: 1}], apply: {kind: 'shared-storage', service: 'web', path: '/data', access: 'read'}}},
};

test('storage declarations cannot escalate access, select host paths or overlap private mounts', () => {
  assert.equal(declarations(providerManifest, 'files', consumerManifest, 'files').apply.access, 'read');
  const readonly = structuredClone(providerManifest);
  readonly.exports.files.access = 'read';
  const writer = structuredClone(consumerManifest);
  writer.integrations.files.apply.access = 'write';
  assert.throws(() => declarations(readonly, 'files', writer, 'files'), /not offered/);
  const incompatible = structuredClone(consumerManifest);
  incompatible.integrations.files.accepts[0].protocol = 'different-resource-kind';
  assert.throws(() => declarations(providerManifest, 'files', incompatible, 'files'), /not compatible/);
  for (const invalid of ['../etc', '/etc', 'a/../etc', 'a//b', 'a\\b', 'a,b', 'a/./b']) assert.throws(() => subpathParts(invalid));
  const overlap = structuredClone(consumerManifest);
  overlap.resources.services.web.volumes = ['private:/data/private'];
  assert.throws(() => declarations(providerManifest, 'files', overlap, 'files'), /overlaps/);
});

test('a pinned folder cannot be redirected by replacing its path with a symlink', {skip: process.platform !== 'linux'}, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-shared-pin-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.mkdirSync(path.join(root, 'folder'));
  fs.mkdirSync(path.join(root, 'outside'));
  const pinned = pinDirectory(path.join(root, 'folder'));
  fs.renameSync(path.join(root, 'folder'), path.join(root, 'original'));
  fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'folder'));
  assert.equal(fs.realpathSync(pinned.source), path.join(root, 'original'));
  assert.throws(() => pinDirectory(path.join(root, 'folder')), /symbolic link/);
  pinned.close();
});

test('approved mounts persist without a provider snapshot, bind the consumer digest, and revoke safely', {skip: process.platform !== 'linux'}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-shared-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const source = path.join(root, 'ABCD-1234/MOS-files/apps/fixture-provider/Data');
  fs.mkdirSync(source, {recursive: true});
  const manifests = new Map([[provider.instanceId, providerManifest], [consumer.instanceId, consumerManifest]]);
  const stopped = [];
  let failCleanup = false;
  let cleanupAttempts = 0;
  const options = {
    registryPath: path.join(root, 'grants.json'),
    storage: {
      mountRoot: root,
      prepareFolders: async () => [{source}],
      attach: async () => ({drive: {}, readOnly: false}),
      claim: () => {},
    },
    snapshotFor: async identity => { if (!manifests.has(identity.instanceId)) throw Error('missing snapshot'); return manifests.get(identity.instanceId); },
    stopConsumer: async identity => stopped.push(identity.instanceId),
    removeMount: async () => {
      cleanupAttempts++;
      if (failCleanup) { failCleanup = false; throw Error('temporary unmount failure'); }
    },
  };
  const shared = new SharedStorage(options);
  await assert.rejects(shared.connect({provider, consumer, capabilityId: 'files', slotId: 'files', driveId: 'ABCD-1234', hostPath: '/etc'}), /Only declared/);
  const grant = await shared.connect({provider, consumer, capabilityId: 'files', slotId: 'files', driveId: 'ABCD-1234'});
  await shared.connect({provider, consumer, capabilityId: 'files', slotId: 'files', driveId: 'ABCD-1234'});
  assert.equal(shared.list().length, 1);
  assert.equal(stopped.length, 1, 'repeating the same grant must not interrupt its app');
  assert.equal(shared.list()[0].source, undefined);
  manifests.delete(provider.instanceId);
  const restarted = new SharedStorage(options);
  const updated = {...consumer, packageDigest: `sha256:${'c'.repeat(64)}`};
  const updatedMounts = await restarted.mounts(updated, ['web']);
  updatedMounts.release();
  assert.equal(restarted.list()[0].consumer.packageDigest, updated.packageDigest);
  const expanded = structuredClone(consumerManifest);
  expanded.integrations.files.apply.access = 'write';
  manifests.set(consumer.instanceId, expanded);
  await assert.rejects(restarted.mounts(updated, ['web']), /changed its file access|no longer matches/);
  assert.throws(() => restarted.checkCandidate(updated, expanded), /Disconnect/);
  manifests.set(consumer.instanceId, consumerManifest);
  const mounted = await restarted.mounts(consumer, ['web']);
  assert.equal(mounted[0].access, 'read');
  assert.equal(fs.realpathSync(mounted[0].source), source);
  let revoked = false;
  const revocation = restarted.revoke(grant.id).then(() => { revoked = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(revoked, false, 'revocation must wait for an in-progress mount');
  mounted.release();
  await revocation;
  assert.deepEqual(await restarted.mounts(consumer, ['web']), []);
  assert.ok(fs.existsSync(source));
  failCleanup = true;
  const beforeRetry = cleanupAttempts;
  await assert.rejects(restarted.revoke(grant.id), /temporary unmount failure/);
  await restarted.revoke(grant.id);
  assert.equal(cleanupAttempts, beforeRetry + 2, 'revoked grants still retry a failed mount cleanup');
  await assert.rejects(shared.connect({provider, consumer, capabilityId: 'files', slotId: 'files', driveId: 'ABCD-1234'}), /missing snapshot/);
});

test('corrupt grant state fails closed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-shared-corrupt-'));
  try {
    const registryPath = path.join(root, 'grants.json');
    fs.writeFileSync(registryPath, 'broken');
    assert.throws(() => new SharedStorage({registryPath}).list(), /cannot be read/);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});
