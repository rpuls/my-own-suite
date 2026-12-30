const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { digestAppPackage } = require('../../suite-manager/backend/src/apps/package-contracts.cjs');
const { StorageError } = require('./storage.cjs');
const { CommandFailure } = require('../lib/command-output.cjs');

const { ADDRESS_TIMEOUT_MS, CRASH_LOOP_RESTARTS, DISPLACED_INSTALLED_DIR, HEALTH_REFRESH_TIMEOUT_MS, HEALTH_TIMEOUT_MS, SystemAppAdapter, isCertificateFailure, packageSubnets, parseRouteTable, probePage, removeAppRouteBlock, upsertAppRouteBlock, waitForHttp } = require('./system-adapter.cjs');

async function tempDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'mos-app-agent-'));
}

async function writePackage(root, packageId = 'example-tool') {
  const packageDir = path.join(root, packageId);
  await fsp.mkdir(packageDir, { recursive: true });
  await fsp.writeFile(path.join(packageDir, 'manifest.json'), `${JSON.stringify({ id: packageId, packageFiles: [] })}\n`);
  await fsp.writeFile(path.join(packageDir, 'Dockerfile'), 'FROM scratch\n');
  return { packageDir, packageDigest: digestAppPackage(packageDir) };
}

test('system adapter atomically snapshots only validated package files', async () => {
  const root = await tempDir();
  const appsRoot = path.join(root, 'apps');
  const appPackageRoot = path.join(root, 'state');
  const { packageDigest } = await writePackage(appsRoot);
  const adapter = new SystemAppAdapter({ appPackageRoot, appsRoot });
  const instanceId = '12345678-1234-4123-8123-123456789abc';

  const result = await adapter.snapshotAppPackage({ instanceId, packageDigest, packageId: 'example-tool' });

  assert.deepEqual(result.steps, ['validated', 'copied', 'verified', 'promoted']);
  assert.equal(result.snapshotPath, path.join(appPackageRoot, instanceId, 'installed'));
  assert.equal(digestAppPackage(result.snapshotPath), packageDigest);
  assert.deepEqual((await fsp.readdir(path.join(appPackageRoot, instanceId))).sort(), ['installed']);
});

// Suite Manager runs as a different user than this root agent and reads the
// snapshot to re-verify it, so it reaches these files only through the package
// root's group. A same-user test cannot see that boundary: every file it writes
// is already its own. Standing the root up under a group the test process has
// but does not create files with by default reproduces it without root.
const secondaryGid = typeof process.getgroups === 'function'
  ? process.getgroups().find((gid) => gid !== process.getgid())
  : undefined;

test('system adapter gives snapshots the package root group so Suite Manager can read them', {
  skip: secondaryGid === undefined ? 'needs a POSIX host where the test user has a secondary group' : false,
}, async () => {
  const root = await tempDir();
  const appsRoot = path.join(root, 'apps');
  const appPackageRoot = path.join(root, 'state');
  const { packageDigest } = await writePackage(appsRoot);
  await fsp.mkdir(appPackageRoot, { recursive: true });
  await fsp.chown(appPackageRoot, process.getuid(), secondaryGid);
  const adapter = new SystemAppAdapter({ appPackageRoot, appsRoot });
  const instanceId = '12345678-1234-4123-8123-123456789abc';

  const result = await adapter.snapshotAppPackage({ instanceId, packageDigest, packageId: 'example-tool' });

  // The instance root too: a readable snapshot under an unreachable parent is
  // still unreadable.
  const instanceRoot = path.join(appPackageRoot, instanceId);
  for (const entry of [instanceRoot, result.snapshotPath, path.join(result.snapshotPath, 'manifest.json'), path.join(result.snapshotPath, 'Dockerfile')]) {
    const stats = await fsp.stat(entry);
    assert.equal(stats.gid, secondaryGid, `${path.relative(appPackageRoot, entry)} must carry the package root group`);
    assert.equal(Boolean(stats.mode & 0o040), true, `${path.relative(appPackageRoot, entry)} must stay group readable`);
    assert.equal(Boolean(stats.mode & 0o020), false, `${path.relative(appPackageRoot, entry)} must not be group writable`);
  }
});

test('system adapter leaves no snapshot after digest or package validation failure', async () => {
  const root = await tempDir();
  const appsRoot = path.join(root, 'apps');
  const appPackageRoot = path.join(root, 'state');
  await writePackage(appsRoot);
  const adapter = new SystemAppAdapter({ appPackageRoot, appsRoot });
  const instanceId = '12345678-1234-4123-8123-123456789abc';

  await assert.rejects(() => adapter.snapshotAppPackage({ instanceId, packageDigest: `sha256:${'0'.repeat(64)}`, packageId: 'example-tool' }), /validated app package could not be snapshotted/u);
  assert.equal(fs.existsSync(path.join(appPackageRoot, instanceId, 'installed')), false);
  await fsp.writeFile(path.join(appsRoot, 'example-tool', 'undeclared.bin'), 'escape');
  await assert.rejects(() => adapter.snapshotAppPackage({ instanceId, packageDigest: `sha256:${'0'.repeat(64)}`, packageId: 'example-tool' }), /validated app package could not be snapshotted/u);
  assert.equal(fs.existsSync(path.join(appPackageRoot, instanceId, 'installed')), false);
});

test('system adapter never replaces an existing installed snapshot', async () => {
  const root = await tempDir();
  const appsRoot = path.join(root, 'apps');
  const appPackageRoot = path.join(root, 'state');
  const { packageDigest } = await writePackage(appsRoot);
  const adapter = new SystemAppAdapter({ appPackageRoot, appsRoot });
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const installed = path.join(appPackageRoot, instanceId, 'installed');
  await fsp.mkdir(installed, { recursive: true });
  await fsp.writeFile(path.join(installed, 'sentinel'), 'keep');

  await assert.rejects(() => adapter.snapshotAppPackage({ instanceId, packageDigest, packageId: 'example-tool' }), /validated app package could not be snapshotted/u);
  assert.equal(await fsp.readFile(path.join(installed, 'sentinel'), 'utf8'), 'keep');
});

test('system adapter snapshots an external candidate under its namespaced identity', async () => {
  const root = await tempDir();
  const candidateRoot = path.join(root, 'candidates');
  const appPackageRoot = path.join(root, 'state');
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const { packageDir: candidatePath, packageDigest: candidateDigest } = await writePackage(candidateRoot, 'community-notes');
  const adapter = new SystemAppAdapter({ appCandidateRoot: candidateRoot, appPackageRoot, appsRoot: path.join(root, 'apps') });

  const result = await adapter.snapshotExternalAppPackage({ candidateDigest, candidatePath, instanceId, packageId: 'x-abcdef01-community-notes' });

  assert.deepEqual(result.steps, ['candidate-confined', 'identity-verified', 'validated', 'copied', 'verified', 'promoted']);
  assert.equal(result.snapshotPath, path.join(appPackageRoot, instanceId, 'installed'));
  assert.equal(digestAppPackage(result.snapshotPath), candidateDigest);
});

test('system adapter refuses an external snapshot outside its candidate root, with a changed digest, or over an existing snapshot', async () => {
  const root = await tempDir();
  const candidateRoot = path.join(root, 'candidates');
  const appPackageRoot = path.join(root, 'state');
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const { packageDir: candidatePath, packageDigest: candidateDigest } = await writePackage(candidateRoot, 'community-notes');
  const { packageDir: outsidePath, packageDigest: outsideDigest } = await writePackage(path.join(root, 'elsewhere'), 'community-notes');
  const adapter = new SystemAppAdapter({ appCandidateRoot: candidateRoot, appPackageRoot, appsRoot: path.join(root, 'apps') });
  const packageId = 'x-abcdef01-community-notes';

  await assert.rejects(
    () => adapter.snapshotExternalAppPackage({ candidateDigest: outsideDigest, candidatePath: outsidePath, instanceId, packageId }),
    /validated app package could not be snapshotted/u,
  );
  await assert.rejects(
    () => adapter.snapshotExternalAppPackage({ candidateDigest: `sha256:${'0'.repeat(64)}`, candidatePath, instanceId, packageId }),
    /validated app package could not be snapshotted/u,
  );
  assert.equal(fs.existsSync(path.join(appPackageRoot, instanceId, 'installed')), false);

  await adapter.snapshotExternalAppPackage({ candidateDigest, candidatePath, instanceId, packageId });
  await assert.rejects(
    () => adapter.snapshotExternalAppPackage({ candidateDigest, candidatePath, instanceId, packageId }),
    /validated app package could not be snapshotted/u,
  );
});

// The agent enforces namespacing itself: every container, volume, network, and
// route name derives from this package id, so an external package that could be
// snapshotted under a bare id would occupy an official app's runtime identity.
test('system adapter refuses to snapshot an external candidate under a bare or mismatched package id', async () => {
  const root = await tempDir();
  const candidateRoot = path.join(root, 'candidates');
  const appPackageRoot = path.join(root, 'state');
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const { packageDir: candidatePath, packageDigest: candidateDigest } = await writePackage(candidateRoot, 'immich');
  const adapter = new SystemAppAdapter({ appCandidateRoot: candidateRoot, appPackageRoot, appsRoot: path.join(root, 'apps') });

  await assert.rejects(
    () => adapter.snapshotExternalAppPackage({ candidateDigest, candidatePath, instanceId, packageId: 'immich' }),
    /validated app package could not be snapshotted/u,
  );
  await assert.rejects(
    () => adapter.snapshotExternalAppPackage({ candidateDigest, candidatePath, instanceId, packageId: 'x-abcdef01-community-notes' }),
    /validated app package could not be snapshotted/u,
  );
  assert.equal(fs.existsSync(path.join(appPackageRoot, instanceId, 'installed')), false);
});

test('system adapter stages a verified update without changing installed files', async () => {
  const root = await tempDir();
  const appsRoot = path.join(root, 'apps');
  const candidateRoot = path.join(root, 'candidates');
  const appPackageRoot = path.join(root, 'state');
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const { packageDigest: installedDigest } = await writePackage(appsRoot);
  const installed = path.join(appPackageRoot, instanceId, 'installed');
  await fsp.mkdir(path.dirname(installed), { recursive: true });
  await fsp.cp(path.join(appsRoot, 'example-tool'), installed, { recursive: true });
  const { packageDir: candidatePath } = await writePackage(candidateRoot);
  await fsp.writeFile(path.join(candidatePath, 'Dockerfile'), 'FROM scratch\n# updated\n');
  const candidateDigest = digestAppPackage(candidatePath);
  const adapter = new SystemAppAdapter({ appCandidateRoot: candidateRoot, appPackageRoot, appsRoot });

  const result = await adapter.stageAppPackageUpdate({ candidateDigest, candidatePath, expectedInstalledDigest: installedDigest, instanceId, packageId: 'example-tool' });

  assert.equal(result.snapshotPath, path.join(appPackageRoot, instanceId, 'candidate'));
  assert.equal(digestAppPackage(result.snapshotPath), candidateDigest);
  assert.equal(digestAppPackage(installed), installedDigest);
});

test('system adapter rejects stale identities and candidate paths outside its private root', async () => {
  const root = await tempDir();
  const appsRoot = path.join(root, 'apps');
  const candidateRoot = path.join(root, 'candidates');
  const appPackageRoot = path.join(root, 'state');
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const { packageDir, packageDigest } = await writePackage(appsRoot);
  const installed = path.join(appPackageRoot, instanceId, 'installed');
  await fsp.mkdir(path.dirname(installed), { recursive: true });
  await fsp.cp(packageDir, installed, { recursive: true });
  const { packageDir: candidatePath, packageDigest: candidateDigest } = await writePackage(candidateRoot);
  const adapter = new SystemAppAdapter({ appCandidateRoot: candidateRoot, appPackageRoot, appsRoot });

  await assert.rejects(() => adapter.stageAppPackageUpdate({ candidateDigest, candidatePath, expectedInstalledDigest: `sha256:${'0'.repeat(64)}`, instanceId, packageId: 'example-tool' }), (error) => error.code === 'APP_UPDATE_IDENTITY_CHANGED');
  await assert.rejects(() => adapter.stageAppPackageUpdate({ candidateDigest: packageDigest, candidatePath: packageDir, expectedInstalledDigest: packageDigest, instanceId, packageId: 'example-tool' }), (error) => error.details.includes('CANDIDATE_PATH_OUTSIDE_ROOT'));
  assert.equal(fs.existsSync(path.join(appPackageRoot, instanceId, 'candidate')), false);
});

// An external app is managed under `x-<namespace>-<manifest id>` while its
// package keeps declaring the bare id, so its update stages under the namespaced
// identity. The agent still resolves that identity to exactly one manifest id, so
// a package can never be staged into an app identity that is not its own.
test('system adapter stages an external app update under its namespaced identity and refuses a foreign one', async () => {
  const root = await tempDir();
  const candidateRoot = path.join(root, 'candidates');
  const appPackageRoot = path.join(root, 'state');
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const packageId = 'x-abcdef01-community-notes';
  const { packageDir: installedSource, packageDigest: installedDigest } = await writePackage(path.join(root, 'origin'), 'community-notes');
  const installed = path.join(appPackageRoot, instanceId, 'installed');
  await fsp.mkdir(path.dirname(installed), { recursive: true });
  await fsp.cp(installedSource, installed, { recursive: true });
  const { packageDir: candidatePath } = await writePackage(candidateRoot, 'community-notes');
  await fsp.writeFile(path.join(candidatePath, 'Dockerfile'), 'FROM scratch\n# updated\n');
  const candidateDigest = digestAppPackage(candidatePath);
  const adapter = new SystemAppAdapter({ appCandidateRoot: candidateRoot, appPackageRoot, appsRoot: path.join(root, 'apps') });

  const result = await adapter.stageAppPackageUpdate({ candidateDigest, candidatePath, expectedInstalledDigest: installedDigest, instanceId, packageId });

  assert.equal(result.snapshotPath, path.join(appPackageRoot, instanceId, 'candidate'));
  assert.equal(digestAppPackage(result.snapshotPath), candidateDigest);
  assert.equal(digestAppPackage(installed), installedDigest);

  for (const foreignId of ['community-notes-editor', 'x-abcdef01-other-notes']) {
    await assert.rejects(
      () => adapter.stageAppPackageUpdate({ candidateDigest, candidatePath, expectedInstalledDigest: installedDigest, instanceId, packageId: foreignId }),
      (error) => error.code === 'APP_UPDATE_IDENTITY_CHANGED',
    );
  }
});

