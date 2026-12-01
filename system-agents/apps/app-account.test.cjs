const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { digestAppPackage } = require('../../suite-manager/backend/src/apps/package-contracts.cjs');
const { AppAgentCore, assertAiTokenRequest, assertClaimRequest, renderAppRoutes } = require('./agent-core.cjs');
const { CommandFailure } = require('../lib/command-output.cjs');
const { SystemAppAdapter } = require('./system-adapter.cjs');

const INSTANCE_ID = '12345678-1234-4123-8123-123456789abc';
const PASSWORD = 'canary-Pw-9f3c1b';
const OPEN = 'https://notes.example.test {\n  reverse_proxy http://127.0.0.1:18123\n}\n';
const HELD = 'https://notes.example.test {\n  respond "held" 503\n}\n';

async function claimHarness({ answer = '{"result":"created"}', fail = null } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mos-app-account-'));
  const appPackageRoot = path.join(root, 'packages');
  const packageDir = path.join(appPackageRoot, INSTANCE_ID, 'installed');
  await fsp.mkdir(packageDir, { recursive: true });
  await fsp.writeFile(path.join(packageDir, 'manifest.json'), `${JSON.stringify({
    account: { command: ['/usr/local/bin/mos-account'], service: 'notes' },
    id: 'notes',
    name: 'Notes',
    packageFiles: [],
    resources: { services: { db: {}, notes: {} } },
  })}\n`);
  const routesPath = path.join(root, 'routes.caddy');
  const commands = [];
  const adapter = new SystemAppAdapter({
    appPackageRoot,
    appsRoot: root,
    caddyBinary: 'caddy',
    dockerBinary: 'docker',
    routesPath,
    async execute(file, args, options = {}) {
      commands.push({ args, file, input: options.input, mask: options.mask });
      if (file !== 'docker') return { stdout: '' };
      if (fail) throw fail;
      return { stdout: `starting\n${answer}\n` };
    },
  });
  await fsp.writeFile(routesPath, `# mos-app-route:start notes\n${HELD}# mos-app-route:end notes\n`);
  await adapter.recordOpenRoutes(INSTANCE_ID, OPEN);
  return { adapter, commands, packageDigest: digestAppPackage(packageDir), routesPath };
}

const account = { email: 'owner@example.test', password: PASSWORD, username: 'owner' };

test('a claim runs the command the verified snapshot declares, with the sign-in on stdin only', async () => {
  const h = await claimHarness();
  const result = await h.adapter.claimAppAccount({ account, instanceId: INSTANCE_ID, packageDigest: h.packageDigest, packageId: 'notes' });

  assert.equal(result.result, 'created');
  const exec = h.commands.find((command) => command.file === 'docker');
  assert.deepEqual(exec.args, ['exec', '-i', 'mos-app-notes-notes', '/usr/local/bin/mos-account']);
  assert.equal(JSON.parse(exec.input).password, PASSWORD);
  assert.ok(!exec.args.join(' ').includes(PASSWORD));
  assert.deepEqual(exec.mask, [PASSWORD]);
  assert.match(await fsp.readFile(h.routesPath, 'utf8'), /reverse_proxy http:\/\/127\.0\.0\.1:18123/u);
});

test('the request cannot name a command or a service of its own', () => {
  const request = { account, instanceId: INSTANCE_ID, packageDigest: `sha256:${'a'.repeat(64)}`, packageId: 'notes' };
  assert.deepEqual(assertClaimRequest(request).account, account);
  assert.throws(() => assertClaimRequest({ ...request, command: ['/bin/sh'] }), /documented app account fields/u);
  assert.throws(() => assertClaimRequest({ ...request, account: { ...account, service: 'db' } }), /username, an email and a password/u);
});

test('a claim refuses a snapshot that is not the package it names', async () => {
  const h = await claimHarness();
  await assert.rejects(
    h.adapter.claimAppAccount({ account, instanceId: INSTANCE_ID, packageDigest: `sha256:${'b'.repeat(64)}`, packageId: 'notes' }),
    /PACKAGE_SNAPSHOT_MISMATCH/u,
  );
  assert.equal(h.commands.length, 0);
});

test('a refused sign-in keeps the address held and never repeats the password', async () => {
  const h = await claimHarness({ answer: `{"error":"password-rejected","detail":"too short: ${PASSWORD}"}` });
  await assert.rejects(h.adapter.claimAppAccount({ account, instanceId: INSTANCE_ID, packageDigest: h.packageDigest, packageId: 'notes' }), (error) => {
    assert.equal(error.code, 'APP_ACCOUNT_PASSWORD_REJECTED');
    assert.ok(!JSON.stringify({ details: error.details, message: error.message }).includes(PASSWORD));
    return true;
  });
  assert.match(await fsp.readFile(h.routesPath, 'utf8'), /respond "held" 503/u);
});

test('a command that crashes or hangs fails the claim without the password and keeps the hold', async () => {
  const crashed = await claimHarness({ fail: new CommandFailure('COMMAND_FAILED', { exitCode: 1, output: `Traceback with ${PASSWORD}` }) });
  await assert.rejects(crashed.adapter.claimAppAccount({ account, instanceId: INSTANCE_ID, packageDigest: crashed.packageDigest, packageId: 'notes' }), (error) => {
    assert.equal(error.code, 'APP_ACCOUNT_FAILED');
    assert.ok(!JSON.stringify(error.details).includes(PASSWORD));
    return true;
  });
  const hung = await claimHarness({ fail: new CommandFailure('COMMAND_TIMEOUT', { timeoutMs: 120000 }) });
  await assert.rejects(hung.adapter.claimAppAccount({ account, instanceId: INSTANCE_ID, packageDigest: hung.packageDigest, packageId: 'notes' }), { code: 'APP_ACCOUNT_NOT_READY' });
  assert.match(await fsp.readFile(hung.routesPath, 'utf8'), /respond "held" 503/u);
});

