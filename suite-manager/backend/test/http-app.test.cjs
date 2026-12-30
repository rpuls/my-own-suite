const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { preferredLoopbackPorts } = require('../src/apps/app-package-service.cjs');
const { LoginThrottle } = require('../src/auth/login-throttle.cjs');

const { APP_AGENT_CONTRACT_VERSION } = require('../../../shared/app-agent-contract.cjs');
const { SuiteAddressFile } = require('../../../shared/suite-address.cjs');

const loopbackPortFor = (packageId, serviceId = packageId) => preferredLoopbackPorts(require(`../../../apps/${packageId}/manifest.json`)).get(serviceId);
const { detectServerAddress, easyDoorHomeHost } = require('../../../shared/easy-door.cjs');
const { createMOSServer } = require('../src/server/http-app.cjs');
const { createServices } = require('../src/server/services.cjs');
const { TERMS_VERSION } = require('../src/setup/setup-service.cjs');
const { SuiteManagerStore } = require('../src/state/suite-manager-store.cjs');
const appsDir = path.resolve(__dirname, '..', '..', '..', 'apps');
// The install form's own value for Stirling PDF's one setup field.
const STIRLING_BODY = JSON.stringify({ config: { adminUsername: 'owner@example.com' } });
const EASY_DOOR_ID = 'kqmzrt';

async function tempStateDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'mos-http-'));
}

async function tempFrontendDistDir() {
  const distDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mos-frontend-'));
  await fs.mkdir(path.join(distDir, 'assets'), { recursive: true });
  await fs.mkdir(path.join(distDir, 'brand'), { recursive: true });
  await fs.writeFile(
    path.join(distDir, 'index.html'),
    '<!doctype html><html><head><title>Suite Manager | My Own Suite</title><script type="module" src="./assets/index.js"></script></head><body><div id="root"></div></body></html>',
  );
  await fs.writeFile(path.join(distDir, 'assets', 'index.js'), 'console.log("mos app");\n');
  await fs.writeFile(path.join(distDir, 'brand', 'my-own-suite-mark.png'), 'fake image');
  return distDir;
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve(`http://${address.address}:${address.port}`);
    });
  });
}

async function withServer(fn, options = {}) {
  const appAgent = {
    async snapshotPackage(input) {
      return { snapshotPath: path.join(appsDir, input.packageId) };
    },
    async status() { return { contractVersion: APP_AGENT_CONTRACT_VERSION }; },
    ...(options.appAgent || {}),
  };
  // A vault agent that is up and has no vault, so the sign-in and password
  // hooks that ask it have something to ask; tests about a vault pass their own.
  const vaultAgent = {
    async enrollChip() { return { ok: true, vault: false }; },
    async status() { return { state: 'unknown' }; },
    ...(options.vaultAgent || {}),
  };
  const services = createServices({
    frontendDistDir: await tempFrontendDistDir(),
    homeHost: '127.0.0.1',
    readEasyDoorId: () => EASY_DOOR_ID,
    stateDir: await tempStateDir(),
    // The recorded address lives beside the state a restore replaces, so each
    // server under test gets its own directory for it.
    suiteAddress: new SuiteAddressFile({ dir: path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'mos-address-')), 'suite-address') }),
    ...options,
    appAgent,
    vaultAgent,
  });
  const server = createMOSServer(services);
  const baseUrl = await listen(server);

  try {
    await fn(baseUrl, services);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function renderedContent(appPackages, packageId, kind) {
  const instance = appPackages.store.getAppInstanceByPackageId(packageId);
  return appPackages.renderedProjections(instance).find((projection) => projection.kind === kind).content;
}

function hostRequest(baseUrl, requestPath, { body = '', headers = {}, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(baseUrl);
    const request = http.request({
      headers,
      hostname: url.hostname,
      method,
      path: requestPath,
      port: url.port,
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const responseBody = Buffer.concat(chunks).toString('utf8');
        resolve({
          body: responseBody,
          headers: response.headers,
          json: () => JSON.parse(responseBody),
          status: response.statusCode,
        });
      });
    });
    request.on('error', reject);
    if (body) {
      request.write(body);
    }
    request.end();
  });
}

// The door the owner completes setup on — host and scheme — is the address the
// suite records and builds every URL from, so a test that expects https app
// URLs onboards over https.
async function createOwner(baseUrl, host = 'home.test', { secure = false } = {}) {
  const response = await hostRequest(baseUrl, '/suite-manager/api/setup/owner', {
    body: JSON.stringify({
      email: 'owner@example.com',
      name: 'Suite Owner',
      password: 'correct horse battery',
    }),
    headers: { 'Content-Type': 'application/json', Host: host, ...(secure ? { 'X-Forwarded-Proto': 'https' } : {}) },
    method: 'POST',
  });
  return response.headers['set-cookie'][0];
}

