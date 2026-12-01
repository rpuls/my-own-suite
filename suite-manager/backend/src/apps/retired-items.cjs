// What a package version holds for an install that its successor may stop holding:
// stored setup values and named volumes. The update preview and the check that runs
// before a catalog is signed both read a drop through these functions.

const KINDS = ['setup', 'volume'];

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function setupFieldsOf(manifest) {
  return (Array.isArray(manifest?.setup?.fields) ? manifest.setup.fields : []).filter((field) => isRecord(field) && typeof field.id === 'string');
}

function volumeNamesOf(manifest) {
  const services = isRecord(manifest?.resources?.services) ? Object.values(manifest.resources.services) : [];
  const declared = services.flatMap((service) => (Array.isArray(service?.volumes) ? service.volumes : []));
  return new Set(declared.filter((volume) => typeof volume === 'string').map((volume) => volume.split(':')[0]));
}

function retirementsOf(manifest) {
  const entries = Array.isArray(manifest?.update?.retired) ? manifest.update.retired.filter(isRecord) : [];
  return entries.flatMap((entry) => KINDS.filter((kind) => typeof entry[kind] === 'string').map((kind) => ({
    id: entry[kind],
    kind,
    note: typeof entry.note === 'string' ? entry.note.trim() : '',
  })));
}

// Everything the installed version holds that the candidate no longer declares, each
// marked with whether the candidate says so itself.
function droppedItems(installed, candidate) {
  const retired = new Map(retirementsOf(candidate).map((entry) => [`${entry.kind}:${entry.id}`, entry]));
  const keptFields = new Set(setupFieldsOf(candidate).map((field) => field.id));
  const keptVolumes = volumeNamesOf(candidate);
  const dropped = [
    ...setupFieldsOf(installed).filter((field) => !keptFields.has(field.id)).map((field) => ({ id: field.id, kind: 'setup', label: field.redactedLabel || field.label || field.id })),
    ...[...volumeNamesOf(installed)].filter((name) => !keptVolumes.has(name)).map((name) => ({ id: name, kind: 'volume', label: name })),
  ];
  return dropped.map((item) => {
    const entry = retired.get(`${item.kind}:${item.id}`);
    return { ...item, note: entry?.note || '', retired: Boolean(entry) };
  });
}

// A value is stored by its field's secrecy and type, so a field that keeps its id but
// changes either leaves a stored value the new version cannot read.
function reshapedFields(installed, candidate) {
  const next = new Map(setupFieldsOf(candidate).map((field) => [field.id, field]));
  return setupFieldsOf(installed)
    .filter((field) => next.has(field.id) && (Boolean(field.secret) !== Boolean(next.get(field.id).secret) || field.type !== next.get(field.id).type))
    .map((field) => ({ id: field.id, label: field.label || field.id }));
}

// Retirements naming something the published version never held, which is what an
// entry becomes once the release that carried it is out.
function staleRetirements(published, candidate) {
  const held = { setup: new Set(setupFieldsOf(published).map((field) => field.id)), volume: volumeNamesOf(published) };
  return retirementsOf(candidate).filter((entry) => !held[entry.kind].has(entry.id));
}

function describeDropped(item) {
  const fact = item.kind === 'setup'
    ? `${item.label} is no longer used by the new version, so MOS deletes the value it stored.`
    : `The new version no longer uses the volume ${item.label}. What is in it stays on this server.`;
  return item.note ? `${fact} ${item.note}` : fact;
}

module.exports = { KINDS, describeDropped, droppedItems, reshapedFields, retirementsOf, setupFieldsOf, staleRetirements, volumeNamesOf };