test('system adapter builds, runs, health-checks, writes routes, and reloads Caddy', async () => {
  const root = await tempDir();
  const routesPath = path.join(root, 'routes.caddy');
  const appPackageRoot = path.join(root, 'packages');
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const packageDir = path.join(appPackageRoot, instanceId, 'installed');
  const commands = [];
  await fsp.mkdir(packageDir, { recursive: true });
  await fsp.writeFile(path.join(packageDir, 'manifest.json'), `${JSON.stringify({ id: 'example-tool', packageFiles: [] })}\n`);
  await fsp.writeFile(path.join(packageDir, 'Dockerfile'), 'FROM scratch\n');
  const packageDigest = digestAppPackage(packageDir);

  const adapter = new SystemAppAdapter({
    appsRoot: root,
    appPackageRoot,
    caddyBinary: 'caddy',
    dockerBinary: 'docker',
    platformRevision: 'f'.repeat(40),
    routesPath,
    async execute(file, args, options = {}) {
      if (args[0] === 'image' && args[1] === 'inspect') throw new Error('No such image');
      commands.push({ args, cwd: options.cwd, file });
    },
    async waitForReady(url, options) {
      commands.push({ args: [url, options.host], file: 'health' });
    },
  });

  const result = await adapter.applyAppService({
    caddyRoutes: 'http://example-tool.mos.home {\n  reverse_proxy http://127.0.0.1:18123\n}\n',
    dockerfile: 'Dockerfile',
    healthHost: 'example-tool:3000',
    healthTarget: 'http://127.0.0.1:18123/health',
    imageTag: 'mos-app-example-tool:0.1.0',
    instanceId,
    environment: { SERVER_HOST: 'http://example-tool.mos.home/' },
    internalPort: 3000,
    loopbackPort: 18123,
    packageDigest,
    packageId: 'example-tool',
    packageVersion: '0.1.0',
    sourceRevision: '0123456789abcdef0123456789abcdef01234567',
    volumes: ['configs:/configs'],
  });

  assert.deepEqual(result.steps, ['built', 'started', 'healthy', 'route-written', 'caddy-reloaded']);
  assert.deepEqual(commands.find((command) => command.file === 'health').args, ['http://127.0.0.1:18123/health', 'example-tool:3000']);
  // build, container stop and rm, network inspect, network create, volume inspect, labeled volume create, run.
  assert.deepEqual(commands.map((command) => command.file), ['docker', 'docker', 'docker', 'docker', 'docker', 'docker', 'docker', 'docker', 'health', 'caddy', '/usr/bin/systemctl']);
  assert.equal(commands[0].cwd, packageDir);
  assert.ok(commands[0].args.includes('mos.package-version=0.1.0'));
  assert.ok(commands[0].args.includes(`mos.package-digest=${packageDigest}`));
  assert.ok(commands[0].args.includes('mos.source-revision=0123456789abcdef0123456789abcdef01234567'));
  // A package with a single service gets its own network like any other, so no
  // app is left on the default bridge where every other app there can reach it.
  assert.deepEqual(commands[3].args.slice(0, 2), ['network', 'inspect']);
  assert.deepEqual(commands[4].args.slice(0, 3), ['network', 'create', '--subnet']);
  assert.equal(commands[4].args.at(-1), 'mos-app-example-tool');
  assert.deepEqual(commands[6].args.slice(0, 2), ['volume', 'create']);
  assert.equal(commands[6].args.at(-1), 'mos-app-example-tool-configs');
  assert.ok(commands[6].args.includes('mos.owned=true'));
  assert.ok(commands[6].args.includes(`mos.instance=${instanceId}`));
  assert.deepEqual(commands[7].args.slice(0, 6), ['run', '--detach', '--name', 'mos-app-example-tool', '--restart', 'unless-stopped']);
  assert.ok(commands[7].args.join(' ').includes('--network mos-app-example-tool --network-alias example-tool'));
  assert.ok(commands[7].args.join(' ').includes('--publish 127.0.0.1:18123:3000'));
  // An app that logs on a loop must not be able to fill the root disk and take
  // the whole suite down; asserted by content rather than position so the next
  // flag added to the run does not break this.
  assert.ok(commands[7].args.join(' ').includes('--log-opt max-size=10m'));
  assert.ok(commands[7].args.join(' ').includes('--stop-timeout 30'), 'every stop gives the app time to save its state');
  assert.ok(commands[7].args.join(' ').includes('--log-opt max-file=3'));
  assert.ok(commands[7].args.includes('SERVER_HOST=http://example-tool.mos.home/'));
  assert.ok(commands[7].args.includes('mos.package-version=0.1.0'));
  assert.ok(commands[7].args.includes(`mos.package-digest=${packageDigest}`));
  assert.ok(commands[7].args.includes('mos.source-revision=0123456789abcdef0123456789abcdef01234567'));
  assert.ok(commands[7].args.includes(`mos.platform-revision=${'f'.repeat(40)}`));
  assert.ok(commands[7].args.includes('mos-app-example-tool-configs:/configs'));
  assert.match(await fsp.readFile(routesPath, 'utf8'), /mos-app-route:start example-tool/u);
  assert.match(await fsp.readFile(routesPath, 'utf8'), /reverse_proxy http:\/\/127\.0\.0\.1:18123/u);
});

// Regression: applyAppServices compared the bare manifest id to the namespaced
// package id, so every external install/enable/restart failed with
// PACKAGE_SNAPSHOT_MISMATCH after its snapshot had already been accepted.
test('system adapter applies runtime for an external app under its namespaced identity', async () => {
  const root = await tempDir();
  const routesPath = path.join(root, 'routes.caddy');
  const appPackageRoot = path.join(root, 'packages');
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const packageId = 'x-abcdef01-community-notes';
  const packageDir = path.join(appPackageRoot, instanceId, 'installed');
  const commands = [];
  await fsp.mkdir(packageDir, { recursive: true });
  await fsp.writeFile(path.join(packageDir, 'manifest.json'), `${JSON.stringify({ id: 'community-notes', packageFiles: [] })}\n`);
  await fsp.writeFile(path.join(packageDir, 'Dockerfile'), 'FROM scratch\n');
  const packageDigest = digestAppPackage(packageDir);

  const adapter = new SystemAppAdapter({
    appsRoot: root,
    appPackageRoot,
    caddyBinary: 'caddy',
    dockerBinary: 'docker',
    routesPath,
    async execute(file, args, options = {}) {
      if (args[0] === 'image' && args[1] === 'inspect') throw new Error('No such image');
      commands.push({ args, cwd: options.cwd, file });
    },
    async waitForReady(url) {
      commands.push({ args: [url], file: 'health' });
    },
  });

  const request = {
    caddyRoutes: `http://community-notes.mos.home {\n  reverse_proxy http://127.0.0.1:18124\n}\n`,
    dockerfile: 'Dockerfile',
    environment: {},
    healthTarget: 'http://127.0.0.1:18124/health',
    imageTag: `mos-app-${packageId}:0.1.0`,
    instanceId,
    internalPort: 3000,
    loopbackPort: 18124,
    packageDigest,
    packageId,
    packageVersion: '0.1.0',
    sourceRevision: '0123456789abcdef0123456789abcdef01234567',
    volumes: [],
  };
  const result = await adapter.applyAppService(request);

  assert.deepEqual(result.steps, ['built', 'started', 'healthy', 'route-written', 'caddy-reloaded']);
  assert.deepEqual(commands[5].args.slice(0, 4), ['run', '--detach', '--name', `mos-app-${packageId}`]);
  assert.match(await fsp.readFile(routesPath, 'utf8'), new RegExp(`mos-app-route:start ${packageId}`, 'u'));

  // The identity check still refuses a snapshot that is not the package the
  // namespaced id claims to manage.
  await assert.rejects(
    () => adapter.applyAppService({ ...request, packageId: 'x-abcdef01-other-notes' }),
    (error) => error.code === 'APP_BUILD_FAILED',
  );
});

test('route updates replace only the matching package block', () => {
  const existing = `# mos-app-route:start first-app
http://first-app.mos.home {
  reverse_proxy http://127.0.0.1:18101
}
# mos-app-route:end first-app
`;

  const next = upsertAppRouteBlock(existing, {
    caddyRoutes: `http://second-app.mos.home {
  reverse_proxy http://127.0.0.1:18102
}
`,
    packageId: 'second-app',
  });

  assert.match(next, /mos-app-route:start first-app/u);
  assert.match(next, /mos-app-route:start second-app/u);
  assert.match(next, /127\.0\.0\.1:18101/u);
  assert.match(next, /127\.0\.0\.1:18102/u);
});

test('route removal deletes only the matching package block', () => {
  const existing = `# mos-app-route:start first-app
http://first-app.mos.home {
  reverse_proxy http://127.0.0.1:18101
}
# mos-app-route:end first-app

# mos-app-route:start second-app
http://second-app.mos.home {
  reverse_proxy http://127.0.0.1:18102
}
# mos-app-route:end second-app
`;

  const next = removeAppRouteBlock(existing, 'second-app');

  assert.match(next, /mos-app-route:start first-app/u);
  assert.doesNotMatch(next, /mos-app-route:start second-app/u);
  assert.match(next, /127\.0\.0\.1:18101/u);
  assert.doesNotMatch(next, /127\.0\.0\.1:18102/u);
});

test('system adapter removes runtime, app route, and app volumes on uninstall', async () => {
  const root = await tempDir();
  const routesPath = path.join(root, 'routes.caddy');
  const commands = [];
  await fsp.writeFile(routesPath, `# mos-app-route:start first-app
http://first-app.mos.home {
  reverse_proxy http://127.0.0.1:18101
}
# mos-app-route:end first-app

# mos-app-route:start second-app
http://second-app.mos.home {
  reverse_proxy http://127.0.0.1:18102
}
# mos-app-route:end second-app
`);

  const adapter = new SystemAppAdapter({
    caddyBinary: 'caddy',
    dockerBinary: 'docker',
    routesPath,
    async execute(file, args, options = {}) {
      if (args[0] === 'image' && args[1] === 'inspect') throw new Error('No such image');
      commands.push({ args, cwd: options.cwd, file });
      if (args[0] === 'ps') return { stdout: 'c1\nc2\n' };
      if (args[0] === 'volume' && args[1] === 'ls') return { stdout: 'mos-app-second-app-data\nmos-app-second-app-cache\n' };
      return { stdout: '' };
    },
  });

  const result = await adapter.removeAppService({ packageId: 'second-app' });

  assert.deepEqual(result.steps, ['stopped', 'volumes-removed', 'route-removed', 'caddy-reloaded']);
  assert.deepEqual(commands.map((command) => [command.file, command.args.slice(0, 3)]), [
    ['docker', ['ps', '-aq', '--filter']],
    ['docker', ['stop', 'c1', 'c2']],
    ['docker', ['rm', '-f', 'c1']],
    ['docker', ['network', 'inspect', '--format']],
    ['docker', ['network', 'rm', 'mos-app-second-app']],
    ['docker', ['volume', 'ls', '-q']],
    ['docker', ['volume', 'rm', 'mos-app-second-app-data']],
    ['docker', ['volume', 'rm', 'mos-app-second-app-cache']],
    ['caddy', ['validate', '--adapter', 'caddyfile']],
    ['/usr/bin/systemctl', ['reload', 'caddy.service']],
  ]);
  assert.equal(commands.some((command) => command.args.includes('rmi')), false);
  const routes = await fsp.readFile(routesPath, 'utf8');
  assert.match(routes, /first-app/u);
  assert.doesNotMatch(routes, /second-app/u);
});

test('an uninstall finishes when the drive record cannot be read, leaving its claims as they were', async () => {
  const root = await tempDir();
  const routesPath = path.join(root, 'routes.caddy');
  await fsp.writeFile(routesPath, '# mos-app-route:start notes\nhttp://notes.mos.home {\n  reverse_proxy http://127.0.0.1:18103\n}\n# mos-app-route:end notes\n');
  const adapter = new SystemAppAdapter({
    caddyBinary: 'caddy',
    dockerBinary: 'docker',
    routesPath,
    async execute(file, args) { return { stdout: args[0] === 'volume' && args[1] === 'ls' ? 'mos-app-notes-data\n' : '' }; },
    storage: { release: () => { throw Object.assign(new Error('storage.json is version 9; this MOS reads version 2.'), { code: 'STORAGE_RECORD_UNREADABLE' }); } },
  });

  const result = await adapter.removeAppService({ packageId: 'notes' });

  assert.deepEqual(result.steps, ['stopped', 'volumes-removed', 'route-removed', 'caddy-reloaded']);
});

test('an uninstall removes the volumes its snapshot names, made before volumes carried labels', async () => {
  const root = await tempDir();
  const instanceId = '12345678-1234-4123-8123-123456789abd';
  await fsp.mkdir(path.join(root, 'packages', instanceId, 'installed'), { recursive: true });
  await fsp.writeFile(path.join(root, 'packages', instanceId, 'installed', 'manifest.json'), JSON.stringify({ id: 'notes', resources: { services: { db: { volumes: ['db-data:/var/lib/db'] }, web: { volumes: ['uploads:/uploads'] } } } }));
  const removed = [];
  const adapter = new SystemAppAdapter({
    appPackageRoot: path.join(root, 'packages'),
    caddyBinary: 'caddy',
    dockerBinary: 'docker',
    routesPath: path.join(root, 'routes.caddy'),
    async execute(file, args) {
      if (args[0] === 'volume' && args[1] === 'inspect') {
        if (args.at(-1) === 'mos-app-notes-uploads') throw new Error('No such volume');
        return { stdout: 'null' };
      }
      if (args[0] === 'volume' && args[1] === 'rm') removed.push(args[2]);
      return { stdout: '' };
    },
  });

  await adapter.removeAppService({ instanceId, packageId: 'notes' });

  assert.deepEqual(removed, ['mos-app-notes-db-data']);
});