test('authenticated Home requests stream through the private Homepage proxy without the MOS cookie', async () => {
  const seen = [];
  const upstream = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      seen.push({ body, headers: request.headers, method: request.method, url: request.url });
      response.writeHead(200, { 'Content-Type': 'text/plain', 'Set-Cookie': 'homepage=value' });
      response.write('first-');
      response.end('second');
    });
  });
  const upstreamUrl = await listen(upstream);

  try {
    await withServer(async (baseUrl) => {
      const cookie = await createOwner(baseUrl);
      const suiteManagerStatus = await hostRequest(baseUrl, '/suite-manager/api/setup/status', {
        headers: { Cookie: cookie, Host: 'home.test' },
      });
      const response = await hostRequest(baseUrl, '/api/data?view=empty', {
        body: 'dashboard request',
        headers: { Cookie: cookie, Host: 'home.test', Origin: 'http://home.test' },
        method: 'POST',
      });

      assert.equal(suiteManagerStatus.json().status, 'signed-in');
      assert.equal(response.status, 200);
      assert.equal(response.body, 'first-second');
      assert.equal(response.headers['set-cookie'], undefined);
      assert.deepEqual(seen.map(({ body, method, url }) => ({ body, method, url })), [{
        body: 'dashboard request',
        method: 'POST',
        url: '/api/data?view=empty',
      }]);
      assert.equal(seen[0].headers.cookie, undefined);
      assert.equal(seen[0].headers.host, 'home.test');
      assert.equal(seen[0].headers['x-forwarded-host'], 'home.test');
    }, { homeHost: 'home.test', homepageUpstream: upstreamUrl });
  } finally {
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('Homepage redirects are rewritten to the public Home origin', async () => {
  const upstream = http.createServer((request, response) => {
    response.writeHead(307, { Location: `http://${request.socket.localAddress}:${request.socket.localPort}/next?ok=1` });
    response.end();
  });
  const upstreamUrl = await listen(upstream);

  try {
    await withServer(async (baseUrl) => {
      const cookie = await createOwner(baseUrl);
      const response = await hostRequest(baseUrl, '/redirect', {
        headers: { Cookie: cookie, Host: 'home.test', 'X-Forwarded-Proto': 'https' },
      });

      assert.equal(response.status, 307);
      assert.equal(response.headers.location, 'https://home.test/next?ok=1');
    }, { homeHost: 'home.test', homepageUpstream: upstreamUrl });
  } finally {
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('logout immediately blocks Home dashboard access again', async () => {
  await withServer(async (baseUrl) => {
    const cookie = await createOwner(baseUrl);
    await hostRequest(baseUrl, '/suite-manager/api/auth/logout', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    const response = await hostRequest(baseUrl, '/', {
      headers: { Cookie: cookie, Host: 'home.test' },
    });

    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/suite-manager/');
  }, { homeHost: 'home.test' });
});

test('App package catalog API requires authentication and exposes safe manifest summaries', async () => {
  await withServer(async (baseUrl) => {
    const denied = await hostRequest(baseUrl, '/suite-manager/api/apps/packages', {
      headers: { Host: 'home.test' },
    });
    assert.equal(denied.status, 401);

    const cookie = await createOwner(baseUrl);
    const response = await hostRequest(baseUrl, '/suite-manager/api/apps/packages', {
      headers: { Cookie: cookie, Host: 'home.test' },
    });
    const body = response.json();
    const radicale = body.packages.find((entry) => entry.id === 'radicale');
    const stirling = body.packages.find((entry) => entry.id === 'stirling-pdf');
    const vaultwarden = body.packages.find((entry) => entry.id === 'vaultwarden');

    assert.equal(response.status, 200);
    assert.ok(radicale);
    assert.equal(radicale.name, 'Radicale');
    assert.equal(radicale.validation.valid, true);
    assert.deepEqual(radicale.routes, [{ host: 'radicale', kind: 'web', service: 'radicale' }]);
    assert.equal(radicale.health.url, 'http://radicale:5232/');
    assert.deepEqual(radicale.setup.fields, [
      {
        default: '${owner.email}',
        generated: false,
        id: 'adminUsername',
        label: 'Radicale username',
        required: true,
        secret: false,
        type: 'text',
      },
      {
        default: "${owner.name}'s calendar",
        generated: false,
        id: 'calendarName',
        label: 'Calendar name',
        required: true,
        secret: false,
        type: 'text',
      },
      {
        generated: true,
        id: 'icalToken',
        label: 'Calendar widget token',
        required: true,
        secret: true,
        type: 'password',
      },
      {
        generated: true,
        id: 'aiKey',
        label: 'Key MOS uses for AI access',
        required: true,
        secret: true,
        type: 'password',
      },
      {
        generated: true,
        id: 'servicePassword',
        label: 'Password MOS signs in to Radicale with',
        required: true,
        secret: true,
        type: 'password',
      },
    ]);
    assert.equal(radicale.homepage.widget.type, 'calendar');
    assert.equal(radicale.homepage.widget.integrations[0].url, '${app.publicUrl}__mos/ical/${secret.icalToken}');
    assert.ok(stirling);
    assert.equal(stirling.name, 'Stirling PDF');
    assert.equal(stirling.installStatus, 'not-installed');
    assert.equal(stirling.validation.valid, true);
    assert.equal(stirling.setup.fieldCount, 1);
    assert.deepEqual({ reset: stirling.account.reset, usernameField: stirling.account.usernameField }, { reset: false, usernameField: 'adminUsername' });
    assert.equal(stirling.icon, 'icon.png');
    assert.equal(stirling.iconUrl, '/suite-manager/api/apps/packages/stirling-pdf/icon');
    assert.deepEqual(stirling.routes, [{ host: 'stirling-pdf', kind: 'web', service: 'stirling-pdf' }]);
    assert.equal(stirling.health.url, 'http://stirling-pdf:8080/api/v1/info/status');
    assert.equal(JSON.stringify(stirling).includes('reverse_proxy'), false);
    assert.ok(vaultwarden);
    assert.equal(vaultwarden.name, 'Vaultwarden');
    assert.equal(vaultwarden.validation.valid, true);
    assert.equal(vaultwarden.setup.fieldCount, 1);
    assert.deepEqual(vaultwarden.setup.fields, [{
      generated: true,
      id: 'adminToken',
      label: 'Admin token',
      required: true,
      secret: true,
      type: 'password',
    }]);
    assert.equal(vaultwarden.onboarding.sections.length, 2);
  }, { homeHost: 'home.test' });
});

test('App package install API creates a logical instance with dry-run projections', async () => {
  const stirlingPort = loopbackPortFor('stirling-pdf');
  await withServer(async (baseUrl, { appPackages }) => {
    const denied = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/install', {
      body: STIRLING_BODY,
      headers: { Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(denied.status, 401);

    const cookie = await createOwner(baseUrl);
    const installed = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/install', {
      body: STIRLING_BODY,
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    const instance = installed.json().instance;

    assert.equal(installed.status, 200);
    assert.equal(instance.packageId, 'stirling-pdf');
    assert.equal(instance.status, 'installed');
    assert.equal(instance.enabled, true);
    assert.deepEqual(instance.projections.map((projection) => projection.kind).sort(), ['caddy', 'compose', 'health', 'homepage']);
    assert.equal(instance.projections.find((projection) => projection.kind === 'compose').status, 'rendered');

    const packages = await hostRequest(baseUrl, '/suite-manager/api/apps/packages', {
      headers: { Cookie: cookie, Host: 'home.test' },
    });
    const stirling = packages.json().packages.find((entry) => entry.id === 'stirling-pdf');
    assert.equal(stirling.installStatus, 'installed');
    assert.equal(stirling.instance.packageId, 'stirling-pdf');
    assert.equal(renderedContent(appPackages, 'stirling-pdf', 'caddy').routes[0].reverseProxy, `127.0.0.1:${stirlingPort}`);
    assert.equal(renderedContent(appPackages, 'stirling-pdf', 'health').target, `http://127.0.0.1:${stirlingPort}/api/v1/info/status`);
  }, { homeHost: 'home.test' });
});

// The catalog's own default records nothing, so losing this wiring would be silent.
test('the catalog records its security events where sign-ins record theirs', async () => {
  const recorded = [];
  await withServer(async (baseUrl, services) => {
    services.catalogService.recordSecurityEvent({ eventType: 'catalog-signature-rejected' });
    services.signIn.recordSecurityEvent({ eventType: 'login-throttled' });
  }, { securityEventRecorder: (event) => recorded.push(event.eventType) });
  assert.deepEqual(recorded, ['catalog-signature-rejected', 'login-throttled']);
});

test('Backup status requires auth and reports MOS protected state', async () => {
  const stateDir = await tempStateDir();
  await withServer(async (baseUrl) => {
    const denied = await hostRequest(baseUrl, '/suite-manager/api/backups/status', {
      headers: { Host: 'home.test' },
    });
    assert.equal(denied.status, 401);

    const cookie = await createOwner(baseUrl, 'home.test', { secure: true });
    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/install', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });

    const response = await hostRequest(baseUrl, '/suite-manager/api/backups/status', {
      headers: { Cookie: cookie, Host: 'home.test' },
    });
    const { inventory } = response.json();
    const vaultwarden = inventory.packages.find((entry) => entry.packageId === 'vaultwarden');

    assert.equal(response.status, 200);
    assert.equal(inventory.contents.suiteManager.database.path, path.join(stateDir, 'suite-manager.sqlite'));
    assert.equal(inventory.contents.suiteManager.database.exists, true);
    assert.equal(inventory.contents.suiteManager.appSecrets.exists, true);
    assert.equal(inventory.summary.appCount, 1);
    assert.ok(vaultwarden);
    assert.equal(vaultwarden.manifestPresent, true);
    assert.deepEqual(vaultwarden.declaredVolumes.map((volume) => volume.dockerVolume), ['mos-app-vaultwarden-data']);
    assert.match(vaultwarden.manifestDigest, /^sha256:[a-f0-9]{64}$/u);
    assert.ok(inventory.warnings.some((warning) => warning.packageId === 'vaultwarden' && /no explicit backup metadata/u.test(warning.message)));
    assert.ok(inventory.packageManifestDigests.some((entry) => entry.packageId === 'vaultwarden'));
  }, { homeHost: 'home.test', stateDir });
});

test('Vaultwarden install generates a redacted secret and materializes it only for runtime apply', async () => {
  const vaultwardenPort = loopbackPortFor('vaultwarden');
  const calls = [];
  const appAgent = {
    async apply(input) {
      calls.push(input);
      return { publicUrl: input.publicUrl, status: 'applied', steps: ['built', 'started', 'healthy'] };
    },
  };

  await withServer(async (baseUrl, { appPackages }) => {
    const cookie = await createOwner(baseUrl, 'home.test', { secure: true });
    const installed = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/install', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    const instance = installed.json().instance;
    const secretConfig = instance.config.find((item) => item.key === 'adminToken');
    const compose = renderedContent(appPackages, 'vaultwarden', 'compose');

    assert.equal(installed.status, 200);
    assert.equal(instance.packageId, 'vaultwarden');
    assert.equal(secretConfig.secret, true);
    assert.equal(secretConfig.generated, true);
    assert.equal(secretConfig.value, undefined);
    assert.match(secretConfig.fingerprint, /^sha256:[a-f0-9]{64}$/u);
    assert.equal(secretConfig.redactedLabel, 'Generated Vaultwarden admin token');
    assert.equal(compose.services[0].environment.ADMIN_TOKEN, '${secret.adminToken}');
    assert.equal(compose.services[0].environment.DOMAIN, '${app.publicUrl}');
    assert.equal(compose.services[0].volumes[0], 'data:/data');

    const applied = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/apply-runtime', {
      headers: { Cookie: cookie, Host: 'home.test', 'X-Forwarded-Proto': 'https' },
      method: 'POST',
    });
    const adminToken = calls[0].compose.services[0].environment.ADMIN_TOKEN;

    assert.equal(applied.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].appHost, 'vaultwarden.test');
    assert.equal(calls[0].publicUrl, 'https://vaultwarden.test/');
    assert.equal(calls[0].compose.services[0].loopbackPort, vaultwardenPort);
    assert.equal(calls[0].compose.services[0].environment.DOMAIN, '${app.publicUrl}');
    assert.notEqual(adminToken, '${secret.adminToken}');
    assert.match(adminToken, /^[A-Za-z0-9_-]{40,}$/u);
    assert.doesNotMatch(installed.body, new RegExp(adminToken, 'u'));
    assert.doesNotMatch(applied.body, new RegExp(adminToken, 'u'));

    const packages = await hostRequest(baseUrl, '/suite-manager/api/apps/packages', {
      headers: { Cookie: cookie, Host: 'home.test' },
    });
    assert.doesNotMatch(packages.body, new RegExp(adminToken, 'u'));
    const listed = packages.json().packages;
    assert.equal(listed.find((app) => app.id === 'vaultwarden').publicUrl, calls[0].publicUrl);
    assert.equal(listed.find((app) => app.id === 'immich').publicUrl, '');
  }, { appAgent, homeHost: 'home.test' });
});

test('an install job finishes on the server and its progress reads back from the app list', async () => {
  const calls = [];
  const addressChecks = [];
  const appAgent = {
    async apply(input) {
      calls.push(input);
      return { publicUrl: input.publicUrl, status: 'applied', steps: ['built', 'started', 'healthy'] };
    },
    async waitForAddress(input) {
      addressChecks.push(input);
      return { publicUrl: input.publicUrl, seconds: 0, status: 'ready' };
    },
  };

  await withServer(async (baseUrl) => {
    const cookie = await createOwner(baseUrl, 'home.test', { secure: true });
    const headers = { Cookie: cookie, Host: 'home.test', 'Content-Type': 'application/json' };
    const begun = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/install-job', {
      body: JSON.stringify({ config: {}, showOnHomepage: false }),
      headers,
      method: 'POST',
    });
    assert.equal(begun.status, 202);
    assert.equal(begun.json().installJob.status, 'running');

    let job = null;
    for (let attempt = 0; attempt < 50 && job?.status !== 'succeeded'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const listed = await hostRequest(baseUrl, '/suite-manager/api/apps/packages', { headers });
      job = listed.json().packages.find((app) => app.id === 'vaultwarden').installJob;
    }
    assert.equal(job.status, 'succeeded');
    assert.deepEqual(job.steps.map((step) => `${step.id}:${step.status}`), ['prepare:complete', 'runtime:complete', 'address:complete', 'ready:complete']);
    assert.equal(calls.length, 1);
    assert.deepEqual(addressChecks, [{ publicUrl: calls[0].publicUrl }], 'the address checked is the one the app was started on');
  }, { appAgent, homeHost: 'home.test' });
});

test('an update answers at once, and why it failed reads back from the app list', async () => {
  await withServer(async (baseUrl) => {
    const cookie = await createOwner(baseUrl, 'home.test', { secure: true });
    const headers = { Cookie: cookie, Host: 'home.test', 'Content-Type': 'application/json' };
    const begun = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/update-job', {
      body: JSON.stringify({ confirmationToken: '0'.repeat(64) }),
      headers,
      method: 'POST',
    });
    assert.equal(begun.status, 202);
    assert.equal(begun.json().updateJob.status, 'running');

    let job = null;
    for (let attempt = 0; attempt < 50 && job?.status !== 'failed'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const listed = await hostRequest(baseUrl, '/suite-manager/api/apps/packages', { headers });
      job = listed.json().packages.find((app) => app.id === 'stirling-pdf').updateJob;
    }
    assert.equal(job.status, 'failed');
    assert.equal(job.error.code, 'APP_NOT_INSTALLED');
    assert.deepEqual(job.steps.map((step) => `${step.id}:${step.status}`), ['check:failed', 'build:pending', 'switch:pending', 'finish:pending']);
  }, { homeHost: 'home.test' });
});

test('Vaultwarden runtime apply returns a controlled redacted error when its secret file is missing', async () => {
  const stateDir = await tempStateDir();
  const calls = [];
  const appAgent = {
    async apply(input) {
      calls.push(['apply', input]);
      return { publicUrl: input.publicUrl, status: 'applied', steps: ['built', 'started', 'healthy'] };
    },
    async connectNetwork(input) {
      calls.push(['connectNetwork', input]);
      return { status: 'connected', steps: ['network-connected'] };
    },
  };

  await withServer(async (baseUrl) => {
    const cookie = await createOwner(baseUrl, 'home.test', { secure: true });
    const installed = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/install', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    const instance = installed.json().instance;
    const secretPath = path.join(stateDir, 'app-secrets', instance.id, 'adminToken.secret');
    await fs.rm(secretPath, { force: true });

    const applied = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/apply-runtime', {
      headers: { Cookie: cookie, Host: 'home.test', 'X-Forwarded-Proto': 'https' },
      method: 'POST',
    });
    const body = applied.json();

    assert.equal(applied.status, 409);
    assert.equal(body.code, 'APP_SECRET_UNAVAILABLE');
    assert.equal(body.error, 'A required app secret is unavailable. Restore the app secret before applying this runtime.');
    assert.equal(calls.length, 0);
    assert.doesNotMatch(applied.body, /adminToken\.secret/u);
    assert.doesNotMatch(applied.body, new RegExp(instance.id, 'u'));
  }, { appAgent, homeHost: 'home.test', stateDir });
});

