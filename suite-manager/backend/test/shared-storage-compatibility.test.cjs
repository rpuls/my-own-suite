const assert = require('node:assert/strict');
const test = require('node:test');
const {AppPackageService} = require('../src/apps/app-package-service.cjs');

const digest = `sha256:${'a'.repeat(64)}`;
const grant = {id: 'grant', consumer: {instanceId: 'consumer', packageId: 'reader', packageDigest: digest}, provider: {instanceId: 'provider'}, capabilityId: 'media', slotId: 'files', status: 'active', providerName: 'Library', folderLabel: 'Films', access: 'read'};

function app(id, instanceId) {
  return {id, name: id, installStatus: 'installed', instance: {id: instanceId, status: 'installed', projections: []}, capabilities: {exports: [], integrations: [], usefulness: {requiresOneOf: []}}};
}

function service() {
  const instance = Object.create(AppPackageService.prototype);
  instance.sharedStorageGrants = [grant];
  instance.store = {getAppInstanceByPackageId: () => ({packageDigest: digest})};
  return instance;
}

test('approved file access is displayed even after the sharing app was removed', () => {
  const [reader] = service().withCompatibility([app('reader', 'consumer')]);
  assert.deepEqual(reader.compatibility.storageGrants, [{id: 'grant', providerName: 'Library', folderLabel: 'Films', access: 'read'}]);
  assert.deepEqual(reader.compatibility.connections, []);
});

test('file-access status uses the installed identity, not a hash absent from the public instance', () => {
  const reader = app('reader', 'consumer');
  const library = app('library', 'provider');
  reader.capabilities.integrations = [{id: 'files', title: 'Films', accepts: [{type: 'shared-storage', interfaceVersion: 1}], storage: {access: 'read'}}];
  library.capabilities.exports = [{id: 'media', title: 'Films', type: 'shared-storage', interfaceVersion: 1, storage: {folder: 'Data', subpath: 'media', access: 'read'}}];
  const owner = service();
  const connected = owner.withCompatibility([reader, library])[0].compatibility.connections[0];
  assert.equal(connected.relationship.status, 'active');
  assert.equal(connected.storage.grantId, 'grant');
  owner.store.getAppInstanceByPackageId = () => ({packageDigest: `sha256:${'b'.repeat(64)}`});
  assert.equal(owner.withCompatibility([reader, library])[0].compatibility.connections[0].relationship.status, 'degraded');
});