test('system adapter stops runtime without removing app routes, volumes or network', async () => {
  const root = await tempDir();
  const routesPath = path.join(root, 'routes.caddy');
  const commands = [];
  await fsp.writeFile(routesPath, `# mos-app-route:start second-app
http://second-app.mos.home {
  reverse_proxy http://127.0.0.1:18102
}
# mos-app-route:end second-app
`);

  const adapter = new SystemAppAdapter({
    dockerBinary: 'docker',
    routesPath,
    async execute(file, args) {
      commands.push({ args, file });
      return { stdout: args[0] === 'ps' ? 'c1\nc2\n' : '' };
    },
  });

  const result = await adapter.stopAppService({ packageId: 'second-app' });

  assert.deepEqual(result.steps, ['stopped']);
  assert.deepEqual(commands.map((command) => command.args), [
    ['ps', '-aq', '--filter', 'label=mos.package=second-app'],
    ['stop', 'c1', 'c2'],
    ['rm', '-f', 'c1', 'c2'],
  ]);
  assert.equal(commands.some((command) => command.args.includes('volume') || command.args.includes('rmi')), false);
  assert.match(await fsp.readFile(routesPath, 'utf8'), /mos-app-route:start second-app/u);
});

test('system adapter runs multi-service packages on a private package network', async () => {
  const root = await tempDir();
  const routesPath = path.join(root, 'routes.caddy');
  const appPackageRoot = path.join(root, 'packages');
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const packageDir = path.join(appPackageRoot, instanceId, 'installed');
  const commands = [];
  await fsp.mkdir(packageDir, { recursive: true });
  await fsp.writeFile(path.join(packageDir, 'manifest.json'), `${JSON.stringify({ id: 'seafile', packageFiles: [] })}\n`);
  await fsp.writeFile(path.join(packageDir, 'Dockerfile'), 'FROM scratch\n');
  const packageDigest = digestAppPackage(packageDir);

  const adapter = new SystemAppAdapter({
    appsRoot: root,
    appPackageRoot,
    caddyBinary: 'caddy',
    dockerBinary: 'docker',
    routesPath,
    async execute(file, args, options = {}) {
      if (args[0] === 'image' && args[1] === 'inspect') throw new Error('No such image');
      commands.push({ args, cwd: options.cwd, file });
    },
    async waitForReady(url) {
      commands.push({ args: [url], file: 'health' });
    },
  });

  await adapter.applyAppServices({
    caddyRoutes: 'http://seafile.mos.home {\n  reverse_proxy http://127.0.0.1:18123\n}\n',
    healthHost: 'seafile',
    healthTarget: 'http://127.0.0.1:18123/api2/ping/',
    instanceId,
    packageDigest,
    packageId: 'seafile',
    packageVersion: '0.1.0',
    sourceRevision: '0123456789abcdef0123456789abcdef01234567',
    services: [
      {
        dockerfile: 'Dockerfile.mysql',
        environment: { MYSQL_ROOT_PASSWORD: 'root-secret' },
        id: 'seafile-mysql',
        imageTag: 'mos-app-seafile-seafile-mysql:0.1.0',
        internalPort: 3306,
        loopbackPort: 18124,
        public: false,
        volumes: ['mysql-data:/var/lib/mysql'],
      },
      {
        dockerfile: 'Dockerfile',
        environment: { SEAFILE_SERVER_HOSTNAME: 'seafile.mos.home' },
        hostAliases: ['home.mos.home', 'office.mos.home'],
        id: 'seafile',
        imageTag: 'mos-app-seafile-seafile:0.1.0',
        internalPort: 80,
        loopbackPort: 18123,
        public: true,
        volumes: ['data:/shared'],
      },
    ],
  });

  const dockerRuns = commands.filter((command) => command.file === 'docker' && command.args[0] === 'run');
  assert.equal(commands.some((command) => command.file === 'docker' && command.args[1] === 'create' && command.args.at(-1) === 'mos-app-seafile'), true);
  assert.equal(commands.some((command) => command.args[0] === 'network' && command.args[1] === 'rm'), false);
  assert.equal(dockerRuns.length, 2);
  assert.ok(dockerRuns[0].args.includes('--network-alias'));
  assert.equal(dockerRuns[0].args.includes('--publish'), false);
  assert.ok(dockerRuns[1].args.includes('127.0.0.1:18123:80'));
  assert.ok(dockerRuns[1].args.includes('mos-app-seafile-data:/shared'));
  assert.equal(dockerRuns[0].args.includes('--add-host'), false);
  const added = dockerRuns[1].args.flatMap((arg, index) => (arg === '--add-host' ? [dockerRuns[1].args[index + 1]] : []));
  assert.deepEqual(added, ['home.mos.home:host-gateway', 'office.mos.home:host-gateway']);
});

test('a service that cannot start takes down the services the same start already ran', async () => {
  const root = await tempDir();
  const appPackageRoot = path.join(root, 'packages');
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const packageDir = path.join(appPackageRoot, instanceId, 'installed');
  const commands = [];
  await fsp.mkdir(packageDir, { recursive: true });
  await fsp.writeFile(path.join(packageDir, 'manifest.json'), `${JSON.stringify({ id: 'pair', packageFiles: [] })}\n`);
  await fsp.writeFile(path.join(packageDir, 'Dockerfile'), 'FROM scratch\n');
  const adapter = new SystemAppAdapter({
    appPackageRoot,
    dockerBinary: 'docker',
    routesPath: path.join(root, 'routes.caddy'),
    async execute(file, args) {
      if (args[0] === 'image' && args[1] === 'inspect') throw new Error('No such image');
      commands.push(args);
      if (args[0] === 'run' && args.includes('mos-app-pair-web:0.1.0')) throw Object.assign(new Error('port is already allocated'), { code: 125 });
    },
  });
  const service = (id, extra) => ({ dockerfile: 'Dockerfile', environment: {}, id, imageTag: `mos-app-pair-${id}:0.1.0`, internalPort: 80, public: false, volumes: [], ...extra });

  await assert.rejects(adapter.applyAppServices({
    caddyRoutes: '',
    healthHost: 'web',
    healthTarget: 'http://127.0.0.1:18123/',
    instanceId,
    packageDigest: digestAppPackage(packageDir),
    packageId: 'pair',
    packageVersion: '0.1.0',
    sourceRevision: '0123456789abcdef0123456789abcdef01234567',
    services: [service('db'), service('web', { loopbackPort: 18123, public: true })],
  }), (error) => error.code === 'APP_RUN_FAILED');

  const lastRun = commands.findLastIndex((args) => args[0] === 'run');
  const removedAfter = commands.slice(lastRun + 1).filter((args) => args[0] === 'rm');
  assert.equal(removedAfter.length, 1);
  assert.equal(removedAfter[0].length, 4);
});

test('system adapter builds an identity-bound update candidate without touching runtime state', async () => {
  const root = await tempDir();
  const appPackageRoot = path.join(root, 'packages');
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const installed = path.join(appPackageRoot, instanceId, 'installed');
  const candidate = path.join(appPackageRoot, instanceId, 'candidate');
  await fsp.mkdir(installed, { recursive: true });
  await fsp.mkdir(candidate, { recursive: true });
  for (const directory of [installed, candidate]) {
    await fsp.writeFile(path.join(directory, 'manifest.json'), `${JSON.stringify({ id: 'example-tool', packageFiles: [] })}\n`);
    await fsp.writeFile(path.join(directory, 'Dockerfile'), 'FROM scratch\n');
  }
  const commands = [];
  const adapter = new SystemAppAdapter({
    appPackageRoot,
    dockerBinary: 'docker',
    async execute(file, args, options = {}) {
      if (args[0] === 'image' && args[1] === 'inspect') throw new Error('No such image');
      commands.push({ args, cwd: options.cwd, file });
    },
  });
  const result = await adapter.buildAppPackageUpdate({
    candidateDigest: digestAppPackage(candidate),
    expectedInstalledDigest: digestAppPackage(installed),
    instanceId,
    packageId: 'example-tool',
    packageVersion: '0.2.0',
    services: [{ dockerfile: 'Dockerfile', id: 'web', imageTag: 'candidate:test' }],
    sourceRevision: 'b'.repeat(40),
  });
  assert.deepEqual(result.steps, ['installed-identity-verified', 'candidate-identity-verified', 'candidate-built']);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].cwd, candidate);
  assert.equal(commands[0].args[0], 'build');
  assert.equal(commands.some((command) => command.args.includes('rm') || command.args.includes('run')), false);
});

test('a missing base image is downloaded before the build and outside its time limit', async () => {
  const root = await tempDir();
  await fsp.writeFile(path.join(root, 'Dockerfile'), 'FROM vendor/app@sha256:aaa AS app\nFROM --platform=linux/amd64 vendor/base:1 AS base\nFROM app\nFROM ${BASE}\nFROM scratch\n');
  const commands = [];
  const present = new Set(['vendor/base:1']);
  const adapter = new SystemAppAdapter({
    dockerBinary: 'docker',
    async execute(file, args, options = {}) {
      commands.push({ args, timeoutMs: options.timeoutMs });
      if (args[0] === 'image' && !present.has(args.at(-1))) throw new Error('No such image');
    },
  });
  const activities = [];
  await adapter.buildServiceImage({ dockerfile: 'Dockerfile', id: 'web', imageTag: 'app:test' }, { cwd: root, labels: { package: 'example-tool' } }, (activity) => activities.push(activity));

  assert.deepEqual(commands.filter((command) => command.args[0] !== 'image').map((command) => command.args.slice(0, 2)), [['pull', 'vendor/app@sha256:aaa'], ['build', '--file']]);
  const [pull, build] = commands.filter((command) => command.args[0] !== 'image');
  assert.ok(pull.timeoutMs > build.timeoutMs);
  assert.ok(build.args.includes('mos.package=example-tool'));
  assert.deepEqual(activities, ['downloading vendor/app@sha256:aaa for service "web"', 'docker build for service "web"']);
});

test('a base image download the registry refuses is tried again, but one that ran out its clock is not', async () => {
  const root = await tempDir();
  await fsp.writeFile(path.join(root, 'Dockerfile'), 'FROM vendor/app@sha256:aaa\n');
  const adapterFailing = (failures) => {
    const pulls = [];
    const pauses = [];
    const adapter = new SystemAppAdapter({
      dockerBinary: 'docker',
      async execute(file, args) {
        if (args[0] === 'image') throw new Error('No such image');
        if (args[0] !== 'pull') return;
        pulls.push(args[1]);
        if (failures.length) throw failures.shift();
      },
      async pause(ms) { pauses.push(ms); },
    });
    return { adapter, pauses, pulls };
  };
  const build = (adapter) => adapter.buildServiceImage({ dockerfile: 'Dockerfile', id: 'web', imageTag: 'app:test' }, { cwd: root, labels: {} }, () => {});
  const busy = () => new CommandFailure('COMMAND_FAILED', { exitCode: 1, output: 'Error response from daemon: 503 The server is busy' });

  const recovers = adapterFailing([busy(), busy()]);
  assert.equal(await build(recovers.adapter), true);
  assert.equal(recovers.pulls.length, 3);
  assert.deepEqual(recovers.pauses, [1_000, 3_000]);

  const stays = adapterFailing([busy(), busy(), busy()]);
  await assert.rejects(build(stays.adapter), /COMMAND_FAILED/u);
  assert.equal(stays.pulls.length, 3);

  const slow = adapterFailing([new CommandFailure('COMMAND_TIMEOUT', { timeoutMs: 1 })]);
  await assert.rejects(build(slow.adapter), /COMMAND_TIMEOUT/u);
  assert.equal(slow.pulls.length, 1);
});

test('an image already built under its tag is reused, not built again', async () => {
  const root = await tempDir();
  await fsp.writeFile(path.join(root, 'Dockerfile'), 'FROM vendor/app@sha256:aaa\n');
  const commands = [];
  const adapter = new SystemAppAdapter({ dockerBinary: 'docker', async execute(file, args) { commands.push(args); } });

  const built = await adapter.buildServiceImage({ dockerfile: 'Dockerfile', id: 'web', imageTag: 'mos-app-example-tool-web:0.1.0-pkg-aaa-src-bbb' }, { cwd: root, labels: {} }, () => {});

  assert.equal(built, false);
  assert.deepEqual(commands, [['image', 'inspect', '--format', '{{.Id}}', 'mos-app-example-tool-web:0.1.0-pkg-aaa-src-bbb']]);
});

test('system adapter restores the installed runtime when an update candidate fails health', async () => {
  const root = await tempDir();
  const appPackageRoot = path.join(root, 'packages');
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const installedDir = path.join(appPackageRoot, instanceId, 'installed');
  const candidateDir = path.join(appPackageRoot, instanceId, 'candidate');
  for (const directory of [installedDir, candidateDir]) {
    await fsp.mkdir(directory, { recursive: true });
    await fsp.writeFile(path.join(directory, 'manifest.json'), `${JSON.stringify({ id: 'example-tool', packageFiles: [] })}\n`);
    await fsp.writeFile(path.join(directory, 'Dockerfile'), 'FROM scratch\n');
  }
  const commands = [];
  let healthCalls = 0;
  const service = (imageTag) => ({ dockerfile: 'Dockerfile', environment: {}, id: 'web', imageTag, internalPort: 3000, loopbackPort: 18123, public: true, volumes: ['data:/data'] });
  const runtime = (directory, imageTag, version) => ({
    caddyRoutes: 'http://example-tool.mos.home {\n  reverse_proxy http://127.0.0.1:18123\n}\n',
    healthTarget: `http://127.0.0.1:18123/${version}`,
    instanceId,
    packageDigest: digestAppPackage(directory),
    packageId: 'example-tool',
    packageVersion: version,
    services: [service(imageTag)],
    sourceRevision: version === '0.2.0' ? 'b'.repeat(40) : 'a'.repeat(40),
  });
  const adapter = new SystemAppAdapter({
    appPackageRoot,
    dockerBinary: 'docker',
    routesPath: path.join(root, 'routes.caddy'),
    async execute(file, args) { commands.push({ args, file }); },
    async waitForReady() { healthCalls += 1; if (healthCalls === 1) throw new Error('candidate unhealthy'); },
  });
  await assert.rejects(
    () => adapter.activateAppPackageUpdate({ candidate: runtime(candidateDir, 'candidate:test', '0.2.0'), installed: runtime(installedDir, 'installed:test', '0.1.0') }),
    (error) => error.code === 'APP_UPDATE_ACTIVATION_FAILED' && error.details.includes('The previous version was restarted and is running again.'),
  );
  const runs = commands.filter((command) => command.args[0] === 'run');
  assert.equal(runs.length, 2);
  assert.equal(runs[0].args.at(-1), 'candidate:test');
  assert.equal(runs[1].args.at(-1), 'installed:test');
  assert.equal(healthCalls, 2);
  assert.ok(runs.every((command) => command.args.includes('mos-app-example-tool-data:/data')));
});

