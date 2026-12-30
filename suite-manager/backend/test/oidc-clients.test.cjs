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
  const store = {
    getAppInstanceByPackageId: (id) => instances.find((instance) => instance.packageId === id) || null,
    getAppInstances: () => instances,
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

test('an official app that declares oidc signs the owner in with no choice to make', (t) => {
  const { clients } = fixture(t, { instances: [official] });
  assert.equal(clients.find('photos').client_id, 'photos');
  assert.equal(clients.templateValues('photos').get('clientId'), 'photos');
});

test('an app from an added source that declares oidc signs the owner in the same way', (t) => {
  const { clients } = fixture(t, { instances: [external] });
  assert.equal(clients.find(external.packageId).client_id, external.packageId);
  assert.equal(clients.templateValues(external.packageId).get('issuer'), 'https://home.example.test/oidc');
});

test('a package that does not declare oidc gets no client and no oidc values', (t) => {
  const { clients } = fixture(t, { instances: [external], oidc: null });
  assert.equal(clients.find(external.packageId), null);
  assert.equal(clients.templateValues(external.packageId).size, 0);
});

test('a disabled app has no client, yet keeps its sign-in values for the start that brings it back', (t) => {
  const { clients } = fixture(t, { instances: [{ ...official, status: 'disabled' }] });
  assert.equal(clients.find('photos'), null);
  assert.equal(clients.templateValues('photos').get('clientId'), 'photos');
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

test('on a suite without HTTPS no app gets a client or sign-in values, so none shows a button that cannot work', (t) => {
  const { clients } = fixture(t, { address: { host: 'home.mos.home', scheme: 'http' }, instances: [official] });
  assert.equal(clients.secureOrigin(), null);
  assert.equal(clients.find('photos'), null);
  assert.equal(clients.templateValues('photos').size, 0);
});

test('an app MOS may not sign in sees none of its oidc variables, not empty ones', () => {
  const compose = { services: [{ environment: { ISSUER: '${oidc.issuer}', PLAIN: 'kept' }, id: 'photos' }] };
  const off = materializeRuntimeCompose(compose, [], [], { oidc: new Map() });
  assert.deepEqual(off.services[0].environment, { PLAIN: 'kept' });
  const on = materializeRuntimeCompose(compose, [], [], { oidc: new Map([['issuer', 'https://home.example.test/oidc']]) });
  assert.equal(on.services[0].environment.ISSUER, 'https://home.example.test/oidc');
});

test('a stopped app forgets what it holds and gets a new secret when it starts again', (t) => {
  const { clients, forgotten } = fixture(t, { instances: [official] });
  const first = clients.find('photos').client_secret;
  clients.revoke('photos');
  assert.deepEqual(forgotten, ['photos']);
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
