const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { ENDPOINT_PATHS } = require('../src/oidc/oidc-clients.cjs');
const { MAX_ENTRIES, MemoryArtifacts } = require('../src/oidc/oidc-adapter.cjs');
const { OidcProviderService } = require('../src/oidc/oidc-provider-service.cjs');
const { loadOidcState } = require('../src/oidc/oidc-state.cjs');

const REDIRECT = 'http://photos.example.test/auth/login';
const SECRET = 'photos-secret';

function jar() {
  const cookies = new Map();
  return {
    header: () => [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
    set: (name, value) => cookies.set(name, value),
    take(response) {
      for (const line of response.headers.getSetCookie()) {
        const [pair] = line.split(';');
        const [name, value] = pair.split('=');
        if (/expires=Thu, 01 Jan 1970/iu.test(line)) cookies.delete(name);
        else cookies.set(name, value);
      }
    },
  };
}

async function startProvider(t, { clientFor = () => null, pkceOptional = false, secureOrigin = 'https://home.example.test' } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-oidc-'));
  let issuer = '';
  const service = new OidcProviderService({
    clients: { find: (id) => clientFor(id), issuer: () => issuer, requiresPkce: () => !pkceOptional, secureOrigin: () => secureOrigin },
    owner: () => ({ email: 'owner@example.test', id: 1, name: 'Ada Owner' }),
    setup: { status: (token) => ({ status: token === 'live-session' ? 'signed-in' : 'signed-out' }) },
    state: loadOidcState(stateDir),
  });
  const server = http.createServer((request, response) => service.handle(request, response));
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  issuer = `${origin}/oidc`;
  t.after(() => { server.close(); fs.rmSync(stateDir, { force: true, recursive: true }); });
  return { issuer, origin, service, stateDir };
}

const photosClient = (id) => (id === 'photos' ? {
  client_id: 'photos',
  client_name: 'Photos',
  client_secret: SECRET,
  client_uri: 'http://photos.example.test/',
  grant_types: ['authorization_code'],
  redirect_uris: [REDIRECT],
  response_types: ['code'],
  token_endpoint_auth_method: 'client_secret_basic',
} : null);

function pkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), verifier };
}

function authorizeUrl(issuer, { challenge, clientId = 'photos', extra = {}, redirectUri = REDIRECT } = {}) {
  const params = new URLSearchParams({
    client_id: clientId,
    ...(challenge ? { code_challenge: challenge, code_challenge_method: 'S256' } : {}),
    ...extra,
    nonce: 'n-1',
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile groups',
    state: 's-1',
  });
  return `${issuer}/auth?${params}`;
}

// Follows the provider's own redirects, stopping at the first one that leaves it.
async function follow(origin, url, cookies, limit = 8) {
  let next = url;
  for (let hop = 0; hop < limit; hop += 1) {
    const response = await fetch(new URL(next, origin), { headers: { cookie: cookies.header() }, redirect: 'manual' });
    cookies.take(response);
    const location = response.headers.get('location');
    if (!location || !new URL(location, origin).pathname.startsWith('/oidc/')) return { location, response };
    next = location;
  }
  throw new Error('too many redirects');
}

function decodeJwt(token) {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
}

function redeem(issuer, code, verifier) {
  return fetch(`${issuer}/token`, {
    body: new URLSearchParams({ code, ...(verifier ? { code_verifier: verifier } : {}), grant_type: 'authorization_code', redirect_uri: REDIRECT }),
    headers: { authorization: `Basic ${Buffer.from(`photos:${SECRET}`).toString('base64')}` },
    method: 'POST',
  });
}

function signedInJar() {
  const cookies = jar();
  cookies.set('mos_session_http', 'live-session');
  return cookies;
}

async function signInAndGetCode(t) {
  const provider = await startProvider(t, { clientFor: photosClient });
  const cookies = jar();
  cookies.set('mos_session_http', 'live-session');
  const proof = pkce();
  const { location } = await follow(provider.origin, authorizeUrl(provider.issuer, proof), cookies);
  return { ...provider, cookies, location: new URL(location), proof };
}

test('discovery advertises every endpoint under the issuer path', async (t) => {
  const { issuer } = await startProvider(t);
  const discovery = await (await fetch(`${issuer}/.well-known/openid-configuration`)).json();
  assert.equal(discovery.issuer, issuer);
  for (const key of ['authorization_endpoint', 'token_endpoint', 'jwks_uri', 'userinfo_endpoint', 'end_session_endpoint']) {
    assert.ok(discovery[key].startsWith(`${issuer}/`), `${key} is ${discovery[key]}`);
  }
  assert.deepEqual(discovery.response_types_supported, ['code']);
  assert.equal(discovery.authorization_endpoint, `${issuer}${ENDPOINT_PATHS.authorizationEndpoint}`);
  assert.equal(discovery.token_endpoint, `${issuer}${ENDPOINT_PATHS.tokenEndpoint}`);
  assert.equal(discovery.userinfo_endpoint, `${issuer}${ENDPOINT_PATHS.userinfoEndpoint}`);
});

