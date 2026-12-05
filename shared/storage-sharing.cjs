const crypto = require('node:crypto');

function storagePolicyDigest(slot) {
  if (!slot || slot.apply?.kind !== 'shared-storage') return null;
  const accepts = (slot.accepts || []).map(item => [item.type, item.protocol || '', item.interfaceVersion]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const policy = ['shared-storage-v1', slot.apply.service, slot.apply.path, slot.apply.access, accepts];
  return `sha256:${crypto.createHash('sha256').update(JSON.stringify(policy)).digest('hex')}`;
}

module.exports = {storagePolicyDigest};