test('system adapter promotes a verified snapshot and retains only one rollback-safe previous snapshot', async () => {
  const root = await tempDir();
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const instanceRoot = path.join(root, 'packages', instanceId);
  for (const [name, version] of [['installed', 'old'], ['candidate', 'new'], ['previous', 'older']]) {
    const directory = path.join(instanceRoot, name);
    await fsp.mkdir(directory, { recursive: true });
    await fsp.writeFile(path.join(directory, 'manifest.json'), `${JSON.stringify({ id: 'example-tool', packageFiles: [], version })}\n`);
  }
  const installedDigest = digestAppPackage(path.join(instanceRoot, 'installed'));
  const candidateDigest = digestAppPackage(path.join(instanceRoot, 'candidate'));
  const adapter = new SystemAppAdapter({ appPackageRoot: path.join(root, 'packages') });
  const result = await adapter.promoteAppPackageUpdate({ candidateDigest, expectedInstalledDigest: installedDigest, instanceId, packageId: 'example-tool', rollbackSafe: true });
  assert.equal(result.previousRetained, true);
  assert.equal(digestAppPackage(path.join(instanceRoot, 'installed')), candidateDigest);
  assert.equal(digestAppPackage(path.join(instanceRoot, 'previous')), installedDigest);
  assert.equal(await fsp.stat(path.join(instanceRoot, 'candidate')).then(() => true, () => false), false);
});

// An instance mid-update: an installed snapshot about to be superseded by a
// candidate, both declaring the services whose images carry their identity.
async function updatableInstance(root, { instanceId, previousImageTags = null } = {}) {
  const instanceRoot = path.join(root, 'packages', instanceId);
  for (const [name, version] of [['installed', '1.0.0'], ['candidate', '2.0.0']]) {
    const directory = path.join(instanceRoot, name);
    await fsp.mkdir(directory, { recursive: true });
    await fsp.writeFile(path.join(directory, 'manifest.json'), `${JSON.stringify({ id: 'example-tool', packageFiles: [], resources: { services: { app: {}, db: {} } }, version })}\n`);
  }
  if (previousImageTags) {
    await fsp.mkdir(path.join(instanceRoot, 'previous'), { recursive: true });
    await fsp.writeFile(path.join(instanceRoot, 'previous-images.json'), `${JSON.stringify({ imageTags: previousImageTags })}\n`);
  }
  return {
    candidateDigest: digestAppPackage(path.join(instanceRoot, 'candidate')),
    installedDigest: digestAppPackage(path.join(instanceRoot, 'installed')),
    instanceRoot,
  };
}

function removedImages(commands) {
  return commands.filter((command) => command.args[0] === 'image' && command.args[1] === 'rm').map((command) => command.args[2]);
}

test('the startup sweep restores an installed snapshot a crash left displaced mid-promotion', async () => {
  const root = await tempDir();
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const { candidateDigest, installedDigest, instanceRoot } = await updatableInstance(root, { instanceId });
  // A kill between the promotion's two renames: the outgoing snapshot is parked
  // under the deterministic displaced name and `installed/` is gone.
  await fsp.rename(path.join(instanceRoot, 'installed'), path.join(instanceRoot, DISPLACED_INSTALLED_DIR));
  const adapter = new SystemAppAdapter({ appPackageRoot: path.join(root, 'packages') });

  assert.equal(await adapter.sweepInterruptedPromotions(), 1);
  assert.equal(digestAppPackage(path.join(instanceRoot, 'installed')), installedDigest);
  assert.equal(fs.existsSync(path.join(instanceRoot, DISPLACED_INSTALLED_DIR)), false);

  // The repaired instance promotes normally on retry.
  await adapter.promoteAppPackageUpdate({ candidateDigest, expectedInstalledDigest: installedDigest, instanceId, packageId: 'example-tool', rollbackSafe: false });
  assert.equal(digestAppPackage(path.join(instanceRoot, 'installed')), candidateDigest);
  assert.equal(fs.existsSync(path.join(instanceRoot, DISPLACED_INSTALLED_DIR)), false);
});

test('a retried promotion reverts and redoes a swap a crash interrupted before snapshot retirement', async () => {
  const root = await tempDir();
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const { candidateDigest, installedDigest, instanceRoot } = await updatableInstance(root, { instanceId });
  // A kill after both renames but before the displaced snapshot was retired:
  // the candidate already sits under `installed/`, the old snapshot is still
  // parked, and Suite Manager never saw the promotion return.
  await fsp.rename(path.join(instanceRoot, 'installed'), path.join(instanceRoot, DISPLACED_INSTALLED_DIR));
  await fsp.rename(path.join(instanceRoot, 'candidate'), path.join(instanceRoot, 'installed'));
  const adapter = new SystemAppAdapter({ appPackageRoot: path.join(root, 'packages') });

  const result = await adapter.promoteAppPackageUpdate({ candidateDigest, expectedInstalledDigest: installedDigest, instanceId, packageId: 'example-tool', rollbackSafe: false });

  assert.ok(result.steps.includes('snapshot-promoted'));
  assert.equal(digestAppPackage(path.join(instanceRoot, 'installed')), candidateDigest);
  assert.equal(fs.existsSync(path.join(instanceRoot, DISPLACED_INSTALLED_DIR)), false);
  assert.equal(fs.existsSync(path.join(instanceRoot, 'candidate')), false);
});

test('system adapter reclaims the images of a package no snapshot refers to any more', async () => {
  const root = await tempDir();
  const commands = [];
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const { candidateDigest, installedDigest } = await updatableInstance(root, { instanceId });
  const adapter = new SystemAppAdapter({ appPackageRoot: path.join(root, 'packages'), dockerBinary: 'docker', async execute(file, args) { commands.push({ args, file }); } });
  const revision = 'c'.repeat(40);
  const result = await adapter.promoteAppPackageUpdate({ candidateDigest, expectedInstalledDigest: installedDigest, installedSourceRevision: revision, instanceId, packageId: 'example-tool', rollbackSafe: false });
  const fragment = (value) => value.replace(/^sha256:/u, '').slice(0, 12);
  assert.equal(result.imagesReclaimed, 2);
  assert.ok(result.steps.includes('superseded-images-reclaimed'));
  // Every service of the outgoing package, and nothing belonging to the
  // candidate that now serves traffic.
  assert.deepEqual(removedImages(commands).sort(), [
    `mos-app-example-tool-app:1.0.0-pkg-${fragment(installedDigest)}-src-${fragment(revision)}`,
    `mos-app-example-tool-db:1.0.0-pkg-${fragment(installedDigest)}-src-${fragment(revision)}`,
  ].sort());
  assert.equal(removedImages(commands).some((tag) => tag.includes(fragment(candidateDigest))), false);
});

test('system adapter never forces out an image a container still uses', async () => {
  const root = await tempDir();
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const { candidateDigest, installedDigest, instanceRoot } = await updatableInstance(root, { instanceId });
  const adapter = new SystemAppAdapter({
    appPackageRoot: path.join(root, 'packages'),
    dockerBinary: 'docker',
    // What docker does when an image is still referenced. Reclamation is
    // caretaking after a committed update, so it must not undo the promotion.
    async execute(file, args) { if (args[1] === 'rm') throw new Error('image is being used by running container'); },
  });
  const result = await adapter.promoteAppPackageUpdate({ candidateDigest, expectedInstalledDigest: installedDigest, installedSourceRevision: 'c'.repeat(40), instanceId, packageId: 'example-tool', rollbackSafe: false });
  assert.equal(result.imagesReclaimed, 0);
  assert.equal(result.steps.includes('superseded-images-reclaimed'), false);
  assert.equal(digestAppPackage(path.join(instanceRoot, 'installed')), candidateDigest);
});

test('a rollback-safe update keeps its predecessor images and reclaims the generation it evicts', async () => {
  const root = await tempDir();
  const commands = [];
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const evicted = `mos-app-example-tool-app:0.9.0-pkg-${'9'.repeat(12)}-src-${'8'.repeat(12)}`;
  const { candidateDigest, installedDigest, instanceRoot } = await updatableInstance(root, { instanceId, previousImageTags: [evicted] });
  const adapter = new SystemAppAdapter({ appPackageRoot: path.join(root, 'packages'), dockerBinary: 'docker', async execute(file, args) { commands.push({ args, file }); } });
  const revision = 'c'.repeat(40);
  const result = await adapter.promoteAppPackageUpdate({ candidateDigest, expectedInstalledDigest: installedDigest, installedSourceRevision: revision, instanceId, packageId: 'example-tool', rollbackSafe: true });
  assert.equal(result.previousRetained, true);
  // The retained snapshot's images have to survive for it to be worth retaining;
  // only the generation it displaced is reclaimed.
  assert.deepEqual(removedImages(commands), [evicted]);
  const fragment = (value) => value.replace(/^sha256:/u, '').slice(0, 12);
  const recorded = JSON.parse(await fsp.readFile(path.join(instanceRoot, 'previous-images.json'), 'utf8'));
  assert.deepEqual(recorded.imageTags, [
    `mos-app-example-tool-app:1.0.0-pkg-${fragment(installedDigest)}-src-${fragment(revision)}`,
    `mos-app-example-tool-db:1.0.0-pkg-${fragment(installedDigest)}-src-${fragment(revision)}`,
  ]);
});

test('a promotion from a Suite Manager that cannot name superseded images reclaims nothing', async () => {
  const root = await tempDir();
  const commands = [];
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const { candidateDigest, installedDigest, instanceRoot } = await updatableInstance(root, { instanceId });
  const adapter = new SystemAppAdapter({ appPackageRoot: path.join(root, 'packages'), dockerBinary: 'docker', async execute(file, args) { commands.push({ args, file }); } });
  const result = await adapter.promoteAppPackageUpdate({ candidateDigest, expectedInstalledDigest: installedDigest, instanceId, packageId: 'example-tool', rollbackSafe: false });
  // Leaking an image is the acceptable outcome here; refusing the promotion
  // after the candidate is already serving traffic is not.
  assert.equal(result.imagesReclaimed, 0);
  assert.deepEqual(removedImages(commands), []);
  assert.equal(digestAppPackage(path.join(instanceRoot, 'installed')), candidateDigest);
});

test('a tampered retained-image record cannot reclaim images outside the package namespace', async () => {
  const root = await tempDir();
  const commands = [];
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const mine = `mos-app-example-tool-app:0.9.0-pkg-${'9'.repeat(12)}-src-${'8'.repeat(12)}`;
  const { candidateDigest, installedDigest } = await updatableInstance(root, {
    instanceId,
    previousImageTags: ['postgres:16', 'mos-suite-manager:latest', '--force', mine],
  });
  const adapter = new SystemAppAdapter({ appPackageRoot: path.join(root, 'packages'), dockerBinary: 'docker', async execute(file, args) { commands.push({ args, file }); } });
  await adapter.promoteAppPackageUpdate({ candidateDigest, expectedInstalledDigest: installedDigest, installedSourceRevision: 'c'.repeat(40), instanceId, packageId: 'example-tool', rollbackSafe: true });
  // Only names this agent could have produced itself are ever handed to docker.
  assert.deepEqual(removedImages(commands), [mine]);
});

test('a rolled-back update reclaims the images of the candidate it abandoned', async () => {
  const root = await tempDir();
  const appPackageRoot = path.join(root, 'packages');
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const installedDir = path.join(appPackageRoot, instanceId, 'installed');
  const candidateDir = path.join(appPackageRoot, instanceId, 'candidate');
  for (const [directory, version] of [[installedDir, '1.0.0'], [candidateDir, '2.0.0']]) {
    await fsp.mkdir(directory, { recursive: true });
    await fsp.writeFile(path.join(directory, 'manifest.json'), `${JSON.stringify({ id: 'example-tool', packageFiles: [], version })}\n`);
  }
  const commands = [];
  const candidateImage = `mos-app-example-tool-web:2.0.0-pkg-${'a'.repeat(12)}-src-${'b'.repeat(12)}`;
  const installedImage = `mos-app-example-tool-web:1.0.0-pkg-${'c'.repeat(12)}-src-${'d'.repeat(12)}`;
  const runtime = (directory, imageTag, version) => ({
    caddyRoutes: 'http://example-tool.mos.home {\n  reverse_proxy http://127.0.0.1:18123\n}\n',
    healthTarget: `http://127.0.0.1:18123/${version}`,
    instanceId,
    packageDigest: digestAppPackage(directory),
    packageId: 'example-tool',
    packageVersion: version,
    services: [{ dockerfile: 'Dockerfile', environment: {}, id: 'web', imageTag, internalPort: 3000, loopbackPort: 18123, public: true, volumes: ['data:/data'] }],
    sourceRevision: 'b'.repeat(40),
  });
  const adapter = new SystemAppAdapter({
    appPackageRoot,
    dockerBinary: 'docker',
    routesPath: path.join(root, 'routes.caddy'),
    async execute(file, args) { commands.push({ args, file }); },
    async waitForReady() {},
  });

  const result = await adapter.rollbackAppPackageUpdate({
    candidate: runtime(candidateDir, candidateImage, '2.0.0'),
    installed: runtime(installedDir, installedImage, '1.0.0'),
  });

  assert.ok(result.steps.includes('candidate-images-reclaimed'));
  // The candidate never became installed and is not coming back, but the
  // runtime that just came back keeps the image it is running from.
  assert.deepEqual(removedImages(commands), [candidateImage]);
});

const fragment = (value) => String(value).replace(/^sha256:/u, '').slice(0, 12);
const imageFor = (serviceId, packageDigest, revision) => `mos-app-example-tool-${serviceId}:1.0.0-pkg-${fragment(packageDigest)}-src-${fragment(revision)}`;

// An app being uninstalled: its installed snapshot on disk, a route to drop, and
// an agent that records what it asked docker to do.
async function uninstallableInstance(root, { instanceId, previousImageTags = null } = {}) {
  const routesPath = path.join(root, 'routes.caddy');
  await fsp.writeFile(routesPath, `# mos-app-route:start example-tool
http://example-tool.mos.home {
  reverse_proxy http://127.0.0.1:18123
}
# mos-app-route:end example-tool
`);
  const commands = [];
  const { installedDigest, instanceRoot } = await updatableInstance(root, { instanceId, previousImageTags });
  const adapter = new SystemAppAdapter({
    appPackageRoot: path.join(root, 'packages'),
    caddyBinary: 'caddy',
    dockerBinary: 'docker',
    routesPath,
    async execute(file, args) {
      commands.push({ args, file });
      return { stdout: '' };
    },
  });
  return { adapter, commands, installedDigest, instanceRoot };
}

