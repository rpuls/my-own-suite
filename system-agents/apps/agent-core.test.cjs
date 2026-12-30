const assert = require('node:assert/strict');
const test = require('node:test');

const { unavailableHandler } = require('../../infrastructure/control-plane-runtime.cjs');
const { APP_AGENT_CONTRACT_VERSION } = require('../../shared/app-agent-contract.cjs');
const { AppAgentCore: MachineAppAgentCore, AppRuntimeError, aliasedEasyDoorBase, renderAppRoutes } = require('./agent-core.cjs');

// Without an Easy Door unless a test gives it one: the default reads this
// machine's own address and id, which a test must not depend on or create.
class AppAgentCore extends MachineAppAgentCore {
  constructor(adapter, options = {}) {
    super(adapter, { easyDoorBase: () => null, ...options });
  }
}

const request = {
  appHost: 'example-tool.mos.home',
  caddy: { routes: [{ host: 'example-tool', reverseProxy: '127.0.0.1:18123', service: 'web' }] },
  compose: {
    services: [{
      build: { context: 'apps/example-tool', dockerfile: 'Dockerfile' },
      environment: { APP_HOST: '${app.host}', APP_SCHEME: '${app.scheme}', SERVER_HOST: '${app.publicUrl}' },
      id: 'web',
      internalPort: 3000,
      loopbackPort: 18123,
      volumes: ['configs:/configs'],
    }],
    volumes: ['configs'],
  },
  health: { host: 'web:3000', target: 'http://127.0.0.1:18123/health', type: 'http' },
  instanceId: '12345678-1234-4123-8123-123456789abc',
  packageDigest: `sha256:${'a'.repeat(64)}`,
  packageId: 'example-tool',
  packageVersion: '0.1.0',
  publicUrl: 'http://example-tool.mos.home/',
  sourceRevision: '0123456789abcdef0123456789abcdef01234567',
};

// One number, read from the same module Suite Manager gates on, is the whole
// handshake: both ends ship in one managed update, so there is nothing to
// negotiate and no list of capabilities for either side to probe.
test('app agent reports the contract version it shares with Suite Manager', async () => {
  const core = new AppAgentCore({ applyAppServices: async () => ({ steps: [] }), checkAppHealth: async () => ({}), platformRevision: 'c'.repeat(40) });
  const status = await core.status();
  assert.equal(status.contractVersion, APP_AGENT_CONTRACT_VERSION);
  assert.deepEqual(Object.keys(status).sort(), ['contractVersion', 'hostArchitecture', 'platformRevision', 'service']);
});

test('app agent reports the platform revision it runs from, and null when its adapter has none', async () => {
  assert.equal((await new AppAgentCore({ platformRevision: 'c'.repeat(40) }).status()).platformRevision, 'c'.repeat(40));
  assert.equal((await new AppAgentCore({ platformRevision: null }).status()).platformRevision, null);
  assert.equal((await new AppAgentCore({}).status()).platformRevision, null);
});

// The agent runs on the host and is what invokes `docker build`, so it answers
// for the host rather than letting Suite Manager infer one from its own
// container. A host it has no name for is reported as unknown, never guessed.
test('app agent answers for the architecture of the host it builds on', async () => {
  const status = await new AppAgentCore({}).status();
  assert.equal(status.hostArchitecture, { arm64: 'arm64', x64: 'amd64' }[process.arch] || null);
  assert.ok(status.hostArchitecture === null || ['amd64', 'arm64'].includes(status.hostArchitecture));
});

// Suite Manager polls the inventory every few seconds while a storage page is
// open; only a drive changing state is worth rewriting Caddy's paused pages for.
test('reading the storage inventory writes paused pages only when a drive\'s state changed', async () => {
  const synced = [];
  let drives = [{ apps: ['jellyfin'], id: '1A2B-3C4D', state: 'ready' }, { apps: [], id: 'e1e1-0000', state: 'available' }];
  const core = new AppAgentCore({ storage: { inventory: async () => ({ drives }) }, syncPausedPages: async (seen) => { synced.push(seen.map((drive) => drive.state)); } });

  await core.storageInventory();
  await core.storageInventory();
  assert.deepEqual(synced, [['ready', 'available']], 'the first look syncs, the same answer does not');

  drives = [{ ...drives[0], state: 'away' }, drives[1]];
  assert.deepEqual((await core.storageInventory()).drives[0].state, 'away');
  await core.storageInventory();
  assert.deepEqual(synced, [['ready', 'available'], ['away', 'available']], 'a pulled drive is told within one read');
});

test('a drive writable again starts the writers held off it before their address stops saying paused', async () => {
  const order = [];
  let drives = [{ id: '1A2B-3C4D', state: 'read-only', writers: ['immich'] }];
  const core = new AppAgentCore({
    holdReadOnlyWriters: async () => { order.push('writers'); },
    storage: { inventory: async () => ({ drives }) },
    syncPausedPages: async (seen) => { order.push(`pages ${seen[0].state}`); },
  });
  await core.storageInventory();
  drives = [{ ...drives[0], state: 'ready' }];
  await core.storageInventory();
  assert.deepEqual(order, ['writers', 'pages read-only', 'writers', 'pages ready']);
});