test('app integration connect materializes provider exports into consumer runtime without leaking secrets', async () => {
  const calls = [];
  const appAgent = {
    async apply(input) {
      calls.push(['apply', input]);
      return { publicUrl: input.publicUrl, status: 'applied', steps: ['built', 'started', 'healthy'] };
    },
    async connectNetwork(input) {
      calls.push(['connectNetwork', input]);
      return { status: 'connected', steps: ['network-connected'] };
    },
  };

  await withServer(async (baseUrl) => {
    const cookie = await createOwner(baseUrl, 'home.test', { secure: true });
    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/seafile/install', {
      body: JSON.stringify({ config: { adminEmail: 'owner@example.com', adminPassword: 'seafile-password' } }),
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/seafile/apply-runtime', {
      headers: { Cookie: cookie, Host: 'home.test', 'X-Forwarded-Proto': 'https' },
      method: 'POST',
    });
    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/onlyoffice/install', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/onlyoffice/apply-runtime', {
      headers: { Cookie: cookie, Host: 'home.test', 'X-Forwarded-Proto': 'https' },
      method: 'POST',
    });

    const before = await hostRequest(baseUrl, '/suite-manager/api/apps/packages', {
      headers: { Cookie: cookie, Host: 'home.test' },
    });
    const seafile = before.json().packages.find((entry) => entry.id === 'seafile');
    const connection = seafile.compatibility.connections.find((entry) => entry.provider.id === 'onlyoffice');
    assert.equal(connection.ready, true);

    const connected = await hostRequest(baseUrl, '/suite-manager/api/apps/integrations/connect', {
      body: JSON.stringify({
        consumerPackageId: connection.consumerPackageId,
        providerCapabilityId: connection.capabilityId,
        providerPackageId: connection.provider.id,
        slotId: connection.slotId,
      }),
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Host: 'home.test', 'X-Forwarded-Proto': 'https' },
      method: 'POST',
    });
    const connectedBody = connected.json();
    const seafileApply = calls.at(-2)[1];
    const seafileService = seafileApply.compose.services.find((service) => service.id === 'seafile');
    const jwtSecret = seafileService.environment.ONLYOFFICE_JWT_SECRET;

    assert.equal(connected.status, 200);
    assert.equal(connectedBody.integration.status, 'active');
    assert.equal(seafileApply.packageId, 'seafile');
    // OnlyOffice is the plugin here even though it is the side exporting the
    // capability: it declares that it needs a document platform before it is
    // useful at all, so it joins Seafile's network rather than holding the one the
    // two meet on.
    assert.deepEqual(calls.at(-1), ['connectNetwork', {
      holderPackageId: 'seafile',
      holderServiceCount: 4,
      holderServices: ['seafile-mysql', 'seafile-valkey', 'seafile', 'mcp'],
      joinerPackageId: 'onlyoffice',
      joinerServiceCount: 1,
      joinerServices: ['onlyoffice'],
    }]);
    assert.equal(seafileService.environment.ONLYOFFICE_APIJS_URL, 'https://onlyoffice.test/web-apps/apps/api/documents/api.js');
    assert.equal(seafileService.environment.ONLYOFFICE_INTERNAL_SEAFILE_URL, 'http://seafile');
    assert.equal(seafileService.environment.VERIFY_ONLYOFFICE_CERTIFICATE, 'false');
    assert.match(jwtSecret, /^[A-Za-z0-9_-]{40,}$/u);
    assert.doesNotMatch(connected.body, new RegExp(jwtSecret, 'u'));

    const after = await hostRequest(baseUrl, '/suite-manager/api/apps/packages', {
      headers: { Cookie: cookie, Host: 'home.test' },
    });
    assert.doesNotMatch(after.body, new RegExp(jwtSecret, 'u'));
    const afterSeafile = after.json().packages.find((entry) => entry.id === 'seafile');
    assert.equal(afterSeafile.compatibility.connections.find((entry) => entry.provider.id === 'onlyoffice').relationship.status, 'active');
    // Only Seafile declares the slot, so only Seafile's card would show this
    // connection. The app that was connected to says so too, or an owner opening
    // it has nowhere to see what shares its network.
    const afterOnlyoffice = after.json().packages.find((entry) => entry.id === 'onlyoffice');
    assert.deepEqual(afterOnlyoffice.compatibility.connectedBy, [{ id: 'seafile', name: 'Seafile', status: 'active' }]);
    assert.deepEqual(afterSeafile.compatibility.connectedBy, []);
  }, { appAgent, homeHost: 'home.test' });
});

test('Radicale install stores user-supplied credentials with secret redaction and runtime materialization', async () => {
  const radicalePort = loopbackPortFor('radicale');
  const calls = [];
  const appAgent = {
    async apply(input) {
      calls.push(input);
      return { publicUrl: input.publicUrl, status: 'applied', steps: ['built', 'started', 'healthy'] };
    },
  };

  await withServer(async (baseUrl, { appPackages }) => {
    const cookie = await createOwner(baseUrl, 'home.test', { secure: true });
    const missing = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/radicale/install', {
      body: JSON.stringify({ config: { adminUsername: 'admin' } }),
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(missing.status, 400);
    assert.equal(missing.json().code, 'APP_SETUP_REQUIRED');

    const password = 'correct horse battery staple';
    const installed = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/radicale/install', {
      body: JSON.stringify({ config: { adminPassword: password, adminUsername: 'calendar-admin', calendarName: 'Family calendar' } }),
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    const instance = installed.json().instance;
    const username = instance.config.find((item) => item.key === 'adminUsername');
    const tokenConfig = instance.config.find((item) => item.key === 'icalToken');
    const compose = renderedContent(appPackages, 'radicale', 'compose');
    const caddy = renderedContent(appPackages, 'radicale', 'caddy');
    const homepage = renderedContent(appPackages, 'radicale', 'homepage');

    assert.equal(installed.status, 200);
    assert.equal(instance.packageId, 'radicale');
    assert.equal(username.value, 'calendar-admin');
    // A password sent as a setup value is not a setup field any more, so nothing keeps it.
    assert.equal(instance.config.some((item) => item.key === 'adminPassword'), false);
    assert.equal(JSON.stringify(instance.projections).includes(password), false);
    assert.equal(tokenConfig.secret, true);
    assert.equal(tokenConfig.generated, true);
    assert.equal(tokenConfig.value, undefined);
    assert.equal(compose.services[0].environment.RADICALE_ADMIN_USERNAME, 'calendar-admin');
    assert.equal(compose.services[0].environment.RADICALE_ADMIN_PASSWORD, undefined);
    assert.equal(caddy.routes[0].internalIcalBridge.path, '/__mos/ical/${secret.icalToken}');
    assert.equal(caddy.routes[0].internalIcalBridge.basicAuth.username, 'mos-service');
    assert.equal(caddy.routes[0].internalIcalBridge.basicAuth.password, '${secret.servicePassword}');
    assert.equal(homepage.widget.integrations[0].url, '${app.publicUrl}__mos/ical/${secret.icalToken}');
    assert.equal(compose.services[0].internalPort, 5232);
    assert.equal(compose.services[0].loopbackPort, radicalePort);
    assert.deepEqual(compose.services[0].volumes, ['data:/data']);
    assert.doesNotMatch(installed.body, new RegExp(password, 'u'));

    const applied = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/radicale/apply-runtime', {
      headers: { Cookie: cookie, Host: 'home.test', 'X-Forwarded-Proto': 'https' },
      method: 'POST',
    });

    assert.equal(applied.status, 200);
    assert.equal(calls.length, 1, 'one start, with its address held until the owner is set');
    assert.equal(calls[0].awaitingAccount, true);
    assert.equal('RADICALE_ADMIN_PASSWORD' in calls[0].compose.services[0].environment, false);
    assert.equal(calls[0].appHost, 'radicale.test');
    assert.equal(calls[0].publicUrl, 'https://radicale.test/');
    assert.equal(calls[0].compose.services[0].environment.RADICALE_ADMIN_USERNAME, 'calendar-admin');
    assert.equal(JSON.stringify(calls[0]).includes(password), false);
    assert.match(calls[0].caddy.routes[0].internalIcalBridge.path, /^\/__mos\/ical\/[A-Za-z0-9_-]{40,}$/u);
    assert.match(calls[0].caddy.routes[0].internalIcalBridge.basicAuth.password, /^[A-Za-z0-9_-]{40,}$/u);
    assert.notEqual(calls[0].caddy.routes[0].internalIcalBridge.basicAuth.password, password);
    assert.equal(calls[0].health.target, `http://127.0.0.1:${radicalePort}/`);
    assert.doesNotMatch(applied.body, new RegExp(password, 'u'));
    assert.doesNotMatch(applied.body, new RegExp(calls[0].caddy.routes[0].internalIcalBridge.path.split('/').at(-1), 'u'));
  }, { appAgent, homeHost: 'home.test' });
});

test('Seafile install renders multi-service projections with internal services unrouted and redacted secrets', async () => {
  const calls = [];
  const appAgent = {
    async apply(input) {
      calls.push(input);
      return { publicUrl: input.publicUrl, status: 'applied', steps: ['built', 'started', 'healthy'] };
    },
  };

  await withServer(async (baseUrl, { appPackages }) => {
    const cookie = await createOwner(baseUrl);
    const installed = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/seafile/install', {
      body: JSON.stringify({ config: { adminEmail: 'owner@example.com', adminPassword: 'seafile-admin-pass' } }),
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    const instance = installed.json().instance;
    const compose = renderedContent(appPackages, 'seafile', 'compose');
    const caddy = renderedContent(appPackages, 'seafile', 'caddy');
    const health = renderedContent(appPackages, 'seafile', 'health');

    assert.equal(installed.status, 200);
    assert.equal(instance.packageId, 'seafile');
    assert.deepEqual(compose.services.map((service) => service.id).sort(), ['mcp', 'seafile', 'seafile-mysql', 'seafile-valkey']);
    assert.deepEqual(caddy.routes, [{
      host: 'seafile',
      reverseProxy: `127.0.0.1:${loopbackPortFor('seafile', 'seafile')}`,
      service: 'seafile',
    }]);
    assert.equal(JSON.stringify(caddy).includes('seafile-mysql'), false);
    assert.equal(JSON.stringify(caddy).includes('seafile-valkey'), false);
    assert.equal(health.target, `http://127.0.0.1:${loopbackPortFor('seafile', 'seafile')}/api2/ping/`);
    assert.equal(compose.services.find((service) => service.id === 'seafile').environment.SEAFILE_MYSQL_DB_PASSWORD, '${secret.mysqlUserPassword}');
    assert.equal(compose.services.find((service) => service.id === 'seafile').environment.SEAFILE_SERVER_HOSTNAME, '${app.host}');
    assert.equal(instance.config.some((item) => item.key === 'adminPassword'), false);
    assert.equal(instance.config.filter((item) => item.secret).length, 4);
    assert.doesNotMatch(installed.body, /seafile-admin-pass/u);

    const applied = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/seafile/apply-runtime', {
      headers: { Cookie: cookie, Host: 'home.test', 'X-Forwarded-Proto': 'https' },
      method: 'POST',
    });

    assert.equal(applied.status, 200);
    assert.equal(calls.length, 1, 'one start, with its address held until the owner is set');
    assert.equal(calls[0].awaitingAccount, true);
    assert.equal('INIT_SEAFILE_ADMIN_PASSWORD' in calls[0].compose.services.find((service) => service.id === 'seafile').environment, false);
    assert.equal(calls[0].appHost, 'seafile.test');
    assert.equal(calls[0].compose.services.find((service) => service.id === 'seafile').environment.SEAFILE_SERVER_HOSTNAME, '${app.host}');
    assert.equal(JSON.stringify(calls[0]).includes('seafile-admin-pass'), false);
    assert.equal(calls[0].compose.services.find((service) => service.id === 'seafile-mysql').environment.MYSQL_ROOT_PASSWORD.includes('${secret.'), false);
    assert.doesNotMatch(applied.body, /seafile-admin-pass/u);
  }, { appAgent, homeHost: 'home.test' });
});

test('Installed app packages can apply their runtime through the app agent boundary', async () => {
  const stirlingPort = loopbackPortFor('stirling-pdf');
  const calls = [];
  const appAgent = {
    async apply(input) {
      calls.push(input);
      return { publicUrl: input.publicUrl, status: 'applied', steps: ['built', 'started', 'healthy'] };
    },
  };

  await withServer(async (baseUrl) => {
    const denied = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/apply-runtime', {
      headers: { Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(denied.status, 401);
    assert.equal(calls.length, 0);

    const cookie = await createOwner(baseUrl, 'home.test', { secure: true });
    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/install', {
      body: STIRLING_BODY,
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    const applied = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/apply-runtime', {
      headers: { Cookie: cookie, Host: 'home.test', 'X-Forwarded-Proto': 'https' },
      method: 'POST',
    });

    assert.equal(applied.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].appHost, 'stirling-pdf.test');
    assert.equal(calls[0].publicUrl, 'https://stirling-pdf.test/');
    assert.equal(calls[0].compose.services[0].loopbackPort, stirlingPort);
    assert.equal(calls[0].caddy.routes[0].reverseProxy, `127.0.0.1:${stirlingPort}`);

    const instance = applied.json().instance;
    for (const kind of ['compose', 'caddy', 'health']) {
      const projection = instance.projections.find((item) => item.kind === kind);
      assert.equal(projection.status, 'applied');
      assert.equal(projection.appliedDigest, projection.digest);
    }
    const homepageProjection = instance.projections.find((item) => item.kind === 'homepage');
    assert.equal(homepageProjection.status, 'rendered');
    assert.equal(homepageProjection.appliedDigest, null);
  }, { appAgent, homeHost: 'home.test' });
});