test('an app waiting for its account is rendered with the holding page, and the open routes kept beside it', async () => {
  const applied = [];
  const core = new AppAgentCore({ applyAppServices: async (input) => { applied.push(input); return { steps: [] }; }, installedAppName: () => 'Notes' }, { easyDoorBase: () => null });
  const request = {
    appHost: 'notes.example.test',
    caddy: { routes: [{ host: 'notes', reverseProxy: '127.0.0.1:18123', service: 'notes' }] },
    compose: { services: [{ build: { context: 'apps/notes', dockerfile: 'Dockerfile' }, id: 'notes', internalPort: 3000, loopbackPort: 18123 }] },
    health: { host: 'notes:3000', target: 'http://127.0.0.1:18123/health', type: 'http' },
    instanceId: INSTANCE_ID,
    packageDigest: `sha256:${'a'.repeat(64)}`,
    packageId: 'notes',
    packageVersion: '0.1.0',
    publicUrl: 'https://notes.example.test/',
    sourceRevision: 'a'.repeat(40),
  };
  await core.apply({ ...request, awaitingAccount: true });
  await core.apply(request);

  assert.match(applied[0].caddyRoutes, /Notes is being set up/u);
  assert.doesNotMatch(applied[0].caddyRoutes, /reverse_proxy/u);
  assert.match(applied[0].openRoutes, /reverse_proxy http:\/\/127\.0\.0\.1:18123/u);
  assert.equal(applied[1].openRoutes, null);
  assert.match(applied[1].caddyRoutes, /reverse_proxy/u);
});

test('the holding page carries no brace Caddy would read as a placeholder', () => {
  const held = renderAppRoutes({ appHost: 'notes.example.test', held: { appName: 'Notes {evil}' }, routes: [{ host: 'notes', reverseProxy: '127.0.0.1:1' }], scheme: 'https' });
  const body = held.slice(held.indexOf('<<MOSHELD'), held.indexOf('MOSHELD 503'));
  assert.doesNotMatch(body, /[{}]/u);
});

async function tokenHarness(answer) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mos-app-token-'));
  const appPackageRoot = path.join(root, 'packages');
  const packageDir = path.join(appPackageRoot, INSTANCE_ID, 'installed');
  await fsp.mkdir(packageDir, { recursive: true });
  const token = { issue: ['/usr/local/bin/mos-ai-token', 'issue'], revoke: ['/usr/local/bin/mos-ai-token', 'revoke'], service: 'notes' };
  await fsp.writeFile(path.join(packageDir, 'manifest.json'), `${JSON.stringify({
    exports: { mcp: { auth: { kind: 'owner-token', token }, path: '/mcp', service: 'notes', type: 'mcp-server' } },
    id: 'notes',
    packageFiles: [],
    resources: { services: { notes: {} } },
  })}\n`);
  const commands = [];
  const adapter = new SystemAppAdapter({
    appPackageRoot,
    appsRoot: root,
    dockerBinary: 'docker',
    async execute(file, args, options = {}) {
      commands.push({ args, input: options.input, mask: options.mask });
      return { stdout: `${answer}\n` };
    },
  });
  return { adapter, commands, packageDigest: digestAppPackage(packageDir) };
}

test('an AI token is issued and revoked by the commands the verified snapshot declares', async () => {
  const issued = await tokenHarness('{"token":"tok-1"}');
  const answer = await issued.adapter.runAiTokenCommand({ input: { username: 'owner' }, instanceId: INSTANCE_ID, packageDigest: issued.packageDigest, packageId: 'notes', verb: 'issue' });
  assert.deepEqual(answer, { token: 'tok-1' });
  assert.deepEqual(issued.commands[0].args, ['exec', '-i', 'mos-app-notes', '/usr/local/bin/mos-ai-token', 'issue']);

  const revoked = await tokenHarness('{"result":"revoked"}');
  const done = await revoked.adapter.runAiTokenCommand({ input: { token: 'tok-1', username: 'owner' }, instanceId: INSTANCE_ID, packageDigest: revoked.packageDigest, packageId: 'notes', verb: 'revoke' });
  assert.deepEqual(done, { result: 'revoked' });
  assert.ok(!revoked.commands[0].args.join(' ').includes('tok-1'));
  assert.deepEqual(revoked.commands[0].mask, ['tok-1']);
  await assert.rejects(revoked.adapter.runAiTokenCommand({ input: { username: 'owner' }, instanceId: INSTANCE_ID, packageDigest: `sha256:${'c'.repeat(64)}`, packageId: 'notes', verb: 'issue' }), /PACKAGE_SNAPSHOT_MISMATCH/u);
});

test('an AI token request names a verb and nothing it should not', () => {
  const request = { input: { username: 'owner' }, instanceId: INSTANCE_ID, packageDigest: `sha256:${'a'.repeat(64)}`, packageId: 'notes', verb: 'issue' };
  assert.equal(assertAiTokenRequest(request).verb, 'issue');
  assert.throws(() => assertAiTokenRequest({ ...request, verb: 'mint' }), /issues one for a username/u);
  assert.throws(() => assertAiTokenRequest({ ...request, command: ['/bin/sh'] }), /documented AI token fields/u);
  assert.throws(() => assertAiTokenRequest({ ...request, verb: 'revoke' }), /issues one for a username/u);
});