test('an uninstall reclaims its app images and the snapshot directory that outlives the instance', async () => {
  const root = await tempDir();
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const revision = 'e'.repeat(40);
  const { adapter, commands, installedDigest, instanceRoot } = await uninstallableInstance(root, { instanceId });

  const result = await adapter.removeAppService({ installedSourceRevision: revision, instanceId, packageId: 'example-tool' });

  assert.equal(result.imagesReclaimed, 2);
  assert.deepEqual(removedImages(commands), [imageFor('app', installedDigest, revision), imageFor('db', installedDigest, revision)]);
  assert.ok(result.steps.includes('snapshot-removed'));
  // The instance row is deleted the moment this returns, so a directory left
  // here would be unreachable for the rest of the host's life.
  assert.equal(fs.existsSync(instanceRoot), false);
});

test('an uninstall reclaims the generation its app kept for rollback', async () => {
  const root = await tempDir();
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const revision = 'e'.repeat(40);
  const retained = `mos-app-example-tool-app:0.9.0-pkg-${'a'.repeat(12)}-src-${'b'.repeat(12)}`;
  const { adapter, commands, installedDigest } = await uninstallableInstance(root, { instanceId, previousImageTags: [retained] });

  const result = await adapter.removeAppService({ installedSourceRevision: revision, instanceId, packageId: 'example-tool' });

  // Nothing is rolling back to a package that is being uninstalled.
  assert.equal(result.imagesReclaimed, 3);
  assert.deepEqual(removedImages(commands), [imageFor('app', installedDigest, revision), imageFor('db', installedDigest, revision), retained]);
});

test('an uninstall never reclaims images for a package its snapshot is not', async () => {
  const root = await tempDir();
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const retained = `mos-app-other-app-app:0.9.0-pkg-${'a'.repeat(12)}-src-${'b'.repeat(12)}`;
  const { adapter, commands, instanceRoot } = await uninstallableInstance(root, { instanceId, previousImageTags: [retained] });

  const result = await adapter.removeAppService({ installedSourceRevision: 'e'.repeat(40), instanceId, packageId: 'other-app' });

  // The snapshot holds example-tool, so nothing here can name an image of the
  // app the caller claims to be uninstalling except the tags it recorded itself.
  assert.deepEqual(removedImages(commands), [retained]);
  assert.equal(result.imagesReclaimed, 1);
  assert.equal(fs.existsSync(instanceRoot), false);
});

test('after a restore, the images and networks of apps the restored state does not hold are reclaimed', async () => {
  const root = await tempDir();
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const revision = 'e'.repeat(40);
  const retained = `mos-app-example-tool-app:0.9.0-pkg-${'a'.repeat(12)}-src-${'b'.repeat(12)}`;
  const { adapter, commands, installedDigest } = await uninstallableInstance(root, { instanceId, previousImageTags: [retained] });
  const removedApp = `mos-app-immich-server:2.0.0-pkg-${'1'.repeat(12)}-src-${'2'.repeat(12)}`;
  adapter.execute = async (file, args) => {
    commands.push({ args, file });
    if (args[0] === 'image' && args[1] === 'ls') {
      return { stdout: [imageFor('app', installedDigest, revision), imageFor('db', installedDigest, revision), retained, removedApp, 'postgres:16', 'mos-suite-manager:latest'].join('\n') };
    }
    if (args[0] === 'network' && args[1] === 'ls') return { stdout: 'mos-app-example-tool\nmos-app-immich\nmos-app-\n' };
    return { stdout: '' };
  };

  const result = await adapter.reclaimOrphanedRuntime([{ installedSourceRevision: revision, instanceId, packageId: 'example-tool' }]);

  assert.deepEqual(removedImages(commands), [removedApp]);
  assert.deepEqual(commands.filter(({ args }) => args[0] === 'network' && args[1] === 'rm').map(({ args }) => args[2]), ['mos-app-immich']);
  assert.deepEqual(result, { imagesReclaimed: 1, networksRemoved: 1 });
});

test('an uninstall survives an image docker will not remove', async () => {
  const root = await tempDir();
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const { adapter, instanceRoot } = await uninstallableInstance(root, { instanceId });
  adapter.execute = async (file, args) => {
    if (args[0] === 'image' && args[1] === 'rm') throw new Error('image is being used by running container');
    return { stdout: '' };
  };

  const result = await adapter.removeAppService({ installedSourceRevision: 'e'.repeat(40), instanceId, packageId: 'example-tool' });

  assert.equal(result.imagesReclaimed, 0);
  assert.ok(result.steps.includes('stopped'));
  assert.equal(fs.existsSync(instanceRoot), false);
});

test('system adapter checks app health with a short refresh budget', async () => {
  const calls = [];
  const adapter = new SystemAppAdapter({
    async waitForReady(url, options) {
      calls.push({ options, url });
    },
  });

  const result = await adapter.checkAppHealth({ healthHost: 'example-tool:3000', healthTarget: 'http://127.0.0.1:18123/health' });

  assert.equal(result.status, 'healthy');
  assert.deepEqual(calls, [{
    options: { deadlineMs: HEALTH_REFRESH_TIMEOUT_MS, host: 'example-tool:3000' },
    url: 'http://127.0.0.1:18123/health',
  }]);
});

test('container states carry when each app last started its containers', async () => {
  const adapter = new SystemAppAdapter({
    dockerBinary: 'docker',
    async executeCapture(file, args) {
      if (args[0] === 'ps') return 'a1\nb2\nc3\n';
      return [
        'seafile running 2026-12-16T01:00:05.123456789Z',
        'seafile running 2026-12-16T01:00:09.000000001Z',
        'memos exited 2026-12-15T22:00:00.000000000Z',
      ].join('\n');
    },
  });

  assert.deepEqual(await adapter.containerStates(), {
    startedAt: { memos: '2026-12-15T22:00:00.000000000Z', seafile: '2026-12-16T01:00:09.000000001Z' },
    states: { memos: ['exited'], seafile: ['running', 'running'] },
  });
});

test('container states of a server with no apps ask Docker once', async () => {
  const calls = [];
  const adapter = new SystemAppAdapter({ dockerBinary: 'docker', async executeCapture(file, args) { calls.push(args[0]); return ''; } });
  assert.deepEqual(await adapter.containerStates(), { startedAt: {}, states: {} });
  assert.deepEqual(calls, ['ps']);
});

function connectAdapter(attached) {
  const commands = [];
  const adapter = new SystemAppAdapter({
    dockerBinary: 'docker',
    async execute(file, args) { commands.push({ args, file }); },
    async executeCapture(file, args) {
      commands.push({ args, file });
      return attached;
    },
  });
  return { adapter, commands };
}

test('system adapter joins a plugin to the network the main app already holds', async () => {
  const { adapter, commands } = connectAdapter('mos-app-seafile-seafile mos-app-seafile-mysql mos-app-seafile-memcached');

  const result = await adapter.connectPackageNetwork({
    holderPackageId: 'seafile',
    holderServiceCount: 3,
    holderServices: ['seafile', 'mysql', 'memcached'],
    joinerPackageId: 'onlyoffice',
    joinerServiceCount: 1,
    joinerServices: ['onlyoffice'],
  });

  assert.deepEqual(result.steps, ['network-connected']);
  // The main app's own containers are read and left alone: they joined this
  // network when they started, and re-attaching a running app would drop the
  // network out from under it for as long as the reconnect takes.
  assert.deepEqual(commands.map((command) => command.args), [
    ['network', 'inspect', '--format', '{{.Name}}', 'mos-app-seafile'],
    ['network', 'inspect', '--format', '{{range .Containers}}{{.Name}} {{end}}', 'mos-app-seafile'],
    ['network', 'connect', '--alias', 'onlyoffice', 'mos-app-seafile', 'mos-app-onlyoffice'],
  ]);
});

// The direction is the whole point: a network held by the app that is useless
// without the other would be removed together with it, taking a working app's
// network with it. The plugin joins, so uninstalling the plugin leaves the app it
// was a plugin for exactly as it was.
test('system adapter joins a single-service plugin to the main app network', async () => {
  const { adapter, commands } = connectAdapter('mos-app-paperless-ngx-paperless mos-app-paperless-ngx-broker');

  const result = await adapter.connectPackageNetwork({
    holderPackageId: 'paperless-ngx',
    holderServiceCount: 2,
    holderServices: ['paperless', 'broker'],
    joinerPackageId: 'x-6b3c113c-epson2paperless',
    joinerServiceCount: 1,
    joinerServices: ['epson2paperless'],
  });

  assert.deepEqual(result.steps, ['network-connected']);
  assert.deepEqual(commands.map((command) => command.args), [
    ['network', 'inspect', '--format', '{{.Name}}', 'mos-app-paperless-ngx'],
    ['network', 'inspect', '--format', '{{range .Containers}}{{.Name}} {{end}}', 'mos-app-paperless-ngx'],
    ['network', 'connect', '--alias', 'x-6b3c113c-epson2paperless', '--alias', 'epson2paperless', 'mos-app-paperless-ngx', 'mos-app-x-6b3c113c-epson2paperless'],
  ]);
});

// A main app whose containers were started before packages had their own networks
// is on no network of its own, so the connect attaches it as well rather than
// leaving the plugin alone on a network with nothing on it to reach.
test('system adapter attaches the main app when it is not on its own network yet', async () => {
  const { adapter, commands } = connectAdapter('');

  await adapter.connectPackageNetwork({
    holderPackageId: 'paperless-ngx',
    holderServiceCount: 2,
    holderServices: ['paperless', 'broker'],
    joinerPackageId: 'x-6b3c113c-epson2paperless',
    joinerServiceCount: 1,
    joinerServices: ['epson2paperless'],
  });

  assert.deepEqual(commands.map((command) => command.args), [
    ['network', 'inspect', '--format', '{{.Name}}', 'mos-app-paperless-ngx'],
    ['network', 'inspect', '--format', '{{range .Containers}}{{.Name}} {{end}}', 'mos-app-paperless-ngx'],
    ['network', 'connect', '--alias', 'paperless-ngx', '--alias', 'paperless', 'mos-app-paperless-ngx', 'mos-app-paperless-ngx-paperless'],
    ['network', 'connect', '--alias', 'paperless-ngx', '--alias', 'broker', 'mos-app-paperless-ngx', 'mos-app-paperless-ngx-broker'],
    ['network', 'connect', '--alias', 'x-6b3c113c-epson2paperless', '--alias', 'epson2paperless', 'mos-app-paperless-ngx', 'mos-app-x-6b3c113c-epson2paperless'],
  ]);
});

function networkAdapter({ exists = false, interfaces = {}, refuse, routes = '' }) {
  const creates = [];
  const adapter = new SystemAppAdapter({
    dockerBinary: 'docker',
    networkInterfaces: () => interfaces,
    readRoutes: () => routes,
    async execute(file, args) {
      creates.push(args);
      const answer = refuse(args, creates.length);
      if (answer) throw Object.assign(new Error('COMMAND_FAILED'), { output: answer });
    },
    async executeCapture() {
      if (!exists) throw new Error('COMMAND_FAILED');
      return 'mos-app-memos';
    },
  });
  return { adapter, creates };
}

test('an app network moves past a subnet another network already holds', async () => {
  const { adapter, creates } = networkAdapter({ refuse: (_, attempt) => (attempt === 1 ? 'Error response from daemon: Pool overlaps with other one on this address space' : '') });

  await adapter.ensurePackageNetwork('mos-app-memos');

  assert.equal(creates.length, 2);
  assert.notEqual(creates[0][3], creates[1][3]);
  assert.match(creates[1][3], /^172\.16\.\d+\.0\/24$/u);
});