test('app runtime status refresh marks stale applied health as failed', async () => {
  const appAgent = {
    async apply(input) {
      return { publicUrl: input.publicUrl, status: 'applied', steps: ['built', 'started', 'healthy'] };
    },
    async checkHealth() {
      throw Object.assign(new Error('The app container started but did not become healthy in time.'), {
        code: 'APP_HEALTH_FAILED',
        statusCode: 502,
      });
    },
  };

  await withServer(async (baseUrl) => {
    const denied = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/refresh-runtime-status', {
      headers: { Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(denied.status, 401);

    const cookie = await createOwner(baseUrl);
    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/install', {
      body: STIRLING_BODY,
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/apply-runtime', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });

    const refreshed = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/refresh-runtime-status', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(refreshed.status, 502);
    assert.equal(refreshed.json().code, 'APP_HEALTH_FAILED');

    const packages = await hostRequest(baseUrl, '/suite-manager/api/apps/packages', {
      headers: { Cookie: cookie, Host: 'home.test' },
    });
    const stirling = packages.json().packages.find((entry) => entry.id === 'stirling-pdf');
    const health = stirling.instance.projections.find((projection) => projection.kind === 'health');
    assert.equal(health.status, 'failed');
    assert.equal(stirling.instance.projections.find((projection) => projection.kind === 'compose').status, 'applied');
    assert.equal(stirling.instance.projections.find((projection) => projection.kind === 'caddy').status, 'applied');
  }, { appAgent, homeHost: 'home.test' });
});

test('Installed app packages can be added to Homepage through the existing agent boundary', async () => {
  const stirlingPort = loopbackPortFor('stirling-pdf');
  const calls = [];
  const homepageAgent = {
    async addLink(input) {
      calls.push(['addLink', input]);
      return { changed: true, file: 'services.template.yaml', id: input.requestId, revision: 'sha256:next' };
    },
    async addHomeService(input) {
      calls.push(['addHomeService', input]);
      return { changed: true, file: 'services.template.yaml', id: input.requestId, revision: 'sha256:next' };
    },
    async read(file) {
      calls.push(['read', file]);
      return { content: '- Tools: []\n', file, revision: 'sha256:current' };
    },
  };

  await withServer(async (baseUrl) => {
    const denied = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/add-to-homepage', {
      headers: { Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(denied.status, 401);
    assert.equal(calls.length, 0);

    const cookie = await createOwner(baseUrl);
    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/install', {
      body: STIRLING_BODY,
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    const tooEarly = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/add-to-homepage', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(tooEarly.status, 409);
    assert.equal(tooEarly.json().code, 'APP_RUNTIME_NOT_APPLIED');

    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/apply-runtime', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    // Installing and applying read the links too, to keep the app off an address one holds.
    calls.length = 0;
    const applied = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/add-to-homepage', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });

    assert.equal(applied.status, 200);
    // Reads around the add keep the dashboard history; the one write is the add.
    const writes = calls.filter((call) => call[0] !== 'read');
    assert.deepEqual(writes.map((call) => call[0]), ['addLink']);
    const [, added] = writes[0];
    assert.equal(added.expectedRevision, 'sha256:current');
    assert.equal(added.entry.name, 'Stirling PDF');
    assert.equal(added.entry.group, 'Tools');
    assert.equal(added.entry.url, 'http://stirling-pdf.test/');
    assert.equal(Object.hasOwn(added.entry, 'host'), false);
    assert.equal(Object.hasOwn(added.entry, 'port'), false);

    const instance = applied.json().instance;
    const homepageProjection = instance.projections.find((projection) => projection.kind === 'homepage');
    assert.equal(homepageProjection.status, 'applied');
    assert.equal(homepageProjection.appliedDigest, homepageProjection.digest);

    const clash = await hostRequest(baseUrl, '/suite-manager/api/customize/home-service-preview', {
      body: JSON.stringify({ host: '192.168.1.3', port: 8080, protocol: 'http', subdomain: 'stirling-pdf' }),
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(clash.status, 409);
    assert.match(clash.json().error, /Stirling PDF's address/u);
  }, {
    appAgent: {
      async apply(input) {
        assert.equal(input.compose.services[0].loopbackPort, stirlingPort);
        return { publicUrl: input.publicUrl, status: 'applied', steps: ['built', 'started', 'healthy'] };
      },
    },
    homeHost: 'home.test',
    homepageAgent,
  });
});

test('Radicale Homepage projection adds a calendar widget without exposing credentials in package APIs', async () => {
  const calls = [];
  const homepageAgent = {
    async addLink(input) {
      calls.push(['addLink', input]);
      return { changed: true, file: 'services.template.yaml', id: input.requestId, revision: 'sha256:next' };
    },
    async read(file) {
      calls.push(['read', file]);
      return { content: '- Office: []\n', file, revision: 'sha256:current' };
    },
  };
  const appAgent = {
    async apply(input) {
      return { publicUrl: input.publicUrl, status: 'applied', steps: ['built', 'started', 'healthy'] };
    },
  };

  await withServer(async (baseUrl) => {
    const cookie = await createOwner(baseUrl, 'home.test', { secure: true });
    const password = 'calendar widget passphrase';
    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/radicale/install', {
      body: JSON.stringify({ config: { adminPassword: password, adminUsername: 'calendar-admin', calendarName: 'Family calendar' } }),
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/radicale/apply-runtime', {
      headers: { Cookie: cookie, Host: 'home.test', 'X-Forwarded-Proto': 'https' },
      method: 'POST',
    });
    const applied = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/radicale/add-to-homepage', {
      headers: { Cookie: cookie, Host: 'home.test', 'X-Forwarded-Proto': 'https' },
      method: 'POST',
    });

    assert.equal(applied.status, 200);
    const add = calls.find((call) => call[0] === 'addLink')[1];
    assert.equal(add.entry.name, 'Radicale');
    assert.equal(add.entry.widget.type, 'calendar');
    assert.equal(add.entry.widget.integrations[0].type, 'ical');
    assert.match(add.entry.widget.integrations[0].url, /^https:\/\/radicale\.test\/__mos\/ical\/[A-Za-z0-9_-]{40,}$/u);
    assert.doesNotMatch(JSON.stringify(add.entry), new RegExp(password, 'u'));
    assert.doesNotMatch(applied.body, new RegExp(add.entry.widget.integrations[0].url.split('/').at(-1), 'u'));
  }, { appAgent, homeHost: 'home.test', homepageAgent });
});

test('app lifecycle stop, start, restart, and uninstall remove app state, data, and Homepage shortcut', async () => {
  const appCalls = [];
  const homepageCalls = [];
  const appAgent = {
    async apply(input) {
      appCalls.push(['apply', input]);
      return { publicUrl: input.publicUrl, status: 'applied', steps: ['built', 'started', 'healthy'] };
    },
    async remove(input) {
      appCalls.push(['remove', input]);
      return { status: 'removed', steps: ['stopped', 'route-removed', 'caddy-reloaded'] };
    },
    async stop(input) {
      appCalls.push(['stop', input]);
      return { status: 'stopped', steps: ['stopped'] };
    },
  };
  const homepageAgent = {
    async addLink(input) {
      homepageCalls.push(['addLink', input]);
      return { changed: true, file: 'services.template.yaml', id: input.requestId, revision: 'sha256:with-link' };
    },
    async read(file) {
      homepageCalls.push(['read', file]);
      return { content: '- Tools: []\n', file, revision: homepageCalls.some((call) => call[0] === 'addLink') ? 'sha256:with-link' : 'sha256:current' };
    },
    async removeLink(input) {
      homepageCalls.push(['removeLink', input]);
      return { changed: true, file: 'services.template.yaml', id: input.id, revision: 'sha256:without-link' };
    },
  };

  await withServer(async (baseUrl) => {
    const cookie = await createOwner(baseUrl, 'home.test', { secure: true });
    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/install', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/apply-runtime', {
      headers: { Cookie: cookie, Host: 'home.test', 'X-Forwarded-Proto': 'https' },
      method: 'POST',
    });
    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/add-to-homepage', {
      headers: { Cookie: cookie, Host: 'home.test', 'X-Forwarded-Proto': 'https' },
      method: 'POST',
    });

    const before = await hostRequest(baseUrl, '/suite-manager/api/apps/packages', {
      headers: { Cookie: cookie, Host: 'home.test' },
    });
    const beforeVaultwarden = before.json().packages.find((entry) => entry.id === 'vaultwarden');
    const instanceId = beforeVaultwarden.instance.id;
    const fingerprint = beforeVaultwarden.instance.config.find((item) => item.key === 'adminToken').fingerprint;

    const disabled = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/stop', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.json().instance.status, 'disabled');
    assert.equal(disabled.json().instance.enabled, false);
    assert.equal(disabled.json().instance.config.find((item) => item.key === 'adminToken').fingerprint, fingerprint);
    assert.equal(disabled.json().instance.projections.find((item) => item.kind === 'compose').appliedDigest, null);
    assert.equal(disabled.json().instance.projections.find((item) => item.kind === 'health').appliedDigest, null);
    assert.equal(disabled.json().instance.projections.find((item) => item.kind === 'caddy').status, 'applied');
    assert.equal(disabled.json().instance.projections.find((item) => item.kind === 'homepage').status, 'applied');
    assert.deepEqual(appCalls.map((call) => call[0]), ['apply', 'stop']);
    assert.deepEqual(appCalls[1], ['stop', { packageId: 'vaultwarden' }]);
    assert.equal(homepageCalls.some((call) => call[0] === 'removeLink' && call[1].id === instanceId), false);

    const enabled = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/enable', {
      headers: { Cookie: cookie, Host: 'home.test', 'X-Forwarded-Proto': 'https' },
      method: 'POST',
    });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.json().instance.status, 'installed');
    assert.equal(enabled.json().instance.enabled, true);
    assert.equal(enabled.json().instance.config.find((item) => item.key === 'adminToken').fingerprint, fingerprint);
    assert.equal(appCalls.map((call) => call[0]).join(','), 'apply,stop,apply');

    const restarted = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/restart', {
      headers: { Cookie: cookie, Host: 'home.test', 'X-Forwarded-Proto': 'https' },
      method: 'POST',
    });
    assert.equal(restarted.status, 200);
    assert.equal(restarted.json().instance.status, 'installed');
    assert.equal(restarted.json().instance.enabled, true);
    assert.equal(restarted.json().instance.config.find((item) => item.key === 'adminToken').fingerprint, fingerprint);
    assert.equal(appCalls.map((call) => call[0]).join(','), 'apply,stop,apply,apply');

    const uninstalled = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/uninstall', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(uninstalled.status, 200);
    assert.equal(uninstalled.json().instance, null);
    assert.equal(appCalls.map((call) => call[0]).join(','), 'apply,stop,apply,apply,remove');
    const remove = appCalls.at(-1)[1];
    // The instance and the outgoing revision name everything the uninstall has
    // to reclaim, so both travel with every removal.
    assert.deepEqual(Object.keys(remove).sort(), ['installedSourceRevision', 'instanceId', 'packageId']);
    assert.equal(remove.instanceId, instanceId);
    assert.equal(remove.packageId, 'vaultwarden');
    assert.equal(homepageCalls.some((call) => call[0] === 'removeLink' && call[1].id === instanceId), true);
    assert.doesNotMatch(JSON.stringify(appCalls), /rmi/u);

    const catalogAfterUninstall = await hostRequest(baseUrl, '/suite-manager/api/apps/packages', {
      headers: { Cookie: cookie, Host: 'home.test' },
    });
    const uninstalledVaultwarden = catalogAfterUninstall.json().packages.find((entry) => entry.id === 'vaultwarden');
    assert.equal(uninstalledVaultwarden.installStatus, 'not-installed');
    assert.equal(uninstalledVaultwarden.instance, null);

    const reinstall = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/install', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(reinstall.status, 200);
    assert.equal(reinstall.json().instance.status, 'installed');
    assert.notEqual(reinstall.json().instance.id, instanceId);
  }, { appAgent, homeHost: 'home.test', homepageAgent });
});