test('app update promotion accepts only digest-bound snapshot identity', async () => {
  const calls = [];
  const core = new AppAgentCore({ async promoteAppPackageUpdate(input) { calls.push(input); return { snapshotPath: '/state/installed' }; } });
  const input = { candidateDigest: `sha256:${'b'.repeat(64)}`, expectedInstalledDigest: request.packageDigest, installedSourceRevision: 'c'.repeat(40), instanceId: request.instanceId, packageId: request.packageId, rollbackSafe: true };
  assert.equal((await core.promotePackageUpdate(input)).status, 'snapshot-promoted');
  assert.deepEqual(calls, [input]);
  await assert.rejects(() => core.promotePackageUpdate({ ...input, rollbackSafe: 'yes' }), AppRuntimeError);
  await assert.rejects(() => core.promotePackageUpdate({ ...input, path: '/tmp/app' }), AppRuntimeError);
});

test('app update promotion takes the outgoing source revision that names its superseded images', async () => {
  const calls = [];
  const core = new AppAgentCore({ async promoteAppPackageUpdate(input) { calls.push(input); return { snapshotPath: '/state/installed' }; } });
  const input = { candidateDigest: `sha256:${'b'.repeat(64)}`, expectedInstalledDigest: request.packageDigest, installedSourceRevision: 'c'.repeat(40), instanceId: request.instanceId, packageId: request.packageId, rollbackSafe: false };
  assert.equal((await core.promotePackageUpdate(input)).status, 'snapshot-promoted');
  assert.deepEqual(calls, [input]);
  // A revision is what the tag is derived from, so a value that is not one has
  // to be refused rather than turned into a tag that matches nothing.
  await assert.rejects(() => core.promotePackageUpdate({ ...input, installedSourceRevision: 'HEAD' }), AppRuntimeError);
  await assert.rejects(() => core.promotePackageUpdate({ ...input, installedSourceRevision: '' }), AppRuntimeError);
});

// A promotion that names no outgoing revision leaves a copy of every image the
// app has ever run on the disk. Suite Manager and the agent ship together, so
// there is no caller for which that is the best available outcome.
test('a promotion that names no outgoing revision is refused', async () => {
  const core = new AppAgentCore({ async promoteAppPackageUpdate() { return { snapshotPath: '/state/installed' }; } });
  await assert.rejects(() => core.promotePackageUpdate({ candidateDigest: `sha256:${'b'.repeat(64)}`, expectedInstalledDigest: request.packageDigest, instanceId: request.instanceId, packageId: request.packageId, rollbackSafe: false }), AppRuntimeError);
});

test('app update activation binds candidate and installed runtime identities', async () => {
  const calls = [];
  const core = new AppAgentCore({ async activateAppPackageUpdate(input) { calls.push(input); return { steps: ['candidate-healthy'] }; } });
  const candidate = { ...request, expectedInstalledDigest: request.packageDigest, packageDigest: `sha256:${'b'.repeat(64)}`, packageVersion: '0.2.0', sourceRevision: 'b'.repeat(40) };
  const result = await core.activatePackageUpdate({ candidate, installed: request });
  assert.equal(result.status, 'candidate-healthy');
  assert.equal(calls[0].candidate.packageDigest, candidate.packageDigest);
  assert.equal(calls[0].installed.packageDigest, request.packageDigest);
  await assert.rejects(() => core.activatePackageUpdate({ candidate: { ...candidate, expectedInstalledDigest: `sha256:${'c'.repeat(64)}` }, installed: request }), AppRuntimeError);
  await assert.rejects(() => core.activatePackageUpdate({ candidate, installed: request, path: '/tmp/app' }), AppRuntimeError);
});

test('app update rollback restores only the identity-bound installed runtime', async () => {
  const calls = [];
  const core = new AppAgentCore({ async rollbackAppPackageUpdate(input) { calls.push(input); return { steps: ['installed-runtime-healthy'] }; } });
  const candidate = { ...request, expectedInstalledDigest: request.packageDigest, packageDigest: `sha256:${'b'.repeat(64)}`, packageVersion: '0.2.0', sourceRevision: 'b'.repeat(40) };
  const result = await core.rollbackPackageUpdate({ candidate, installed: request });
  assert.equal(result.status, 'installed-restored');
  assert.equal(calls[0].candidate.packageDigest, candidate.packageDigest);
  assert.equal(calls[0].installed.packageDigest, request.packageDigest);
  await assert.rejects(() => core.rollbackPackageUpdate({ candidate: { ...candidate, expectedInstalledDigest: `sha256:${'c'.repeat(64)}` }, installed: request }), AppRuntimeError);
});