test('a signed-out owner is sent to the Suite Manager sign-in with a way back', async (t) => {
  const { issuer, origin } = await startProvider(t, { clientFor: photosClient });
  const cookies = jar();
  const { location } = await follow(origin, authorizeUrl(issuer, pkce()), cookies);
  const target = new URL(location, origin);
  assert.equal(target.pathname, '/suite-manager/');
  assert.match(target.searchParams.get('continue'), /^\/oidc\/interaction\/[\w-]+$/u);
});

test('a signed-in owner goes straight back to the app with a code', async (t) => {
  const { location } = await signInAndGetCode(t);
  assert.equal(`${location.origin}${location.pathname}`, REDIRECT);
  assert.equal(location.searchParams.get('state'), 's-1');
  assert.ok(location.searchParams.get('code'));
});

test('the code redeems for an ID token naming the owner, and userinfo agrees', async (t) => {
  const { issuer, location, proof, stateDir } = await signInAndGetCode(t);
  const response = await fetch(`${issuer}/token`, {
    body: new URLSearchParams({ code: location.searchParams.get('code'), code_verifier: proof.verifier, grant_type: 'authorization_code', redirect_uri: REDIRECT }),
    headers: { authorization: `Basic ${Buffer.from(`photos:${SECRET}`).toString('base64')}` },
    method: 'POST',
  });
  assert.equal(response.status, 200);
  const tokens = await response.json();
  const claims = decodeJwt(tokens.id_token);
  const { subject } = loadOidcState(stateDir);
  assert.equal(claims.sub, subject);
  assert.equal(claims.aud, 'photos');
  assert.equal(claims.email, 'owner@example.test');
  assert.equal(claims.email_verified, false);
  assert.deepEqual(claims.groups, ['mos-owner']);
  assert.equal(claims.nonce, 'n-1');
  const userinfo = await (await fetch(`${issuer}/me`, { headers: { authorization: `Bearer ${tokens.access_token}` } })).json();
  assert.equal(userinfo.sub, subject);
  assert.equal(userinfo.name, 'Ada Owner');
});

test('a code cannot be redeemed twice', async (t) => {
  const { issuer, location, proof } = await signInAndGetCode(t);
  const redeem = () => fetch(`${issuer}/token`, {
    body: new URLSearchParams({ code: location.searchParams.get('code'), code_verifier: proof.verifier, grant_type: 'authorization_code', redirect_uri: REDIRECT }),
    headers: { authorization: `Basic ${Buffer.from(`photos:${SECRET}`).toString('base64')}` },
    method: 'POST',
  });
  assert.equal((await redeem()).status, 200);
  assert.equal((await redeem()).status, 400);
});

test('signing out of MOS stops the provider session from signing apps in', async (t) => {
  const { cookies, issuer, origin } = await signInAndGetCode(t);
  cookies.set('mos_session_http', 'ended');
  const { location } = await follow(origin, authorizeUrl(issuer, pkce()), cookies);
  assert.equal(new URL(location, origin).pathname, '/suite-manager/');
});

test('signing out of an app ends on a page with a way back to that app', async (t) => {
  const { cookies, issuer, location, origin, proof } = await signInAndGetCode(t);
  const tokens = await (await fetch(`${issuer}/token`, {
    body: new URLSearchParams({ code: location.searchParams.get('code'), code_verifier: proof.verifier, grant_type: 'authorization_code', redirect_uri: REDIRECT }),
    headers: { authorization: `Basic ${Buffer.from(`photos:${SECRET}`).toString('base64')}` },
    method: 'POST',
  })).json();
  const confirm = await fetch(`${issuer}/session/end?id_token_hint=${tokens.id_token}`, { headers: { cookie: cookies.header() } });
  cookies.take(confirm);
  const form = await confirm.text();
  const fields = new URLSearchParams([...form.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/gu)].map(([, name, value]) => [name, value]));
  const submitted = await fetch(new URL(form.match(/action="([^"]+)"/u)[1], origin), { body: fields, headers: { cookie: cookies.header() }, method: 'POST', redirect: 'manual' });
  cookies.take(submitted);
  const done = await (await fetch(new URL(submitted.headers.get('location'), origin), { headers: { cookie: cookies.header() } })).text();
  assert.match(done, /You are signed out of Photos/u);
  assert.match(done, /href="http:\/\/photos\.example\.test\/">Back to Photos</u);
});

