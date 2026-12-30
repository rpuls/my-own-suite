const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { AppInstallJobs } = require('../src/apps/app-install-jobs.cjs');
const { digestAppPackage } = require('../src/apps/package-contracts.cjs');
const { SystemAppAdapter, waitForHttp } = require('../../../system-agents/apps/system-adapter.cjs');

// An install that gets stuck mid-job, end to end: the real install job drives the real
// app agent adapter, whose health wait probes a real HTTP server; only docker is faked.

const READY = { publicUrl: 'https://stuck.example.org/', seconds: 1, status: 'ready' };

// A health endpoint that answers 503 for its first `failures` probes (forever when Infinity), then 200.
async function healthEndpoint(failures) {
  let probes = 0;
  const server = http.createServer((_request, response) => {
    probes += 1;
    response.writeHead(probes > failures ? 200 : 503).end('{"ready":false,"storage":false}');
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return { close: () => new Promise((resolve) => { server.close(resolve); }), probes: () => probes, url: `http://127.0.0.1:${server.address().port}/health` };
}

async function stuckApp({ deadlineMs = 60_000, failures = Infinity } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mos-stuck-install-'));
  const appPackageRoot = path.join(root, 'packages');
  const instanceId = '12345678-1234-4123-8123-123456789abc';
  const packageDir = path.join(appPackageRoot, instanceId, 'installed');
  await fsp.mkdir(packageDir, { recursive: true });
  await fsp.writeFile(path.join(packageDir, 'manifest.json'), `${JSON.stringify({ id: 'stuck', packageFiles: [] })}\n`);
  await fsp.writeFile(path.join(packageDir, 'Dockerfile'), 'FROM scratch\n');
  const health = await healthEndpoint(failures);
  const docker = [];
  const adapter = new SystemAppAdapter({
    appPackageRoot,
    dockerBinary: 'docker',
    routesPath: path.join(root, 'routes.caddy'),
    async execute(file, args) {
      if (args[0] === 'image' && args[1] === 'inspect') throw new Error('No such image');
      if (file === 'docker') docker.push(args.slice(0, 2).join(' '));
      return { stdout: '' };
    },
    waitForReady: (url, options) => waitForHttp(url, { ...options, deadlineMs }),
  });
  const request = {
    caddyRoutes: 'http://stuck.mos.home {\n  reverse_proxy http://127.0.0.1:18123\n}\n',
    dockerfile: 'Dockerfile',
    healthHost: 'stuck:3000',
    healthTarget: health.url,
    imageTag: 'mos-app-stuck:0.1.0',
    instanceId,
    internalPort: 3000,
    loopbackPort: 18123,
    packageDigest: digestAppPackage(packageDir),
    packageId: 'stuck',
    packageVersion: '0.1.0',
    sourceRevision: '0123456789abcdef0123456789abcdef01234567',
    volumes: ['data:/data'],
  };
  const progress = { installed: false, runtimeApplied: false };
  const suiteManager = () => new AppInstallJobs({
    addToHomepage: async () => {},
    cancelStart: (packageId) => adapter.cancelStart(packageId),
    claimAccount: async () => {},
    prepare: async () => { progress.installed = true; },
    progressOf: () => ({ ...progress, homepageApplied: false }),
    start: async () => { await adapter.applyAppService(request); progress.runtimeApplied = true; },
    waitForAddress: async () => READY,
  });
  const page = (jobs) => jobs.view('stuck', { adoptable: !progress.runtimeApplied, start: adapter.startsInProgress().stuck || null });
  const cleanup = async () => { await health.close(); await fsp.rm(root, { force: true, recursive: true }); };
  return { adapter, cleanup, docker, health, page, suiteManager };
}

async function until(check, label) {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
}

const runtimeOf = (job) => job.steps.find((step) => step.id === 'runtime');

test('an app that keeps answering 503 shows the wait, stops on request, and installs again', async (t) => {
  const app = await stuckApp();
  t.after(app.cleanup);
  const jobs = app.suiteManager();
  await jobs.begin('stuck');

  await until(() => app.health.probes() >= 2, 'the app to be probed twice');
  const waiting = runtimeOf(app.page(jobs));
  assert.equal(waiting.status, 'running');
  assert.deepEqual([waiting.wait.phase, waiting.wait.lastProbe, waiting.wait.cancellable], ['health', 'HTTP 503', true]);

  const stopped = await jobs.cancel('stuck');
  assert.equal(stopped.status, 'cancelled');
  assert.equal(stopped.error.code, 'APP_START_CANCELLED');
  assert.match(stopped.error.message, /stopped while MOS waited/u);
  assert.deepEqual(app.docker.slice(-2), ['stop mos-app-stuck', 'rm -f']);
  assert.deepEqual(app.adapter.startsInProgress(), {});
  assert.equal(app.docker.filter((command) => command.startsWith('volume rm')).length, 0, 'its data stays');

  assert.equal((await jobs.begin('stuck')).status, 'running', 'Finish install starts it again');
  await until(() => app.adapter.startsInProgress().stuck?.phase === 'health', 'the retry to wait again');
  await jobs.cancel('stuck');
});

test('an app that keeps answering 503 past its deadline fails by name instead of waiting on', async (t) => {
  const app = await stuckApp({ deadlineMs: 2_000 });
  t.after(app.cleanup);
  const jobs = app.suiteManager();
  await jobs.begin('stuck');
  await jobs.lastRun;

  const job = app.page(jobs);
  assert.equal(job.status, 'failed');
  assert.equal(job.error.code, 'APP_HEALTH_FAILED');
  assert.equal(runtimeOf(job).status, 'failed');
});

test('an app that answers 503 for a while and then is ready finishes its install', async (t) => {
  const app = await stuckApp({ failures: 2 });
  t.after(app.cleanup);
  const jobs = app.suiteManager();
  await jobs.begin('stuck');
  await jobs.lastRun;

  assert.equal(app.page(jobs).status, 'succeeded');
  assert.equal(app.health.probes(), 3);
});

test('a Suite Manager restart mid-wait picks the install up, refuses a second one, and can still stop it', async (t) => {
  const app = await stuckApp();
  t.after(app.cleanup);
  await app.suiteManager().begin('stuck');
  await until(() => app.health.probes() >= 1, 'the app to be probed');

  const restarted = app.suiteManager();
  const adopted = app.page(restarted);
  assert.equal(adopted.status, 'running');
  assert.equal(runtimeOf(adopted).wait.phase, 'health');
  await assert.rejects(restarted.begin('stuck'), (error) => error.code === 'APP_OPERATION_IN_PROGRESS');

  assert.equal(await restarted.cancel('stuck'), null);
  assert.deepEqual(app.adapter.startsInProgress(), {});
  assert.equal(app.page(restarted), null, 'what is left is the incomplete install, finished from its page');
});
