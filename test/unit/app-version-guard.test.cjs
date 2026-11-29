const assert = require('node:assert/strict');
const test = require('node:test');

const { compareCatalogs, compareHeldItems, compareStorageFolders } = require('../../scripts/app-version-guard.cjs');

const digest = (value) => `sha256:${String(value).repeat(64).slice(0, 64)}`;
const entry = (packageVersion, seed) => ({
  minimumMosVersion: '0.1.0',
  packageDigest: digest(seed),
  packageVersion,
  path: 'apps/example',
  privacy: { status: 'review-required' },
});

// The case that shipped: every app gained a privacy review under an unchanged
// version number, which the catalog check could not see because catalog.json
// honestly described the working tree. Installed boxes would never be offered
// the change, because availability is decided by version.
test('changed package contents under an unchanged version number is refused', () => {
  const errors = compareCatalogs(
    { packages: { seafile: entry('0.1.0', '1') } },
    { packages: { seafile: entry('0.1.0', '2') } },
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /seafile: contents changed but packageVersion is still 0\.1\.0/u);
});

test('changed contents with a bumped version is how a package is published', () => {
  assert.deepEqual(compareCatalogs(
    { packages: { seafile: entry('0.1.0', '1') } },
    { packages: { seafile: entry('0.2.0', '2') } },
  ), []);
});

test('an untouched package is not reported', () => {
  assert.deepEqual(compareCatalogs(
    { packages: { seafile: entry('0.1.0', '1') } },
    { packages: { seafile: entry('0.1.0', '1') } },
  ), []);
});

// Installed boxes never downgrade, so a version that moves backwards strands
// whatever it replaced rather than replacing it.
test('a version that moves backwards is refused', () => {
  const errors = compareCatalogs(
    { packages: { seafile: entry('0.2.0', '1') } },
    { packages: { seafile: entry('0.1.0', '2') } },
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /packageVersion moves backwards, from 0\.2\.0 to 0\.1\.0/u);
});

test('a package the published catalog does not carry yet has nothing to compare against', () => {
  assert.deepEqual(compareCatalogs(
    { packages: {} },
    { packages: { seafile: entry('0.1.0', '1') } },
  ), []);
});

test('a package removed from the catalog is not treated as a version fault', () => {
  assert.deepEqual(compareCatalogs(
    { packages: { seafile: entry('0.1.0', '1') } },
    { packages: {} },
  ), []);
});

const withFolders = (...names) => ({ storage: { folders: names.map((name) => ({ name, path: `/media/${name.toLowerCase()}`, service: 'jellyfin' })) } });

test('a storage folder the published version declared cannot be dropped or renamed', () => {
  const errors = compareStorageFolders({ jellyfin: withFolders('Movies', 'Series') }, { jellyfin: withFolders('Movies', 'Shows') });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /jellyfin: no longer declares the storage folder Series/u);
});

test('storage folders may be added, and a folder may move inside the container', () => {
  const moved = withFolders('Movies', 'Series', 'Shows');
  moved.storage.folders[0].path = '/data/movies';
  assert.deepEqual(compareStorageFolders({ jellyfin: withFolders('Movies', 'Series') }, { jellyfin: moved }), []);
});

const holding = (version, { fields = ['adminPassword'], retired, volumes = ['data:/data'] } = {}) => ({
  resources: { services: { example: { volumes } } },
  setup: { fields: fields.map((id) => ({ id, label: id, secret: true, type: 'password' })) },
  ...(retired ? { update: { retired } } : {}),
  version,
});

// The case that shipped: six packages dropped a stored password, and the first place
// anything said so was an owner's update dialog.
test('a stored value or volume the published version holds cannot be dropped without retiring it', () => {
  const errors = compareHeldItems({ example: holding('1.0.0') }, { example: holding('1.1.0', { fields: [], volumes: [] }) });
  assert.equal(errors.length, 2);
  assert.match(errors[0], /example: no longer declares the setup field adminPassword, which 1\.0\.0 holds/u);
  assert.match(errors[1], /example: no longer declares the volume data/u);
  const retired = [{ setup: 'adminPassword' }, { volume: 'data' }];
  assert.deepEqual(compareHeldItems({ example: holding('1.0.0') }, { example: holding('1.1.0', { fields: [], retired, volumes: [] }) }), []);
});

test('a retirement is removed in the version after the one that needed it', () => {
  const published = holding('1.1.0', { fields: [], retired: [{ setup: 'adminPassword' }] });
  assert.deepEqual(compareHeldItems({ example: published }, { example: published }), []);
  const errors = compareHeldItems({ example: published }, { example: { ...published, version: '1.2.0' } });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /update\.retired names the setup adminPassword, which 1\.1\.0 does not hold/u);
});

test('a field cannot keep its id and change how its value is stored', () => {
  const candidate = holding('1.1.0');
  candidate.setup.fields[0].secret = false;
  assert.match(compareHeldItems({ example: holding('1.0.0') }, { example: candidate })[0], /setup field adminPassword changes its secrecy or type/u);
});