test('an unknown app is refused on a page, never redirected', async (t) => {
  const { issuer, origin } = await startProvider(t, { clientFor: photosClient });
  const cookies = jar();
  cookies.set('mos_session_http', 'live-session');
  const { location, response } = await follow(origin, authorizeUrl(issuer, { ...pkce(), clientId: 'stranger' }), cookies);
  assert.equal(location, null);
  assert.equal(response.status, 400);
  assert.match(await response.text(), /open the app on your suite&#39;s secure address, https:\/\/home\.example\.test\. Here, sign in with the app&#39;s own password/u);
});

test('an app refused while the suite has no HTTPS address is told to use its own password until HTTPS is set up', async (t) => {
  const { issuer, origin } = await startProvider(t, { clientFor: () => null, secureOrigin: null });
  const cookies = jar();
  cookies.set('mos_session_http', 'live-session');
  const { response } = await follow(origin, authorizeUrl(issuer, pkce()), cookies);
  assert.equal(response.status, 400);
  const body = await response.text();
  assert.match(body, /turns on once your suite uses HTTPS\. Until then, sign in with the app&#39;s own password/u);
  assert.match(body, /href="\/suite-manager\/settings#set-address"/u);
});

test('a redirect address the app did not declare is refused, never followed', async (t) => {
  const { issuer, origin } = await startProvider(t, { clientFor: photosClient });
  const cookies = jar();
  cookies.set('mos_session_http', 'live-session');
  const { location, response } = await follow(origin, authorizeUrl(issuer, { ...pkce(), redirectUri: 'https://evil.example/steal' }), cookies);
  assert.equal(location, null);
  assert.equal(response.status, 400);
});

test('there is no development login form behind the interaction address', async (t) => {
  const { issuer } = await startProvider(t, { clientFor: photosClient });
  const response = await fetch(`${issuer}/interaction/made-up`, { redirect: 'manual' });
  const body = await response.text();
  assert.doesNotMatch(body, /<input[^>]+name="?(login|password)/iu);
});

test('the subject and keys survive a restart', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-oidc-'));
  try {
    const first = loadOidcState(stateDir);
    const second = loadOidcState(stateDir);
    assert.equal(second.subject, first.subject);
    assert.equal(second.signingKey.kid, first.signingKey.kid);
  } finally {
    fs.rmSync(stateDir, { force: true, recursive: true });
  }
});

test('an app must prove its code with PKCE unless its package says it cannot', async (t) => {
  const strict = await startProvider(t, { clientFor: photosClient });
  const { location: refused } = await follow(strict.origin, authorizeUrl(strict.issuer), signedInJar());
  assert.equal(new URL(refused).searchParams.get('error'), 'invalid_request');

  const lenient = await startProvider(t, { clientFor: photosClient, pkceOptional: true });
  const { location } = await follow(lenient.origin, authorizeUrl(lenient.issuer), signedInJar());
  assert.equal((await redeem(lenient.issuer, new URL(location).searchParams.get('code'))).status, 200);
});

test('a sign-in can only return its code in the address, never in a fragment or a posted form', async (t) => {
  const { issuer, origin } = await startProvider(t, { clientFor: photosClient });
  for (const mode of ['fragment', 'form_post']) {
    for (const route of ['/auth?', '/Auth?', '/auth/?']) {
      const url = authorizeUrl(issuer, { ...pkce(), extra: { response_mode: mode } }).replace('/auth?', route);
      const { location, response } = await follow(origin, url, signedInJar());
      assert.equal(location, null, `${mode} ${route}`);
      assert.equal(response.status, 400, `${mode} ${route}`);
    }
  }
});

test('a forwarded host never steers the endpoints the provider prints', async (t) => {
  const { issuer } = await startProvider(t);
  const discovery = await (await fetch(`${issuer}/.well-known/openid-configuration`, { headers: { 'x-forwarded-host': 'evil.test' } })).json();
  assert.ok(discovery.token_endpoint.startsWith(`${issuer}/`), discovery.token_endpoint);
});

test('strangers starting sign-ins cannot push out a code, grant or token the owner holds', async () => {
  const artifacts = new MemoryArtifacts();
  const codes = artifacts.adapterFor('AuthorizationCode');
  await codes.upsert('owner-code', { clientId: 'photos' }, 60);
  const interactions = artifacts.adapterFor('Interaction');
  for (let started = 0; started <= MAX_ENTRIES; started += 1) await interactions.upsert(`stranger-${started}`, {}, 600);
  assert.deepEqual(await codes.find('owner-code'), { clientId: 'photos' });
});

test('turning an app off ends the tokens it already holds', async (t) => {
  const { issuer, location, proof, service } = await signInAndGetCode(t);
  const tokens = await (await redeem(issuer, location.searchParams.get('code'), proof.verifier)).json();
  const userinfo = () => fetch(`${issuer}/me`, { headers: { authorization: `Bearer ${tokens.access_token}` } });
  assert.equal((await userinfo()).status, 200);
  service.forgetClient('photos');
  assert.equal((await userinfo()).status, 401);
});

test('a damaged state file is set aside, never overwritten', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-oidc-'));
  try {
    fs.writeFileSync(path.join(stateDir, 'oidc-provider.json'), '{"subject": "kept-for-recov');
    loadOidcState(stateDir);
    const aside = fs.readdirSync(stateDir).find((name) => name.startsWith('oidc-provider.json.damaged-'));
    assert.ok(aside);
    assert.match(fs.readFileSync(path.join(stateDir, aside), 'utf8'), /kept-for-recov/u);
  } finally {
    fs.rmSync(stateDir, { force: true, recursive: true });
  }
});