test('app update build uses a validated candidate runtime without applying it', async () => {
  const calls = [];
  const core = new AppAgentCore({ async buildAppPackageUpdate(input) { calls.push(input); return { steps: ['candidate-built'] }; } });
  const result = await core.buildPackageUpdate({ ...request, expectedInstalledDigest: `sha256:${'c'.repeat(64)}` });
  assert.equal(result.status, 'built');
  assert.equal(calls[0].candidateDigest, request.packageDigest);
  assert.equal(calls[0].expectedInstalledDigest, `sha256:${'c'.repeat(64)}`);
  await assert.rejects(() => core.buildPackageUpdate(request), AppRuntimeError);
  await assert.rejects(() => core.apply({ ...request, expectedInstalledDigest: `sha256:${'c'.repeat(64)}` }), AppRuntimeError);
});

test('app update staging binds candidate and installed identities', async () => {
  const calls = [];
  const core = new AppAgentCore({ async stageAppPackageUpdate(input) { calls.push(input); return { snapshotPath: '/state/candidate', steps: ['staged'] }; } });
  const input = {
    candidateDigest: `sha256:${'b'.repeat(64)}`,
    candidatePath: '/var/lib/mos/suite-manager/app-candidates/example-123',
    expectedInstalledDigest: request.packageDigest,
    instanceId: request.instanceId,
    packageId: request.packageId,
  };
  assert.equal((await core.stagePackageUpdate(input)).status, 'staged');
  assert.deepEqual(calls, [input]);
  await assert.rejects(() => core.stagePackageUpdate({ ...input, unexpected: true }), AppRuntimeError);
  await assert.rejects(() => core.stagePackageUpdate({ ...input, candidateDigest: 'latest' }), AppRuntimeError);
});

test('app package snapshot accepts only identity and expected digest', async () => {
  const calls = [];
  const core = new AppAgentCore({ async snapshotAppPackage(input) { calls.push(input); return { snapshotPath: '/state/installed', steps: ['promoted'] }; } });
  const input = { instanceId: request.instanceId, packageDigest: `sha256:${'a'.repeat(64)}`, packageId: request.packageId };
  const result = await core.snapshotPackage(input);
  assert.equal(result.status, 'snapshotted');
  assert.deepEqual(calls, [input]);
  await assert.rejects(() => core.snapshotPackage({ ...input, sourcePath: '/tmp/escape' }), AppRuntimeError);
  await assert.rejects(() => core.snapshotPackage({ ...input, instanceId: '../escape' }), AppRuntimeError);
});

test('external app package snapshot accepts only identity, expected digest, and a candidate path', async () => {
  const calls = [];
  const core = new AppAgentCore({ async snapshotExternalAppPackage(input) { calls.push(input); return { snapshotPath: '/state/installed', steps: ['promoted'] }; } });
  const input = {
    candidateDigest: `sha256:${'a'.repeat(64)}`,
    candidatePath: '/state/app-candidates/ext-abc',
    instanceId: request.instanceId,
    packageId: 'x-abcdef01-community-notes',
  };
  const result = await core.snapshotExternalPackage(input);
  assert.equal(result.status, 'snapshotted');
  assert.equal(result.packageDigest, input.candidateDigest);
  assert.deepEqual(calls, [input]);
  await assert.rejects(() => core.snapshotExternalPackage({ ...input, packageDigest: `sha256:${'b'.repeat(64)}` }), AppRuntimeError);
  await assert.rejects(() => core.snapshotExternalPackage({ ...input, candidateDigest: 'latest' }), AppRuntimeError);
  await assert.rejects(() => core.snapshotExternalPackage({ ...input, instanceId: '../escape' }), AppRuntimeError);
});

test('app route rendering uses structured host and loopback upstream only', () => {
  assert.equal(renderAppRoutes({
    appHost: 'example-tool.mos.home',
    reverseProxy: '127.0.0.1:18123',
  }), `http://example-tool.mos.home {\n  reverse_proxy http://127.0.0.1:18123\n${unavailableHandler()}\n}\n`);
  assert.equal(renderAppRoutes({
    appHost: 'example-tool.mos.example.com',
    reverseProxy: '127.0.0.1:18123',
    scheme: 'https',
  }), `https://example-tool.mos.example.com {\n  reverse_proxy http://127.0.0.1:18123\n${unavailableHandler()}\n}\n`);
});

