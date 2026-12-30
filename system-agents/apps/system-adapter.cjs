const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { packageImageTag } = require('./agent-core.cjs');
const { appVolumeLabels, appVolumeName, OWNERSHIP_LABELS } = require('../../infrastructure/persistent-state.cjs');
const { collectPackageFiles, digestAppPackage, parseNamespacedPackageId, verifySnapshotIdentity } = require('../../suite-manager/backend/src/apps/package-contracts.cjs');
const { describeDuration, describeFailure, indent, maskValues, runCommand, tailOutput } = require('../lib/command-output.cjs');
const { BUILD_TIMINGS_FILENAME, recordBuildTiming } = require('../lib/app-build-timings.cjs');
const { STORAGE_ATTACH_IDENTIFIER } = require('../../infrastructure/control-plane-runtime.cjs');
const { FILES_ID, STORAGE_REGISTRY_FILENAME } = require('../../shared/storage-contract.cjs');
const { COMMAND_TIMEOUT_MS, accountOf, aiTokenCommandsOf, parseAccountAnswer, parseAiTokenAnswer } = require('../../shared/app-account-contract.cjs');
const { CodedError } = require('../../shared/coded-error.cjs');
const { readPlatformRevision } = require('../../shared/platform-revision.cjs');
const { PausedPages, pausedByDrives } = require('./paused-pages.cjs');
const { AppStorage, STORAGE_DRIVE_LABEL, StorageError } = require('./storage.cjs');

const APPS_ROOT = process.env.MOS_APPS_ROOT || path.resolve(process.cwd(), 'apps');
const APP_PACKAGE_ROOT = process.env.MOS_APP_PACKAGE_ROOT || '/var/lib/mos/app-packages';
const APP_CANDIDATE_ROOT = process.env.MOS_APP_CANDIDATE_ROOT || '/var/lib/mos/suite-manager/app-candidates';
const APP_ROUTES_PATH = process.env.MOS_APP_ROUTES_PATH || '/etc/caddy/mos-app-routes.caddy';
const CADDY_BINARY = process.env.MOS_CADDY_BINARY || '/usr/local/libexec/mos/caddy';
const DOCKER_BINARY = process.env.MOS_DOCKER_BINARY || '/usr/bin/docker';
// Docker's json-file driver is unbounded by default, so an app that logs on a
// loop fills the root disk and takes the whole suite down with it — MOS, every
// other app, and the backup that would have recovered it. Per container rather
// than a daemon-wide default in daemon.json, because changing that needs a
// docker restart, which stops every running app: this applies to each container
// as it is created, and an existing one picks it up the next time its app is
// applied or updated. 30 MB is three files of 10, which is enough history to
// diagnose a crash loop and small enough that fifty containers cannot fill a
// modest disk.
const CONTAINER_LOG_ARGS = ['--log-opt', 'max-size=10m', '--log-opt', 'max-file=3'];
// Each container keeps its own grace, so every stop honours it: an apply, a drive
// eject and a server shutdown. Docker's 10 s killed apps still saving their state.
const STOP_GRACE_SECONDS = 30;
const CONTAINER_STOP_ARGS = ['--stop-timeout', String(STOP_GRACE_SECONDS)];
const STOP_TIMEOUT_MS = (STOP_GRACE_SECONDS + 90) * 1000;

// The suite's own names resolve to this host, where Caddy answers with the real
// certificate, so an app never depends on the router sending a request back in.
function hostAliasArgs(service) {
  return (service.hostAliases || []).flatMap((name) => ['--add-host', `${name}:host-gateway`]);
}
// Left to choose, Docker gives each network a /16 or /20 from a list of about 31,
// so a server ran out at roughly thirty apps. A /24 from private space fits
// thousands; 172.16/12 comes first because home routers use it least.
const PACKAGE_SUBNET_BLOCKS = ['172.16.0.0/12', '192.168.0.0/16', '10.0.0.0/8'];
// A running app is waited for, because a first start or an update can run every database
// migration it has (Paperless-ngx needed 99 s on a CI runner); only one that hangs waits it out.
const HEALTH_TIMEOUT_MS = 15 * 60_000;
// Base images are fetched before the build, on a clock of their own: a multi-GB
// first download on a fresh or restored machine is not a build that hung.
const BASE_IMAGE_PULL_TIMEOUT_MS = 40 * 60_000;
// A registry that answers "busy" is asked again, on the update agent's fetch policy;
// a download that ran out its clock is not.
const BASE_IMAGE_PULL_RETRY_DELAYS_MS = [1_000, 3_000];
// Each layer on a multi-GB base is committed in full: ONLYOFFICE's eleven steps took over five
// minutes on a 4-CPU cloud server (2026-11-27).
const BUILD_TIMEOUT_MS = 15 * 60_000;
// Docker restarts a crashed container after a delay that doubles from 100 ms, so ten restarts
// outlast a neighbouring database's first start by far, and a crash loop is told in minutes.
const CRASH_LOOP_RESTARTS = 10;
const CRASH_CHECK_INTERVAL_MS = 5_000;
// Caddy orders a certificate for each app address on a domain once its route appears, which
// takes seconds to a minute; past this the address is reported late, not the install failed.
const ADDRESS_TIMEOUT_MS = 5 * 60_000;
const ADDRESS_RETRY_MS = 2_000;
const HEALTH_REFRESH_TIMEOUT_MS = 5_000;
const PAGE_REDIRECT_LIMIT = 5;
// What a failure report quotes from each container's own log. A crash loop
// prints its reason in its last few lines; the full log stays in the
// diagnostics bundle.
const CONTAINER_LOG_TAIL_LINES = 25;
const CONTAINER_LOG_TAIL_CHARS = 2_500;
// Environment values this agent put on a container's command line and can
// therefore recognise in whatever echoes them back. Chosen by key shape: the
// agent is not told which values Suite Manager holds as secrets, and masking
// every value would hide the NODE_ENV=production that explains a failure.
// Suite Manager masks again, by exact value against its full secret set.
const SECRET_SHAPED_KEY = /PASS|SECRET|TOKEN|KEY|CREDENTIAL|SALT|PRIVATE/iu;
const EMPTY_APP_ROUTES = '# No app runtime routes.\n';
// Where a promotion parks the outgoing installed snapshot between its two
// renames. Deterministic on purpose: a process killed between the renames is
// gone, and only a name every later process can re-derive lets any of them
// find the parked snapshot and finish or undo the swap.
const DISPLACED_INSTALLED_DIR = '.installed-before-update';

// The manifest id a package managed under `packageId` must declare. An official
// package is managed under its bare manifest id; a package from any other source
// is managed under `x-<namespace>-<manifest id>` while its manifest keeps
// declaring the bare id. Resolving the expected id this way keeps every identity
// check exact, and a namespaced package still cannot pass as the official package
// of the same name, because a bare id only ever resolves to itself.
function expectedManifestId(packageId) {
  return parseNamespacedPackageId(packageId).packageId;
}

const FAILURE_MESSAGES = {
  build: ['APP_BUILD_FAILED', 'The app image could not be built.'],
  cancelled: ['APP_START_CANCELLED', 'The app was stopped while MOS waited for it to answer.'],
  'caddy-reload': ['APP_CADDY_RELOAD_FAILED', 'Caddy could not reload the app route.'],
  'caddy-validation': ['APP_CADDY_VALIDATION_FAILED', 'The generated app route did not pass Caddy validation.'],
  certificate: ['APP_CERTIFICATE_PENDING', 'The app is running, but its address has no certificate a browser would trust yet.'],
  health: ['APP_HEALTH_FAILED', 'The app container started but did not become healthy in time.'],
  network: ['APP_NETWORK_CONNECT_FAILED', 'The app integration network could not be connected.'],
  'port-taken': ['APP_PORT_TAKEN', 'Another program on this server uses the port MOS gave this app. Try again and MOS gives it another one.'],
  remove: ['APP_RUNTIME_REMOVE_FAILED', 'The app runtime could not be removed.'],
  run: ['APP_RUN_FAILED', 'The app container could not be started.'],
  snapshot: ['APP_PACKAGE_SNAPSHOT_FAILED', 'The validated app package could not be snapshotted.'],
  storage: ['APP_STORAGE_UNAVAILABLE', "The drive that holds this app's folders could not be opened."],
  'stale-volume': ['APP_VOLUME_STALE', 'Persistent data from a different installation of this app is still present. Remove or restore it before installing.'],
  stop: ['APP_RUNTIME_STOP_FAILED', 'The app runtime could not be stopped.'],
  writing: ['APP_ROUTE_WRITE_FAILED', 'The app route could not be installed.'],
};

// How a failure report names the command that failed. The command line itself
// never appears in a report, so this is the only name it gets.
const STAGE_ACTIVITY = {
  build: 'docker build',
  'caddy-reload': 'reloading Caddy',
  'caddy-validation': 'caddy validate for the new app route',
  health: 'the health check',
  network: 'docker network connect',
  remove: 'removing the app runtime',
  run: 'docker run',
  snapshot: 'snapshotting the package',
  storage: "opening the app's drive",
  stop: 'stopping the app runtime',
  writing: 'writing the app route',
};

// `details` carries what the agent can say about why: command output, never
// a command line (see ../lib/command-output.cjs). The message stays fixed per
// stage so it is safe to log anywhere.
class AppApplyError extends Error {
  constructor(stage, details = []) {
    const [code, message] = FAILURE_MESSAGES[stage] || ['APP_RUNTIME_APPLY_FAILED', 'The app runtime operation failed.'];
    super(message);
    this.code = code;
    this.details = details;
    this.statusCode = 502;
  }
}

// Carries the port, so Suite Manager can give that service another before the retry.
function portTakenFailure(service, details) {
  const failure = new AppApplyError('port-taken', details);
  failure.port = service.loopbackPort;
  failure.statusCode = 409;
  return failure;
}

function loopbackPortTaken(error, port) {
  const output = String(error?.output || '');
  return Number.isInteger(port) && /address already in use|port is already allocated/iu.test(output) && output.includes(`127.0.0.1:${port}`);
}

const OPEN_ROUTES_FILENAME = 'open-routes.caddy';
const ACCOUNT_FAILURES = {
  failed: ['APP_ACCOUNT_FAILED', 'The app could not set up the account.', 502],
  'not-ready': ['APP_ACCOUNT_NOT_READY', 'The app is not ready to set up the account yet.', 503],
  'password-rejected': ['APP_ACCOUNT_PASSWORD_REJECTED', 'The app did not accept that password.', 422],
  'username-rejected': ['APP_ACCOUNT_USERNAME_REJECTED', 'The app did not accept that sign-in name.', 422],
};

function accountFailure({ detail, error }) {
  const [code, message, statusCode] = ACCOUNT_FAILURES[error] || ACCOUNT_FAILURES.failed;
  return new CodedError(code, message, { details: detail ? [detail] : [], statusCode });
}

function environmentSecrets(services = []) {
  return services.flatMap((service) => Object.entries(service.environment || {})
    .filter(([key]) => SECRET_SHAPED_KEY.test(key))
    .map(([, value]) => String(value)));
}

// A container's state in the words an owner would use, from the State object
// `docker inspect` reports.
function describeContainerState(state) {
  if (!state) return 'is not present';
  const parts = [];
  if (state.Status === 'running') parts.push(state.Health?.Status ? `is running, health ${state.Health.Status}` : 'is running');
  else if (state.Status === 'exited') parts.push(`exited with code ${state.ExitCode}`);
  else if (state.Status === 'restarting') parts.push(`keeps restarting, last exit code ${state.ExitCode}`);
  else parts.push(`is ${state.Status || 'in an unknown state'}`);
  if (state.OOMKilled) parts.push('was killed for running out of memory');
  if (state.Error) parts.push(`reported: ${state.Error}`);
  return parts.join(', ');
}

// The health probe's own verdict, in one line.
function describeProbe(error, healthTarget) {
  if (error?.message === 'APP_CRASHED') {
    return `${error.crash}, so MOS stopped waiting for ${healthTarget} after ${describeDuration(error.waitedMs)}; the last probe got: ${error.lastProbe || 'no answer'}.`;
  }
  if (error?.message !== 'HEALTH_TIMEOUT') return String(error?.message || 'The health check failed.');
  return `No healthy answer from ${healthTarget} in ${describeDuration(error.waitedMs || HEALTH_TIMEOUT_MS)}; the last probe got: ${error.lastProbe || 'no answer'}.`;
}