test('invalid app lifecycle transitions fail clearly', async () => {
  const appAgent = {
    async apply() {
      throw Object.assign(new Error('App runtime system agent is unavailable.'), {
        code: 'APP_AGENT_UNAVAILABLE',
        statusCode: 503,
      });
    },
    async remove() { throw new Error('must not run'); },
  };
  const homepageAgent = {
    async read() { throw new Error('must not run'); },
  };

  await withServer(async (baseUrl) => {
    const cookie = await createOwner(baseUrl);
    const missingDisable = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/stop', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(missingDisable.status, 409);
    assert.equal(missingDisable.json().code, 'APP_NOT_INSTALLED');

    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/install', {
      body: STIRLING_BODY,
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    const restartBeforeRuntime = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/restart', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(restartBeforeRuntime.status, 409);
    assert.equal(restartBeforeRuntime.json().code, 'APP_RUNTIME_NOT_APPLIED');

    const enableInstalled = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/enable', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(enableInstalled.status, 503);
    assert.equal(enableInstalled.json().code, 'APP_AGENT_UNAVAILABLE');
  }, { appAgent, homeHost: 'home.test', homepageAgent });
});

test('Homepage failure returns a controlled bad gateway response', async () => {
  const unavailable = http.createServer();
  const unavailableUrl = await listen(unavailable);
  await new Promise((resolve) => unavailable.close(resolve));

  await withServer(async (baseUrl) => {
    const cookie = await createOwner(baseUrl);
    const response = await hostRequest(baseUrl, '/', { headers: { Cookie: cookie, Host: 'home.test' } });

    assert.equal(response.status, 502);
    assert.deepEqual(response.json(), { error: 'Homepage is unavailable.' });
  }, { homeHost: 'home.test', homepageUpstream: unavailableUrl });
});

function websocketExchange(baseUrl, cookie = '', requestPath = '/socket') {
  return new Promise((resolve, reject) => {
    const url = new URL(baseUrl);
    const socket = net.connect(Number(url.port), url.hostname);
    let received = '';
    let sentPayload = false;

    socket.setTimeout(3000);
    socket.on('connect', () => {
      socket.write([
        `GET ${requestPath} HTTP/1.1`,
        'Host: home.test',
        'Connection: Upgrade',
        'Upgrade: websocket',
        ...(cookie ? [`Cookie: ${cookie}`] : []),
        '',
        '',
      ].join('\r\n'));
    });
    socket.on('data', (chunk) => {
      received += chunk.toString();
      if (!sentPayload && received.includes('101 Switching Protocols')) {
        sentPayload = true;
        socket.write('dashboard-socket-payload');
      }
      if (
        received.includes('dashboard-socket-payload')
        || received.includes('401 Unauthorized')
        || received.includes('404 Not Found')
      ) {
        socket.end();
      }
    });
    socket.on('end', () => resolve(received));
    socket.on('error', reject);
    socket.on('timeout', () => socket.destroy(new Error('Timed out waiting for WebSocket proxy.')));
  });
}