test('an app address that cannot reach its app answers with the page MOS wrote for it, if MOS paused it', () => {
  assert.match(renderAppRoutes({ appHost: 'films.mos.home', reverseProxy: '127.0.0.1:18125' }), /handle_errors \{\s*@mos-app-paused file/u);
});

test('app route rendering supports a structured tokenized iCal bridge', () => {
  const routes = renderAppRoutes({
    appHost: 'calendar.mos.home',
    internalIcalBridge: {
      basicAuth: { password: 'secret-pass', username: 'calendar-admin' },
      path: '/__mos/ical/token-value',
      targetPath: '/calendar-admin/default-calendar/?export',
    },
    reverseProxy: '127.0.0.1:18124',
  });

  assert.match(routes, /handle \/__mos\/ical\/token-value/u);
  assert.match(routes, /rewrite \* \/calendar-admin\/default-calendar\/\?export/u);
  assert.match(routes, /header_up Authorization "Basic Y2FsZW5kYXItYWRtaW46c2VjcmV0LXBhc3M="/u);
  assert.match(routes, /handle \{\n    reverse_proxy http:\/\/127\.0\.0\.1:18124/u);
});

test('app apply validates internal iCal bridge shape', async () => {
  const core = new AppAgentCore({ applyAppServices: async () => ({ steps: [] }) });
  const bridged = {
    ...request,
    caddy: {
      routes: [{
        ...request.caddy.routes[0],
        internalIcalBridge: {
          basicAuth: { password: 'secret-pass', username: 'calendar-admin' },
          path: '/__mos/ical/token-value',
          targetPath: '/calendar-admin/default-calendar/?export',
        },
      }],
    },
  };

  await core.apply(bridged);
  await assert.rejects(() => core.apply({
    ...bridged,
    caddy: { routes: [{ ...bridged.caddy.routes[0], internalIcalBridge: { ...bridged.caddy.routes[0].internalIcalBridge, path: '/public' } }] },
  }), AppRuntimeError);
  await assert.rejects(() => core.apply({
    ...bridged,
    caddy: { routes: [{ ...bridged.caddy.routes[0], internalIcalBridge: { ...bridged.caddy.routes[0].internalIcalBridge, basicAuth: { password: 'x', username: 'bad:user' } } }] },
  }), AppRuntimeError);
});

test('a service is published on loopback exactly when Suite Manager gave it a port', async () => {
  const calls = [];
  const core = new AppAgentCore({ async applyAppServices(input) { calls.push(input); return { steps: [] }; } });
  const service = (id, extra = {}) => ({ ...request.compose.services[0], id, ...extra });
  const { loopbackPort: _unused, ...internal } = request.compose.services[0];
  await core.apply({ ...request, compose: { ...request.compose, services: [request.compose.services[0], service('mcp', { loopbackPort: 18124 }), { ...internal, id: 'broker' }] } });
  assert.deepEqual(calls[0].services.map(({ id, loopbackPort, public: published }) => [id, loopbackPort, published]), [['web', 18123, true], ['mcp', 18124, true], ['broker', undefined, false]]);
});

test('a package runs up to 32 services, and a route needs a service with a port', async () => {
  const core = new AppAgentCore({ applyAppServices: async () => ({ steps: [] }) });
  const { loopbackPort: _unused, ...internal } = request.compose.services[0];
  const workers = (count) => Array.from({ length: count }, (_, index) => ({ ...internal, id: `worker-${index}` }));
  await core.apply({ ...request, compose: { ...request.compose, services: [request.compose.services[0], ...workers(31)] } });
  await assert.rejects(() => core.apply({ ...request, compose: { ...request.compose, services: [request.compose.services[0], ...workers(32)] } }), AppRuntimeError);
  await assert.rejects(() => core.apply({ ...request, compose: { ...request.compose, services: [{ ...internal, id: 'web' }] } }), AppRuntimeError);
});

test('app apply validates exact shape and delegates sanitized runtime fields', async () => {
  const calls = [];
  const core = new AppAgentCore({
    async applyAppServices(input) {
      calls.push(input);
      return { steps: ['built', 'started', 'healthy'] };
    },
  });
  const result = await core.apply(request);

  assert.equal(result.status, 'applied');
  assert.equal(result.publicUrl, 'http://example-tool.mos.home/');
  assert.equal(calls[0].packageId, 'example-tool');
  assert.equal(calls[0].healthTarget, 'http://127.0.0.1:18123/health');
  assert.equal(calls[0].packageVersion, '0.1.0');
  assert.equal(calls[0].sourceRevision, request.sourceRevision);
  assert.equal(calls[0].services[0].imageTag, `mos-app-example-tool-web:0.1.0-pkg-${'a'.repeat(12)}-src-0123456789ab`);
  assert.equal(calls[0].services[0].loopbackPort, 18123);
  assert.deepEqual(calls[0].services[0].environment, {
    APP_HOST: 'example-tool.mos.home',
    APP_SCHEME: 'http',
    SERVER_HOST: 'http://example-tool.mos.home/',
  });
  assert.match(calls[0].caddyRoutes, /reverse_proxy http:\/\/127\.0\.0\.1:18123/u);
});

test('app apply passes a service its drive folders and refuses any that could name another path', async () => {
  const calls = [];
  const core = new AppAgentCore({ async applyAppServices(input) { calls.push(input); return { steps: [] }; } });
  const withFolders = (folders) => ({ ...request, compose: { ...request.compose, services: [{ ...request.compose.services[0], folders }] } });
  const movies = { access: 'read', drive: '1A2B-3C4D', name: 'Movies', path: '/media/movies' };

  await core.apply(withFolders([movies, { ...movies, access: 'write', name: 'Footage', path: '/footage' }]));
  assert.deepEqual(calls[0].services[0].folders.map((folder) => folder.access), ['read', 'write']);
  await core.apply(request);
  assert.equal('folders' in calls[1].services[0], false);

  for (const folder of [
    { ...movies, name: '../../etc' },
    { ...movies, drive: '../root' },
    { ...movies, path: 'relative' },
    { ...movies, path: '/media/movies,readonly=false' },
    { ...movies, source: '/etc' },
    { ...movies, access: 'admin' },
    (({ access, ...rest }) => rest)(movies),
  ]) {
    await assert.rejects(() => core.apply(withFolders([folder])), AppRuntimeError);
  }
  await assert.rejects(() => core.apply(withFolders([])), AppRuntimeError);
});

test('app apply passes a service the suite names it resolves to the host, sorted, and refuses anything else', async () => {
  const calls = [];
  const core = new AppAgentCore({ async applyAppServices(input) { calls.push(input); return { steps: [] }; } });
  const withAliases = (hostAliases) => ({ ...request, compose: { ...request.compose, services: [{ ...request.compose.services[0], hostAliases }] } });

  await core.apply(withAliases(['office.mos.home', 'home.mos.home', 'home.mos.home']));
  assert.deepEqual(calls[0].services[0].hostAliases, ['home.mos.home', 'office.mos.home']);
  await core.apply(request);
  assert.deepEqual(calls[1].services[0].hostAliases, []);

  for (const aliases of [['192.168.1.10'], ['home.mos.home:10.0.0.1'], ['localhost'], [{ name: 'home.mos.home' }], 'home.mos.home', ['Home.mos.home'], ['home.mos.home --privileged']]) {
    await assert.rejects(() => core.apply(withAliases(aliases)), AppRuntimeError);
  }
});

test('app apply renders HTTPS Caddy routes when public URL is HTTPS', async () => {
  const calls = [];
  const core = new AppAgentCore({
    async applyAppServices(input) {
      calls.push(input);
      return { steps: ['built', 'started', 'healthy'] };
    },
  });

  await core.apply({
    ...request,
    appHost: 'example-tool.mos.example.com',
    publicUrl: 'https://example-tool.mos.example.com/',
  });

  assert.match(calls[0].caddyRoutes, /^https:\/\/example-tool\.mos\.example\.com \{/u);
  assert.equal(calls[0].services[0].environment.APP_SCHEME, 'https');
});

test('app apply delegates multiple services while exposing only declared public routes', async () => {
  const calls = [];
  const core = new AppAgentCore({
    async applyAppServices(input) {
      calls.push(input);
      return { steps: ['built', 'started', 'healthy'] };
    },
  });
  const multi = {
    ...request,
    caddy: { routes: [{ host: 'example-tool', reverseProxy: '127.0.0.1:18123', service: 'web' }] },
    compose: {
      services: [
        request.compose.services[0],
        {
          build: { context: 'apps/example-tool', dockerfile: 'Dockerfile.mysql' },
          environment: { MYSQL_ROOT_PASSWORD: 'secret' },
          id: 'database',
          internalPort: 3306,
          volumes: ['mysql-data:/var/lib/mysql'],
        },
      ],
      volumes: ['configs', 'mysql-data'],
    },
  };

  await core.apply(multi);

  assert.equal(calls[0].services.length, 2);
  assert.equal(calls[0].services.find((service) => service.id === 'web').public, true);
  assert.equal(calls[0].services.find((service) => service.id === 'database').public, false);
  assert.match(calls[0].caddyRoutes, /example-tool\.mos\.home/u);
  assert.doesNotMatch(calls[0].caddyRoutes, /database/u);
});

test('app apply rejects arbitrary packages, paths, routes, and commands', async () => {
  const core = new AppAgentCore({ applyAppServices: async () => ({ steps: [] }) });
  await assert.rejects(() => core.apply({ ...request, command: 'docker ps' }), AppRuntimeError);
  await assert.rejects(() => core.apply({ ...request, packageId: '../vaultwarden' }), AppRuntimeError);
  await assert.rejects(() => core.apply({
    ...request,
    compose: { ...request.compose, services: [{ ...request.compose.services[0], build: { context: '../apps/example-tool', dockerfile: 'Dockerfile' } }] },
  }), AppRuntimeError);
  await assert.rejects(() => core.apply({
    ...request,
    caddy: { routes: [{ host: 'example-tool', reverseProxy: 'example-tool:3000' }] },
  }), AppRuntimeError);
  await assert.rejects(() => core.apply({
    ...request,
    health: { target: 'http://127.0.0.1:9999/health', type: 'http' },
  }), AppRuntimeError);
  await assert.rejects(() => core.apply({
    ...request,
    health: { host: 'web:3000/evil', target: 'http://127.0.0.1:18123/health', type: 'http' },
  }), AppRuntimeError);
  await assert.rejects(() => core.apply({
    ...request,
    compose: { ...request.compose, services: [{ ...request.compose.services[0], environment: { 'bad-key': 'value' } }] },
  }), AppRuntimeError);
});

test('app health check validates loopback health projection only', async () => {
  const calls = [];
  const core = new AppAgentCore({
    async checkAppHealth(input) {
      calls.push(input);
      return { status: 'healthy' };
    },
  });

  const result = await core.checkHealth({
    health: { host: 'web:3000', target: 'http://127.0.0.1:18123/health', type: 'http' },
    packageId: 'example-tool',
  });

  assert.equal(result.status, 'healthy');
  assert.equal(result.packageId, 'example-tool');
  assert.deepEqual(calls, [{ healthHost: 'web:3000', healthTarget: 'http://127.0.0.1:18123/health', packageId: 'example-tool' }]);
  await assert.rejects(() => core.checkHealth({
    command: 'docker ps',
    health: { target: 'http://127.0.0.1:18123/health', type: 'http' },
    packageId: 'example-tool',
  }), AppRuntimeError);
  await assert.rejects(() => core.checkHealth({
    health: { target: 'http://example-tool:3000/health', type: 'http' },
    packageId: 'example-tool',
  }), AppRuntimeError);
  await assert.rejects(() => core.checkHealth({
    health: { target: 'http://127.0.0.1:18123/health', type: 'http' },
    packageId: 'example-tool',
  }), AppRuntimeError);
});

test('an address check takes only an app address, which it probes through this machine\'s Caddy', async () => {
  const calls = [];
  const core = new AppAgentCore({
    async waitForAppAddress(input) {
      calls.push(input);
      return { seconds: 8, status: 'ready' };
    },
  });

  assert.deepEqual(await core.waitForAddress({ publicUrl: 'https://paperless.example.org/' }), { publicUrl: 'https://paperless.example.org/', seconds: 8, status: 'ready' });
  assert.deepEqual(calls, [{ publicUrl: 'https://paperless.example.org/' }]);
  for (const publicUrl of ['https://paperless.example.org:8443/', 'https://paperless.example.org/admin/', 'file:///etc/passwd', 'https://user@paperless.example.org/']) {
    await assert.rejects(() => core.waitForAddress({ publicUrl }), AppRuntimeError, publicUrl);
  }
  await assert.rejects(() => core.waitForAddress({ host: '10.0.0.1', publicUrl: 'https://paperless.example.org/' }), AppRuntimeError);
});

test('an address check may name the app\'s page, only on the app\'s own address', async () => {
  const calls = [];
  const core = new AppAgentCore({ async waitForAppAddress(input) { calls.push(input); return { seconds: 3, status: 'ready' }; } });
  const publicUrl = 'https://seafile.example.org/';

  await core.waitForAddress({ page: 'https://seafile.example.org/accounts/login/', publicUrl });
  assert.deepEqual(calls, [{ page: 'https://seafile.example.org/accounts/login/', publicUrl }]);
  for (const page of ['https://other.example.org/accounts/login/', 'http://seafile.example.org/accounts/login/', 'https://seafile.example.org/a b', 'file:///etc/passwd']) {
    await assert.rejects(() => core.waitForAddress({ page, publicUrl }), AppRuntimeError, page);
  }
});

test('a health check may name the app\'s page, which the adapter loads after the health URL', async () => {
  const calls = [];
  const core = new AppAgentCore({ async checkAppHealth(input) { calls.push(input); return { status: 'healthy' }; } });
  const health = { host: 'seafile', target: 'http://127.0.0.1:18123/api2/ping/', type: 'http' };

  await core.checkHealth({ health, packageId: 'seafile', page: 'https://seafile.example.org/accounts/login/' });
  assert.deepEqual(calls, [{ healthHost: 'seafile', healthTarget: 'http://127.0.0.1:18123/api2/ping/', packageId: 'seafile', page: 'https://seafile.example.org/accounts/login/' }]);
  await assert.rejects(() => core.checkHealth({ health, packageId: 'seafile', page: '/accounts/login/' }), AppRuntimeError);
});

test('app remove accepts only documented removal fields', async () => {
  const calls = [];
  const core = new AppAgentCore({
    async removeAppService(input) {
      calls.push(input);
      return { steps: ['stopped', 'route-removed'] };
    },
  });
  const uninstall = { installedSourceRevision: request.sourceRevision, instanceId: request.instanceId, packageId: 'example-tool' };

  const result = await core.remove(uninstall);

  assert.equal(result.status, 'removed');
  assert.deepEqual(calls, [uninstall]);
  await assert.rejects(() => core.remove({ ...uninstall, volumes: ['data'] }), AppRuntimeError);
  await assert.rejects(() => core.remove({ ...uninstall, services: ['web'] }), AppRuntimeError);
  await assert.rejects(() => core.remove({ ...uninstall, packageId: '../example-tool' }), AppRuntimeError);
  // What an uninstall leaves behind is named by the instance and the revision,
  // so a removal that names neither is refused rather than served as a stop.
  await assert.rejects(() => core.remove({ packageId: 'example-tool' }), AppRuntimeError);
});

test('app remove takes the instance and revision that name what an uninstall leaves behind', async () => {
  const calls = [];
  const core = new AppAgentCore({
    async removeAppService(input) {
      calls.push(input);
      return { imagesReclaimed: 2, steps: ['stopped', 'images-reclaimed', 'snapshot-removed'] };
    },
  });

  const result = await core.remove({
    installedSourceRevision: request.sourceRevision,
    instanceId: request.instanceId,
    packageId: 'example-tool',
  });

  assert.equal(result.status, 'removed');
  assert.equal(result.imagesReclaimed, 2);
  assert.deepEqual(calls[0], {
    installedSourceRevision: request.sourceRevision,
    instanceId: request.instanceId,
    packageId: 'example-tool',
  });
  await assert.rejects(() => core.remove({ instanceId: 'not-a-uuid', packageId: 'example-tool' }), AppRuntimeError);
  await assert.rejects(() => core.remove({ installedSourceRevision: 'HEAD', instanceId: request.instanceId, packageId: 'example-tool' }), AppRuntimeError);
  await assert.rejects(() => core.remove({ instanceId: request.instanceId, packageId: 'example-tool', unexpected: 'x' }), AppRuntimeError);
});

// A stop is reversible and an uninstall is not, so the fields that discard a
// snapshot must not be reachable through the one that only halts a runtime.
test('app stop cannot name an instance snapshot to discard', async () => {
  const core = new AppAgentCore({ async stopAppService() { return { steps: ['stopped'] }; } });

  await assert.rejects(() => core.stop({ instanceId: request.instanceId, packageId: 'example-tool' }), AppRuntimeError);
  await assert.rejects(() => core.stop({ installedSourceRevision: request.sourceRevision, packageId: 'example-tool' }), AppRuntimeError);
});

test('app stop accepts only package service ids and leaves route removal to uninstall', async () => {
  const calls = [];
  const core = new AppAgentCore({
    async stopAppService(input) {
      calls.push(input);
      return { steps: ['stopped'] };
    },
  });

  const result = await core.stop({ packageId: 'example-tool' });

  assert.equal(result.status, 'stopped');
  assert.deepEqual(calls, [{ packageId: 'example-tool' }]);
  await assert.rejects(() => core.stop({ packageId: 'example-tool', services: ['web'] }), AppRuntimeError);
  await assert.rejects(() => core.stop({ packageId: 'example-tool', volumes: ['data'] }), AppRuntimeError);
  await assert.rejects(() => core.stop({ packageId: 'example-tool', removeRoutes: true }), AppRuntimeError);
  await assert.rejects(() => core.stop({ packageId: '../example-tool' }), AppRuntimeError);
});

test('app network connect accepts only package and service ids', async () => {
  const calls = [];
  const core = new AppAgentCore({
    async connectPackageNetwork(input) {
      calls.push(input);
      return { steps: ['network-connected'] };
    },
  });

  const request = {
    holderPackageId: 'seafile',
    holderServiceCount: 3,
    holderServices: ['seafile', 'mysql', 'memcached'],
    joinerPackageId: 'onlyoffice',
    joinerServiceCount: 1,
    joinerServices: ['onlyoffice'],
  };
  const result = await core.connectNetwork({ ...request });

  assert.equal(result.status, 'connected');
  assert.deepEqual(calls, [request]);
  await assert.rejects(() => core.connectNetwork({ ...request, holderPackageId: '../seafile' }), AppRuntimeError);
  await assert.rejects(() => core.connectNetwork({ ...request, joinerServices: ['bad/service'] }), AppRuntimeError);
  // Both sides are held to the same shape, because each names containers to attach
  // rather than only the network to attach them to.
  await assert.rejects(() => core.connectNetwork({ ...request, holderServices: ['bad/service'] }), AppRuntimeError);
  await assert.rejects(() => core.connectNetwork({ ...request, holderServiceCount: 0 }), AppRuntimeError);
  const { holderServices, ...withoutHolderServices } = request;
  await assert.rejects(() => core.connectNetwork(withoutHolderServices), AppRuntimeError);
  // The old field names are not a second spelling of the same request: a caller
  // that still sends them has not decided which side holds the network.
  await assert.rejects(() => core.connectNetwork({
    consumerPackageId: 'seafile',
    consumerServiceCount: 3,
    consumerServices: ['seafile', 'mysql', 'memcached'],
    providerPackageId: 'onlyoffice',
    providerServiceCount: 1,
    providerServices: ['onlyoffice'],
  }), AppRuntimeError);
});

function easyDoorAgent(easyDoorBase) {
  const calls = [];
  const core = new AppAgentCore({
    async applyAppServices(input) {
      calls.push(input);
      return { steps: ['built', 'started', 'healthy'] };
    },
  }, { easyDoorBase: () => easyDoorBase });
  return { calls, core };
}

const twoRoutes = {
  ...request,
  caddy: {
    routes: [
      { host: 'example-tool', reverseProxy: '127.0.0.1:18123', service: 'web' },
      { host: 'example-admin', reverseProxy: '127.0.0.1:18124', service: 'admin' },
    ],
  },
  compose: {
    services: [
      request.compose.services[0],
      {
        build: { context: 'apps/example-tool', dockerfile: 'Dockerfile.admin' },
        id: 'admin',
        internalPort: 3001,
        loopbackPort: 18124,
        volumes: [],
      },
    ],
    volumes: ['configs'],
  },
};

test('every app route gets a second site on the Easy Door name', async () => {
  const { calls, core } = easyDoorAgent('123-45-kqmzrt.local.myownsuite.org');

  await core.apply(twoRoutes);

  assert.match(calls[0].caddyRoutes, /^http:\/\/example-tool\.mos\.home \{/u);
  assert.match(calls[0].caddyRoutes, /http:\/\/example-tool\.123-45-kqmzrt\.local\.myownsuite\.org \{/u);
  assert.match(calls[0].caddyRoutes, /http:\/\/example-admin\.123-45-kqmzrt\.local\.myownsuite\.org \{/u);
  assert.equal((calls[0].caddyRoutes.match(/reverse_proxy http:\/\/127\.0\.0\.1:18123/gu) || []).length, 2);
});

test('no Easy Door means no alias, so a public or DNS-01 install serves one site per route', async () => {
  const { calls, core } = easyDoorAgent(null);

  await core.apply(twoRoutes);

  assert.doesNotMatch(calls[0].caddyRoutes, /myownsuite\.org/u);
  assert.equal((calls[0].caddyRoutes.match(/^http:\/\//gmu) || []).length, 2);
});

// App routes are regenerated on every apply, so unlike Suite Manager's own site
// block they do not stop carrying the alias by themselves. The signal is the
// suite's recorded address: apps are single-addressed on a domain, and alias the
// door on every other kind — the live Caddyfile carries the door either way.
test('the Easy Door alias follows the recorded address, not the live Caddyfile', async () => {
  const serverAddress = '192.168.123.45';
  const id = 'kqmzrt';
  assert.equal(aliasedEasyDoorBase({ address: { host: 'home.mos.example.com', kind: 'domain', scheme: 'https' }, id, serverAddress }), null);
  assert.equal(aliasedEasyDoorBase({ address: { host: 'home.mos.home', kind: 'lan-name', scheme: 'http' }, id, serverAddress }), '123-45-kqmzrt.local.myownsuite.org');
  assert.equal(aliasedEasyDoorBase({ address: { host: 'home.123-45-kqmzrt.local.myownsuite.org', kind: 'easy-door', scheme: 'http' }, id, serverAddress }), '123-45-kqmzrt.local.myownsuite.org');
  // No recorded address yet is a fresh machine, which is exactly where the door matters.
  assert.equal(aliasedEasyDoorBase({ address: null, id, serverAddress }), '123-45-kqmzrt.local.myownsuite.org');
  // A public address never gets the door, whatever is recorded.
  assert.equal(aliasedEasyDoorBase({ address: { host: 'home.mos.home', kind: 'lan-name', scheme: 'http' }, id, serverAddress: '203.0.113.9' }), null);

  const calls = [];
  const core = new AppAgentCore({
    async applyAppServices(input) {
      calls.push(input);
      return { steps: ['built'] };
    },
  }, { easyDoorBase: () => aliasedEasyDoorBase({ address: { host: 'home.mos.example.com', kind: 'domain', scheme: 'https' }, id, serverAddress }) });

  await core.apply({
    ...request,
    appHost: 'example-tool.mos.example.com',
    publicUrl: 'https://example-tool.mos.example.com/',
  });

  assert.doesNotMatch(calls[0].caddyRoutes, /myownsuite\.org/u);
});

test('installing while already on the Easy Door does not emit the same site twice', async () => {
  // Caddy refuses a duplicate site address, so an owner who installs an app from
  // the Easy Door must not get the alias they are already standing on.
  const { calls, core } = easyDoorAgent('123-45-kqmzrt.local.myownsuite.org');

  await core.apply({
    ...request,
    appHost: 'example-tool.123-45-kqmzrt.local.myownsuite.org',
    publicUrl: 'http://example-tool.123-45-kqmzrt.local.myownsuite.org/',
  });

  assert.equal((calls[0].caddyRoutes.match(/^http:\/\//gmu) || []).length, 1);
});

test('the Easy Door alias follows an app through an update activation and its rollback', async () => {
  const calls = [];
  const core = new AppAgentCore({
    async activateAppPackageUpdate(input) {
      calls.push(input);
      return { steps: ['candidate-healthy'] };
    },
  }, { easyDoorBase: () => '10-0-0-5.local.myownsuite.org' });

  await core.activatePackageUpdate({
    candidate: { ...request, expectedInstalledDigest: `sha256:${'a'.repeat(64)}`, packageDigest: `sha256:${'b'.repeat(64)}`, packageVersion: '0.2.0' },
    installed: request,
  });

  assert.match(calls[0].candidate.caddyRoutes, /http:\/\/example-tool\.10-0-0-5\.local\.myownsuite\.org \{/u);
  assert.match(calls[0].installed.caddyRoutes, /http:\/\/example-tool\.10-0-0-5\.local\.myownsuite\.org \{/u);
});

test('renderAppRoutes keeps the primary site first so the Stealth door stays the canonical address', () => {
  const rendered = renderAppRoutes({
    appHost: 'example-tool.mos.home',
    easyDoorBase: '123-45-kqmzrt.local.myownsuite.org',
    routes: [{ host: 'example-tool', reverseProxy: '127.0.0.1:18123', service: 'web' }],
  });

  assert.match(rendered, /^http:\/\/example-tool\.mos\.home \{[\s\S]*http:\/\/example-tool\.123-45-kqmzrt\.local\.myownsuite\.org \{/u);
});