// Suite Manager re-verifies snapshot identity and digest on every read, so it
// reads these files directly and needs group read on everything the root agent
// writes here. The package root is provisioned `root:mos-agent` mode 0750
// and the modes below grant the group read without write, but a directory root
// creates does not inherit that group unless its parent carries the setgid bit
// — and a root recreated by a restore may have lost the bit and the group
// entirely. Take the group from the package root itself rather than a hardcoded
// name, and apply it explicitly so a snapshot is readable whatever state the
// parent was left in. Owner is preserved: only the group moves.
async function applyAgentGroup(root, gid) {
  const pending = [root];
  while (pending.length) {
    const entry = pending.pop();
    const stats = await fsp.lstat(entry);
    if (stats.isDirectory()) {
      for (const child of await fsp.readdir(entry)) pending.push(path.join(entry, child));
    }
    if (stats.gid !== gid) await fsp.chown(entry, stats.uid, gid);
  }
}

function exec(file, args, options = {}) {
  return runCommand(file, args, options);
}

function parseCidr(cidr) {
  const [address, bits] = cidr.split('/');
  const size = 2 ** (32 - Number(bits));
  const value = address.split('.').reduce((total, octet) => total * 256 + Number(octet), 0);
  const start = value - (value % size);
  return { end: start + size - 1, start };
}

function rangesOverlap(left, right) {
  return left.start <= right.end && right.start <= left.end;
}