test('an app network Docker cannot create fails the install with Docker\'s reason', async () => {
  const { adapter, creates } = networkAdapter({ refuse: () => 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock' });

  await assert.rejects(() => adapter.ensurePackageNetwork('mos-app-memos'), (error) => /Cannot connect/u.test(error.output));
  assert.equal(creates.length, 1);
});

test('an existing app network is kept as it is', async () => {
  const { adapter, creates } = networkAdapter({ exists: true, refuse: () => '' });

  await adapter.ensurePackageNetwork('mos-app-memos');

  assert.deepEqual(creates, []);
});

const ROUTE_HEADER = 'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT';

test('the route table is read from the kernel\'s little-endian hex, without routes wider than /8', () => {
  const ranges = parseRouteTable([
    ROUTE_HEADER,
    'eth0\t00000000\t011EA8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0',
    'tun0\t00000000\t0100080A\t0003\t0\t0\t0\t00000080\t0\t0\t0',
    'eth0\t001EA8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0',
    'eth0\t0014A8C0\t011EA8C0\t0003\t0\t0\t0\t00FFFFFF\t0\t0\t0',
    'eth0\t0000000A\t011EA8C0\t0003\t0\t0\t0\t000000FF\t0\t0\t0',
  ].join('\n'));

  const toCidr = ({ end, start }) => `${[24, 16, 8, 0].map((shift) => Math.floor(start / 2 ** shift) % 256).join('.')}/${32 - Math.log2(end - start + 1)}`;
  assert.deepEqual(ranges.map(toCidr), ['192.168.30.0/24', '192.168.20.0/24', '10.0.0.0/8']);
});

test('app networks are offered from 172.16/12 first, then 192.168/16, then 10/8', () => {
  const offered = [];
  for (const subnet of packageSubnets()) offered.push(subnet);

  assert.equal(offered.length, 4096 + 256 + 65536);
  assert.deepEqual(offered.slice(0, 2), ['172.16.0.0/24', '172.16.1.0/24']);
  assert.equal(offered[4095], '172.31.255.0/24');
  assert.equal(offered[4096], '192.168.0.0/24');
  assert.equal(offered[4096 + 256], '10.0.0.0/24');
  assert.equal(offered.at(-1), '10.255.255.0/24');
});

test('an app network skips the ranges of the server\'s interfaces and of the networks it routes to', async () => {
  const { adapter, creates } = networkAdapter({
    interfaces: { eth0: [{ address: '172.16.0.10', cidr: '172.16.0.10/23', family: 'IPv4', internal: false }] },
    refuse: () => '',
    routes: [ROUTE_HEADER, 'eth0\t000210AC\t010010AC\t0003\t0\t0\t0\t00FFFFFF\t0\t0\t0'].join('\n'),
  });

  await adapter.ensurePackageNetwork('mos-app-memos');

  assert.deepEqual(creates.map((args) => args[3]), ['172.16.3.0/24']);
});

test('an app network moves on to 192.168/16 when the server\'s network covers all of 172.16/12', async () => {
  const { adapter, creates } = networkAdapter({
    interfaces: { eth0: [{ address: '172.20.0.5', cidr: '172.20.0.5/12', family: 'IPv4', internal: false }] },
    refuse: () => '',
    routes: [ROUTE_HEADER, 'eth0\t0000A8C0\t010010AC\t0003\t0\t0\t0\t00FFFFFF\t0\t0\t0'].join('\n'),
  });

  await adapter.ensurePackageNetwork('mos-app-memos');

  assert.deepEqual(creates.map((args) => args[3]), ['192.168.1.0/24']);
});

// Ownership from birth: volumes are created explicitly with MOS labels before
// `docker run` can create them unlabeled as a side effect, and a volume still
// bound to a different installation refuses the install instead of silently
// pairing fresh credentials with another installation's data.
test('system adapter creates labeled app volumes and refuses stale data from another installation', async () => {
  const commands = [];
  const adapter = new SystemAppAdapter({
    dockerBinary: 'docker',
    async execute(file, args) { commands.push({ args, file }); },
    async executeCapture(file, args) {
      commands.push({ args, file });
      if (args[1] === 'inspect' && args.at(-1) === 'mos-app-example-tool-data') {
        return JSON.stringify({ 'mos.instance': 'other-installation', 'mos.owned': 'true', 'mos.package': 'example-tool' });
      }
      throw new Error('COMMAND_FAILED');
    },
  });

  await adapter.ensureAppVolumes({ instanceId: 'aaaa-1111', packageId: 'fresh-app', services: [{ volumes: ['data:/data', 'cache:/cache'] }] });
  const creates = commands.filter((command) => command.args[0] === 'volume' && command.args[1] === 'create');
  assert.deepEqual(creates.map((command) => command.args.at(-1)), ['mos-app-fresh-app-data', 'mos-app-fresh-app-cache']);
  assert.ok(creates[0].args.includes('mos.owned=true'));
  assert.ok(creates[0].args.includes('mos.instance=aaaa-1111'));
  assert.ok(creates[0].args.includes('mos.package=fresh-app'));
  assert.ok(creates[0].args.includes('mos.resource=docker-volume:mos-app-fresh-app-data'));

  await assert.rejects(
    () => adapter.ensureAppVolumes({ instanceId: 'bbbb-2222', packageId: 'example-tool', services: [{ volumes: ['data:/data'] }] }),
    (error) => error.code === 'APP_VOLUME_STALE',
  );

  // An unlabeled volume (created before ownership labels existed) stays
  // accepted: no binding, no refusal, no create.
  const before = commands.length;
  const legacyAdapter = new SystemAppAdapter({
    dockerBinary: 'docker',
    async execute(file, args) { commands.push({ args, file }); },
    async executeCapture() { return 'null'; },
  });
  await legacyAdapter.ensureAppVolumes({ instanceId: 'cccc-3333', packageId: 'legacy-app', services: [{ volumes: ['data:/data'] }] });
  assert.equal(commands.slice(before).some((command) => command.args[1] === 'create'), false);
});

// The update and rollback paths start containers through their own call rather
// than through applyAppService, so the log caps have to be asserted here too:
// an app that escaped them on update would fill the root disk just as well.
test('containers started by the update path carry the same log caps', async () => {
  const root = await tempDir();
  const commands = [];
  const adapter = new SystemAppAdapter({
    appsRoot: root,
    appPackageRoot: path.join(root, 'packages'),
    caddyBinary: 'caddy',
    dockerBinary: 'docker',
    routesPath: path.join(root, 'routes.caddy'),
    async execute(file, args) { commands.push({ args, file }); },
  });

  await adapter.startPackageContainers({
    instanceId: '12345678-1234-4123-8123-123456789abc',
    packageDigest: `sha256:${'a'.repeat(64)}`,
    packageId: 'example-tool',
    packageVersion: '0.2.0',
    services: [{ environment: {}, id: 'app', imageTag: 'mos-app-example-tool:0.2.0', internalPort: 3000, loopbackPort: 18123, public: true, volumes: [] }],
    sourceRevision: '0123456789abcdef0123456789abcdef01234567',
  });

  const run = commands.find((command) => command.args[0] === 'run');
  assert.ok(run, 'expected the update path to start a container');
  assert.ok(run.args.join(' ').includes('--log-opt max-size=10m'));
  assert.ok(run.args.join(' ').includes('--log-opt max-file=3'));
});

// A stand-in for the docker CLI, run through the real command runner so these
// tests exercise the actual capture, bounding, and masking path rather than a
// stub. `run` prints a long pull log, echoes its own argv the way a misbehaving
// tool might, and fails on a port clash; `inspect` and `logs` answer for a
// container that exited after printing a credential it was given.
const FAKE_DOCKER = String.raw`
const [command, ...rest] = process.argv.slice(2);
if (command === 'run' && process.env.FAKE_DOCKER_RUN !== 'ok') {
  for (let index = 0; index < 200; index += 1) process.stdout.write('layer ' + index + ' pulled\n');
  process.stderr.write('argv: ' + process.argv.slice(2).join(' ') + '\n');
  process.stderr.write('docker: Error response from daemon: Bind for 127.0.0.1:18123 failed: port is already allocated.\n');
  process.exitCode = 125;
} else if (command === 'inspect') {
  process.stdout.write(JSON.stringify({ Error: '', ExitCode: 1, OOMKilled: false, Status: 'exited' }) + '\n');
} else if (command === 'logs') {
  process.stdout.write('connecting to db as app with password hunter2hunter2\n');
  process.stderr.write('FATAL: database "app" does not exist\n');
} else if (command === 'volume' && rest[0] === 'inspect') {
  process.exitCode = 1;
}
`;

async function realRunnerAdapter(root, { env = {}, waitForReady } = {}) {
  const { runCommand } = require('../lib/command-output.cjs');
  const fakeDocker = path.join(root, 'fake-docker.cjs');
  await fsp.writeFile(fakeDocker, FAKE_DOCKER);
  const appPackageRoot = path.join(root, 'packages');
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const packageDir = path.join(appPackageRoot, instanceId, 'installed');
  await fsp.mkdir(packageDir, { recursive: true });
  await fsp.writeFile(path.join(packageDir, 'manifest.json'), `${JSON.stringify({ id: 'example-tool', packageFiles: [] })}\n`);
  await fsp.writeFile(path.join(packageDir, 'Dockerfile'), 'FROM scratch\n');
  const adapter = new SystemAppAdapter({
    appPackageRoot,
    dockerBinary: 'docker',
    routesPath: path.join(root, 'routes.caddy'),
    execute: (file, args, options = {}) => runCommand(process.execPath, [fakeDocker, ...args], { ...options, env: { ...process.env, ...env } }),
    ...(waitForReady ? { waitForReady } : {}),
  });
  const request = {
    caddyRoutes: 'http://example-tool.mos.home {\n  reverse_proxy http://127.0.0.1:18123\n}\n',
    dockerfile: 'Dockerfile',
    environment: { API_TOKEN: 'tok-0123456789abcdef', DB_PASSWORD: 'hunter2hunter2', SERVER_HOST: 'http://example-tool.mos.home/' },
    healthHost: 'example-tool:3000',
    healthTarget: 'http://127.0.0.1:18123/health',
    imageTag: 'mos-app-example-tool:0.1.0',
    instanceId,
    internalPort: 3000,
    loopbackPort: 18123,
    packageDigest: digestAppPackage(packageDir),
    packageId: 'example-tool',
    packageVersion: '0.1.0',
    sourceRevision: '0123456789abcdef0123456789abcdef01234567',
    volumes: [],
  };
  return { adapter, request };
}

test('a docker run that finds its port taken names the port, and reports the output bounded and never the command line', async () => {
  const { adapter, request } = await realRunnerAdapter(await tempDir());

  const error = await adapter.applyAppService(request).then(() => null, (failure) => failure);

  assert.equal(error.code, 'APP_PORT_TAKEN');
  assert.equal(error.port, 18123);
  assert.equal(error.details[0], 'docker run for service "example-tool" exited with code 125.');
  const report = error.details.join('\n');
  assert.match(report, /port is already allocated/u);
  assert.match(report, /\[\d+ earlier lines omitted\]/u);
  assert.equal(report.includes('layer 0 pulled'), false);
  // The run echoed its argv, so the only thing standing between the secrets on
  // it and the operation record is the agent's own masking.
  assert.equal(report.includes('hunter2hunter2'), false);
  assert.equal(report.includes('tok-0123456789abcdef'), false);
  assert.match(report, /DB_PASSWORD=\[redacted\]/u);
  assert.match(report, /SERVER_HOST=http:\/\/example-tool\.mos\.home\//u);
});

test('a health failure is explained from the containers themselves, with their log masked', async () => {
  const timeout = Object.assign(new Error('HEALTH_TIMEOUT'), { lastProbe: 'ECONNREFUSED', waitedMs: 90_000 });
  const { adapter, request } = await realRunnerAdapter(await tempDir(), {
    env: { FAKE_DOCKER_RUN: 'ok' },
    async waitForReady() { throw timeout; },
  });

  const error = await adapter.applyAppService(request).then(() => null, (failure) => failure);

  assert.equal(error.code, 'APP_HEALTH_FAILED');
  assert.equal(error.details[0], 'No healthy answer from http://127.0.0.1:18123/health in 1 minute 30 seconds; the last probe got: ECONNREFUSED.');
  assert.match(error.details[1], /^Container mos-app-example-tool exited with code 1\.\nIts last log lines:\n/u);
  assert.match(error.details[1], /FATAL: database "app" does not exist/u);
  assert.match(error.details[1], /password \[redacted\]/u);
  assert.equal(error.details.join('\n').includes('hunter2hunter2'), false);
});

test('a crash loop ends the health wait at once instead of at its deadline', async () => {
  const started = Date.now();
  const error = await waitForHttp('http://127.0.0.1:9/', {
    crashCheckMs: 0,
    host: 'example-tool:3000',
    crashed: async () => 'Container mos-app-example-tool has crashed and restarted 10 times',
  }).then(() => null, (failure) => failure);

  assert.equal(error.message, 'APP_CRASHED');
  assert.equal(error.crash, 'Container mos-app-example-tool has crashed and restarted 10 times');
  assert.equal(error.lastProbe, 'ECONNREFUSED');
  assert.ok(Date.now() - started < HEALTH_TIMEOUT_MS / 100);
});

test('a container Docker keeps restarting is a crash loop, one that restarted a few times is still starting', async () => {
  const restarts = { 'mos-app-example-tool-db': '3', 'mos-app-example-tool-web': '9' };
  const adapter = new SystemAppAdapter({ async execute(_file, args) { return { stdout: `${restarts[args.at(-1)]}\n` }; } });
  const runtime = { packageId: 'example-tool', services: [{ id: 'db' }, { id: 'web' }] };

  assert.equal(await adapter.crashLoopOf(runtime), null);
  restarts['mos-app-example-tool-web'] = String(CRASH_LOOP_RESTARTS);
  assert.equal(await adapter.crashLoopOf(runtime), `Container mos-app-example-tool-web has crashed and restarted ${CRASH_LOOP_RESTARTS} times`);
});

test('an install whose app keeps crashing says so, with the containers that show it', async () => {
  const seen = [];
  const { adapter, request } = await realRunnerAdapter(await tempDir(), {
    env: { FAKE_DOCKER_RUN: 'ok' },
    async waitForReady(url, options) {
      seen.push(typeof options?.crashed);
      throw Object.assign(new Error('APP_CRASHED'), { crash: 'Container mos-app-example-tool has crashed and restarted 10 times', lastProbe: 'ECONNREFUSED', waitedMs: 72_000 });
    },
  });

  const error = await adapter.applyAppService(request).then(() => null, (failure) => failure);

  assert.deepEqual(seen, ['function']);
  assert.equal(error.code, 'APP_HEALTH_FAILED');
  assert.equal(error.details[0], 'Container mos-app-example-tool has crashed and restarted 10 times, so MOS stopped waiting for http://127.0.0.1:18123/health after 1 minute 12 seconds; the last probe got: ECONNREFUSED.');
  assert.match(error.details[1], /^Container mos-app-example-tool /u);
});

function addressAdapter(probes) {
  let clock = 0;
  const seen = [];
  const adapter = new SystemAppAdapter({
    now: () => clock,
    pause: async (ms) => { clock += ms; },
    probeAddress: async (publicUrl) => { seen.push(publicUrl); return probes.length > 1 ? probes.shift() : probes[0]; },
  });
  return { adapter, seen };
}

test('an app address is waited for until it opens through Caddy', async () => {
  const noCertificate = { ok: false, probe: 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR' };
  const { adapter, seen } = addressAdapter([noCertificate, noCertificate, { ok: true }]);

  assert.deepEqual(await adapter.waitForAppAddress({ publicUrl: 'https://paperless.example.org/' }), { seconds: 4, status: 'ready' });
  assert.deepEqual(seen, Array(3).fill('https://paperless.example.org/'));
});

test('an address still without a certificate after five minutes is reported waiting, not failed', async () => {
  const { adapter } = addressAdapter([{ awaiting: 'certificate', ok: false, probe: 'EPROTO: ssl/tls alert handshake failure' }]);
  assert.deepEqual(await adapter.waitForAppAddress({ publicUrl: 'https://paperless.example.org/' }), {
    awaiting: 'certificate',
    lastProbe: 'EPROTO: ssl/tls alert handshake failure',
    seconds: ADDRESS_TIMEOUT_MS / 1000,
    status: 'waiting',
  });

  const unanswered = addressAdapter([{ ok: false, probe: 'HTTP 502' }]);
  assert.equal((await unanswered.adapter.waitForAppAddress({ publicUrl: 'https://paperless.example.org/' })).awaiting, 'answer');
});

test('an app that names its page is waited for until that page loads, not until its address answers', async () => {
  let clock = 0;
  const pages = [{ ok: false, probe: 'HTTP 502 from /accounts/login/' }, { ok: true }];
  const adapter = new SystemAppAdapter({
    now: () => clock,
    pause: async (ms) => { clock += ms; },
    probeAddress: async () => assert.fail('the address alone is not the check'),
    probePage: async (page) => { assert.equal(page, 'https://seafile.example.org/accounts/login/'); return pages.shift(); },
  });

  assert.deepEqual(await adapter.waitForAppAddress({ page: 'https://seafile.example.org/accounts/login/', publicUrl: 'https://seafile.example.org/' }), { seconds: 2, status: 'ready' });
});

test('a page loads on a 2xx reached through redirects on its own host, and nothing else', async () => {
  const site = (answers) => async (url) => answers[url.href] || assert.fail(`unexpected ${url.href}`);
  const page = 'https://budget.example.org/';

  assert.deepEqual(await probePage(page, site({ [page]: { location: '/login', status: 302 }, 'https://budget.example.org/login': { status: 200 } })), { ok: true });
  assert.deepEqual(await probePage(page, site({ [page]: { status: 401 } })), { ok: false, probe: 'HTTP 401 from /' });
  assert.deepEqual(await probePage(page, site({ [page]: { status: 502 } })), { ok: false, probe: 'HTTP 502 from /' });
  assert.deepEqual(await probePage(page, site({ [page]: { location: 'https://id.example.org/login', status: 302 } })), { ok: false, probe: 'HTTP 302 to id.example.org' });
  assert.deepEqual(await probePage(page, site({ [page]: { location: '/', status: 302 } })), { ok: false, probe: 'more than 5 redirects from /' });
  assert.deepEqual(await probePage(page, site({ [page]: { probe: 'ECONNREFUSED' } })), { ok: false, probe: 'ECONNREFUSED' });
  assert.deepEqual(await probePage(page, site({ [page]: { awaiting: 'certificate', probe: 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR' } })), { awaiting: 'certificate', ok: false, probe: 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR' });
});

test('a refused handshake or certificate is told apart from no answer at all', () => {
  for (const code of ['ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR', 'EPROTO', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED']) {
    assert.equal(isCertificateFailure(Object.assign(new Error('handshake'), { code })), true, code);
  }
  for (const code of ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', undefined]) {
    assert.equal(isCertificateFailure(Object.assign(new Error('TIMEOUT'), { code })), false, String(code));
  }
});

test('a page refused for its certificate fails the health check as waiting for the certificate, not as unhealthy', async () => {
  const adapter = new SystemAppAdapter({ probePage: async () => ({ awaiting: 'certificate', ok: false, probe: 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR' }), waitForReady: async () => {} });
  const failure = await adapter.checkAppHealth({ healthHost: 'seafile', healthTarget: 'http://127.0.0.1:18123/api2/ping/', page: 'https://seafile.example.org/accounts/login/' }).then(() => null, (error) => error);
  assert.equal(failure.code, 'APP_CERTIFICATE_PENDING');
});

test('a health check with a page fails while the page does not load, though the health URL answers', async () => {
  const pages = [{ ok: false, probe: 'HTTP 502 from /accounts/login/' }, { ok: true }];
  const adapter = new SystemAppAdapter({ probePage: async () => pages.shift(), waitForReady: async () => {} });
  const check = { healthHost: 'seafile', healthTarget: 'http://127.0.0.1:18123/api2/ping/', page: 'https://seafile.example.org/accounts/login/' };

  const failure = await adapter.checkAppHealth(check).then(() => null, (error) => error);
  assert.equal(failure.code, 'APP_HEALTH_FAILED');
  assert.equal(failure.details[0], 'https://seafile.example.org/accounts/login/ did not load; the probe got: HTTP 502 from /accounts/login/.');
  assert.deepEqual(await adapter.checkAppHealth(check), { status: 'healthy' });
});

test('a health check without a page never loads one', async () => {
  const adapter = new SystemAppAdapter({ probePage: async () => assert.fail('no page was named'), waitForReady: async () => {} });
  assert.deepEqual(await adapter.checkAppHealth({ healthHost: 'web:3000', healthTarget: 'http://127.0.0.1:18123/health' }), { status: 'healthy' });
});

test('a stale volume refuses the install under its own code instead of as a start failure', async () => {
  const commands = [];
  const adapter = new SystemAppAdapter({
    appPackageRoot: path.join(await tempDir(), 'packages'),
    dockerBinary: 'docker',
    async execute(file, args) {
      commands.push({ args, file });
      if (args[0] === 'volume' && args[1] === 'inspect') return { exitCode: 0, output: '', stdout: JSON.stringify({ 'mos.instance': 'other-installation', 'mos.owned': 'true', 'mos.package': 'example-tool' }) };
      return undefined;
    },
  });
  const root = adapter.appPackageRoot;
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const packageDir = path.join(root, instanceId, 'installed');
  await fsp.mkdir(packageDir, { recursive: true });
  await fsp.writeFile(path.join(packageDir, 'manifest.json'), `${JSON.stringify({ id: 'example-tool', packageFiles: [] })}\n`);
  await fsp.writeFile(path.join(packageDir, 'Dockerfile'), 'FROM scratch\n');

  await assert.rejects(
    () => adapter.applyAppService({ caddyRoutes: '', dockerfile: 'Dockerfile', environment: {}, healthHost: 'example-tool:1', healthTarget: 'http://127.0.0.1:1/', imageTag: 't', instanceId, internalPort: 1, loopbackPort: 1, packageDigest: digestAppPackage(packageDir), packageId: 'example-tool', packageVersion: '0.1.0', sourceRevision: 'a'.repeat(40), volumes: ['data:/data'] }),
    (error) => error.code === 'APP_VOLUME_STALE',
  );
  assert.equal(commands.some((command) => command.args[0] === 'run'), false);
});

// The number a restore's estimate is read off: how long each app took to come
// up on this machine, from the first build to healthy. Recorded beside the
// package root, only for an app that got there.
test('system adapter records how long each app took to build and come up, and nothing for one that failed', async () => {
  const root = await tempDir();
  const appPackageRoot = path.join(root, 'packages');
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const packageDir = path.join(appPackageRoot, instanceId, 'installed');
  await fsp.mkdir(packageDir, { recursive: true });
  await fsp.writeFile(path.join(packageDir, 'manifest.json'), `${JSON.stringify({ id: 'example-tool', name: 'Example Tool', packageFiles: [] })}\n`);
  await fsp.writeFile(path.join(packageDir, 'Dockerfile'), 'FROM scratch\n');
  const packageDigest = digestAppPackage(packageDir);
  const timingsPath = path.join(root, 'app-build-timings.json');
  let clock = 1_000_000;
  const request = {
    caddyRoutes: 'http://example-tool.mos.home {\n  reverse_proxy http://127.0.0.1:18123\n}\n',
    dockerfile: 'Dockerfile',
    environment: {},
    healthTarget: 'http://127.0.0.1:18123/health',
    imageTag: 'mos-app-example-tool:0.1.0',
    instanceId,
    internalPort: 3000,
    loopbackPort: 18123,
    packageDigest,
    packageId: 'example-tool',
    packageVersion: '0.1.0',
    sourceRevision: '0123456789abcdef0123456789abcdef01234567',
    volumes: [],
  };
  const build = (failBuild) => new SystemAppAdapter({
    appsRoot: root,
    appPackageRoot,
    caddyBinary: 'caddy',
    dockerBinary: 'docker',
    now: () => clock,
    routesPath: path.join(root, 'routes.caddy'),
    async execute(file, args) {
      if (args[0] === 'image' && args[1] === 'inspect') throw new Error('No such image');
      if (args[0] === 'build') {
        if (failBuild) throw new Error('build exploded');
        clock += 200_000;
      }
    },
    async waitForReady() { clock += 30_000; },
  });

  assert.equal(path.join(path.dirname(appPackageRoot), 'app-build-timings.json'), timingsPath, 'the default lands in the state root beside the package root');
  await assert.rejects(() => build(true).applyAppService(request));
  assert.equal(fs.existsSync(timingsPath), false, 'a failed build records nothing');

  await build(false).applyAppService(request);
  const timings = JSON.parse(await fsp.readFile(timingsPath, 'utf8'));
  assert.equal(timings['example-tool'].displayName, 'Example Tool');
  assert.equal(timings['example-tool'].samples.length, 1);
  assert.equal(timings['example-tool'].samples[0].seconds, 230);
  assert.equal(timings['example-tool'].samples[0].buildSeconds, 200);
  assert.ok(timings['example-tool'].samples[0].cpus >= 1);
});

test('the health probe asks for the app by the name its manifest gives it, not by the loopback address', async () => {
  const http = require('node:http');
  const hosts = [];
  const server = http.createServer((request, response) => { hosts.push(request.headers.host); response.writeHead(200); response.end(); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await waitForHttp(`http://127.0.0.1:${server.address().port}/accounts/login/`, { host: 'paperless:8000' });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.deepEqual(hosts, ['paperless:8000']);
});

async function folderApp(storage, { volumeDir = '' } = {}) {
  const root = await tempDir();
  const appPackageRoot = path.join(root, 'packages');
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const packageDir = path.join(appPackageRoot, instanceId, 'installed');
  await fsp.mkdir(packageDir, { recursive: true });
  await fsp.writeFile(path.join(packageDir, 'manifest.json'), `${JSON.stringify({ id: 'jellyfin', packageFiles: [] })}\n`);
  await fsp.writeFile(path.join(packageDir, 'Dockerfile'), 'FROM scratch\n');
  const commands = [];
  const adapter = new SystemAppAdapter({
    appPackageRoot,
    appsRoot: root,
    caddyBinary: 'caddy',
    dockerBinary: 'docker',
    async execute(file, args) { commands.push({ args, file }); return { stdout: args.includes('{{.Mountpoint}}') ? volumeDir : '' }; },
    routesPath: path.join(root, 'routes.caddy'),
    storage,
    async waitForReady() {},
  });
  const runtime = {
    caddyRoutes: 'http://jellyfin.mos.home {\n  reverse_proxy http://127.0.0.1:18123\n}\n',
    healthHost: 'jellyfin',
    healthTarget: 'http://127.0.0.1:18123/health',
    instanceId,
    packageDigest: digestAppPackage(packageDir),
    packageId: 'jellyfin',
    packageVersion: '0.1.0',
    services: [{
      dockerfile: 'Dockerfile',
      environment: {},
      folders: [{ drive: '1A2B-3C4D', name: 'Movies', path: '/media/movies' }],
      id: 'jellyfin',
      imageTag: 'mos-app-jellyfin:0.1.0',
      internalPort: 8096,
      loopbackPort: 18123,
      public: true,
      volumes: ['config:/config'],
    }],
    sourceRevision: '0123456789abcdef0123456789abcdef01234567',
  };
  return { adapter, commands, runtime };
}

test('folders on a drive reach the container as read-only binds that cannot create their source', async () => {
  const released = [];
  const storage = {
    prepareFolders: async () => [{ access: 'read', drive: '1A2B-3C4D', source: '/media/mos-storage/1A2B-3C4D/MOS-files/apps/jellyfin/Movies', target: '/media/movies' }],
    release: (...args) => released.push(args),
  };
  const { adapter, commands, runtime } = await folderApp(storage);
  await adapter.applyAppServices(runtime);

  const run = commands.find((command) => command.args[0] === 'run').args;
  assert.ok(run.includes('type=bind,source=/media/mos-storage/1A2B-3C4D/MOS-files/apps/jellyfin/Movies,target=/media/movies,readonly'));
  assert.ok(run.includes('mos.storage-drive.1A2B-3C4D=true'));
  assert.ok(run.includes('mos-app-jellyfin-config:/config'));
  assert.deepEqual(released, [['jellyfin', ['1A2B-3C4D'], []]]);
  assert.equal(run.includes('--user'), false, 'a reader keeps the user its image names');
});

test('a service that writes to its folder runs as the files identity, with its volumes handed to it before it starts', async () => {
  const released = [];
  const storage = {
    prepareFolders: async () => [{ access: 'write', drive: '1A2B-3C4D', source: '/media/mos-storage/1A2B-3C4D/MOS-files/apps/jellyfin/Movies', target: '/media/movies' }],
    release: (...args) => released.push(args),
  };
  const volumeDir = await tempDir();
  const { adapter, commands, runtime } = await folderApp(storage, { volumeDir });
  await adapter.applyAppServices(runtime);

  assert.equal(commands.some((command) => command.args[0] === 'run'), false);
  const create = commands.find((command) => command.args[0] === 'create').args;
  assert.ok(create.includes('type=bind,source=/media/mos-storage/1A2B-3C4D/MOS-files/apps/jellyfin/Movies,target=/media/movies'));
  assert.equal(create[create.indexOf('--user') + 1], '61000:61000');
  assert.equal(create.includes('--group-add'), false);
  assert.ok(create.includes('mos.storage-drive.1A2B-3C4D=write'));
  const order = commands.map((command) => (command.file === 'chown' ? `chown ${command.args.join(' ')}` : command.args[0])).filter((step) => step === 'create' || step === 'start' || step.startsWith('chown'));
  assert.deepEqual(order, ['create', `chown -R 61000:61000 ${volumeDir}`, 'start']);
  assert.deepEqual(released, [['jellyfin', ['1A2B-3C4D'], ['1A2B-3C4D']]]);
});

test('an apply without the folders a rolled-back drive change added lets go of that drive', async () => {
  const released = [];
  const storage = { prepareFolders: async () => assert.fail('no folders to prepare'), release: (packageId, keptDrives) => released.push([packageId, keptDrives]) };
  const { adapter, runtime } = await folderApp(storage);
  await adapter.applyAppServices({ ...runtime, services: runtime.services.map(({ folders, ...service }) => service) });

  assert.deepEqual(released, [['jellyfin', []]]);
});

test('a drive that cannot be opened fails the apply before the running app is touched', async () => {
  const storage = { prepareFolders: async () => { throw new StorageError("The drive that holds this app's folders is not connected."); } };
  const { adapter, commands, runtime } = await folderApp(storage);
  await assert.rejects(adapter.applyAppServices(runtime), (error) => {
    assert.equal(error.code, 'APP_STORAGE_UNAVAILABLE');
    assert.equal(error.message, "The drive that holds this app's folders is not connected.");
    return true;
  });
  assert.equal(commands.some((command) => command.args[0] === 'rm'), false);
});

test('every drive that appears is opened, and only the containers reading a remembered one are restarted', async () => {
  const attached = [];
  const storage = { attach: async (driveId) => { attached.push(driveId); return { readOnly: false }; }, isRemembered: (driveId) => driveId === '1A2B-3C4D' };
  const commands = [];
  const adapter = new SystemAppAdapter({
    dockerBinary: 'docker',
    async execute(file, args) { commands.push([file, ...args]); return { stdout: args[0] === 'ps' ? 'c1\nc2\n' : '' }; },
    storage,
  });

  assert.deepEqual(await adapter.reattachDrive('OTHER-DRIVE'), { attached: true, restarted: 0 });
  assert.deepEqual(await adapter.reattachDrive('1A2B-3C4D'), { attached: true, held: 0, restarted: 2 });
  assert.deepEqual(attached, ['OTHER-DRIVE', '1A2B-3C4D']);
  assert.deepEqual(commands, [
    ['docker', 'ps', '--all', '--quiet', '--filter', 'label=mos.storage-drive.1A2B-3C4D'],
    ['docker', 'restart', 'c1', 'c2'],
  ]);
});

test('a filesystem that is not a storage drive, like the system disk, is left alone on sight', async () => {
  const storage = { attach: async () => assert.fail('the system disk is never attached'), candidates: async () => [{ id: '1A2B-3C4D' }] };
  const adapter = new SystemAppAdapter({ storage });

  assert.deepEqual(await adapter.attachOnSight('8725-B90B'), { attached: false, restarted: 0 });
});

// c1 reads the drive and w1 writes to it.
function driveAdapter(storage, { writers = [] } = {}) {
  const commands = [];
  const containers = (args) => (String(args.at(-1)).endsWith('=write') ? writers : ['c1', ...writers]);
  const adapter = new SystemAppAdapter({
    dockerBinary: 'docker',
    async execute(file, args) { commands.push([file, ...args]); return { stdout: args[0] === 'ps' ? containers(args).join('\n') : '' }; },
    pausedPages: { sync: () => commands.push(['paused-pages']) },
    storage: { attach: async () => ({ readOnly: false }), drives: async () => [], isRemembered: () => true, sealIdleMountPoints: async () => {}, ...storage },
  });
  return {
    adapter,
    commands: () => commands.filter((command) => command[0] === 'docker' && command[1] !== 'ps').map((command) => command.slice(1).join(' ')),
    logged: () => commands.filter((command) => command[0] === 'logger').map((command) => `${command[2]} ${command.at(-1)}`),
  };
}

test('eject stops the containers reading the drive before it is closed', async () => {
  const order = [];
  const { adapter, commands, logged } = driveAdapter({ eject: async () => { order.push(commands().join('|')); } });
  assert.deepEqual(await adapter.ejectDrive('1A2B-3C4D'), { stopped: 1 });
  assert.deepEqual(order, ['stop c1']);
  assert.deepEqual(logged(), ['mos-storage-attach [mos-storage] drive 1A2B-3C4D ejected; stopped 1 container(s)']);
});

test('an eject that cannot close the drive puts its apps back as they were', async () => {
  const { adapter, commands, logged } = driveAdapter({ eject: async () => { throw new StorageError('Something on the server is still using this drive.'); } });
  await assert.rejects(adapter.ejectDrive('1A2B-3C4D'), /still using this drive/u);
  assert.deepEqual(commands(), ['stop c1', 'restart c1']);
  assert.match(logged()[0], /eject refused, apps put back: Something on the server is still using this drive\./u);
});

test('after an update, a drive an older MOS opened with other owners is opened again with its apps, and a current one is left alone', async () => {
  const opened = [];
  const { adapter, commands } = driveAdapter({
    attach: async (id) => { opened.push(id); return { readOnly: false }; },
    drives: async () => [{ id: 'OLD-0001', mountPath: '/m/OLD-0001' }, { id: 'NEW-0001', mountPath: '/m/NEW-0001' }, { id: 'AWAY-0001', mountPath: null }],
    outdatedMount: async (id) => id === 'OLD-0001',
  });
  await adapter.reopenOutdatedMounts();
  assert.deepEqual(opened, ['OLD-0001']);
  assert.deepEqual(commands(), ['restart c1']);
});

test('a share whose NAS refused its password has its apps stopped before it closes, and is not opened again with the old one', async () => {
  const order = [];
  const { adapter, commands, logged } = driveAdapter({
    closeRefusedShare: async (id, detail) => { order.push(`${commands().join('|')} close ${id} ${detail}`); },
    sharesRefusingSignIn: async () => [{ detail: 'mount error(13)', id: 'share-0123456789ab' }],
    sharesWaiting: async () => [],
  });
  await adapter.closeSharesRefusingSignIn();
  assert.deepEqual(order, ['stop c1 close share-0123456789ab mount error(13)']);
  assert.match(logged()[0], /share-0123456789ab: the NAS refused its saved password; closed it and stopped 1 container\(s\)/u);
});

test('a drive opened again stops its apps before its old mount closes, and starts them on the new one', async () => {
  const order = [];
  const { adapter, commands } = driveAdapter({
    attach: async () => { order.push(commands().join('|')); return { readOnly: false }; },
    replacesMount: async () => true,
  });
  assert.deepEqual(await adapter.reattachDrive('1A2B-3C4D'), { attached: true, held: 0, restarted: 1 });
  assert.deepEqual(order, ['stop c1']);
  assert.deepEqual(commands(), ['stop c1', 'start c1']);
});

test('a drive that cannot be opened again starts its apps only while their old mount is still there', async () => {
  const refuse = async () => { throw new StorageError('Something on the server is still using this drive.'); };
  const kept = driveAdapter({ attach: refuse, isOpen: async () => true, replacesMount: async () => true });
  await assert.rejects(kept.adapter.reattachDrive('1A2B-3C4D'), /still using this drive/u);
  assert.deepEqual(kept.commands(), ['stop c1', 'start c1']);
  const gone = driveAdapter({ attach: refuse, isOpen: async () => false, replacesMount: async () => true });
  await assert.rejects(gone.adapter.reattachDrive('1A2B-3C4D'), /still using this drive/u);
  assert.deepEqual(gone.commands(), ['stop c1'], 'started on the bare folder, the app would write to the system disk');
});

test('an apply waits until the drives an older MOS opened are opened again', async () => {
  const { adapter } = driveAdapter({});
  let release;
  adapter.reopening = new Promise((resolve) => { release = resolve; });
  let applied = false;
  const apply = adapter.applyAppServices({ instanceId: 'missing', packageId: 'jellyfin', services: [] }).catch(() => {}).then(() => { applied = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(applied, false);
  release();
  await apply;
  assert.equal(applied, true);
});

test('a drive that opens read-only keeps the apps writing to it stopped until it opens read-write', async () => {
  const readOnly = driveAdapter({ attach: async () => ({ readOnly: true }) }, { writers: ['w1'] });
  assert.deepEqual(await readOnly.adapter.reattachDrive('1A2B-3C4D'), { attached: true, held: 1, restarted: 1 });
  assert.deepEqual(readOnly.commands(), ['stop w1', 'restart c1']);
});

test('a drive that turns read-only while open stops its writers, and starts them once it can be written again', async () => {
  let state = 'read-only';
  const { adapter, commands, logged } = driveAdapter({ drives: async () => [{ id: '1A2B-3C4D', state }] }, { writers: ['w1'] });

  await adapter.holdReadOnlyWriters();
  state = 'ready';
  await adapter.holdReadOnlyWriters();
  await adapter.holdReadOnlyWriters();

  assert.deepEqual(commands(), ['stop w1', 'start w1']);
  assert.match(logged()[0], /turned read-only; stopped 1 container\(s\) that save to it/u);
  assert.match(logged().at(-1), /can be written again; started 1 container\(s\)/u);
});

test('writers held for a read-only drive stay stopped when the drive goes away instead', async () => {
  let state = 'read-only';
  const { adapter, commands } = driveAdapter({ drives: async () => [{ id: '1A2B-3C4D', state }] }, { writers: ['w1'] });

  await adapter.holdReadOnlyWriters();
  state = 'away';
  await adapter.holdReadOnlyWriters();

  assert.deepEqual(commands(), ['stop w1']);
});

test('containers carry no platform-revision label when the agent could not learn its revision', () => {
  assert.deepEqual(new SystemAppAdapter({ platformRevision: null }).platformRevisionLabelArgs(), []);
  assert.deepEqual(new SystemAppAdapter({ platformRevision: 'a'.repeat(40) }).platformRevisionLabelArgs(), ['--label', `mos.platform-revision=${'a'.repeat(40)}`]);
});

test('a health wait stopped by its signal ends as cancelled at the next retry, having reported each probe', async () => {
  const probes = [];
  const controller = new AbortController();
  controller.abort();

  const error = await waitForHttp('http://127.0.0.1:9/', { host: 'example-tool:3000', onProbe: (probe) => probes.push(probe), signal: controller.signal }).then(() => null, (failure) => failure);

  assert.equal(error.message, 'APP_CANCELLED');
  assert.deepEqual(probes, ['ECONNREFUSED']);
});

// A start that builds behind `buildGate` and then waits for health until stopped, recording docker commands.
async function stoppableStart() {
  const root = await tempDir();
  const appPackageRoot = path.join(root, 'packages');
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const packageDir = path.join(appPackageRoot, instanceId, 'installed');
  await fsp.mkdir(packageDir, { recursive: true });
  await fsp.writeFile(path.join(packageDir, 'manifest.json'), `${JSON.stringify({ id: 'example-tool', packageFiles: [] })}\n`);
  await fsp.writeFile(path.join(packageDir, 'Dockerfile'), 'FROM scratch\n');
  const commands = [];
  let openBuild;
  const buildGate = new Promise((resolve) => { openBuild = resolve; });
  let waiting;
  const healthReached = new Promise((resolve) => { waiting = resolve; });
  const adapter = new SystemAppAdapter({
    appPackageRoot,
    dockerBinary: 'docker',
    routesPath: path.join(root, 'routes.caddy'),
    async execute(_file, args) {
      if (args[0] === 'image' && args[1] === 'inspect') throw new Error('No such image');
      commands.push(args.slice(0, 2).join(' '));
      if (args[0] === 'build') await buildGate;
    },
    waitForReady(_url, { onProbe, signal }) {
      onProbe('HTTP 503');
      waiting();
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('APP_CANCELLED'), { lastProbe: 'HTTP 503', waitedMs: 125_000 })));
      });
    },
  });
  const request = {
    caddyRoutes: 'http://example-tool.mos.home {\n  reverse_proxy http://127.0.0.1:18123\n}\n',
    dockerfile: 'Dockerfile',
    healthHost: 'example-tool:3000',
    healthTarget: 'http://127.0.0.1:18123/health',
    imageTag: 'mos-app-example-tool:0.1.0',
    instanceId,
    internalPort: 3000,
    loopbackPort: 18123,
    packageDigest: digestAppPackage(packageDir),
    packageId: 'example-tool',
    packageVersion: '0.1.0',
    sourceRevision: '0123456789abcdef0123456789abcdef01234567',
    volumes: ['configs:/configs'],
  };
  return { adapter, commands, healthReached, openBuild, request };
}

test('a start says what it is doing, refuses a second start, and can be stopped only while it waits for the app', async () => {
  const { adapter, commands, healthReached, openBuild, request } = await stoppableStart();
  await assert.rejects(() => adapter.cancelStart('example-tool'), (error) => error.code === 'APP_NOT_STARTING' && error.statusCode === 409);

  const started = adapter.applyAppService(request).then(() => null, (failure) => failure);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(adapter.startsInProgress()['example-tool'].phase, 'build');
  await assert.rejects(() => adapter.cancelStart('example-tool'), (error) => error.code === 'APP_START_NOT_CANCELLABLE');
  await assert.rejects(() => adapter.applyAppService(request), (error) => error.code === 'APP_OPERATION_IN_PROGRESS' && error.statusCode === 409);

  openBuild();
  await healthReached;
  assert.deepEqual(adapter.startsInProgress(), { 'example-tool': { budgetSeconds: HEALTH_TIMEOUT_MS / 1000, cancellable: true, lastProbe: 'HTTP 503', phase: 'health', seconds: 0 } });

  const ranBeforeStop = commands.length;
  assert.deepEqual(await adapter.cancelStart('example-tool'), { status: 'cancelled' });
  const error = await started;
  assert.equal(error.code, 'APP_START_CANCELLED');
  assert.deepEqual(error.details, ['Stopped after 2 minutes 5 seconds of waiting; the last probe got: HTTP 503.']);
  assert.deepEqual(commands.slice(ranBeforeStop), ['stop mos-app-example-tool', 'rm -f'], 'its containers are stopped and removed, its volumes kept');
  assert.deepEqual(adapter.startsInProgress(), {});
});

test('uninstalling during a build stops the start before it creates any container', async () => {
  const { adapter, commands, openBuild, request } = await stoppableStart();
  const started = adapter.applyAppService(request).then(() => null, (failure) => failure);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(adapter.startsInProgress()['example-tool'].phase, 'build');

  const removed = adapter.removeAppService({ instanceId: request.instanceId, packageId: 'example-tool' }).catch(() => null);
  openBuild();
  const error = await started;
  await removed;

  assert.match(error.details.join(' '), /being uninstalled/u);
  assert.equal(commands.filter((command) => command.startsWith('run ') || command.startsWith('network create')).length, 0);
  assert.deepEqual(adapter.startsInProgress(), {});
});

test('an app is named by its installed snapshot, an external one when a single snapshot fits its id', async () => {
  const appPackageRoot = await tempDir();
  const install = async (instanceId, manifest) => {
    await fsp.mkdir(path.join(appPackageRoot, instanceId, 'installed'), { recursive: true });
    await fsp.writeFile(path.join(appPackageRoot, instanceId, 'installed', 'manifest.json'), JSON.stringify(manifest));
  };
  await install('11111111-1111-4111-8111-111111111111', { id: 'memos', name: 'Memos' });
  await install('22222222-2222-4222-8222-222222222222', { id: 'qa-writer', name: 'QA Writer' });
  const adapter = new SystemAppAdapter({ appPackageRoot });

  assert.equal(adapter.installedAppName('memos'), 'Memos');
  assert.equal(adapter.installedAppName('x-2ad0be2c-qa-writer'), 'QA Writer');
  assert.equal(adapter.installedAppName('x-2ad0be2c-writer'), null);

  await install('33333333-3333-4333-8333-333333333333', { id: 'qa-writer', name: 'Another Writer' });
  assert.equal(adapter.installedAppName('x-2ad0be2c-qa-writer'), null);
});
