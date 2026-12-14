const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { materializeRuntimeCompose } = require('../src/apps/app-package-internals.cjs');
const { OidcClients } = require('../src/oidc/oidc-clients.cjs');

const OIDC = { redirectPaths: ['/auth/login'], tokenEndpointAuthMethod: 'client_secret_post' };

function fixture(t, { address = { host: 'home.example.test', scheme: 'https' }, easyDoorBase = null, instances = [], oidc = OIDC } = {}) {
  const secretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-oidc-clients-'));
  t.after(() => fs.rmSync(secretDir, { force: true, recursive: true }));
  const choices = new Map();
  const store = {
    getAppInstanceByPackageId: (id) => instances.find((instance) => instance.packageId === id) || null,
    getAppInstances: () => instances,
    getAppSignIn: (id) => (choices.has(id) ? choices.get(id) : null),
    setAppSignIn: ({ enabled, instanceId }) => choices.set(instanceId, enabled),
  };
  const forgotten = [];
  const clients = new OidcClients({
    appPackages: { installedPackageFor: () => ({ manifest: { id: 'photos', ...(oidc ? { oidc } : {}) } }), projectedRouteHostsOf: () => ['photos'] },
    easyDoorBase: () => easyDoorBase,
    forgetClient: (clientId) => forgotten.push(clientId),
    secretDir,
    store,
    subject: 'subject-1',
    suiteAddress: { read: () => address },
  });
  return { clients, forgotten, store };
}

const official = { id: 'inst-1', packageDigest: 'd1', packageId: 'photos', status: 'installed' };
const external = { id: 'inst-2', packageDigest: 'd2', packageId: 'x-0123abcd-photos', status: 'installed' };

test('an official app that declares oidc may sign the owner in until the owner says no', (t) => {
  const { clients } = fixture(t, { instances: [official] });
  assert.equal(clients.statusOf('photos').enabled, true);
  clients.choose('photos', false);
  assert.equal(clients.find('photos'), null);
  assert.equal(clients.templateValues('photos').size, 0);
});

test('an external app never signs the owner in until the owner turns it on', (t) => {
  const { clients } = fixture(t, { instances: [external] });
  assert.deepEqual(clients.statusOf(external.packageId), { available: true, enabled: false, external: true });
  assert.equal(clients.find(external.packageId), null);
  clients.choose(external.packageId, true);
  assert.equal(clients.find(external.packageId).client_id, external.packageId);
});

test('a package that does not declare oidc gets no client and cannot be turned on', (t) => {
  const { clients } = fixture(t, { instances: [official], oidc: null });
  assert.equal(clients.find('photos'), null);
  assert.equal(clients.statusOf('photos').available, false);
  assert.throws(() => clients.choose('photos', true), { code: 'APP_SIGN_IN_UNSUPPORTED' });
});

test('a disabled app has no client, yet keeps its sign-in values for the start that brings it back', (t) => {
  const { clients } = fixture(t, { instances: [{ ...official, status: 'disabled' }] });
  assert.equal(clients.find('photos'), null);
  assert.equal(clients.templateValues('photos').get('clientId'), 'photos');
  assert.equal(clients.statusOf('photos').enabled, true);
});

test('the client may return to the app under the recorded address and the Easy Door', (t) => {
  const { clients } = fixture(t, { easyDoorBase: '30-12-abcdef.local.myownsuite.org', instances: [official] });
  const client = clients.find('photos');
  assert.deepEqual(client.redirect_uris, [
    'https://photos.example.test/auth/login',
    'https://photos.30-12-abcdef.local.myownsuite.org/auth/login',
  ]);
  assert.equal(client.token_endpoint_auth_method, 'client_secret_post');
  assert.deepEqual(client.response_types, ['code']);
});

test('the client secret is made once and kept', (t) => {
  const { clients } = fixture(t, { instances: [official] });
  const first = clients.find('photos').client_secret;
  assert.ok(first.length >= 40);
  assert.equal(clients.find('photos').client_secret, first);
  assert.equal(clients.templateValues('photos').get('clientSecret'), first);
});

test('the issuer follows the recorded address', (t) => {
  const { clients } = fixture(t, { address: { host: 'home.my-domain.test', scheme: 'https' }, instances: [official] });
  assert.equal(clients.templateValues('photos').get('issuer'), 'https://home.my-domain.test/oidc');
  assert.equal(clients.templateValues('photos').get('discoveryUrl'), 'https://home.my-domain.test/oidc/.well-known/openid-configuration');
  assert.equal(clients.templateValues('photos').get('subject'), 'subject-1');
});

test('an app MOS may not sign in sees none of its oidc variables, not empty ones', () => {
  const compose = { services: [{ environment: { ISSUER: '${oidc.issuer}', PLAIN: 'kept' }, id: 'photos' }] };
  const off = materializeRuntimeCompose(compose, [], [], { oidc: new Map() });
  assert.deepEqual(off.services[0].environment, { PLAIN: 'kept' });
  const on = materializeRuntimeCompose(compose, [], [], { oidc: new Map([['issuer', 'https://home.example.test/oidc']]) });
  assert.equal(on.services[0].environment.ISSUER, 'https://home.example.test/oidc');
});

test('turning an app off forgets what it holds and gives it a new secret next time', (t) => {
  const { clients, forgotten } = fixture(t, { instances: [official] });
  const first = clients.find('photos').client_secret;
  clients.choose('photos', false);
  clients.revoke('photos');
  assert.deepEqual(forgotten, ['photos']);
  clients.choose('photos', true);
  assert.notEqual(clients.find('photos').client_secret, first);
});

test('an uninstalled app is forgotten even after its row is gone, so a reinstall under the same client id starts clean', (t) => {
  const { clients, forgotten } = fixture(t, { instances: [] });
  clients.revoke('photos');
  assert.deepEqual(forgotten, ['photos']);
});

test('an update to a version that adds sign-in gets its values before the instance moves to it', (t) => {
  const { clients } = fixture(t, { instances: [official], oidc: null });
  assert.equal(clients.templateValues('photos').size, 0);
  const values = clients.templateValues('photos', { manifest: { id: 'photos', oidc: OIDC } });
  assert.equal(values.get('clientId'), 'photos');
  assert.ok(values.get('clientSecret'));
});

test('PKCE is required unless the package says the app cannot send it', (t) => {
  assert.equal(fixture(t, { instances: [official] }).clients.requiresPkce('photos'), true);
  assert.equal(fixture(t, { instances: [official], oidc: { ...OIDC, pkce: false } }).clients.requiresPkce('photos'), false);
});