function formatIpv4(value) {
  return [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join('.');
}

function* packageSubnets() {
  for (const block of PACKAGE_SUBNET_BLOCKS) {
    const { end, start } = parseCidr(block);
    for (let value = start; value < end; value += 256) yield `${formatIpv4(value)}/24`;
  }
}

function interfaceIpv4Ranges(interfaces) {
  return Object.values(interfaces).flat()
    .filter((entry) => entry && entry.family === 'IPv4' && !entry.internal && entry.cidr)
    .map((entry) => parseCidr(entry.cidr));
}

const WIDEST_LOCAL_ROUTE_MASK = 0xff000000;

// /proc/net/route writes addresses as little-endian hex. A route wider than /8, such as
// the default or a VPN's 0.0.0.0/1 pair, stands for the internet and rules out no range.
function parseRouteTable(text) {
  const littleEndian = (hex) => Buffer.from(hex.padStart(8, '0'), 'hex').readUInt32LE(0);
  return String(text || '').split('\n').slice(1)
    .map((line) => line.trim().split(/\s+/u))
    .filter((fields) => fields.length >= 8 && /^[0-9a-f]{8}$/iu.test(fields[1]) && /^[0-9a-f]{8}$/iu.test(fields[7]))
    .map((fields) => ({ destination: littleEndian(fields[1]), mask: littleEndian(fields[7]) }))
    .filter(({ mask }) => mask >= WIDEST_LOCAL_ROUTE_MASK)
    .map(({ destination, mask }) => ({ end: destination + (2 ** 32 - mask) - 1, start: destination }));
}

function readRouteTable() {
  try {
    return fs.readFileSync('/proc/net/route', 'utf8');
  } catch {
    return '';
  }
}

async function atomicWrite(target, content, mode = 0o644) {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.tmp-${process.pid}`;
  await fsp.writeFile(temporary, content, { mode });
  await fsp.chmod(temporary, mode);
  await fsp.rename(temporary, target);
}

async function snapshot(source, target) {
  if (fs.existsSync(source)) await fsp.copyFile(source, target);
  else await fsp.writeFile(`${target}.missing`, '');
}

async function restore(source, target) {
  if (fs.existsSync(`${source}.missing`)) await fsp.rm(target, { force: true });
  else await atomicWrite(target, await fsp.readFile(source, 'utf8'));
}

// The only image names this agent will ever hand to `docker image rm`. Both the
// names it derives and the names it reads back from disk go through here, so a
// tampered sidecar or an odd manifest version cannot widen a reclamation into
// some unrelated image on the host.
const RECLAIMABLE_IMAGE_PATTERN = /^mos-app-[a-z0-9][a-z0-9-]{0,130}:[0-9A-Za-z.-]{1,48}-pkg-[a-f0-9]{12}-src-[a-f0-9]{12}$/u;
const PACKAGE_NETWORK_PATTERN = /^mos-app-[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

// Name every image built for a package snapshot. The manifest must be one this
// caller has already verified against its digest, because it is what decides
// which images are claimed to be superseded.
function packageImageTags({ manifest, packageDigest, packageId, sourceRevision }) {
  const services = manifest?.resources?.services;
  if (!services || typeof services !== 'object' || Array.isArray(services)) return [];
  return Object.keys(services)
    .map((serviceId) => packageImageTag({ packageDigest, packageId, packageVersion: String(manifest.version), serviceId, sourceRevision }))
    .filter((imageTag) => RECLAIMABLE_IMAGE_PATTERN.test(imageTag));
}

// Image tags belonging to the snapshot currently kept in `previous`. A snapshot
// alone cannot name its own images once the instance row has moved on: the tag
// needs the source revision, which is deliberately not part of the digested
// package. Recording them at promote is what keeps a rollback-safe app's images
// bounded to the one retained generation instead of one per update forever.
async function readRetainedImageTags(file) {
  try {
    const parsed = JSON.parse(await fsp.readFile(file, 'utf8'));
    if (!Array.isArray(parsed?.imageTags)) return [];
    return parsed.imageTags.filter((imageTag) => RECLAIMABLE_IMAGE_PATTERN.test(String(imageTag)));
  } catch {
    return [];
  }
}

// The registry images a Dockerfile starts from; an earlier stage, scratch, or a
// name built from an ARG is left for the build to resolve.
function baseImages(dockerfilePath) {
  let text = '';
  try {
    text = fs.readFileSync(dockerfilePath, 'utf8');
  } catch {
    return [];
  }
  const stages = new Set(['scratch']);
  const images = new Set();
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/iu.exec(line);
    if (!match) continue;
    if (!stages.has(match[1].toLowerCase()) && !match[1].includes('$')) images.add(match[1]);
    if (match[2]) stages.add(match[2].toLowerCase());
  }
  return [...images];
}

function renderAppRouteBlock(packageId, caddyRoutes) {
  return `# mos-app-route:start ${packageId}\n${String(caddyRoutes).trimEnd()}\n# mos-app-route:end ${packageId}\n`;
}

function upsertAppRouteBlock(currentRoutes, { caddyRoutes, packageId }) {
  const block = renderAppRouteBlock(packageId, caddyRoutes);
  const current = typeof currentRoutes === 'string' ? currentRoutes : EMPTY_APP_ROUTES;
  const markerPattern = new RegExp(
    `# mos-app-route:start ${packageId}\\n[\\s\\S]*?# mos-app-route:end ${packageId}\\n?`,
    'u',
  );
  if (markerPattern.test(current)) {
    return current.replace(markerPattern, block);
  }

  const meaningful = current.trim();
  if (!meaningful || meaningful === EMPTY_APP_ROUTES.trim() || meaningful === String(caddyRoutes).trim()) {
    return block;
  }
  return `${current.trimEnd()}\n\n${block}`;
}

function removeAppRouteBlock(currentRoutes, packageId) {
  const current = typeof currentRoutes === 'string' ? currentRoutes : EMPTY_APP_ROUTES;
  const markerPattern = new RegExp(
    `# mos-app-route:start ${packageId}\\n[\\s\\S]*?# mos-app-route:end ${packageId}\\n?`,
    'u',
  );
  const next = current.replace(markerPattern, '').trim();
  return next ? `${next}\n` : EMPTY_APP_ROUTES;
}

// Rejects with what the last probe saw on `lastProbe`: a connection refused
// and an HTTP 503 are different failures with different fixes. `crashed` names
// a crash loop, which no amount of waiting turns into an answer.
// `signal` ends the wait as APP_CANCELLED at the next retry; `onProbe` hears each failed probe.
function waitForHttp(url, { crashCheckMs = CRASH_CHECK_INTERVAL_MS, crashed = async () => null, deadlineMs = HEALTH_TIMEOUT_MS, host, onProbe = () => {}, signal = null } = {}) {
  const started = Date.now();
  let checkedAt = started;
  let lastProbe = 'no answer';
  return new Promise((resolve, reject) => {
    const fail = (message, details = {}) => reject(Object.assign(new Error(message), { lastProbe, waitedMs: Date.now() - started, ...details }));
    const missed = (probe) => {
      lastProbe = probe;
      onProbe(probe);
      retry();
    };
    const attempt = () => {
      const request = http.get(url, { headers: { Host: host }, timeout: 3000 }, (response) => {
        response.resume();
        if (response.statusCode >= 200 && response.statusCode < 500) {
          resolve();
          return;
        }
        missed(`HTTP ${response.statusCode}`);
      });
      request.on('timeout', () => request.destroy(new Error('TIMEOUT')));
      request.on('error', (error) => missed(error?.message === 'TIMEOUT' ? 'no reply within 3s' : String(error?.code || error?.message || 'connection failed')));
    };
    const retry = async () => {
      if (signal?.aborted) {
        fail('APP_CANCELLED');
        return;
      }
      if (Date.now() - started >= deadlineMs) {
        fail('HEALTH_TIMEOUT');
        return;
      }
      if (Date.now() - checkedAt >= crashCheckMs) {
        checkedAt = Date.now();
        const crash = await crashed().catch(() => null);
        if (crash) {
          fail('APP_CRASHED', { crash });
          return;
        }
      }
      setTimeout(attempt, 1500);
    };
    attempt();
  });
}

// One request through this machine's Caddy, checking the certificate as a browser would.
function requestThroughCaddy(url) {
  const secure = url.protocol === 'https:';
  return new Promise((resolve) => {
    const request = (secure ? https : http).request({
      agent: false,
      headers: { Host: url.host },
      host: '127.0.0.1',
      path: `${url.pathname}${url.search}`,
      port: secure ? 443 : 80,
      ...(secure ? { servername: url.hostname } : {}),
      timeout: 5000,
    }, (response) => {
      response.resume();
      resolve({ location: response.headers.location, status: response.statusCode });
    });
    request.on('timeout', () => request.destroy(new Error('TIMEOUT')));
    request.on('error', (error) => resolve({ ...(secure && isCertificateFailure(error) ? { awaiting: 'certificate' } : {}), probe: describeConnectionError(error) }));
    request.end();
  });
}

async function probeAddress(publicUrl) {
  const { awaiting, probe, status } = await requestThroughCaddy(new URL(publicUrl));
  if (probe) return { ...(awaiting ? { awaiting } : {}), ok: false, probe };
  return status < 500 ? { ok: true } : { ok: false, probe: `HTTP ${status}` };
}

// The page an owner lands on loads: a 2xx, reached only through redirects on its own host.
async function probePage(pageUrl, request = requestThroughCaddy) {
  let url = new URL(pageUrl);
  for (let redirects = 0; ; redirects += 1) {
    const { awaiting, location, probe, status } = await request(url);
    if (probe) return { ...(awaiting ? { awaiting } : {}), ok: false, probe };
    if (status >= 200 && status < 300) return { ok: true };
    if (status < 300 || status >= 400 || !location) return { ok: false, probe: `HTTP ${status} from ${url.pathname}` };
    const next = new URL(location, url);
    if (next.hostname !== url.hostname) return { ok: false, probe: `HTTP ${status} to ${next.host}` };
    if (redirects >= PAGE_REDIRECT_LIMIT) return { ok: false, probe: `more than ${PAGE_REDIRECT_LIMIT} redirects from ${new URL(pageUrl).pathname}` };
    url = next;
  }
}

// The handshake failed or the certificate was refused, as against no answer at all:
// Caddy answers with a TLS alert while it holds no certificate for the name.
function isCertificateFailure(error) {
  return /^(?:ERR_SSL_|ERR_TLS_|EPROTO$)|CERT|UNABLE_TO_|SELF_SIGNED/u.test(String(error?.code || ''));
}

// A refused handshake arrives as a bare EPROTO; OpenSSL's reason is inside the message.
function describeConnectionError(error) {
  if (error?.message === 'TIMEOUT') return 'no reply within 5s';
  const tlsReason = /SSL routines:[^:]*:([^:\n]+)/u.exec(String(error?.message))?.[1];
  return [error?.code, tlsReason].filter(Boolean).join(': ') || 'connection failed';
}

function serviceVolumeNames(packageId, service) {
  return (service.volumes || []).map(String).filter((volume) => volume.indexOf(':') > 0).map((volume) => appVolumeName(packageId, volume.slice(0, volume.indexOf(':'))));
}

// What one app's start is doing, for the screen waiting on it, and the switch that ends its health wait.
class StartProgress {
  constructor(now) {
    this.now = now;
    this.controller = new AbortController();
    this.lastProbe = null;
    this.settled = new Promise((resolve) => { this.settle = resolve; });
    this.enter('build');
  }

  enter(phase) {
    this.phase = phase;
    this.phaseStartedAt = this.now();
  }

  view() {
    const waiting = this.phase === 'health';
    return {
      cancellable: waiting && !this.controller.signal.aborted,
      lastProbe: this.lastProbe,
      phase: this.phase,
      seconds: Math.max(0, Math.floor((this.now() - this.phaseStartedAt) / 1000)),
      ...(waiting ? { budgetSeconds: HEALTH_TIMEOUT_MS / 1000 } : {}),
    };
  }
}

class SystemAppAdapter {
  constructor({
    appsRoot = APPS_ROOT,
    appCandidateRoot = APP_CANDIDATE_ROOT,
    appPackageRoot = APP_PACKAGE_ROOT,
    // How long each app took to build and come up on this machine, beside the
    // package root, i.e. in the state root: the backup agent reads it to say
    // what rebuilding the apps will cost, and it stays out of every backup
    // because these numbers are about this CPU, not about the suite.
    buildTimingsPath = path.join(path.dirname(appPackageRoot), BUILD_TIMINGS_FILENAME),
    caddyBinary = CADDY_BINARY,
    dockerBinary = DOCKER_BINARY,
    execute = exec,
    executeCapture = undefined,
    now = () => Date.now(),
    platformRevision = readPlatformRevision(),
    pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    pausedPages,
    probeAddress: probe = probeAddress,
    probePage: pageProbe = probePage,
    networkInterfaces = os.networkInterfaces,
    readRoutes = readRouteTable,
    routesPath = APP_ROUTES_PATH,
    runtimeDir,
    storage,
    waitForReady = waitForHttp,
  } = {}) {
    this.appsRoot = appsRoot;
    this.appCandidateRoot = appCandidateRoot;
    this.appPackageRoot = appPackageRoot;
    this.buildTimingsPath = buildTimingsPath;
    this.caddyBinary = caddyBinary;
    this.dockerBinary = dockerBinary;
    this.execute = execute;
    this.networkInterfaces = networkInterfaces;
    this.now = now;
    this.platformRevision = platformRevision;
    // Derived from the plain runner rather than defaulted to the real system,
    // so a harness that stubs only `execute` sees the explicit labeled
    // `volume create` instead of this adapter reaching around the stub to the
    // machine it runs on: a stub that returns nothing reports every volume absent.
    this.executeCapture = executeCapture || (async (file, args, options) => {
      const result = await this.execute(file, args, options);
      if (typeof result?.stdout !== 'string') throw new Error('COMMAND_FAILED');
      return result.stdout;
    });
    this.pause = pause;
    this.probeAddress = probe;
    this.probePage = pageProbe;
    this.readRoutes = readRoutes;
    this.routesPath = routesPath;
    this.pausedPages = pausedPages || new PausedPages({ appNameOf: (packageId) => this.installedAppName(packageId), routesPath });
    this.reopening = Promise.resolve();
    this.starting = new Map();
    this.readOnlyHeld = new Map();
    this.storage = storage || new AppStorage({
      registryPath: path.join(path.dirname(appPackageRoot), STORAGE_REGISTRY_FILENAME),
      execute: this.execute,
      executeCapture: this.executeCapture,
      runtimeDir,
    });
    this.waitForReady = waitForReady;
  }

  // A drive that appeared: mounted again if an app keeps folders on it, and the
  // containers reading it restarted, since a bind made before the drive left
  // still points at the old mount. Stopped apps have no containers to restart.
  // Every drive that appears is opened, so Storage can say what is on it and Backups
  // can list what another server left there; only a remembered one has containers.
  // udev starts the attach unit for the system disk's own partitions too, and those are never a drive.
  async attachOnSight(driveId) {
    if (!(await this.storage.candidates()).some((drive) => drive.id === driveId)) return { attached: false, restarted: 0 };
    return this.reattachDrive(driveId);
  }

  // A managed update restarts this agent, and every drive or share an older MOS
  // opened with other owners or another driver is opened again, its apps with it.
  // Applies wait for this, so none starts an app on a mount about to close.
  reopenOutdatedMounts() {
    this.reopening = (async () => {
      await this.storage.sealIdleMountPoints();
      for (const drive of await this.storage.drives()) {
        if (!drive.mountPath || !await this.storage.outdatedMount(drive.id)) continue;
        await this.reattachDrive(drive.id).then(
          ({ restarted }) => this.logDriveEvent(`${drive.id} opened again with this release's options; restarted ${restarted} container(s)`),
          (error) => this.logDriveEvent(`${drive.id}: not opened again: ${describeFailure(error, 'Opening the drive').join('\n')}`),
        );
      }
    })();
    return this.reopening;
  }

  // A drive that opened read-only keeps its writers stopped; they start on the
  // next attach that opens it read-write, from a replug or Use it again.
  async reattachDrive(driveId) {
    const stopped = await this.storage.replacesMount?.(driveId) ? await this.driveContainers(driveId) : [];
    if (stopped.length) await this.execute(this.dockerBinary, ['stop', ...stopped], { timeoutMs: 180_000 });
    let readOnly;
    try {
      ({ readOnly } = await this.storage.attach(driveId));
    } catch (error) {
      // Started again only on the mount they had; never on the bare folder under it, which is the system disk.
      if (stopped.length && await this.storage.isOpen(driveId)) await this.execute(this.dockerBinary, ['start', ...stopped], { timeoutMs: 180_000 }).catch(() => {});
      await this.syncPausedPages();
      throw error;
    }
    this.readOnlyHeld.delete(driveId);
    if (!this.storage.isRemembered(driveId)) return { attached: true, restarted: 0 };
    const held = readOnly ? await this.driveContainers(driveId, { writers: true }) : [];
    const containers = (await this.driveContainers(driveId)).filter((id) => !held.includes(id));
    if (held.length) await this.execute(this.dockerBinary, ['stop', ...held], { timeoutMs: 180_000 });
    if (containers.length) await this.execute(this.dockerBinary, [stopped.length ? 'start' : 'restart', ...containers], { timeoutMs: 180_000 });
    await this.syncPausedPages();
    return { attached: true, held: held.length, restarted: containers.length };
  }

  // What each paused app's own address says. Never fatal: the page is a courtesy,
  // and the drive action it follows has already happened.
  async syncPausedPages(drives = null) {
    try {
      this.pausedPages.sync(pausedByDrives(drives || await this.storage.drives()));
    } catch (error) {
      process.stderr.write(`[mos-app-agent] paused pages not updated: ${error.message}
`);
    }
  }

  // An external package is installed as `x-<source>-<manifest id>`, which no
  // snapshot records, so it is named only when a single snapshot fits.
  installedAppName(packageId) {
    const sourced = [];
    for (const instance of fs.readdirSync(this.appPackageRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
      try {
        const manifest = JSON.parse(fs.readFileSync(path.join(this.appPackageRoot, instance.name, 'installed', 'manifest.json'), 'utf8'));
        if (manifest.id === packageId || instance.name === packageId) return manifest.name;
        if (new RegExp(`^x-[a-z0-9]+-${manifest.id}$`, 'u').test(packageId)) sourced.push(manifest.name);
      } catch {}
    }
    return sourced.length === 1 ? sourced[0] : null;
  }

  // Only the services given folders carry the drive's label, so an app's other
  // containers keep running while its drive is away. A writer's label says `write`.
  async driveContainers(driveId, { running = false, writers = false } = {}) {
    const label = `${STORAGE_DRIVE_LABEL}.${driveId}${writers ? '=write' : ''}`;
    const filters = running ? ['--filter', 'status=running'] : ['--all'];
    const output = await this.executeCapture(this.dockerBinary, ['ps', ...filters, '--quiet', '--filter', `label=${label}`], { timeoutMs: 30_000 });
    return String(output || '').split(/\s+/u).filter(Boolean);
  }

  // `unless-stopped` keeps them stopped across a restart until the drive returns.
  async ejectDrive(driveId) {
    const containers = await this.driveContainers(driveId);
    if (containers.length) await this.execute(this.dockerBinary, ['stop', ...containers], { timeoutMs: 180_000 });
    try {
      await this.storage.eject(driveId);
    } catch (error) {
      await this.reattachDrive(driveId).catch(() => {});
      await this.logDriveEvent(`drive ${driveId}: eject refused, apps put back: ${error.message}`);
      throw error;
    }
    await this.logDriveEvent(`drive ${driveId} ejected; stopped ${containers.length} container(s)`);
    await this.syncPausedPages();
    return { stopped: containers.length };
  }

  // "Use it again" after Eject, for a drive still plugged in.
  async useDrive(driveId) {
    const { restarted } = await this.reattachDrive(driveId);
    await this.logDriveEvent(`drive ${driveId} opened again from Suite Manager; restarted ${restarted} container(s)`);
    return { restarted };
  }

  // Kept, then opened like a drive plugged in, so the apps already reading it
  // start again on the new mount.
  async saveShare(input) {
    const id = await this.storage.saveShare(input);
    const { restarted } = await this.reattachDrive(id);
    await this.logDriveEvent(`shared folder ${id} connected from Suite Manager; restarted ${restarted} container(s)`);
    return { id, restarted };
  }

  // A shared folder has no plug-in event: every minute, each one that should be
  // open and is answering is opened again, which is how a share that was away at
  // boot, or while the NAS restarted, comes back by itself.
  async reconnectShares() {
    if (this.reconnecting) return;
    this.reconnecting = true;
    try {
      for (const id of await this.storage.sharesWaiting()) {
        await this.reattachDrive(id).then(
          ({ restarted }) => this.logDriveEvent(`shared folder ${id} opened again; restarted ${restarted} container(s)`),
          (error) => this.logDriveEvent(`shared folder ${id}: ${error.message}`),
        );
      }
    } finally {
      this.reconnecting = false;
    }
  }

  // Checked every few seconds, since the kernel's sign-ins with an old password count toward a NAS's lockout.
  async closeSharesRefusingSignIn() {
    if (this.checkingSignIns) return;
    this.checkingSignIns = true;
    try {
      for (const { detail, id } of await this.storage.sharesRefusingSignIn()) await this.closeRefusedShare(id, detail);
    } finally {
      this.checkingSignIns = false;
    }
  }

  // The kernel signs in with the old password for as long as any container holds the mount,
  // so its apps stop as on Disconnect; saving the new password starts them again.
  async closeRefusedShare(id, detail) {
    const containers = await this.driveContainers(id, { running: true });
    if (containers.length) await this.execute(this.dockerBinary, ['stop', ...containers], { timeoutMs: 180_000 });
    await this.storage.closeRefusedShare(id, detail);
    await this.logDriveEvent(`shared folder ${id}: the NAS refused its saved password; closed it and stopped ${containers.length} container(s)`);
    await this.syncPausedPages();
  }

  // The kernel turns a drive read-only after an I/O error without any event, so a
  // minute check stops the apps saving to it and starts them once it is writable.
  async holdReadOnlyWriters() {
    for (const drive of await this.storage.drives()) {
      const held = this.readOnlyHeld.get(drive.id) || [];
      if (drive.state === 'read-only') {
        const running = await this.driveContainers(drive.id, { running: true, writers: true });
        if (!running.length) continue;
        await this.execute(this.dockerBinary, ['stop', ...running], { timeoutMs: 180_000 });
        this.readOnlyHeld.set(drive.id, [...new Set([...held, ...running])]);
        await this.logDriveEvent(`drive ${drive.id} turned read-only; stopped ${running.length} container(s) that save to it`);
      } else if (held.length) {
        this.readOnlyHeld.delete(drive.id);
        if (drive.state !== 'ready') continue;
        await this.execute(this.dockerBinary, ['start', ...held], { timeoutMs: 180_000 }).then(
          () => this.logDriveEvent(`drive ${drive.id} can be written again; started ${held.length} container(s)`),
          (error) => this.logDriveEvent(`drive ${drive.id} can be written again; not every app started: ${error.message}`),
        );
      }
    }
  }

  async formatInstallerStick(devicePath) {
    await this.storage.formatInstallerStick(devicePath);
    await this.logDriveEvent(`install stick ${devicePath} formatted for storage`);
  }

  // Into the plug-in unit's journal, so diagnostics show what the owner pressed
  // in the same timeline as what the drive did.
  async logDriveEvent(message) {
    await this.execute('logger', ['--tag', STORAGE_ATTACH_IDENTIFIER, '--', `[mos-storage] ${message}`], { timeoutMs: 10_000 }).catch(() => {});
  }

  // Volume and folder arguments for each service's `docker run`, prepared before
  // anything is stopped so a drive that is not there leaves the running app alone.
  // A bind made with --mount refuses a missing source instead of creating it, so
  // a folder can never silently land on the system disk. The drive claims follow
  // what this apply mounts, so a rolled-back drive change lets go of its drive.
  // Only a folder the package declares written is bound read-write, and only its
  // service runs as the files identity, whatever user its image names.
  async containerMountArgs(packageId, services) {
    const byService = new Map();
    const mountedDrives = new Set();
    const writtenDrives = new Set();
    for (const service of services) {
      const args = [];
      for (const volume of service.volumes || []) {
        const separator = String(volume).indexOf(':');
        if (separator > 0) args.push('--volume', `${appVolumeName(packageId, String(volume).slice(0, separator))}:${String(volume).slice(separator + 1)}`);
      }
      if (service.folders?.length) {
        const binds = await this.storage.prepareFolders(packageId, service.folders).catch((error) => {
          const failure = new AppApplyError('storage', [error.message]);
          // A StorageError is a fixed sentence written for the owner, so it may replace the stage's.
          if (error instanceof StorageError) failure.message = error.message;
          throw failure;
        });
        for (const bind of binds) args.push('--mount', `type=bind,source=${bind.source},target=${bind.target}${bind.access === 'write' ? '' : ',readonly'}`);
        const written = new Set(binds.filter((bind) => bind.access === 'write').map((bind) => bind.drive));
        if (written.size) args.push('--user', `${FILES_ID}:${FILES_ID}`);
        for (const drive of new Set(binds.map((bind) => bind.drive))) {
          args.push('--label', `${STORAGE_DRIVE_LABEL}.${drive}=${written.has(drive) ? 'write' : 'true'}`);
          mountedDrives.add(drive);
          if (written.has(drive)) writtenDrives.add(drive);
        }
      }
      byService.set(service.id, args);
    }
    this.releaseClaims(packageId, [...mountedDrives], [...writtenDrives]);
    return byService;
  }

  // A drive record this MOS cannot read keeps the claims it holds. It must not stop an
  // app without folders from starting, nor an uninstall: an app with folders failed already.
  releaseClaims(packageId, keptDrives = [], writtenDrives = []) {
    try {
      this.storage.release(packageId, keptDrives, writtenDrives);
    } catch (error) {
      if (error.code !== 'STORAGE_RECORD_UNREADABLE') throw error;
      process.stderr.write(`[mos-app-agent] ${packageId}: drive claims left as they were: ${error.message}\n`);
    }
  }

  // A service that writes to a drive runs as the files identity, so the volumes it
  // keeps its own state in are handed to that identity after `docker create` has
  // filled them from the image, and before it first starts.
  containerArgs({ mounts, networkName, packageDigest, packageId, packageVersion, service, serviceCount, sourceRevision }) {
    return [
      '--name', this.containerName(packageId, service.id, serviceCount), '--restart', 'unless-stopped',
      ...CONTAINER_LOG_ARGS,
      ...CONTAINER_STOP_ARGS,
      '--network', networkName, '--network-alias', service.id,
      ...hostAliasArgs(service),
      ...(service.public ? ['--publish', `127.0.0.1:${service.loopbackPort}:${service.internalPort}`] : []),
      '--label', `mos.package=${packageId}`,
      '--label', `mos.service=${service.id}`,
      '--label', `mos.package-version=${packageVersion}`,
      '--label', `mos.package-digest=${packageDigest}`,
      '--label', `mos.source-revision=${sourceRevision}`,
      ...this.platformRevisionLabelArgs(),
      ...Object.entries(service.environment || {}).sort(([left], [right]) => left.localeCompare(right)).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
      ...mounts.get(service.id),
      service.imageTag,
    ];
  }

  async runContainer(packageId, service, args) {
    const options = { mask: environmentSecrets([service]), timeoutMs: 60000 };
    const name = args[args.indexOf('--name') + 1];
    if (!args.includes('--user')) return this.execute(this.dockerBinary, ['run', '--detach', ...args], options);
    await this.execute(this.dockerBinary, ['create', ...args], options);
    for (const volume of serviceVolumeNames(packageId, service)) await this.giveVolumeToFilesIdentity(volume);
    return this.execute(this.dockerBinary, ['start', name], { timeoutMs: 60000 });
  }

  async giveVolumeToFilesIdentity(volume) {
    const mountpoint = String(await this.executeCapture(this.dockerBinary, ['volume', 'inspect', '--format', '{{.Mountpoint}}', volume], { timeoutMs: 10000 })).trim();
    if (fs.statSync(mountpoint).uid === FILES_ID) return;
    await this.execute('chown', ['-R', `${FILES_ID}:${FILES_ID}`, mountpoint], { timeoutMs: 10 * 60_000 });
  }

  waitUntilHealthy(runtime, { onProbe, signal } = {}) {
    return this.waitForReady(runtime.healthTarget, { crashed: () => this.crashLoopOf(runtime), host: runtime.healthHost, onProbe, signal });
  }

  startsInProgress() {
    return Object.fromEntries([...this.starting].map(([packageId, progress]) => [packageId, progress.view()]));
  }

  // Answers once the start has settled, so nothing can retry over containers still being removed.
  async cancelStart(packageId) {
    const progress = this.starting.get(packageId);
    if (!progress) throw new CodedError('APP_NOT_STARTING', 'MOS is not starting this app.', { statusCode: 409 });
    if (progress.phase !== 'health') {
      throw new CodedError('APP_START_NOT_CANCELLABLE', 'MOS can stop an app once it waits for the app to answer, not while it builds or starts it.', { statusCode: 409 });
    }
    progress.controller.abort();
    await progress.settled;
    return { status: 'cancelled' };
  }

  // Each app's containers by state, so an app Docker stopped is not shown as running,
  // and when its containers last started, so an app Docker restarted by itself after
  // a reboot is not taken as answering before it has.
  async containerStates() {
    const ids = String(await this.executeCapture(this.dockerBinary, ['ps', '--all', '--quiet', '--filter', 'label=mos.package'], { timeoutMs: 10_000 }) || '').split(/\s+/u).filter(Boolean);
    const states = {};
    const startedAt = {};
    if (!ids.length) return { startedAt, states };
    const output = await this.executeCapture(this.dockerBinary, ['inspect', '--format', '{{index .Config.Labels "mos.package"}} {{.State.Status}} {{.State.StartedAt}}', ...ids], { timeoutMs: 10_000 });
    for (const line of String(output || '').split('\n')) {
      const [packageId, state, started] = line.trim().split(' ');
      if (!packageId || !state) continue;
      (states[packageId] ||= []).push(state);
      if (started && (!startedAt[packageId] || started > startedAt[packageId])) startedAt[packageId] = started;
    }
    return { startedAt, states };
  }

  async crashLoopOf({ packageId, services }) {
    for (const service of services) {
      const name = this.containerName(packageId, service.id, services.length);
      const restarts = Number.parseInt(await this.executeCapture(this.dockerBinary, ['inspect', '--format', '{{.RestartCount}}', name], { timeoutMs: 10_000 }).catch(() => ''), 10);
      if (restarts >= CRASH_LOOP_RESTARTS) return `Container ${name} has crashed and restarted ${restarts} times`;
    }
    return null;
  }

  async waitForAppAddress({ page = null, publicUrl }) {
    const started = this.now();
    for (;;) {
      const result = page ? await this.probePage(page) : await this.probeAddress(publicUrl);
      const seconds = Math.round((this.now() - started) / 1000);
      if (result.ok) return { seconds, status: 'ready' };
      if (this.now() - started >= ADDRESS_TIMEOUT_MS) {
        return { awaiting: result.awaiting || 'answer', lastProbe: result.probe, seconds, status: 'waiting' };
      }
      await this.pause(ADDRESS_RETRY_MS);
    }
  }

  async appVolumeState(name) {
    try {
      const output = await this.executeCapture(this.dockerBinary, ['volume', 'inspect', '--format', '{{json .Labels}}', name], { timeoutMs: 30000 });
      return { exists: true, labels: JSON.parse(String(output || '').trim() || 'null') || {} };
    } catch {
      return { exists: false, labels: {} };
    }
  }

  // Volumes are created explicitly before `docker run` can create them as a
  // side effect, so every MOS-owned volume carries its ownership labels from
  // birth. An existing volume bound to a different installation is the false-
  // restore failure mode — fresh credentials over another installation's data
  // — and must refuse loudly instead of silently adopting that data. Volumes
  // created before labeling existed carry no binding and stay accepted.
  async ensureAppVolumes({ instanceId, packageId, services }) {
    const names = new Set(services.flatMap((service) => serviceVolumeNames(packageId, service)));
    for (const name of names) {
      const state = await this.appVolumeState(name);
      if (!state.exists) {
        const labels = appVolumeLabels({ instanceId, name, packageId });
        await this.execute(this.dockerBinary, [
          'volume', 'create',
          ...Object.entries(labels).sort(([left], [right]) => left.localeCompare(right)).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
          name,
        ], { timeoutMs: 30000 });
        continue;
      }
      const boundInstance = state.labels[OWNERSHIP_LABELS.instance];
      if (boundInstance && instanceId && boundInstance !== instanceId) {
        throw new AppApplyError('stale-volume');
      }
    }
  }

  // Called with the instance root rather than the snapshot itself, so the
  // directory the snapshot sits in is reachable too: a readable snapshot under
  // a root-only parent is still unreadable. Never fails an operation — a
  // package root left without the agent group is a provisioning fault that
  // Suite Manager reports as a snapshot it cannot read, which is the truth, and
  // is worth more than refusing an otherwise-complete install here.
  async applySnapshotGroup(instanceRoot) {
    try {
      const { gid } = await fsp.stat(this.appPackageRoot);
      await applyAgentGroup(instanceRoot, gid);
    } catch {
      // Intentionally ignored; see above.
    }
  }

  containerName(packageId, serviceId, serviceCount) {
    return serviceCount === 1 ? `mos-app-${packageId}` : `mos-app-${packageId}-${serviceId}`;
  }

  networkName(packageId) {
    return `mos-app-${packageId}`;
  }

  // Docker refuses a subnet another network holds, so that refusal moves on to the
  // next one. The host's interfaces and routes are skipped first: Docker does not
  // check them, and a network over one would cut the server off from those machines.
  async ensurePackageNetwork(networkName) {
    const exists = await this.executeCapture(this.dockerBinary, ['network', 'inspect', '--format', '{{.Name}}', networkName], { timeoutMs: 30000 }).then(() => true, () => false);
    if (exists) return;
    const hostRanges = [...interfaceIpv4Ranges(this.networkInterfaces()), ...parseRouteTable(this.readRoutes())];
    for (const subnet of packageSubnets()) {
      if (hostRanges.some((range) => rangesOverlap(range, parseCidr(subnet)))) continue;
      try {
        await this.execute(this.dockerBinary, ['network', 'create', '--subnet', subnet, networkName], { timeoutMs: 30000 });
        return;
      } catch (error) {
        const output = String(error?.output || error?.message || '');
        if (/already exists/iu.test(output)) return;
        if (!/pool overlaps/iu.test(output)) throw error;
      }
    }
    throw new Error(`Every address range MOS gives app networks is taken, so ${networkName} could not be created.`);
  }

  async snapshotAppPackage({ instanceId, packageDigest, packageId }) {
    const source = path.join(this.appsRoot, packageId);
    const instanceRoot = path.join(this.appPackageRoot, instanceId);
    const installed = path.join(instanceRoot, 'installed');
    const temporary = path.join(instanceRoot, `.snapshot-${crypto.randomUUID()}`);
    try {
      const manifest = JSON.parse(await fsp.readFile(path.join(source, 'manifest.json'), 'utf8'));
      if (manifest.id !== packageId || digestAppPackage(source, { manifest }) !== packageDigest) throw new Error('PACKAGE_DIGEST_MISMATCH');
      if (fs.existsSync(installed)) throw new Error('INSTALLED_SNAPSHOT_EXISTS');

      await fsp.mkdir(temporary, { recursive: true, mode: 0o750 });
      for (const file of collectPackageFiles(source, { manifest })) {
        const target = path.join(temporary, ...file.relativePath.split('/'));
        await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o750 });
        await fsp.copyFile(file.absolutePath, target);
        const sourceMode = (await fsp.stat(file.absolutePath)).mode;
        await fsp.chmod(target, sourceMode & 0o111 ? 0o750 : 0o640);
      }
      if (digestAppPackage(temporary, { manifest }) !== packageDigest) throw new Error('COPIED_PACKAGE_DIGEST_MISMATCH');
      await this.applySnapshotGroup(instanceRoot);
      await fsp.rename(temporary, installed);
      return { snapshotPath: installed, steps: ['validated', 'copied', 'verified', 'promoted'] };
    } catch (error) {
      await fsp.rm(temporary, { force: true, recursive: true }).catch(() => {});
      const failure = new AppApplyError('snapshot');
      failure.details = error?.details || [String(error?.message || 'snapshot failed')];
      throw failure;
    }
  }

  // Install-time snapshot for a package that does not live in the repository
  // checkout. The source is a downloaded candidate rather than `appsRoot`, so it
  // is only trusted when it is confined to the host-owned candidate root and its
  // contents hash to the digest Suite Manager already validated.
  //
  // The agent independently enforces the namespacing rule: a candidate snapshot
  // must be installed under an `x-<namespace>-<manifest id>` package id whose
  // suffix is the package's own manifest id. A non-repository package therefore
  // cannot occupy an official package's identity even if Suite Manager asked it
  // to, because every runtime name derives from this package id.
  async snapshotExternalAppPackage({ candidateDigest, candidatePath, instanceId, packageId }) {
    // Lexical confinement alone can be bypassed by a symlink placed beneath
    // the Suite-Manager-writable candidate root. Compare canonical filesystem
    // paths before the privileged agent reads any package-controlled file.
    const candidateRoot = await fsp.realpath(path.resolve(this.appCandidateRoot));
    const source = await fsp.realpath(path.resolve(candidatePath));
    const relativeSource = path.relative(candidateRoot, source);
    const instanceRoot = path.join(this.appPackageRoot, instanceId);
    const installed = path.join(instanceRoot, 'installed');
    const temporary = path.join(instanceRoot, `.snapshot-${crypto.randomUUID()}`);
    try {
      if (!relativeSource || relativeSource.startsWith('..') || path.isAbsolute(relativeSource)) throw new Error('CANDIDATE_PATH_OUTSIDE_ROOT');
      const identity = parseNamespacedPackageId(packageId);
      if (!identity.namespaced) throw new Error('EXTERNAL_PACKAGE_ID_NOT_NAMESPACED');
      const manifest = JSON.parse(await fsp.readFile(path.join(source, 'manifest.json'), 'utf8'));
      if (manifest.id !== identity.packageId) throw new Error('EXTERNAL_PACKAGE_ID_MISMATCH');
      if (digestAppPackage(source, { manifest }) !== candidateDigest) throw new Error('PACKAGE_DIGEST_MISMATCH');
      if (fs.existsSync(installed)) throw new Error('INSTALLED_SNAPSHOT_EXISTS');

      await fsp.mkdir(temporary, { recursive: true, mode: 0o750 });
      for (const file of collectPackageFiles(source, { manifest })) {
        const target = path.join(temporary, ...file.relativePath.split('/'));
        await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o750 });
        await fsp.copyFile(file.absolutePath, target);
        const sourceMode = (await fsp.stat(file.absolutePath)).mode;
        await fsp.chmod(target, sourceMode & 0o111 ? 0o750 : 0o640);
      }
      if (digestAppPackage(temporary, { manifest }) !== candidateDigest) throw new Error('COPIED_PACKAGE_DIGEST_MISMATCH');
      await this.applySnapshotGroup(instanceRoot);
      await fsp.rename(temporary, installed);
      return { snapshotPath: installed, steps: ['candidate-confined', 'identity-verified', 'validated', 'copied', 'verified', 'promoted'] };
    } catch (error) {
      await fsp.rm(temporary, { force: true, recursive: true }).catch(() => {});
      const failure = new AppApplyError('snapshot');
      failure.details = error?.details || [String(error?.message || 'snapshot failed')];
      throw failure;
    }
  }

  async stageAppPackageUpdate({ candidateDigest, candidatePath, expectedInstalledDigest, instanceId, packageId }) {
    const candidateRoot = path.resolve(this.appCandidateRoot);
    const source = path.resolve(candidatePath);
    const relativeSource = path.relative(candidateRoot, source);
    const instanceRoot = path.join(this.appPackageRoot, instanceId);
    const installed = path.join(instanceRoot, 'installed');
    const staged = path.join(instanceRoot, 'candidate');
    const temporary = path.join(instanceRoot, `.candidate-${crypto.randomUUID()}`);
    try {
      if (!relativeSource || relativeSource.startsWith('..') || path.isAbsolute(relativeSource)) throw new Error('CANDIDATE_PATH_OUTSIDE_ROOT');
      verifySnapshotIdentity(installed, { errorMessage: 'INSTALLED_PACKAGE_CHANGED', expectedDigest: expectedInstalledDigest, packageId });
      const candidateManifest = verifySnapshotIdentity(source, { errorMessage: 'CANDIDATE_PACKAGE_CHANGED', expectedDigest: candidateDigest, packageId });
      await fsp.rm(staged, { force: true, recursive: true });
      await fsp.mkdir(temporary, { recursive: true, mode: 0o750 });
      for (const file of collectPackageFiles(source, { manifest: candidateManifest })) {
        const target = path.join(temporary, ...file.relativePath.split('/'));
        await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o750 });
        await fsp.copyFile(file.absolutePath, target);
        const sourceMode = (await fsp.stat(file.absolutePath)).mode;
        await fsp.chmod(target, sourceMode & 0o111 ? 0o750 : 0o640);
      }
      if (digestAppPackage(temporary, { manifest: candidateManifest }) !== candidateDigest) throw new Error('COPIED_CANDIDATE_DIGEST_MISMATCH');
      await this.applySnapshotGroup(instanceRoot);
      await fsp.rename(temporary, staged);
      return { snapshotPath: staged, steps: ['installed-identity-verified', 'candidate-identity-verified', 'copied', 'verified', 'staged'] };
    } catch (error) {
      await fsp.rm(temporary, { force: true, recursive: true }).catch(() => {});
      const failure = new AppApplyError('snapshot');
      failure.code = ['INSTALLED_PACKAGE_CHANGED', 'CANDIDATE_PACKAGE_CHANGED'].includes(error?.message) ? 'APP_UPDATE_IDENTITY_CHANGED' : failure.code;
      failure.statusCode = failure.code === 'APP_UPDATE_IDENTITY_CHANGED' ? 409 : failure.statusCode;
      failure.details = [String(error?.message || 'update staging failed')];
      throw failure;
    }
  }

  imagePresent(image) {
    return this.execute(this.dockerBinary, ['image', 'inspect', '--format', '{{.Id}}', image], { timeoutMs: 30000 }).then(() => true, () => false);
  }

  async pullBaseImage(image) {
    for (const delayMs of [...BASE_IMAGE_PULL_RETRY_DELAYS_MS, null]) {
      try {
        return await this.execute(this.dockerBinary, ['pull', image], { timeoutMs: BASE_IMAGE_PULL_TIMEOUT_MS });
      } catch (error) {
        if (delayMs === null || error?.timedOut) throw error;
        await this.pause(delayMs);
      }
    }
  }

  async buildServiceImage(service, { cwd, labels }, onActivity) {
    // The tag names the package digest and source revision, so an image under it is this build already.
    if (await this.imagePresent(service.imageTag)) return false;
    for (const image of baseImages(path.join(cwd, service.dockerfile))) {
      if (await this.imagePresent(image)) continue;
      onActivity(`downloading ${image} for service "${service.id}"`);
      await this.pullBaseImage(image);
    }
    onActivity(`docker build for service "${service.id}"`);
    await this.execute(this.dockerBinary, [
      'build', '--file', service.dockerfile, '--tag', service.imageTag,
      ...Object.entries(labels).flatMap(([key, value]) => ['--label', `mos.${key}=${value}`]),
      '.',
    ], { cwd, timeoutMs: BUILD_TIMEOUT_MS });
    return true;
  }

  async buildAppPackageUpdate({ candidateDigest, expectedInstalledDigest, instanceId, packageId, packageVersion, services, sourceRevision }) {
    const instanceRoot = path.join(this.appPackageRoot, instanceId);
    const installed = path.join(instanceRoot, 'installed');
    const candidate = path.join(instanceRoot, 'candidate');
    let activity = STAGE_ACTIVITY.build;
    try {
      verifySnapshotIdentity(installed, { errorMessage: 'INSTALLED_PACKAGE_CHANGED', expectedDigest: expectedInstalledDigest, packageId });
      verifySnapshotIdentity(candidate, { errorMessage: 'CANDIDATE_PACKAGE_CHANGED', expectedDigest: candidateDigest, packageId });
      const labels = { package: packageId, 'package-version': packageVersion, 'package-digest': candidateDigest, 'source-revision': sourceRevision };
      for (const service of services) {
        await this.buildServiceImage(service, { cwd: candidate, labels }, (next) => { activity = next; });
      }
      return { steps: ['installed-identity-verified', 'candidate-identity-verified', 'candidate-built'] };
    } catch (error) {
      const failure = new AppApplyError('build', describeFailure(error, activity));
      failure.code = ['INSTALLED_PACKAGE_CHANGED', 'CANDIDATE_PACKAGE_CHANGED'].includes(error?.message) ? 'APP_UPDATE_IDENTITY_CHANGED' : failure.code;
      failure.statusCode = failure.code === 'APP_UPDATE_IDENTITY_CHANGED' ? 409 : failure.statusCode;
      throw failure;
    }
  }

  platformRevisionLabelArgs() {
    return this.platformRevision ? ['--label', `mos.platform-revision=${this.platformRevision}`] : [];
  }

  // Every package gets its own network, whether it runs one service or ten. A
  // package left on Docker's default bridge is reachable by every other package
  // there, which is access no owner granted: connecting two apps is what joins
  // them, and nothing else should.
  async startPackageContainers({ instanceId, packageDigest, packageId, packageVersion, services, sourceRevision }) {
    const serviceCount = services.length;
    const networkName = this.networkName(packageId);
    await this.ensurePackageNetwork(networkName);
    await this.ensureAppVolumes({ instanceId, packageId, services });
    const mounts = await this.containerMountArgs(packageId, services);
    for (const service of services) {
      await this.runContainer(packageId, service, this.containerArgs({ mounts, networkName, packageDigest, packageId, packageVersion, service, serviceCount, sourceRevision })).catch((error) => {
        if (error instanceof AppApplyError) throw error;
        const details = describeFailure(error, `docker run for service "${service.id}"`);
        if (loopbackPortTaken(error, service.loopbackPort)) throw portTakenFailure(service, details);
        throw new AppApplyError('run', details);
      });
    }
  }

  // What the agent can say about why a step failed, for a failure's details.
  // A health timeout is the one failure where nothing exited non-zero, so it
  // is explained from the containers' own state and last log lines instead.
  async explainFailure(error, { activity, runtime = null, stage }) {
    if (error instanceof AppApplyError) return error.details;
    if (stage === 'health' && runtime) {
      return [describeProbe(error, runtime.healthTarget), ...await this.describeContainers(runtime)];
    }
    return describeFailure(error, activity || STAGE_ACTIVITY[stage] || 'the operation');
  }

  // Each container's state and last log lines, best effort: a container that
  // never started has nothing to inspect, and that is itself the finding.
  async describeContainers({ packageId, services }) {
    const mask = environmentSecrets(services);
    const details = [];
    for (const service of services) {
      const name = this.containerName(packageId, service.id, services.length);
      const state = await this.execute(this.dockerBinary, ['inspect', '--format', '{{json .State}}', name], { timeoutMs: 10_000 })
        .then((result) => JSON.parse(String(result?.stdout || '').trim() || 'null'))
        .catch(() => null);
      const logs = await this.execute(this.dockerBinary, ['logs', '--tail', String(CONTAINER_LOG_TAIL_LINES), name], { mask, timeoutMs: 10_000 })
        .then((result) => tailOutput(result?.output || '', { chars: CONTAINER_LOG_TAIL_CHARS, lines: CONTAINER_LOG_TAIL_LINES }))
        .catch(() => '');
      const header = maskValues(`Container ${name} ${describeContainerState(state)}.`, mask);
      details.push(logs ? `${header}\nIts last log lines:\n${indent(logs)}` : `${header}\nIt has written no log lines.`);
    }
    return details;
  }

  async activateAppPackageUpdate({ candidate, installed }) {
    const instanceRoot = path.join(this.appPackageRoot, candidate.instanceId);
    const installedDir = path.join(instanceRoot, 'installed');
    const candidateDir = path.join(instanceRoot, 'candidate');
    const routeSnapshot = `${this.routesPath}.before-update-${process.pid}`;
    let routesChanged = false;
    let candidateStarted = false;
    let oldRuntimeStopped = false;
    let stage = 'snapshot';
    try {
      verifySnapshotIdentity(installedDir, { errorMessage: 'INSTALLED_PACKAGE_CHANGED', expectedDigest: installed.packageDigest, packageId: installed.packageId });
      verifySnapshotIdentity(candidateDir, { errorMessage: 'CANDIDATE_PACKAGE_CHANGED', expectedDigest: candidate.packageDigest, packageId: candidate.packageId });

      stage = 'stop';
      await this.removePackageContainers({ packageId: installed.packageId, serviceIds: installed.services.map((service) => service.id), serviceCount: installed.services.length });
      oldRuntimeStopped = true;
      candidateStarted = true;
      stage = 'run';
      await this.startPackageContainers(candidate);
      stage = 'health';
      await this.waitUntilHealthy(candidate);

      await this.recordOpenRoutes(candidate.instanceId, candidate.openRoutes);
      const currentRoutes = fs.existsSync(this.routesPath) ? await fsp.readFile(this.routesPath, 'utf8') : null;
      const nextRoutes = upsertAppRouteBlock(currentRoutes, { caddyRoutes: candidate.caddyRoutes, packageId: candidate.packageId });
      routesChanged = currentRoutes !== nextRoutes;
      if (routesChanged) {
        stage = 'caddy-validation';
        const routeCandidate = `${this.routesPath}.candidate-${process.pid}`;
        try {
          await fsp.writeFile(routeCandidate, nextRoutes);
          await this.execute(this.caddyBinary, ['validate', '--adapter', 'caddyfile', '--config', routeCandidate], { timeoutMs: 20000 });
        } finally {
          await fsp.rm(routeCandidate, { force: true }).catch(() => {});
        }
        await snapshot(this.routesPath, routeSnapshot);
        stage = 'writing';
        await atomicWrite(this.routesPath, nextRoutes);
        stage = 'caddy-reload';
        await this.execute('/usr/bin/systemctl', ['reload', 'caddy.service'], { timeoutMs: 20000 });
      }
      return { steps: ['installed-identity-verified', 'candidate-identity-verified', 'old-runtime-stopped', 'candidate-started', 'candidate-healthy', ...(routesChanged ? ['route-written', 'caddy-reloaded'] : [])] };
    } catch (error) {
      // Explained before the candidate is torn down: its containers are the
      // evidence, and the rollback below removes them.
      const explanation = await this.explainFailure(error, { runtime: candidate, stage });
      if (routesChanged) {
        await restore(routeSnapshot, this.routesPath).catch(() => {});
        await this.execute('/usr/bin/systemctl', ['reload', 'caddy.service'], { timeoutMs: 10000 }).catch(() => {});
      }
      if (!oldRuntimeStopped) {
        const failure = new AppApplyError('snapshot', explanation);
        failure.code = 'APP_UPDATE_IDENTITY_CHANGED';
        failure.statusCode = 409;
        throw failure;
      }
      if (candidateStarted) await this.removePackageContainers({ packageId: candidate.packageId, serviceIds: candidate.services.map((service) => service.id), serviceCount: candidate.services.length }).catch(() => {});
      let restoring = 'run';
      try {
        await this.startPackageContainers(installed);
        restoring = 'health';
        await this.waitUntilHealthy(installed);
      } catch (rollbackError) {
        const failure = new AppApplyError('run', [
          ...explanation,
          'Restarting the previous version then failed too:',
          ...await this.explainFailure(rollbackError, { runtime: installed, stage: restoring }),
        ]);
        failure.code = 'APP_UPDATE_ROLLBACK_FAILED';
        throw failure;
      }
      const failure = new AppApplyError(error?.message === 'INSTALLED_PACKAGE_CHANGED' || error?.message === 'CANDIDATE_PACKAGE_CHANGED' ? 'snapshot' : 'run', [...explanation, 'The previous version was restarted and is running again.']);
      failure.code = ['INSTALLED_PACKAGE_CHANGED', 'CANDIDATE_PACKAGE_CHANGED'].includes(error?.message) ? 'APP_UPDATE_IDENTITY_CHANGED' : 'APP_UPDATE_ACTIVATION_FAILED';
      failure.statusCode = failure.code === 'APP_UPDATE_IDENTITY_CHANGED' ? 409 : 502;
      throw failure;
    } finally {
      await fsp.rm(routeSnapshot, { force: true }).catch(() => {});
      await fsp.rm(`${routeSnapshot}.missing`, { force: true }).catch(() => {});
    }
  }

  // Undo a promotion a crash interrupted between its two renames. The displaced
  // snapshot still sitting under its deterministic name means the promotion
  // never returned, so Suite Manager still records the old digest; reverting
  // the swap is the only repair that makes disk match that record again, and it
  // is what lets a retried promote or a rollback verify and proceed. Each
  // branch is itself crash-safe: every intermediate state maps back onto one of
  // these branches on the next run.
  async repairInterruptedPromotion(instanceRoot) {
    const displaced = path.join(instanceRoot, DISPLACED_INSTALLED_DIR);
    if (!fs.existsSync(displaced)) return false;
    const installed = path.join(instanceRoot, 'installed');
    const candidate = path.join(instanceRoot, 'candidate');
    if (fs.existsSync(installed)) {
      // All three directories at once is not a state the promotion sequence can
      // produce; repair nothing rather than guess which snapshot to discard.
      if (fs.existsSync(candidate)) return false;
      await fsp.rename(installed, candidate);
    }
    await fsp.rename(displaced, installed);
    return true;
  }

  // Startup sweep: repair every instance a crash left mid-promotion, so a
  // half-swapped app is already whole again before any request can reach it.
  async sweepInterruptedPromotions() {
    let entries = [];
    try { entries = await fsp.readdir(this.appPackageRoot, { withFileTypes: true }); } catch { return 0; }
    let repaired = 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (await this.repairInterruptedPromotion(path.join(this.appPackageRoot, entry.name)).catch(() => false)) repaired += 1;
    }
    return repaired;
  }

  async promoteAppPackageUpdate({ candidateDigest, expectedInstalledDigest, installedSourceRevision, instanceId, packageId, rollbackSafe }) {
    const instanceRoot = path.join(this.appPackageRoot, instanceId);
    const installed = path.join(instanceRoot, 'installed');
    const candidate = path.join(instanceRoot, 'candidate');
    const previous = path.join(instanceRoot, 'previous');
    const previousImages = path.join(instanceRoot, 'previous-images.json');
    const displaced = path.join(instanceRoot, DISPLACED_INSTALLED_DIR);
    try {
      await this.repairInterruptedPromotion(instanceRoot).catch(() => {});
      const installedManifest = verifySnapshotIdentity(installed, { errorMessage: 'INSTALLED_PACKAGE_CHANGED', expectedDigest: expectedInstalledDigest, packageId });
      verifySnapshotIdentity(candidate, { errorMessage: 'CANDIDATE_PACKAGE_CHANGED', expectedDigest: candidateDigest, packageId });
      // Named from the manifest the digest check above just proved, so the caller
      // cannot widen a reclamation by describing the outgoing package as
      // something other than what is actually on disk.
      const superseded = packageImageTags({ manifest: installedManifest, packageDigest: expectedInstalledDigest, packageId, sourceRevision: installedSourceRevision });
      const evicted = await readRetainedImageTags(previousImages);
      await fsp.rm(displaced, { force: true, recursive: true });
      await fsp.rename(installed, displaced);
      try { await fsp.rename(candidate, installed); }
      catch (error) { await fsp.rename(displaced, installed).catch(() => {}); throw error; }
      await fsp.rm(previous, { force: true, recursive: true });
      await fsp.rm(previousImages, { force: true });
      if (rollbackSafe) {
        await fsp.rename(displaced, previous);
        if (superseded.length) await atomicWrite(previousImages, `${JSON.stringify({ imageTags: superseded })}\n`, 0o640);
      } else {
        await fsp.rm(displaced, { force: true, recursive: true });
      }
      // Reclaim the images of every snapshot no longer reachable: the one just
      // evicted from `previous`, plus the outgoing one unless it is being kept
      // for rollback. This runs after the swap because the update is already
      // committed by then, and freeing disk must never be able to undo it.
      const imagesReclaimed = await this.reclaimImages([...evicted, ...(rollbackSafe ? [] : superseded)]);
      return { imagesReclaimed, previousRetained: rollbackSafe, snapshotPath: installed, steps: ['installed-identity-verified', 'candidate-identity-verified', 'snapshot-promoted', ...(rollbackSafe ? ['previous-retained'] : []), ...(imagesReclaimed ? ['superseded-images-reclaimed'] : [])] };
    } catch (error) {
      const failure = new AppApplyError('snapshot');
      failure.code = ['INSTALLED_PACKAGE_CHANGED', 'CANDIDATE_PACKAGE_CHANGED'].includes(error?.message) ? 'APP_UPDATE_IDENTITY_CHANGED' : 'APP_UPDATE_PROMOTION_FAILED';
      failure.statusCode = failure.code === 'APP_UPDATE_IDENTITY_CHANGED' ? 409 : 502;
      failure.details = [String(error?.message || 'snapshot promotion failed')];
      throw failure;
    }
  }

  // Remove images no snapshot refers to any more. Deliberately without --force:
  // an image a container still references must stay, and docker refusing is a
  // better check than one this agent would have to make for itself. Every
  // failure is ignored for the same reason — an image that cannot be removed is
  // wasted disk, never a reason to fail an update that already succeeded.
  async reclaimImages(imageTags) {
    let reclaimed = 0;
    for (const imageTag of imageTags) {
      if (!RECLAIMABLE_IMAGE_PATTERN.test(String(imageTag))) continue;
      const removed = await this.execute(this.dockerBinary, ['image', 'rm', imageTag], { timeoutMs: 60000 }).then(() => true, () => false);
      if (removed) reclaimed += 1;
    }
    return reclaimed;
  }

  async rollbackAppPackageUpdate({ candidate, installed }) {
    const instanceRoot = path.join(this.appPackageRoot, installed.instanceId);
    const installedDir = path.join(instanceRoot, 'installed');
    const candidateDir = path.join(instanceRoot, 'candidate');
    let stage = 'snapshot';
    try {
      await this.repairInterruptedPromotion(instanceRoot).catch(() => {});
      verifySnapshotIdentity(installedDir, { errorMessage: 'INSTALLED_PACKAGE_CHANGED', expectedDigest: installed.packageDigest, packageId: installed.packageId });
      verifySnapshotIdentity(candidateDir, { errorMessage: 'CANDIDATE_PACKAGE_CHANGED', expectedDigest: candidate.packageDigest, packageId: candidate.packageId });
      stage = 'stop';
      await this.removePackageContainers({ packageId: candidate.packageId, serviceIds: candidate.services.map((service) => service.id), serviceCount: candidate.services.length });
      stage = 'run';
      await this.startPackageContainers(installed);
      stage = 'health';
      await this.waitUntilHealthy(installed);
      await this.recordOpenRoutes(installed.instanceId, installed.openRoutes);
      const currentRoutes = fs.existsSync(this.routesPath) ? await fsp.readFile(this.routesPath, 'utf8') : null;
      const nextRoutes = upsertAppRouteBlock(currentRoutes, { caddyRoutes: installed.caddyRoutes, packageId: installed.packageId });
      if (currentRoutes !== nextRoutes) {
        stage = 'caddy-validation';
        const routeCandidate = `${this.routesPath}.rollback-${process.pid}`;
        await fsp.writeFile(routeCandidate, nextRoutes);
        await this.execute(this.caddyBinary, ['validate', '--adapter', 'caddyfile', '--config', routeCandidate], { timeoutMs: 20000 });
        await fsp.rm(routeCandidate, { force: true }).catch(() => {});
        stage = 'writing';
        await atomicWrite(this.routesPath, nextRoutes);
        stage = 'caddy-reload';
        await this.execute('/usr/bin/systemctl', ['reload', 'caddy.service'], { timeoutMs: 20000 });
      }
      // The candidate this rollback abandoned never became installed, and the
      // old runtime is serving again, so nothing refers to the images built for
      // it. A retry rebuilds them from the same cached layers.
      const imagesReclaimed = await this.reclaimImages(candidate.services.map((service) => service.imageTag));
      return { imagesReclaimed, steps: ['candidate-runtime-stopped', 'installed-runtime-started', 'installed-runtime-healthy', 'installed-route-restored', ...(imagesReclaimed ? ['candidate-images-reclaimed'] : [])] };
    } catch (error) {
      const failure = new AppApplyError('run', await this.explainFailure(error, { runtime: installed, stage }));
      failure.code = 'APP_UPDATE_ROLLBACK_FAILED';
      throw failure;
    }
  }

  async applyAppService({ caddyRoutes, dockerfile, environment = {}, healthHost, healthTarget, imageTag, instanceId, internalPort, loopbackPort, packageDigest, packageId, packageVersion, sourceRevision, volumes }) {
    return this.applyAppServices({
      caddyRoutes,
      healthHost,
      healthTarget,
      instanceId,
      packageDigest,
      packageId,
      packageVersion,
      sourceRevision,
      services: [{
        dockerfile,
        environment,
        id: packageId,
        imageTag,
        internalPort,
        loopbackPort,
        public: true,
        volumes,
      }],
    });
  }

  // What one app cost to bring up, from the first `docker build` to healthy,
  // recorded only when it succeeded: a build that failed after a minute says
  // nothing about how long a working one takes. The build alone is kept too,
  // for whoever wants to set install expectations from it.
  recordAppTiming({ buildSeconds, packageDir, packageId, startedAt }) {
    let displayName = null;
    try {
      const name = JSON.parse(fs.readFileSync(path.join(packageDir, 'manifest.json'), 'utf8')).name;
      displayName = typeof name === 'string' && name.trim() ? name.trim() : null;
    } catch {}
    recordBuildTiming(this.buildTimingsPath, { buildSeconds, displayName, packageId, seconds: (this.now() - startedAt) / 1000 });
  }

  // A second start of an app while one runs is refused here, where it would otherwise
  // remove the containers the first one is waiting on.
  async applyAppServices(input) {
    if (this.starting.has(input.packageId)) {
      throw new CodedError('APP_OPERATION_IN_PROGRESS', 'MOS is already starting this app. Wait for it to finish before starting it again.', { statusCode: 409 });
    }
    const progress = new StartProgress(this.now);
    this.starting.set(input.packageId, progress);
    try {
      return await this.startAppServices(input, progress);
    } finally {
      this.starting.delete(input.packageId);
      progress.settle();
    }
  }

  async startAppServices({ caddyRoutes, healthHost, healthTarget, instanceId, openRoutes = null, packageDigest, packageId, packageVersion, services, sourceRevision }, progress) {
    await this.reopening.catch(() => {});
    const packageDir = path.join(this.appPackageRoot, instanceId, 'installed');
    const routeSnapshot = `${this.routesPath}.before-${process.pid}`;
    let routesChanged = false;
    let stage = 'build';
    let activity = STAGE_ACTIVITY.build;
    const startedAt = this.now();
    let buildSeconds = null;
    let built = false;

    try {
      verifySnapshotIdentity(packageDir, { errorMessage: 'PACKAGE_SNAPSHOT_MISMATCH', expectedDigest: packageDigest, packageId });
      const serviceCount = services.length;
      const labels = { package: packageId, 'package-version': packageVersion, 'package-digest': packageDigest, 'source-revision': sourceRevision };
      for (const service of services) {
        built = await this.buildServiceImage(service, { cwd: packageDir, labels }, (next) => { activity = next; }) || built;
      }
      buildSeconds = (this.now() - startedAt) / 1000;

      stage = 'storage';
      activity = STAGE_ACTIVITY.storage;
      const mounts = await this.containerMountArgs(packageId, services);

      if (progress.controller.signal.aborted) throw new AppApplyError('cancelled', ['Stopped before starting the app, because it is being uninstalled.']);
      stage = 'run';
      activity = STAGE_ACTIVITY.run;
      progress.enter('start');
      await this.removePackageContainers({ packageId, serviceIds: services.map((service) => service.id), serviceCount });
      const networkName = this.networkName(packageId);
      activity = `docker network create for ${networkName}`;
      await this.ensurePackageNetwork(networkName);

      await this.ensureAppVolumes({ instanceId, packageId, services });
      for (const service of services) {
        activity = `docker run for service "${service.id}"`;
        await this.runContainer(packageId, service, this.containerArgs({ mounts, networkName, packageDigest, packageId, packageVersion, service, serviceCount, sourceRevision })).catch((error) => {
          throw loopbackPortTaken(error, service.loopbackPort) ? portTakenFailure(service, describeFailure(error, activity)) : error;
        });
      }

      stage = 'health';
      activity = STAGE_ACTIVITY.health;
      progress.enter('health');
      await this.waitUntilHealthy({ healthHost, healthTarget, packageId, services }, {
        onProbe: (probe) => { progress.lastProbe = probe; },
        signal: progress.controller.signal,
      });
      // Only a build says how long a first install takes; a restart on built images does not.
      if (built) this.recordAppTiming({ buildSeconds, packageDir, packageId, startedAt });
      progress.enter('route');

      await this.recordOpenRoutes(instanceId, openRoutes);
      const currentRoutes = fs.existsSync(this.routesPath) ? await fsp.readFile(this.routesPath, 'utf8') : null;
      const nextRoutes = upsertAppRouteBlock(currentRoutes, { caddyRoutes, packageId });
      routesChanged = currentRoutes !== nextRoutes;
      if (routesChanged) {
        stage = 'caddy-validation';
        activity = STAGE_ACTIVITY[stage];
        const candidate = `${this.routesPath}.candidate-${process.pid}`;
        try {
          await fsp.writeFile(candidate, nextRoutes);
          await this.execute(this.caddyBinary, ['validate', '--adapter', 'caddyfile', '--config', candidate], { timeoutMs: 20000 });
        } finally {
          await fsp.rm(candidate, { force: true }).catch(() => {});
        }
        await snapshot(this.routesPath, routeSnapshot);

        stage = 'writing';
        activity = STAGE_ACTIVITY[stage];
        await atomicWrite(this.routesPath, nextRoutes);

        stage = 'caddy-reload';
        activity = STAGE_ACTIVITY[stage];
        await this.execute('/usr/bin/systemctl', ['reload', 'caddy.service'], { timeoutMs: 20000 });
        await fsp.rm(routeSnapshot, { force: true }).catch(() => {});
        await fsp.rm(`${routeSnapshot}.missing`, { force: true }).catch(() => {});
      }

      return { steps: ['built', 'started', 'healthy', ...(routesChanged ? ['route-written', 'caddy-reloaded'] : [])] };
    } catch (error) {
      // Its volumes stay, so the data a first start wrote is there for the retry.
      if (error?.message === 'APP_CANCELLED') {
        await this.removePackageContainers({ packageId, serviceCount: services.length, serviceIds: services.map((service) => service.id) }).catch(() => {});
        throw new AppApplyError('cancelled', [`Stopped after ${describeDuration(error.waitedMs)} of waiting; the last probe got: ${error.lastProbe || 'no answer'}.`]);
      }
      const failure = error instanceof AppApplyError
        ? error
        : new AppApplyError(stage, await this.explainFailure(error, { activity, runtime: { healthHost, healthTarget, packageId, services }, stage }));
      // A half-started app holds ports and memory for nothing; a health failure keeps its containers for their logs.
      if (stage === 'run') await this.removePackageContainers({ packageId, serviceCount: services.length, serviceIds: services.map((service) => service.id) }).catch(() => {});
      if (routesChanged) {
        await restore(routeSnapshot, this.routesPath).catch(() => {});
        await this.execute('/usr/bin/systemctl', ['reload', 'caddy.service'], { timeoutMs: 10000 }).catch(() => {});
      }
      throw failure;
    }
  }

  openRoutesPath(instanceId) {
    return path.join(this.appPackageRoot, instanceId, OPEN_ROUTES_FILENAME);
  }

  // Kept only while the app is held, so a claim can open it without the request that built it.
  async recordOpenRoutes(instanceId, openRoutes) {
    if (openRoutes) await atomicWrite(this.openRoutesPath(instanceId), openRoutes, 0o600);
    else await fsp.rm(this.openRoutesPath(instanceId), { force: true });
  }

  async claimAppAccount({ account, instanceId, packageDigest, packageId }) {
    const packageDir = path.join(this.appPackageRoot, instanceId, 'installed');
    verifySnapshotIdentity(packageDir, { errorMessage: 'PACKAGE_SNAPSHOT_MISMATCH', expectedDigest: packageDigest, packageId });
    const manifest = JSON.parse(await fsp.readFile(path.join(packageDir, 'manifest.json'), 'utf8'));
    const declared = accountOf(manifest);
    const serviceIds = Object.keys(manifest.resources?.services || {});
    if (!declared || !serviceIds.includes(declared.service)) {
      throw new CodedError('APP_ACCOUNT_NOT_DECLARED', 'This app does not let MOS create its account.', { statusCode: 409 });
    }
    const mask = [account.password];
    let output;
    try {
      ({ stdout: output } = await this.execute(this.dockerBinary, ['exec', '-i', this.containerName(packageId, declared.service, serviceIds.length), ...declared.command], {
        input: `${JSON.stringify(account)}\n`,
        mask,
        timeoutMs: COMMAND_TIMEOUT_MS,
      }));
    } catch (error) {
      if (error?.timedOut) throw accountFailure({ detail: 'The command did not finish within two minutes.', error: 'not-ready' });
      output = error?.output || '';
    }
    const answer = parseAccountAnswer(maskValues(output, mask));
    if (answer.error) throw accountFailure({ ...answer, detail: maskValues(answer.detail, mask) });
    const opened = await this.openHeldRoutes({ instanceId, packageId });
    return { result: answer.result, steps: ['account-set', ...(opened ? ['route-written', 'caddy-reloaded'] : [])] };
  }

  // The AI tools entry's own commands, from the verified snapshot. `verb` is issue or revoke.
  async runAiTokenCommand({ input, instanceId, packageDigest, packageId, verb }) {
    const packageDir = path.join(this.appPackageRoot, instanceId, 'installed');
    verifySnapshotIdentity(packageDir, { errorMessage: 'PACKAGE_SNAPSHOT_MISMATCH', expectedDigest: packageDigest, packageId });
    const manifest = JSON.parse(await fsp.readFile(path.join(packageDir, 'manifest.json'), 'utf8'));
    const declared = aiTokenCommandsOf(manifest);
    const serviceIds = Object.keys(manifest.resources?.services || {});
    if (!declared || !serviceIds.includes(declared.service)) {
      throw new CodedError('APP_AI_TOKEN_NOT_DECLARED', 'This app does not issue AI tokens by command.', { statusCode: 409 });
    }
    const mask = input.token ? [input.token] : [];
    let output;
    try {
      ({ stdout: output } = await this.execute(this.dockerBinary, ['exec', '-i', this.containerName(packageId, declared.service, serviceIds.length), ...declared[verb]], {
        input: `${JSON.stringify(input)}\n`,
        mask,
        timeoutMs: COMMAND_TIMEOUT_MS,
      }));
    } catch (error) {
      throw new CodedError('APP_AI_TOKEN_FAILED', error?.timedOut ? 'The app did not answer within two minutes.' : 'The app could not do that.', { details: [maskValues(error?.output || '', mask)].filter(Boolean), statusCode: 502 });
    }
    const answer = parseAiTokenAnswer(output, verb);
    if (!answer) throw new CodedError('APP_AI_TOKEN_FAILED', 'The app gave no answer MOS understands.', { statusCode: 502 });
    return answer;
  }

  async openHeldRoutes({ instanceId, packageId }) {
    let openRoutes;
    try {
      openRoutes = await fsp.readFile(this.openRoutesPath(instanceId), 'utf8');
    } catch {
      return false;
    }
    const currentRoutes = fs.existsSync(this.routesPath) ? await fsp.readFile(this.routesPath, 'utf8') : null;
    const nextRoutes = upsertAppRouteBlock(currentRoutes, { caddyRoutes: openRoutes, packageId });
    const routeSnapshot = `${this.routesPath}.before-claim-${process.pid}`;
    const candidate = `${this.routesPath}.candidate-${process.pid}`;
    try {
      await fsp.writeFile(candidate, nextRoutes);
      await this.execute(this.caddyBinary, ['validate', '--adapter', 'caddyfile', '--config', candidate], { timeoutMs: 20000 });
      await snapshot(this.routesPath, routeSnapshot);
      await atomicWrite(this.routesPath, nextRoutes);
      await this.execute('/usr/bin/systemctl', ['reload', 'caddy.service'], { timeoutMs: 20000 });
    } catch (error) {
      if (fs.existsSync(routeSnapshot) || fs.existsSync(`${routeSnapshot}.missing`)) {
        await restore(routeSnapshot, this.routesPath).catch(() => {});
        await this.execute('/usr/bin/systemctl', ['reload', 'caddy.service'], { timeoutMs: 10000 }).catch(() => {});
      }
      throw new AppApplyError('caddy-reload', describeFailure(error, 'opening the app\'s address'));
    } finally {
      for (const file of [candidate, routeSnapshot, `${routeSnapshot}.missing`]) await fsp.rm(file, { force: true }).catch(() => {});
    }
    await fsp.rm(this.openRoutesPath(instanceId), { force: true });
    return true;
  }

  async checkAppHealth({ healthHost, healthTarget, page = null }) {
    try {
      await this.waitForReady(healthTarget, { deadlineMs: HEALTH_REFRESH_TIMEOUT_MS, host: healthHost });
    } catch (error) {
      throw new AppApplyError('health', [describeProbe(error, healthTarget)]);
    }
    const loaded = page ? await this.probePage(page) : { ok: true };
    if (!loaded.ok) throw new AppApplyError(loaded.awaiting === 'certificate' ? 'certificate' : 'health', [`${page} did not load; the probe got: ${loaded.probe}.`]);
    return { status: 'healthy' };
  }

  // The container names attached to a network, empty when there is no such network.
  async networkMembers(networkName) {
    const output = await this.executeCapture(this.dockerBinary, ['network', 'inspect', '--format', '{{range .Containers}}{{.Name}} {{end}}', networkName], { timeoutMs: 30000 }).catch(() => '');
    return String(output).split(/\s+/u).filter(Boolean);
  }

  // A connection puts the joining package on the network the other one holds, so
  // that uninstalling the joiner takes nothing away from the app it joined. The
  // caller decides which side holds: a plugin joins the app it is a plugin for.
  //
  // Membership is read rather than assumed, because re-attaching a container that
  // is already on the network would drop the network out from under a working app
  // for as long as the reconnect takes, and because the holder is only attached to
  // its own network from the moment its containers were started with one.
  async connectPackageNetwork({ holderPackageId, holderServiceCount, holderServices, joinerPackageId, joinerServiceCount, joinerServices }) {
    const networkName = this.networkName(holderPackageId);
    const members = [
      ...holderServices.map((serviceId) => [holderPackageId, serviceId, holderServiceCount]),
      ...joinerServices.map((serviceId) => [joinerPackageId, serviceId, joinerServiceCount]),
    ];
    let activity = `docker network create for ${networkName}`;
    try {
      await this.ensurePackageNetwork(networkName);
      activity = `docker network inspect for ${networkName}`;
      const attached = await this.networkMembers(networkName);
      for (const [packageId, serviceId, serviceCount] of members) {
        const containerName = this.containerName(packageId, serviceId, serviceCount);
        if (attached.includes(containerName)) continue;
        const aliases = [...new Set([packageId, serviceId])].flatMap((alias) => ['--alias', alias]);
        activity = `docker network connect for ${containerName}`;
        await this.execute(this.dockerBinary, [
          'network',
          'connect',
          ...aliases,
          networkName,
          containerName,
        ], { timeoutMs: 30000 });
      }
      return { steps: ['network-connected'] };
    } catch (error) {
      throw new AppApplyError('network', describeFailure(error, activity));
    }
  }

  // Removes a package's own network, detaching whatever is still on it first: a
  // package joined to this one keeps its endpoint until it is disconnected, and
  // Docker refuses to remove a network that still has one.
  async removePackageNetwork(packageId) {
    const networkName = this.networkName(packageId);
    for (const containerName of await this.networkMembers(networkName)) {
      await this.execute(this.dockerBinary, ['network', 'disconnect', '--force', networkName, containerName], { timeoutMs: 30000 }).catch(() => {});
    }
    await this.execute(this.dockerBinary, ['network', 'rm', networkName], { timeoutMs: 30000 }).catch(() => {});
  }

  // The package network stays: an app keeps its addresses until it is uninstalled.
  async removePackageContainers({ packageId, serviceCount = 1, serviceIds = [] }) {
    const ids = serviceIds.length ? serviceIds : [packageId];
    await this.removeContainers(ids.map((serviceId) => this.containerName(packageId, serviceId, serviceCount)));
  }

  // The agent made the runtime, so it finds it by the labels it put on it, not by a list from a caller.
  async dockerIdsLabeled(kind, packageId) {
    const listing = kind === 'container' ? ['ps', '-aq'] : ['volume', 'ls', '-q'];
    const output = await this.executeCapture(this.dockerBinary, [...listing, '--filter', `label=${OWNERSHIP_LABELS.package}=${packageId}`], { timeoutMs: 30000 });
    return String(output).split(/\s+/u).filter(Boolean);
  }

  async removePackageRuntime(packageId) {
    await this.removeContainers(await this.dockerIdsLabeled('container', packageId));
    await this.removePackageNetwork(packageId);
  }

  // Stopped before removed, so each service gets its grace: `rm -f` alone kills at once.
  async removeContainers(containers) {
    if (!containers.length) return;
    await this.execute(this.dockerBinary, ['stop', ...containers], { timeoutMs: STOP_TIMEOUT_MS }).catch(() => {});
    await this.execute(this.dockerBinary, ['rm', '-f', ...containers], { timeoutMs: 30000 }).catch(() => {});
  }

  async stopAppService({ packageId }) {
    try {
      await this.removeContainers(await this.dockerIdsLabeled('container', packageId));
      return { steps: ['stopped'] };
    } catch {
      throw new AppApplyError('stop');
    }
  }

  // Everything an uninstalled app leaves behind on disk. The instance row is
  // deleted as soon as this returns, taking with it the only reference to this
  // directory and to the revision that names the images built from it, so
  // whatever is not reclaimed here is unreachable for good.
  async discardInstanceSnapshot({ installedSourceRevision, instanceId, packageId }) {
    const instanceRoot = path.join(this.appPackageRoot, instanceId);
    const imagesReclaimed = await this.reclaimImages(await this.instanceImageTags({ installedSourceRevision, instanceId, packageId }));
    const snapshotRemoved = await fsp.rm(instanceRoot, { force: true, recursive: true }).then(() => true, () => false);
    return { imagesReclaimed, snapshotRemoved };
  }

  // Named from the snapshot on disk and digested here rather than taken from the
  // caller: a package that is not the one this instance installed yields tags
  // that name nothing. The retained previous generation counts as the instance's too.
  async instanceImageTags({ installedSourceRevision, instanceId, packageId }) {
    const instanceRoot = path.join(this.appPackageRoot, instanceId);
    const installed = path.join(instanceRoot, 'installed');
    let current = [];
    try {
      const manifest = JSON.parse(await fsp.readFile(path.join(installed, 'manifest.json'), 'utf8'));
      if (manifest.id === expectedManifestId(packageId)) {
        current = packageImageTags({ manifest, packageDigest: digestAppPackage(installed, { manifest }), packageId, sourceRevision: installedSourceRevision });
      }
    } catch {
      current = [];
    }
    return [...current, ...await readRetainedImageTags(path.join(instanceRoot, 'previous-images.json'))];
  }

  // After a restore: what an uninstall reclaims, for every package the restored
  // state no longer holds. The restore itself removed only their containers.
  async reclaimOrphanedRuntime(installed) {
    const keptImages = new Set();
    for (const instance of installed) for (const imageTag of await this.instanceImageTags(instance)) keptImages.add(imageTag);
    const images = String(await this.executeCapture(this.dockerBinary, ['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}'], { timeoutMs: 30000 }))
      .split(/\s+/u)
      .filter((imageTag) => RECLAIMABLE_IMAGE_PATTERN.test(imageTag) && !keptImages.has(imageTag));
    const imagesReclaimed = await this.reclaimImages(images);
    const keptNetworks = new Set(installed.map(({ packageId }) => this.networkName(packageId)));
    const networks = String(await this.executeCapture(this.dockerBinary, ['network', 'ls', '--filter', 'name=mos-app-', '--format', '{{.Name}}'], { timeoutMs: 30000 }))
      .split(/\s+/u)
      .filter((name) => PACKAGE_NETWORK_PATTERN.test(name) && !keptNetworks.has(name));
    for (const name of networks) await this.removePackageNetwork(name.slice('mos-app-'.length));
    return { imagesReclaimed, networksRemoved: networks.length };
  }

  // Volumes made before v0.18.0 carry no labels, but the installed snapshot still
  // names them. An unreadable snapshot leaves only the labelled ones, every volume since.
  declaredVolumes(instanceId, packageId) {
    if (!instanceId) return [];
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(this.appPackageRoot, instanceId, 'installed', 'manifest.json'), 'utf8'));
      return Object.values(manifest.resources?.services || {}).flatMap((service) => serviceVolumeNames(packageId, service));
    } catch {
      return [];
    }
  }

  async removeAppService({ installedSourceRevision, instanceId, packageId }) {
    // A start still running would otherwise create the app again around the removal.
    const start = this.starting.get(packageId);
    if (start) {
      start.controller.abort();
      await start.settled;
    }
    const routeSnapshot = `${this.routesPath}.before-${process.pid}`;
    let routesChanged = false;
    let activity = STAGE_ACTIVITY.remove;
    try {
      await this.removePackageRuntime(packageId);
      this.releaseClaims(packageId);
      const volumes = new Set(await this.dockerIdsLabeled('volume', packageId));
      for (const name of this.declaredVolumes(instanceId, packageId)) {
        if ((await this.appVolumeState(name)).exists) volumes.add(name);
      }
      for (const volumeName of volumes) {
        activity = `docker volume rm for ${volumeName}`;
        await this.execute(this.dockerBinary, ['volume', 'rm', volumeName], { timeoutMs: 120000 });
      }

      const currentRoutes = fs.existsSync(this.routesPath) ? await fsp.readFile(this.routesPath, 'utf8') : null;
      const nextRoutes = removeAppRouteBlock(currentRoutes, packageId);
      routesChanged = currentRoutes !== nextRoutes;
      if (routesChanged) {
        activity = STAGE_ACTIVITY['caddy-validation'];
        const candidate = `${this.routesPath}.candidate-${process.pid}`;
        try {
          await fsp.writeFile(candidate, nextRoutes);
          await this.execute(this.caddyBinary, ['validate', '--adapter', 'caddyfile', '--config', candidate], { timeoutMs: 20000 });
        } finally {
          await fsp.rm(candidate, { force: true }).catch(() => {});
        }
        await snapshot(this.routesPath, routeSnapshot);
        activity = STAGE_ACTIVITY.writing;
        await atomicWrite(this.routesPath, nextRoutes);
        activity = STAGE_ACTIVITY['caddy-reload'];
        await this.execute('/usr/bin/systemctl', ['reload', 'caddy.service'], { timeoutMs: 20000 });
        await fsp.rm(routeSnapshot, { force: true }).catch(() => {});
        await fsp.rm(`${routeSnapshot}.missing`, { force: true }).catch(() => {});
      }

      // Last, and unable to fail the uninstall: the containers, volumes, and
      // route are already gone by this point, so reporting a failure here would
      // describe an app that no longer exists as still installed.
      const { imagesReclaimed, snapshotRemoved } = await this.discardInstanceSnapshot({ installedSourceRevision, instanceId, packageId })
        .catch(() => ({ imagesReclaimed: 0, snapshotRemoved: false }));
      return {
        imagesReclaimed,
        steps: [
          'stopped',
          ...(volumes.size ? ['volumes-removed'] : []),
          ...(routesChanged ? ['route-removed', 'caddy-reloaded'] : []),
          ...(imagesReclaimed ? ['images-reclaimed'] : []),
          ...(snapshotRemoved ? ['snapshot-removed'] : []),
        ],
      };
    } catch (error) {
      if (routesChanged) {
        await restore(routeSnapshot, this.routesPath).catch(() => {});
        await this.execute('/usr/bin/systemctl', ['reload', 'caddy.service'], { timeoutMs: 10000 }).catch(() => {});
      }
      throw new AppApplyError('remove', describeFailure(error, activity));
    }
  }
}

module.exports = {
  ADDRESS_TIMEOUT_MS,
  AppApplyError,
  CRASH_LOOP_RESTARTS,
  DISPLACED_INSTALLED_DIR,
  HEALTH_REFRESH_TIMEOUT_MS,
  HEALTH_TIMEOUT_MS,
  SystemAppAdapter,
  atomicWrite,
  packageSubnets,
  parseRouteTable,
  probeAddress,
  isCertificateFailure,
  probePage,
  removeAppRouteBlock,
  upsertAppRouteBlock,
  waitForHttp,
};