test('WebSocket upgrades require a valid Home session and tunnel when authenticated', async () => {
  const upstream = http.createServer();
  upstream.on('upgrade', (request, socket) => {
    assert.equal(request.headers.cookie, undefined);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSet-Cookie: homepage=value\r\n\r\n');
    socket.pipe(socket);
  });
  const upstreamUrl = await listen(upstream);

  try {
    await withServer(async (baseUrl) => {
      const denied = await websocketExchange(baseUrl);
      const cookie = await createOwner(baseUrl);
      const suiteManagerDenied = await websocketExchange(baseUrl, cookie, '/suite-manager/socket');
      const allowed = await websocketExchange(baseUrl, cookie);

      assert.match(denied, /401 Unauthorized/);
      assert.match(suiteManagerDenied, /404 Not Found/);
      assert.match(allowed, /101 Switching Protocols/);
      assert.match(allowed, /dashboard-socket-payload/);
      assert.doesNotMatch(allowed, /Set-Cookie/i);
    }, { homeHost: 'home.test', homepageUpstream: upstreamUrl });
  } finally {
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('owner creation API signs in and changes setup status', async () => {
  await withServer(async (baseUrl) => {
    const createResponse = await fetch(`${baseUrl}/suite-manager/api/setup/owner`, {
      body: JSON.stringify({
        email: 'owner@example.com',
        name: 'Suite Owner',
        password: 'correct horse battery',
      }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    });
    const created = await createResponse.json();
    const cookie = createResponse.headers.get('set-cookie');

    assert.equal(createResponse.status, 201);
    assert.equal(created.status, 'signed-in');
    assert.match(cookie, /mos_session_http=/);

    const statusResponse = await fetch(`${baseUrl}/suite-manager/api/setup/status`, {
      headers: { Cookie: cookie },
    });
    const status = await statusResponse.json();

    assert.equal(status.status, 'signed-in');
    assert.equal(status.owner.email, 'owner@example.com');
  });
});

test('login and logout transition session state', async () => {
  await withServer(async (baseUrl) => {
    await fetch(`${baseUrl}/suite-manager/api/setup/owner`, {
      body: JSON.stringify({
        email: 'owner@example.com',
        name: 'Suite Owner',
        password: 'correct horse battery',
      }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    });

    const loginResponse = await fetch(`${baseUrl}/suite-manager/api/auth/login`, {
      body: JSON.stringify({
        email: 'owner@example.com',
        password: 'correct horse battery',
      }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    });
    const login = await loginResponse.json();
    const cookie = loginResponse.headers.get('set-cookie');

    assert.equal(loginResponse.status, 200);
    assert.equal(login.status, 'signed-in');
    assert.match(cookie, /mos_session_http=/);

    const signedInResponse = await fetch(`${baseUrl}/suite-manager/api/setup/status`, {
      headers: { Cookie: cookie },
    });
    const signedIn = await signedInResponse.json();

    assert.equal(signedIn.status, 'signed-in');

    const logoutResponse = await fetch(`${baseUrl}/suite-manager/api/auth/logout`, {
      headers: { Cookie: cookie },
      method: 'POST',
    });
    const logout = await logoutResponse.json();

    assert.equal(logoutResponse.status, 200);
    assert.equal(logout.status, 'signed-out');
    assert.match(logoutResponse.headers.get('set-cookie'), /Max-Age=0/);
  });
});

test('an owner accepts the terms and rotates the password without losing this browser', async () => {
  await withServer(async (baseUrl) => {
    const created = await fetch(`${baseUrl}/suite-manager/api/setup/owner`, {
      body: JSON.stringify({ email: 'owner@example.com', name: 'Suite Owner', password: 'correct horse battery' }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    });
    const cookie = created.headers.get('set-cookie').split(';')[0];

    const accepted = await fetch(`${baseUrl}/suite-manager/api/setup/terms/accept`, {
      body: JSON.stringify({ version: TERMS_VERSION }),
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      method: 'POST',
    });
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json()).terms.accepted, true);

    const stale = await fetch(`${baseUrl}/suite-manager/api/setup/terms/accept`, {
      body: JSON.stringify({ version: 'not-the-shown-version' }),
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      method: 'POST',
    });
    assert.equal(stale.status, 400);
    assert.equal((await stale.json()).code, 'TERMS_VERSION_MISMATCH');

    const changed = await fetch(`${baseUrl}/suite-manager/api/settings/owner/password`, {
      body: JSON.stringify({ currentPassword: 'correct horse battery', newPassword: 'a much better passphrase' }),
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      method: 'POST',
    });
    assert.equal(changed.status, 200);
    const rotatedCookie = changed.headers.get('set-cookie').split(';')[0];
    assert.notEqual(rotatedCookie, cookie);

    // The cookie the change was made with is dead; the one it handed back works,
    // and the acceptance recorded earlier survived the rotation.
    const withOldCookie = await fetch(`${baseUrl}/suite-manager/api/setup/status`, { headers: { Cookie: cookie } });
    assert.equal((await withOldCookie.json()).status, 'signed-out');
    const withNewCookie = await fetch(`${baseUrl}/suite-manager/api/setup/status`, { headers: { Cookie: rotatedCookie } });
    const status = await withNewCookie.json();
    assert.equal(status.status, 'signed-in');
    assert.equal(status.terms.accepted, true);

    const wrongCurrent = await fetch(`${baseUrl}/suite-manager/api/settings/owner/password`, {
      body: JSON.stringify({ currentPassword: 'correct horse battery', newPassword: 'yet another passphrase' }),
      headers: { 'Content-Type': 'application/json', Cookie: rotatedCookie },
      method: 'POST',
    });
    assert.equal(wrongCurrent.status, 400);
    assert.equal((await wrongCurrent.json()).code, 'INVALID_CURRENT_PASSWORD');
  });
});

test('repeated login failures return a retry contract without logging secrets', async () => {
  const securityEvents = [];
  const recordedEvents = [];
  const loginThrottle = new LoginThrottle({ policy: {
    account: { freeFailures: 10 },
    ip: { baseDelayMs: 5_000, freeFailures: 1, maxDelayMs: 5_000 },
  } });
  await withServer(async (baseUrl) => {
    await fetch(`${baseUrl}/suite-manager/api/setup/owner`, {
      body: JSON.stringify({ email: 'owner@example.com', name: 'Suite Owner', password: 'correct horse battery' }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    });
    const badLogin = () => fetch(`${baseUrl}/suite-manager/api/auth/login`, {
      body: JSON.stringify({ email: 'owner@example.com', password: 'definitely-wrong' }),
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.25' },
      method: 'POST',
    });

    assert.equal((await badLogin()).status, 401);
    assert.equal((await badLogin()).status, 401);
    const throttled = await badLogin();
    const body = await throttled.json();

    assert.equal(throttled.status, 429);
    assert.equal(throttled.headers.get('retry-after'), '5');
    assert.equal(body.code, 'LOGIN_THROTTLED');
    assert.deepEqual(securityEvents, [{
      clientFingerprint: securityEvents[0].clientFingerprint,
      event: 'login-throttled',
      retryAfterSeconds: 5,
    }]);
    assert.match(securityEvents[0].clientFingerprint, /^[a-f0-9]{12}$/u);
    assert.doesNotMatch(JSON.stringify(securityEvents), /owner@example|definitely-wrong/u);
    assert.equal(recordedEvents.length, 1);
    assert.equal(recordedEvents[0].subject, securityEvents[0].clientFingerprint);
    assert.equal(recordedEvents[0].eventType, 'login-throttled');
    assert.equal(recordedEvents[0].retryAfterSeconds, 5);
    assert.equal(Number.isNaN(Date.parse(recordedEvents[0].at)), false);
  }, {
    loginThrottle,
    securityEventRecorder: (event) => recordedEvents.push(event),
    securityLogger: (event) => securityEvents.push(event),
  });
});

// Every other throttle test injects its own limiter, so this is the one place
// the server's own wiring — the store handed to the throttle it builds — is
// exercised. Without it the backoff is still correct, just no longer durable,
// and every unit test stays green while a restart hands an attacker a fresh budget.
test('the sign-in backoff the server builds itself survives a restart of the server', async () => {
  const stateDir = await tempStateDir();
  const badLogin = (baseUrl) => fetch(`${baseUrl}/suite-manager/api/auth/login`, {
    body: JSON.stringify({ email: 'owner@example.com', password: 'definitely-wrong' }),
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.77' },
    method: 'POST',
  });

  await withServer(async (baseUrl) => {
    await fetch(`${baseUrl}/suite-manager/api/setup/owner`, {
      body: JSON.stringify({ email: 'owner@example.com', name: 'Suite Owner', password: 'correct horse battery' }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    });
    // Default policy: five free failures per address, then a one-second block.
    for (let index = 0; index < 6; index += 1) assert.equal((await badLogin(baseUrl)).status, 401);
    const throttled = await badLogin(baseUrl);
    assert.equal(throttled.status, 429);
    assert.equal(throttled.headers.get('retry-after'), '1');
  }, { stateDir });

  const store = new SuiteManagerStore(stateDir);
  try {
    assert.equal(store.getLoginThrottleEntries().filter((entry) => entry.scope === 'ip').length, 1);
  } finally {
    store.close();
  }

  // Past the one-second block, so the next failure is judged on the count the
  // new process read back: a seventh failure earns a two-second block, a first
  // failure would earn none.
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  await withServer(async (baseUrl) => {
    assert.equal((await badLogin(baseUrl)).status, 401);
    const throttled = await badLogin(baseUrl);
    assert.equal(throttled.status, 429);
    assert.equal(throttled.headers.get('retry-after'), '2');
  }, { stateDir });
});

// The account-wide backoff is skipped for a browser that has signed in before,
// proved by a cookie set on that sign-in. A new browser during an attack waits
// like today; a password change forgets every known browser except the one
// that changed it.
test('a browser that has signed in before gets past an account-wide backoff, and a new one does not', async () => {
  const loginThrottle = new LoginThrottle({ policy: {
    account: { baseDelayMs: 30_000, freeFailures: 1, maxDelayMs: 30_000 },
    ip: { freeFailures: 100 },
  } });
  const login = (baseUrl, { cookie = '', ip, password = 'correct horse battery' }) => fetch(`${baseUrl}/suite-manager/api/auth/login`, {
    body: JSON.stringify({ email: 'owner@example.com', password }),
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...(cookie ? { Cookie: cookie } : {}) },
    method: 'POST',
  });
  const cookieNamed = (response, name) => {
    const header = response.headers.getSetCookie().find((entry) => entry.startsWith(`${name}=`));
    return header ? header.split(';')[0] : null;
  };

  await withServer(async (baseUrl) => {
    await fetch(`${baseUrl}/suite-manager/api/setup/owner`, {
      body: JSON.stringify({ email: 'owner@example.com', name: 'Suite Owner', password: 'correct horse battery' }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    });

    // The owner's laptop signs in and is remembered.
    const laptop = await login(baseUrl, { ip: '198.51.100.7' });
    assert.equal(laptop.status, 200);
    const known = cookieNamed(laptop, 'mos_known_browser_http');
    assert.ok(known, 'a successful sign-in must remember the browser');
    assert.match(laptop.headers.getSetCookie().find((entry) => entry.startsWith('mos_known_browser_http=')), /HttpOnly; SameSite=Lax; Path=\/; Max-Age=31536000/u);

    // Two addresses guess the owner's email and raise the account bucket.
    assert.equal((await login(baseUrl, { ip: '203.0.113.1', password: 'wrong' })).status, 401);
    assert.equal((await login(baseUrl, { ip: '203.0.113.2', password: 'wrong' })).status, 401);
    assert.equal((await login(baseUrl, { ip: '203.0.113.3', password: 'wrong' })).status, 429);

    // A brand-new browser with the right password waits like everyone else.
    assert.equal((await login(baseUrl, { ip: '198.51.100.8' })).status, 429);
    // The laptop does not, and is not remembered twice.
    const again = await login(baseUrl, { cookie: known, ip: '198.51.100.9' });
    assert.equal(again.status, 200);
    assert.equal(cookieNamed(again, 'mos_known_browser_http'), null);
    // Skipping the account bucket is not skipping the password.
    assert.equal((await login(baseUrl, { cookie: known, ip: '198.51.100.9', password: 'wrong' })).status, 401);
    // A cookie that was never issued is a stranger.
    assert.equal((await login(baseUrl, { cookie: 'mos_known_browser_http=made-up', ip: '198.51.100.9' })).status, 429);

    // Changing the password forgets the laptop and remembers only the browser that changed it.
    const session = cookieNamed(again, 'mos_session_http');
    const changed = await fetch(`${baseUrl}/suite-manager/api/settings/owner/password`, {
      body: JSON.stringify({ currentPassword: 'correct horse battery', newPassword: 'a different passphrase' }),
      headers: { 'Content-Type': 'application/json', Cookie: session },
      method: 'POST',
    });
    assert.equal(changed.status, 200);
    const reissued = cookieNamed(changed, 'mos_known_browser_http');
    assert.ok(reissued && reissued !== known);
    assert.equal((await login(baseUrl, { cookie: known, ip: '198.51.100.9', password: 'a different passphrase' })).status, 429);
    assert.equal((await login(baseUrl, { cookie: reissued, ip: '198.51.100.9', password: 'a different passphrase' })).status, 200);
  }, { loginThrottle });
});

// The HTTPS agent as Suite Manager sees it. `apply` answers only once the name is
// served with a certificate, so the fake stands for that too.
function fakeHttpsAgent(overrides = {}) {
  const calls = { apply: [], commit: [], discard: [], rollback: [] };
  return {
    calls,
    agent: {
      apply: async (input) => { calls.apply.push(input); return { rollbackId: 'rollback-one' }; },
      commit: async (id) => { calls.commit.push(id); return { status: 'committed' }; },
      discardParkedCredential: async () => { calls.discard.push(true); return { status: 'discarded' }; },
      easyDoorStatus: async () => ({ easyDoorBase: null, log: [] }),
      ensure: async () => ({ changed: false, easyDoorBase: null }),
      rollback: async (id) => { calls.rollback.push(id); return { status: 'rolled-back' }; },
      status: async () => ({ capabilities: ['cloudflare-dns01.apply'] }),
      ...overrides,
    },
  };
}

// A change answers 202 and runs on; the screen polls the status until the
// change has an outcome, and so do these tests.
async function awaitAddressChange(baseUrl, cookie, host = 'home.test') {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const status = await hostRequest(baseUrl, '/suite-manager/api/settings/address', { headers: { Cookie: cookie, Host: host } });
    if (status.status === 200 && status.json().lastChange.status !== 'applying') return status.json();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('the address change did not finish');
}

test('the suite address API requires authentication, changes to a domain in the background, and never returns the token', async () => {
  const { agent: httpsAgent, calls } = fakeHttpsAgent();
  const homepageAgent = {
    async read(file) { return { content: '[]', file, revision: 'sha256:current' }; },
    async reconcileUrls(input) { return { changed: false, entries: input.entries, file: 'services.template.yaml', revision: 'sha256:next' }; },
  };

  await withServer(async (baseUrl) => {
    const denied = await hostRequest(baseUrl, '/suite-manager/api/settings/address', { headers: { Host: 'home.test' } });
    assert.equal(denied.status, 401);

    const cookie = await createOwner(baseUrl);
    const before = await hostRequest(baseUrl, '/suite-manager/api/settings/address', { headers: { Cookie: cookie, Host: 'home.test' } });
    // Onboarding recorded the door the owner came through.
    assert.deepEqual({ host: before.json().address.host, kind: before.json().address.kind, scheme: before.json().address.scheme }, { host: 'home.test', kind: 'lan-name', scheme: 'http' });
    assert.equal(before.json().address.url, 'http://home.test/');
    assert.equal(before.json().lastChange.status, 'never');

    const token = 'cloudflare_token_1234567890';
    const started = await hostRequest(baseUrl, '/suite-manager/api/settings/address/change', {
      body: JSON.stringify({ acmeEmail: 'owner@example.com', baseDomain: 'mos.example.com', cloudflareApiToken: token, kind: 'domain' }),
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(started.status, 202);
    assert.equal(started.json().status, 'applying');
    assert.deepEqual(started.json().target, { host: 'home.mos.example.com', kind: 'domain', scheme: 'https' });
    assert.doesNotMatch(started.body, new RegExp(token, 'u'));

    // The new name is admitted while the change runs, so a screen that follows
    // the redirect early is answered rather than refused.
    const status = await awaitAddressChange(baseUrl, cookie, 'home.mos.example.com');
    assert.equal(status.lastChange.status, 'applied');
    assert.equal(status.lastChange.stage, 'apps');
    assert.deepEqual(status.lastChange.result, { homepage: { changed: false, entries: [], file: 'services.template.yaml', operationId: status.lastChange.result.homepage.operationId, revision: 'sha256:next' }, homepageEntryFailures: [], integrations: [], runtime: [], status: 'applied' });
    assert.equal(status.address.kind, 'domain');
    assert.equal(status.address.baseDomain, 'mos.example.com');
    assert.equal(status.address.url, 'https://home.mos.example.com/');
    assert.equal(status.installContext, 'ssh-bootstrap');
    assert.equal(status.track, 'home-server');
    assert.ok(Object.hasOwn(status, 'serverAddress'));
    assert.ok(['boolean', 'object'].includes(typeof status.address.resolvesHere));
    assert.doesNotMatch(JSON.stringify(status), new RegExp(token, 'u'));
    assert.equal(calls.apply[0].cloudflareApiToken, token);
    assert.equal(Object.hasOwn(calls.apply[0], 'bootstrapHost'), false, 'the agent reads the install-time name from its own unit');
    assert.deepEqual(calls.commit, ['rollback-one']);

    // A door is not an address: the install-time name still answers for Suite
    // Manager after the move, and so does the domain.
    const oldDoor = await hostRequest(baseUrl, '/suite-manager/api/settings/address', { headers: { Cookie: cookie, Host: 'home.test' } });
    assert.equal(oldDoor.status, 200);
  }, { homeHost: 'home.test', homepageAgent, httpsAgent });
});

// Homepage serves one dashboard file to every visitor, so the tile cannot hold
// an address. The redirect resolves the app against the suite's one recorded
// address, whichever door the visitor came through — and nothing in the URL or
// query can steer it, so it is not an open redirector.
test('a dashboard tile redirect resolves the app against the recorded address from every door', async () => {
  const appAgent = {
    async apply(input) { return { publicUrl: input.publicUrl, status: 'applied', steps: [] }; },
  };
  const homepageAgent = {
    async addLink(input) { return { changed: true, file: 'services.template.yaml', id: input.requestId, revision: 'sha256:added' }; },
    async read(file) { return { content: '[]', file, revision: 'sha256:current' }; },
    async reconcileUrls() { return { changed: true, file: 'services.template.yaml', revision: 'sha256:reconciled' }; },
  };
  const { agent: httpsAgent } = fakeHttpsAgent();

  await withServer(async (baseUrl) => {
    const cookie = await createOwner(baseUrl);
    for (const action of ['install', 'apply-runtime']) {
      await hostRequest(baseUrl, `/suite-manager/api/apps/packages/stirling-pdf/${action}`, {
        ...(action === 'install' ? { body: STIRLING_BODY } : {}),
        headers: { Cookie: cookie, Host: 'home.test' },
        method: 'POST',
      });
    }
    const added = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/stirling-pdf/add-to-homepage', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    const instanceId = added.json().homepage.requestId;

    // Signed out on purpose: the app behind the tile does its own auth, and a
    // tile that only works for a signed-in owner is a broken tile.
    const firstDoor = await hostRequest(baseUrl, `/suite-manager/open/${instanceId}`, { headers: { Host: 'home.test' } });
    assert.equal(firstDoor.status, 302);
    assert.equal(firstDoor.headers.location, 'http://stirling-pdf.test/');

    await hostRequest(baseUrl, '/suite-manager/api/settings/address/change', {
      body: JSON.stringify({ acmeEmail: 'owner@example.com', baseDomain: 'mos.example.com', cloudflareApiToken: 'cloudflare_token_1234567890', kind: 'domain' }),
      headers: { Cookie: cookie, 'Content-Type': 'application/json', Host: 'home.test' },
      method: 'POST',
    });
    await awaitAddressChange(baseUrl, cookie);

    // Same tile, either door, one answer: the apps are single-addressed on the
    // recorded address. The replacement-machine drill found the bootstrap door
    // pointing at a host nothing served.
    for (const host of ['home.mos.example.com', 'home.test']) {
      const door = await hostRequest(baseUrl, `/suite-manager/open/${instanceId}`, { headers: { Host: host } });
      assert.equal(door.status, 302);
      assert.equal(door.headers.location, 'https://stirling-pdf.mos.example.com/');
    }

    const unknown = await hostRequest(baseUrl, '/suite-manager/open/00000000-0000-4000-8000-000000000000', { headers: { Host: 'home.test' } });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json().code, 'APP_NOT_INSTALLED');

    // Nothing that is not an instance id reaches the redirect at all.
    const steered = await hostRequest(baseUrl, '/suite-manager/open/evil.example.com', { headers: { Host: 'home.test' } });
    assert.equal(steered.headers.location, undefined);

    // The host gate still owns the door: an unknown host gets no app address.
    const unknownHost = await hostRequest(baseUrl, `/suite-manager/open/${instanceId}`, { headers: { Host: 'attacker.example.com' } });
    assert.equal(unknownHost.status, 421);
  }, { appAgent, homeHost: 'home.test', homepageAgent, httpsAgent });
});

test('an address change reports the apps it could not rebuild without hiding that the address moved', async () => {
  const calls = [];
  const appAgent = {
    async apply(input) {
      calls.push(['app', input.packageId, input.publicUrl]);
      if (input.publicUrl.startsWith('https://')) {
        throw Object.assign(new Error('route apply failed'), { code: 'APP_AGENT_ROUTE_FAILED' });
      }
      return { publicUrl: input.publicUrl, status: 'applied', steps: [] };
    },
  };
  const homepageAgent = {
    async addLink(input) {
      calls.push(['homepage-add', input.entry.url]);
      return { changed: true, file: 'services.template.yaml', id: input.requestId, revision: 'sha256:added' };
    },
    async read(file) {
      calls.push(['homepage-read', file]);
      return { content: '[]', file, revision: 'sha256:current' };
    },
    async reconcileUrls(input) {
      calls.push(['homepage-reconcile', input.entries]);
      return { changed: true, file: 'services.template.yaml', revision: 'sha256:reconciled' };
    },
  };
  const { agent: httpsAgent } = fakeHttpsAgent();

  await withServer(async (baseUrl) => {
    const cookie = await createOwner(baseUrl);
    for (const action of ['install', 'apply-runtime', 'add-to-homepage']) {
      await hostRequest(baseUrl, `/suite-manager/api/apps/packages/stirling-pdf/${action}`, {
        ...(action === 'install' ? { body: STIRLING_BODY } : {}),
        headers: { Cookie: cookie, Host: 'home.test' },
        method: 'POST',
      });
    }

    await hostRequest(baseUrl, '/suite-manager/api/settings/address/change', {
      body: JSON.stringify({ acmeEmail: 'owner@example.com', baseDomain: 'mos.example.com', cloudflareApiToken: 'cloudflare_token_1234567890', kind: 'domain' }),
      headers: { Cookie: cookie, 'Content-Type': 'application/json', Host: 'home.test' },
      method: 'POST',
    });
    const status = await awaitAddressChange(baseUrl, cookie);

    // The address is the new one — the web server serves it and the file
    // records it — and the apps that did not follow are named.
    assert.equal(status.address.url, 'https://home.mos.example.com/');
    assert.equal(status.lastChange.status, 'applied');
    assert.equal(status.lastChange.result.status, 'partial');
    assert.deepEqual(status.lastChange.result.runtime, [{
      appHost: 'stirling-pdf.mos.example.com',
      errorCode: 'APP_AGENT_ROUTE_FAILED',
      packageId: 'stirling-pdf',
      publicUrl: 'https://stirling-pdf.mos.example.com/',
      status: 'failed',
    }]);
    // The tile carries no address to re-stamp: its href is derived from its own
    // id, so a domain change leaves it correct without touching it.
    const reconciled = calls.find((call) => call[0] === 'homepage-reconcile')[1];
    assert.equal(reconciled.length, 1);
    assert.deepEqual(Object.keys(reconciled[0]), ['id']);
    assert.ok(calls.findIndex((call) => call[0] === 'homepage-reconcile') < calls.findIndex((call) => call[0] === 'app' && call[2].startsWith('https://')));
  }, { appAgent, homeHost: 'home.test', homepageAgent, httpsAgent });
});

test('app package URLs follow the recorded domain whichever door the request came through', async () => {
  const appCalls = [];
  const homepageCalls = [];
  const appAgent = {
    async apply(input) {
      appCalls.push(input);
      return { publicUrl: input.publicUrl, status: 'applied', steps: ['built', 'started', 'healthy'] };
    },
  };
  const homepageAgent = {
    async addLink(input) {
      homepageCalls.push(input);
      return { changed: true, file: 'services.template.yaml', id: input.requestId, revision: 'sha256:added' };
    },
    async read(file) {
      return { content: '[]', file, revision: 'sha256:current' };
    },
    async reconcileUrls() {
      return { changed: false, file: 'services.template.yaml', revision: 'sha256:current' };
    },
  };
  const { agent: httpsAgent } = fakeHttpsAgent();

  await withServer(async (baseUrl) => {
    const cookie = await createOwner(baseUrl);
    await hostRequest(baseUrl, '/suite-manager/api/settings/address/change', {
      body: JSON.stringify({ acmeEmail: 'owner@example.com', baseDomain: 'mos.example.com', cloudflareApiToken: 'cloudflare_token_1234567890', kind: 'domain' }),
      headers: { Cookie: cookie, 'Content-Type': 'application/json', Host: 'home.test' },
      method: 'POST',
    });
    await awaitAddressChange(baseUrl, cookie);

    // Through the install-time door, over plain HTTP: the apps still land on
    // the recorded domain, because the request is not where the address lives.
    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/install', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    const runtime = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/apply-runtime', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    const homepage = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/add-to-homepage', {
      headers: { Cookie: cookie, Host: 'home.mos.example.com' },
      method: 'POST',
    });

    assert.equal(runtime.status, 200);
    assert.equal(homepage.status, 200);
    assert.equal(appCalls[0].publicUrl, 'https://vaultwarden.mos.example.com/');
    assert.equal(homepageCalls[0].entry.url, 'https://vaultwarden.mos.example.com/');
  }, { appAgent, homeHost: 'home.test', homepageAgent, httpsAgent });
});

// A failed change leaves the suite exactly where it was: the address file is
// untouched, the web server was rolled back by the agent, and the reason is
// recorded for the screen without the token.
test('a change the HTTPS agent refuses leaves the recorded address alone and says why', async () => {
  const { agent: httpsAgent, calls } = fakeHttpsAgent({
    apply: async () => {
      const error = new Error('No trusted certificate for home.mos.example.com was issued in time.');
      throw Object.assign(error, { code: 'HTTPS_CERTIFICATE_NOT_ISSUED', details: ['The web server did not present a trusted certificate for home.mos.example.com within 180 seconds.'], statusCode: 502 });
    },
  });

  await withServer(async (baseUrl) => {
    const cookie = await createOwner(baseUrl);
    const token = 'cloudflare_token_1234567890';
    const started = await hostRequest(baseUrl, '/suite-manager/api/settings/address/change', {
      body: JSON.stringify({ acmeEmail: 'owner@example.com', baseDomain: 'mos.example.com', cloudflareApiToken: token, kind: 'domain' }),
      headers: { Cookie: cookie, 'Content-Type': 'application/json', Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(started.status, 202);
    const status = await awaitAddressChange(baseUrl, cookie);
    assert.equal(status.lastChange.status, 'failed');
    assert.equal(status.lastChange.stage, 'caddy');
    assert.equal(status.lastChange.errorCode, 'HTTPS_CERTIFICATE_NOT_ISSUED');
    assert.match(status.lastChange.diagnostics, /No trusted certificate for home\.mos\.example\.com/u);
    assert.doesNotMatch(JSON.stringify(status), new RegExp(token, 'u'));
    assert.equal(status.address.url, 'http://home.test/');
    assert.deepEqual(calls.commit, []);
    // The name that was never served is no longer admitted.
    const refused = await hostRequest(baseUrl, '/suite-manager/api/settings/address', { headers: { Cookie: cookie, Host: 'home.mos.example.com' } });
    assert.equal(refused.status, 421);
  }, { homeHost: 'home.test', httpsAgent });
});

test('a public server is on the public-server track and refuses a Cloudflare domain request', async () => {
  const { agent: httpsAgent } = fakeHttpsAgent({ apply: async () => { throw new Error('must not run'); } });

  await withServer(async (baseUrl) => {
    const cookie = await createOwner(baseUrl);
    const status = await hostRequest(baseUrl, '/suite-manager/api/settings/address', {
      headers: { Cookie: cookie, Host: 'home.test' },
    });
    assert.equal(status.status, 200);
    assert.equal(status.json().installContext, 'public-vps');
    assert.equal(status.json().track, 'public-server');

    const response = await hostRequest(baseUrl, '/suite-manager/api/settings/address/change', {
      body: JSON.stringify({ acmeEmail: 'owner@example.com', baseDomain: 'mos.example.com', cloudflareApiToken: 'abcdefghijklmnopqrstuvwxyz', kind: 'domain' }),
      headers: { Cookie: cookie, 'Content-Type': 'application/json', Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(response.status, 400);
    assert.equal(response.json().code, 'INVALID_HTTPS_REQUEST');
  }, { frontDoor: 'public-vps', homeHost: 'home.test', httpsAgent });
});

test('address change input is validated before anything runs, without echoing the secret', async () => {
  const { agent: httpsAgent } = fakeHttpsAgent({ apply: async () => { throw new Error('must not run'); } });
  await withServer(async (baseUrl) => {
    const cookie = await createOwner(baseUrl);
    const secret = 'secret-with-spaces-that-must-not-echo';
    const response = await hostRequest(baseUrl, '/suite-manager/api/settings/address/change', {
      body: JSON.stringify({ acmeEmail: 'bad', baseDomain: 'localhost', cloudflareApiToken: secret, kind: 'domain' }),
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(response.status, 400);
    assert.doesNotMatch(response.body, new RegExp(secret, 'u'));
    const unknownKind = await hostRequest(baseUrl, '/suite-manager/api/settings/address/change', {
      body: JSON.stringify({ kind: 'raw-ip' }),
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(unknownKind.status, 400);
    const bootstrap = await hostRequest(baseUrl, '/suite-manager/', { headers: { Host: 'home.test' } });
    assert.equal(bootstrap.status, 200);
  }, { homeHost: 'home.test', httpsAgent });
});

// The door the owner completes setup on is recorded as the address, and a
// domain a restore offered is served with the credential the restore parked —
// no token to find — or dismissed, which discards that credential.
test('onboarding records the Easy Door, and an offered domain is adopted with its parked credential or dismissed', async (t) => {
  // The Easy Door is derived from this machine's live LAN address, the same
  // way the host gate derives it; a machine with no private address has no
  // door and nothing to test.
  const liveEasyDoor = easyDoorHomeHost(detectServerAddress(), EASY_DOOR_ID);
  if (!liveEasyDoor) { t.skip('no private LAN address on this machine'); return; }
  const { agent: httpsAgent, calls } = fakeHttpsAgent();
  const homepageAgent = {
    async read(file) { return { content: '[]', file, revision: 'sha256:current' }; },
    async reconcileUrls(input) { return { changed: false, entries: input.entries, file: 'services.template.yaml', revision: 'sha256:next' }; },
  };
  const suiteAddress = new SuiteAddressFile({ dir: path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'mos-address-')), 'suite-address') });

  await withServer(async (baseUrl) => {
    const easyDoor = liveEasyDoor;
    const cookie = await createOwner(baseUrl, easyDoor);
    assert.deepEqual({ host: suiteAddress.read().host, kind: suiteAddress.read().kind, by: suiteAddress.read().by }, { by: 'onboarding', host: easyDoor, kind: 'easy-door' });

    // What a restore leaves behind, exactly as the backup agent writes it.
    suiteAddress.writeOffer({ acmeEmail: 'old@example.com', baseDomain: 'old.example.com', from: 'restore' });
    const offered = await hostRequest(baseUrl, '/suite-manager/api/settings/address', { headers: { Cookie: cookie, Host: easyDoor } });
    assert.deepEqual({ acmeEmail: offered.json().offered.acmeEmail, baseDomain: offered.json().offered.baseDomain }, { acmeEmail: 'old@example.com', baseDomain: 'old.example.com' });

    const dismissed = await hostRequest(baseUrl, '/suite-manager/api/settings/address/offer/dismiss', { headers: { Cookie: cookie, Host: easyDoor }, method: 'POST' });
    assert.deepEqual(dismissed.json(), { dismissed: true, offer: { baseDomain: 'old.example.com' } });
    assert.equal(calls.discard.length, 1);
    assert.equal(suiteAddress.readOffer(), null);

    suiteAddress.writeOffer({ acmeEmail: 'old@example.com', baseDomain: 'old.example.com', from: 'restore' });
    const started = await hostRequest(baseUrl, '/suite-manager/api/settings/address/change', {
      body: JSON.stringify({ kind: 'domain', useOffered: true }),
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Host: easyDoor },
      method: 'POST',
    });
    assert.equal(started.status, 202);
    const status = await awaitAddressChange(baseUrl, cookie, easyDoor);
    assert.equal(status.lastChange.status, 'applied');
    assert.equal(status.address.url, 'https://home.old.example.com/');
    assert.equal(status.offered, null);
    assert.deepEqual(calls.apply[0], { acmeEmail: 'old@example.com', baseDomain: 'old.example.com', useParkedCredential: true });
    // The Easy Door the owner is standing on still answers.
    assert.equal(status.address.kind, 'domain');
  }, { homeHost: 'home.test', homepageAgent, httpsAgent, suiteAddress });
});

// The whole of I3 in one pass: a runtime apply fails, the reason survives the
// response that carried it, and the app screen can read it back. The secret is
// what makes this worth asserting end to end — diagnostics land in SQLite, and
// SQLite lands in every backup bundle, so a secret that reaches this text is
// there permanently. Vaultwarden generates one at install, so the redaction is
// tested against a real value rather than a fixture.
test('a failed runtime apply is recorded, readable on the app, and carries no secret', async () => {
  let generatedToken = '';
  const appAgent = {
    async apply(input) {
      generatedToken = input.compose.services[0].environment.ADMIN_TOKEN;
      const error = new Error('The app image could not be built.');
      error.code = 'APP_BUILD_FAILED';
      error.statusCode = 502;
      // The shape the agent's command runner produces: the failing command's
      // own output, carrying the materialized secret it was invoked with.
      error.details = [`no space left on device while starting with ADMIN_TOKEN=${generatedToken}`];
      throw error;
    },
  };

  await withServer(async (baseUrl) => {
    const cookie = await createOwner(baseUrl, 'home.test', { secure: true });
    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/install', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });

    const applied = await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/apply-runtime', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    // The failure is recorded, and then rethrown unchanged: recording must not
    // alter what the caller was already promised.
    assert.equal(applied.status, 502);

    const packages = await hostRequest(baseUrl, '/suite-manager/api/apps/packages', {
      headers: { Cookie: cookie, Host: 'home.test' },
    });
    const vaultwarden = packages.json().packages.find((item) => item.id === 'vaultwarden');
    const failure = vaultwarden.instance.lastFailure;

    assert.ok(failure, 'the app must report the failure that just happened');
    assert.equal(failure.kind, 'apply');
    assert.equal(failure.errorCode, 'APP_BUILD_FAILED');
    assert.match(failure.diagnostics, /The app image could not be built\./u);
    assert.match(failure.diagnostics, /no space left on device/u);

    assert.ok(generatedToken.length > 20, 'the install must have generated a real secret');
    assert.ok(!failure.diagnostics.includes(generatedToken), 'the secret must not reach the stored diagnostics');
    assert.match(failure.diagnostics, /ADMIN_TOKEN=\[redacted\]/u);
    assert.doesNotMatch(packages.body, new RegExp(generatedToken, 'u'));
  }, { appAgent, homeHost: 'home.test' });
});

// A screen that kept showing the old reason would be reporting a problem the
// owner has already fixed.
test('a recorded failure stops being reported once the app applies successfully', async () => {
  let shouldFail = true;
  const appAgent = {
    async apply(input) {
      if (shouldFail) {
        const error = new Error('The app container could not be started.');
        error.code = 'APP_RUN_FAILED';
        error.statusCode = 502;
        throw error;
      }
      return { publicUrl: input.publicUrl, status: 'applied', steps: ['built', 'started', 'healthy'] };
    },
  };

  await withServer(async (baseUrl) => {
    const cookie = await createOwner(baseUrl, 'home.test', { secure: true });
    await hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/install', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });

    const readFailure = async () => {
      const packages = await hostRequest(baseUrl, '/suite-manager/api/apps/packages', {
        headers: { Cookie: cookie, Host: 'home.test' },
      });
      return packages.json().packages.find((item) => item.id === 'vaultwarden').instance.lastFailure;
    };

    const apply = () => hostRequest(baseUrl, '/suite-manager/api/apps/packages/vaultwarden/apply-runtime', {
      headers: { Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });

    await apply();
    assert.equal((await readFailure()).errorCode, 'APP_RUN_FAILED');

    shouldFail = false;
    assert.equal((await apply()).status, 200);
    assert.equal(await readFailure(), null);
  }, { appAgent, homeHost: 'home.test' });
});



// --- Startup protection -----------------------------------------------------
//
// The chip's PIN is the owner's password and nothing else, so the routes that
// hold that password in plaintext for a moment — the switch, a password change,
// a sign-in — are the only ones that ever reach the vault agent with it.

/**
 * The ordering is the whole point. A password Suite Manager accepts while the
 * disk still wants the previous one is a machine that signs its owner in and
 * then refuses them after a power cut, so the chip is taught first — and the
 * probe inside the fake proves it, by checking that the old password still
 * signs in at the moment the chip is being taught.
 *
 * And it still has to complete when the chip will not have it: an owner may be
 * changing this password precisely because it leaked.
 */
test('a password change teaches the chip before it commits, and completes even when the chip refuses', async () => {
  let baseUrlRef = '';
  const probes = [];
  const vaultAgent = {
    async enrollChip(input) {
      const old = await hostRequest(baseUrlRef, '/suite-manager/api/auth/login', {
        body: JSON.stringify({ email: 'owner@example.com', password: 'correct horse battery' }),
        headers: { 'Content-Type': 'application/json', Host: 'home.test' },
        method: 'POST',
      });
      probes.push({ oldPasswordStillWorks: old.status === 200, pin: input.pin });
      return { mode: 'password', ok: false, reason: 'tpm-refused', slot: 'needs-repair' };
    },
    async status() { return { state: 'unlocked', tpm: { mode: 'password', slot: 'enrolled' } }; },
  };

  await withServer(async (baseUrl) => {
    baseUrlRef = baseUrl;
    const cookie = await createOwner(baseUrl);
    const changed = await hostRequest(baseUrl, '/suite-manager/api/settings/owner/password', {
      body: JSON.stringify({ currentPassword: 'correct horse battery', newPassword: 'a much better passphrase' }),
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });

    assert.equal(changed.status, 200, 'a chip that will not follow never refuses the change');
    assert.deepEqual(changed.json().startupProtection, { mode: 'password', ok: false, reason: 'tpm-refused' });
    assert.deepEqual(probes, [{ oldPasswordStillWorks: true, pin: 'a much better passphrase' }]);

    const withNew = await hostRequest(baseUrl, '/suite-manager/api/auth/login', {
      body: JSON.stringify({ email: 'owner@example.com', password: 'a much better passphrase' }),
      headers: { 'Content-Type': 'application/json', Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(withNew.status, 200);
  }, { homeHost: 'home.test', vaultAgent });
});

// On a machine that opens itself there is no password for the chip to know, so
// a password change is a Suite Manager matter and nothing is said about disks.
test('a password change says nothing about the chip on a machine that opens itself', async () => {
  const vaultAgent = {
    async enrollChip() { return { mode: 'automatic', ok: true, slot: 'enrolled', unchanged: true }; },
    async status() { return { state: 'unlocked', tpm: { mode: 'automatic', slot: 'enrolled' }, unlocksItself: true }; },
  };

  await withServer(async (baseUrl) => {
    const cookie = await createOwner(baseUrl);
    const changed = await hostRequest(baseUrl, '/suite-manager/api/settings/owner/password', {
      body: JSON.stringify({ currentPassword: 'correct horse battery', newPassword: 'a much better passphrase' }),
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Host: 'home.test' },
      method: 'POST',
    });
    assert.equal(changed.status, 200);
    assert.equal(changed.json().startupProtection, null);
  }, { homeHost: 'home.test', vaultAgent });
});

// The console banner keeps printing the HTTP address; the redirect is what puts
// the owner on HTTPS, so onboarding records the door they really came through.
test('once the Easy Door certificate is held, its pages redirect to HTTPS and its API answers where it is', async () => {
  const host = 'home.30-104-kqmzrt.local.myownsuite.org';
  const { agent } = fakeHttpsAgent();
  await withServer(async (baseUrl, services) => {
    services.addressService.watchEasyDoor();
    let page;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      page = await hostRequest(baseUrl, '/suite-manager/setup?step=1', { headers: { Host: host } });
      if (page.status === 308) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(page.status, 308);
    assert.equal(page.headers.location, `https://${host}/suite-manager/setup?step=1`);

    const api = await hostRequest(baseUrl, '/suite-manager/api/setup/status', { headers: { Host: host } });
    assert.equal(api.status, 200);
    const overHttps = await hostRequest(baseUrl, '/suite-manager/setup', { headers: { Host: host, 'X-Forwarded-Proto': 'https' } });
    assert.notEqual(overHttps.status, 308);
  }, { detectAddress: () => '192.168.30.104', httpsAgent: agent, probeEasyDoorCertificate: async () => ({ valid_to: 'Dec 31 12:00:00 2026 GMT' }) });
});

test('an Easy Door without a certificate yet is served over HTTP as before', async () => {
  const host = 'home.30-104-kqmzrt.local.myownsuite.org';
  const { agent } = fakeHttpsAgent();
  await withServer(async (baseUrl, services) => {
    services.addressService.watchEasyDoor();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const page = await hostRequest(baseUrl, '/suite-manager/setup', { headers: { Host: host } });
    assert.notEqual(page.status, 308);
  }, { detectAddress: () => '192.168.30.104', httpsAgent: agent, probeEasyDoorCertificate: async () => { throw new Error('unable to verify the first certificate'); } });
});
