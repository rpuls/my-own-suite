#!/usr/bin/env node

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { installEngineBinary } = require('../system-agents/backup/engines/engine-install.cjs');
const { ENGINE_NAME } = require('../system-agents/backup/engines/engine.cjs');
const { applyHostPatching } = require('../infrastructure/host-patching.cjs');

const {
  CADDY_BUILD_IMAGES,
  CADDY_REQUIRED_MODULES,
  CADDY_SERVICE_OVERRIDE_PATH,
  HOMEPAGE_IMAGE,
  JOURNALD_CONFIG_PATH,
  renderCaddyServiceOverride,
  renderMachineCaddyfile,
  renderUnavailablePage,
  UNAVAILABLE_PAGE_FILENAME,
  UNAVAILABLE_PAGE_ROOT,
  renderHomepageSystemdUnit,
  renderJournaldConfig,
  renderStorageAttachUnit,
  renderStorageUdevRule,
  STORAGE_ATTACH_UNIT,
  STORAGE_FILESYSTEMS,
  STORAGE_UDEV_RULE_PATH,
  writeHomepagePlatformFiles,
} = require('../infrastructure/control-plane-runtime.cjs');
const { AI_TUNNEL_UNIT, renderAiTunnelUnit } = require('../shared/ai-tunnel.cjs');
const { TERMINAL_AGENT_UNIT, renderTerminalAgentUnit } = require('../shared/terminal-access.cjs');
const { STORAGE_REGISTRY_FILENAME } = require('../shared/storage-contract.cjs');
const { StorageRegistry } = require('../system-agents/lib/storage-registry.cjs');
const { detectServerAddress } = require('../shared/easy-door.cjs');
const { SuiteAddressFile, suiteAddressDir } = require('../shared/suite-address.cjs');
const { storedCertificateNames } = require('../shared/caddy-certificates.cjs');
const { missingFromBuild, nextBuildDir } = require('../suite-manager/backend/src/server/frontend-release.cjs');

function parseEnvFile(filePath) {
  try {
    return Object.fromEntries(fs.readFileSync(filePath, 'utf8').split(/\r?\n/u).map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return null;
      const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u);
      if (!match) return null;
      const rawValue = match[2].trim();
      const value = rawValue.replace(/^(['"])(.*)\1$/u, '$2');
      return [match[1], value];
    }).filter(Boolean));
  } catch {
    return {};
  }
}

function homeHostFromContract(contract) {
  if (contract.MOS_HOME_URL) {
    try {
      return new URL(contract.MOS_HOME_URL).hostname;
    } catch {}
  }
  if (contract.MOS_DOMAIN) {
    return contract.MOS_DOMAIN === 'localhost' ? 'home.localhost' : `home.${contract.MOS_DOMAIN}`;
  }
  return 'home.localhost';
}

function resolveRuntimeConfig(env = process.env) {
  const repoRoot = env.MOS_REPO_DIR || path.resolve(__dirname, '..');
  const mosRoot = repoRoot;
  const stateRoot = env.MOS_STATE_ROOT || '/var/lib/mos';
  const bootstrapContract = parseEnvFile(path.join(stateRoot, 'bootstrap-contract.env'));

  return {
    frontDoor: env.MOS_FRONT_DOOR || bootstrapContract.MOS_FRONT_DOOR || 'ssh-bootstrap',
    homeHost: env.MOS_HOME_HOST || homeHostFromContract(bootstrapContract),
    homepagePort: env.MOS_HOMEPAGE_PORT || bootstrapContract.MOS_HOMEPAGE_PORT || '3200',
    disposableLab: env.MOS_DISPOSABLE_LAB || bootstrapContract.MOS_DISPOSABLE_LAB || '0',
    repoRoot,
    runtimeUser: env.MOS_RUNTIME_USER || bootstrapContract.MOS_RUNTIME_USER || 'mos',
    stateRoot,
    suiteManagerPort: env.MOS_SUITE_MANAGER_PORT || bootstrapContract.MOS_SUITE_MANAGER_PORT || '3100',
    mosRoot,
  };
}

// The vault requirement every unit holding owner data carries, on every machine.
// Without it a unit starts against the empty directory the vault mounts over,
// which for Suite Manager means a fresh, empty store on the plaintext partition.
// The gate exits 0 on a machine with no vault, so the requirement costs nothing
// there and never has to be decided per machine.
function vaultRequirement() {
  return 'Requires=mos-vault.service\nAfter=mos-vault.service\n';
}

const runtimeConfig = resolveRuntimeConfig();
const {
  frontDoor,
  homeHost,
  homepagePort,
  disposableLab,
  repoRoot,
  runtimeUser,
  stateRoot,
  suiteManagerPort,
  mosRoot,
} = runtimeConfig;
const dryRun = process.argv.includes('--dry-run');
// The repo-built Caddy, which carries the Cloudflare DNS module the packaged one lacks.
const CADDY_BINARY = '/usr/local/libexec/mos/caddy';
const CADDY_RECIPE_PATH = `${CADDY_BINARY}.recipe`;

function log(message) {
  process.stdout.write(`[mos:reconcile] ${message}\n`);
}

function writeFile(filePath, content, mode) {
  if (dryRun) {
    log(`would write ${filePath}`);
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content.replace(/\r\n/g, '\n'), 'utf8');
  if (mode) fs.chmodSync(filePath, mode);
}

function removeFile(filePath) {
  if (dryRun) {
    log(`would remove ${filePath}`);
    return;
  }
  fs.rmSync(filePath, { force: true });
}

// Fatal by default: every other step here is something the control plane cannot
// run without, so a failure has to stop the update rather than let it report
// success over a half-applied machine. `allowFailure` is for the exceptions
// where the file is already written and the command only brings it forward —
// failing the whole update over one of those would be the worse outcome.
function run(command, args, options = {}) {
  log(`${command} ${args.join(' ')}`);
  if (dryRun) return '';
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: options.stdio || 'inherit' });
  } catch (error) {
    if (!options.allowFailure) throw error;
    log(`${command} failed (${error.message}); continuing`);
    return '';
  }
}

// Drives present before this release put the udev rule in place, so never announced.
// A drive MOS already keeps something on is left alone: announcing it again restarts
// its apps, and opens it again if the owner ejected it.
function unannouncedStorageDevices(stateRoot, blockDevices) {
  const known = new StorageRegistry({ registryPath: path.join(stateRoot, STORAGE_REGISTRY_FILENAME) }).read().drives;
  return blockDevices
    .filter((device) => device.uuid && STORAGE_FILESYSTEMS.includes(device.fstype) && !known[device.uuid])
    .map((device) => device.path);
}

function blockDevices() {
  try {
    return JSON.parse(execFileSync('lsblk', ['--json', '--list', '--output', 'PATH,UUID,FSTYPE'], { encoding: 'utf8' })).blockdevices || [];
  } catch {
    return [];
  }
}

function canRun(command, args) {
  try {
    execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return true;
  } catch {
    return false;
  }
}

// The Caddyfile is rendered from the machine's facts on every managed update, so
// an update never leaves Caddy on the previous release's rendering; the HTTPS
// agent renders the same function when those facts change between updates.
//
// `adapt` rather than `validate`: validate provisions the Cloudflare DNS module
// and fails without the token in this process's environment. Adapt answers the
// question asked here, whether the rendering is valid Caddyfile for this binary.
function renderInstalledCaddyfile() {
  const target = '/etc/caddy/Caddyfile';
  const caddyfile = renderMachineCaddyfile({
    bootstrapHost: homeHost,
    frontDoor,
    liveAddress: detectServerAddress(),
    recorded: new SuiteAddressFile({ dir: suiteAddressDir(stateRoot) }).readOrNull(),
    storedCertificates: storedCertificateNames(),
    suiteManagerPort,
  });
  if (dryRun) {
    log(`would render ${target} from this machine's facts`);
    return;
  }
  if (fs.existsSync(target) && fs.readFileSync(target, 'utf8') === caddyfile) return;

  const candidate = `${target}.mos-next`;
  fs.writeFileSync(candidate, caddyfile, { encoding: 'utf8', mode: 0o644 });
  try {
    execFileSync(CADDY_BINARY, ['adapt', '--adapter', 'caddyfile', '--config', candidate], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    fs.rmSync(candidate, { force: true });
    throw new Error(`Caddy rejected the rendered ${target}: ${String(error.stderr || error.message).trim().split('\n').pop()}`);
  }
  fs.renameSync(candidate, target);
  log(`rendered ${target}`);
}

function installDir(dirPath, mode) {
  if (dryRun) {
    log(`would ensure ${dirPath}`);
    return;
  }
  fs.mkdirSync(dirPath, { recursive: true, mode });
  fs.chmodSync(dirPath, mode);
}

function ensureAgentGroup() {
  if (dryRun) {
    log('would ensure mos-agent group');
    return;
  }
  if (!canRun('getent', ['group', 'mos-agent'])) {
    run('groupadd', ['--system', 'mos-agent']);
  }
}

// Suite Manager and the app agent hold an owner's app password in memory while setting an account.
const NO_CORE_DUMPS = 'LimitCORE=0';

function unit(name, content) {
  writeFile(path.join('/etc/systemd/system', name), content, 0o644);
}

// Every agent's socket lives in a runtime directory named after its unit, and
// systemd is told to make it rather than the agent making one whose group
// ownership happens to come out right from `Group=` and `UMask=`. `/run` is
// emptied on every boot, so the installer's one-time `install -d` never covered
// any boot but its own, and a directory Suite Manager cannot enter is a socket
// it cannot reach.
function agentUnit({ after, description, env, extra = '', gated = true, name, script, wants = 'network-online.target' }) {
  const envLines = Object.entries(env).map(([key, value]) => `Environment=${key}=${value}`).join('\n');
  return `[Unit]
Description=${description}
After=${after}
Wants=${wants}
${gated ? vaultRequirement() : ''}
[Service]
Type=simple
User=root
Group=mos-agent
UMask=0007
RuntimeDirectory=${name.replace(/\.service$/u, '')}
RuntimeDirectoryMode=2770
WorkingDirectory=${mosRoot}
Environment=NODE_ENV=production
${envLines}
ExecStart=/usr/bin/node ${mosRoot}/${script}${extra ? `\n${extra}` : ''}
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
`;
}

// The gate, and the agent that speaks for a locked machine. Both reach an
// existing install through reconciliation, not only a fresh one: the Caddyfile
// upgraded below gains the route the unlock page posts to, and a route pointing
// at an agent that was never installed is a worse state than either end of it.
//
// On a machine that predates the vault the gate is a no-op by construction. It
// creates nothing unless /etc/mos/vault-armed exists, which only the published
// image's finalize writes, and a system partition that already fills its disk
// has nowhere to put a vault anyway. What it does do is let the agent report
// that plainly, so Suite Manager can say "app data on this machine is not
// encrypted" instead of "unknown".
function vaultGateUnit(config = runtimeConfig) {
  return `[Unit]
Description=MOS encrypted vault
DefaultDependencies=no
Requires=local-fs.target
After=local-fs.target systemd-udevd.service mos-self-install.service
Before=basic.target containerd.service docker.service docker.socket shutdown.target
Conflicts=shutdown.target

[Service]
Type=oneshot
RemainAfterExit=yes
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ExecStart=/usr/bin/node ${config.mosRoot}/system-agents/vault/open.cjs
StandardOutput=journal+console
StandardError=journal+console
TimeoutStartSec=1800

[Install]
WantedBy=sysinit.target
`;
}

function suiteManagerUnit(config = runtimeConfig) {
  return `[Unit]
Description=MOS Suite Manager
After=mos-homepage.service network-online.target
Wants=mos-homepage.service network-online.target
${vaultRequirement()}
[Service]
Type=simple
User=${config.runtimeUser}
WorkingDirectory=${config.mosRoot}
Environment=NODE_ENV=production
Environment=MOS_STATE_DIR=${config.stateRoot}/suite-manager
Environment=MOS_FRONTEND_DIST_DIR=${config.mosRoot}/suite-manager/frontend/dist
Environment=MOS_SUITE_MANAGER_HOST=127.0.0.1
Environment=MOS_SUITE_MANAGER_PORT=${config.suiteManagerPort}
Environment=MOS_FRONT_DOOR=${config.frontDoor}
Environment=MOS_HOME_HOST=${config.homeHost}
Environment=MOS_HOMEPAGE_UPSTREAM=http://127.0.0.1:${config.homepagePort}
Environment=MOS_HTTPS_AGENT_SOCKET=/run/mos-https-agent/agent.sock
Environment=MOS_HOMEPAGE_AGENT_SOCKET=/run/mos-homepage-agent/agent.sock
Environment=MOS_APP_AGENT_SOCKET=/run/mos-app-agent/agent.sock
Environment=MOS_APP_PACKAGE_ROOT=${config.stateRoot}/app-packages
Environment=MOS_BACKUP_AGENT_SOCKET=/run/mos-backup-agent/agent.sock
Environment=MOS_UPDATE_AGENT_SOCKET=/run/mos-update-agent/agent.sock
Environment=MOS_DIAGNOSTICS_AGENT_SOCKET=/run/mos-diagnostics-agent/agent.sock
Environment=MOS_DISPOSABLE_LAB=${config.disposableLab}
Environment=MOS_LAB_RESET_AGENT_SOCKET=/run/mos-lab-reset-agent/agent.sock
EnvironmentFile=-/etc/mos/secrets/owner-claim.env
ExecStartPre=+/usr/bin/node ${config.mosRoot}/suite-manager/backend/src/server/frontend-release.cjs ${config.mosRoot}/suite-manager/frontend/dist
ExecStart=/usr/bin/node ${config.mosRoot}/suite-manager/backend/src/server/start.cjs
${NO_CORE_DUMPS}
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
`;
}

function homepageUnit(config = runtimeConfig) {
  return renderHomepageSystemdUnit({
    homeHost: config.homeHost,
    homepagePort: config.homepagePort,
    stateRoot: config.stateRoot,
  });
}

// The build is pinned to the digest, so the same Dockerfile yields the same Caddy:
// it is built, and Caddy restarted, only when that recipe changed. True when it was.
function refreshCaddyBinary() {
  const dockerfile = path.join(mosRoot, 'infrastructure/caddy/Dockerfile');
  const recipe = crypto.createHash('sha256').update(fs.readFileSync(dockerfile)).digest('hex');
  if (!dryRun && fs.existsSync(CADDY_BINARY) && readTextOrNull(CADDY_RECIPE_PATH) === recipe) return false;
  run('docker', ['build', '--file', dockerfile, '--tag', 'mos-caddy-builder', mosRoot]);
  const container = dryRun ? 'dry-run-container' : run('docker', ['create', 'mos-caddy-builder'], { stdio: ['ignore', 'pipe', 'inherit'] }).trim();
  installDir('/usr/local/libexec/mos', 0o755);
  run('docker', ['cp', `${container}:/caddy`, `${CADDY_BINARY}.next`]);
  run('docker', ['rm', container]);
  run('docker', ['image', 'rm', ...CADDY_BUILD_IMAGES], { allowFailure: true, stdio: 'ignore' });
  if (!dryRun) {
    fs.chmodSync(`${CADDY_BINARY}.next`, 0o755);
    const modules = execFileSync(`${CADDY_BINARY}.next`, ['list-modules'], { encoding: 'utf8' }).split(/\r?\n/u);
    const missing = CADDY_REQUIRED_MODULES.filter((module) => !modules.includes(module));
    if (missing.length) throw new Error(`The rebuilt Caddy binary is missing ${missing.join(', ')}; the installed one was kept.`);
    fs.renameSync(`${CADDY_BINARY}.next`, CADDY_BINARY);
    fs.writeFileSync(CADDY_RECIPE_PATH, recipe);
  }
  return true;
}

function readTextOrNull(filePath) {
  try { return fs.readFileSync(filePath, 'utf8'); } catch { return null; }
}

// Here as well as in the installer, which an updated machine never runs again:
// bzip2 unpacks restic's only Linux build, ntfs-3g opens NTFS drives from 0.25,
// exfatprogs formats the install stick for storage, and cifs-utils opens shared folders.
// Without a network, the feature that needs one reports the real failure.
const HOST_TOOLS = [['bzip2', 'bzip2'], ['ntfsfix', 'ntfs-3g'], ['mkfs.exfat', 'exfatprogs'], ['mount.cifs', 'cifs-utils']];

function ensureHostTools() {
  const missing = HOST_TOOLS.filter(([tool]) => {
    try { execFileSync('which', [tool], { stdio: 'ignore' }); return false; } catch { return true; }
  }).map(([, name]) => name);
  if (!missing.length) return;
  log(`installing ${missing.join(' ')}`);
  // Stale package lists are the usual reason the first attempt fails.
  if (!canRun('apt-get', ['install', '-y', ...missing])) {
    run('apt-get', ['update'], { allowFailure: true });
    run('apt-get', ['install', '-y', ...missing], { allowFailure: true });
  }
}

// Every MOS service runs on the host's Node, which comes from NodeSource and so
// sits outside the security pocket unattended-upgrades is pinned to. A managed
// update is the only thing that moves it to a patched release; the source list
// pins the major line. An unreachable NodeSource must not fail the update.
function refreshNode() {
  run('apt-get', ['update'], { allowFailure: true });
  run('apt-get', ['install', '-y', '--only-upgrade', 'nodejs'], { allowFailure: true });
}

// The backup agent runs from repo source, so a machine that updates rather
// than reinstalls never runs the installer again. Installing the storage
// engine here is what keeps an updated machine's agent able to write backups
// at all, per the rule in infrastructure/control-plane-runtime.cjs.
function refreshBackupEngine() {
  installDir('/usr/local/libexec/mos', 0o755);
  if (dryRun) { log(`would install backup storage engine ${ENGINE_NAME}`); return; }
  try {
    installEngineBinary({ binaryDir: '/usr/local/libexec/mos', log, name: ENGINE_NAME });
  } catch (error) {
    // A machine that cannot reach GitHub must still finish reconciling: the
    // backup agent reports the missing engine when a backup is attempted,
    // which is a far better failure than a half-configured host.
    log(`could not install backup storage engine ${ENGINE_NAME}: ${error.message}`);
  }
}

// Every unit the reconciler owns, rendered before any is written, so one test
// can hold the vault-gating rule over all of them at once.
function renderUnits() {
  return {
    'mos-vault.service': vaultGateUnit(),
    // The one MOS process that runs while the disk is locked, so the one unit
    // that must never wait for it.
    'mos-vault-agent.service': agentUnit({
      after: 'network-online.target caddy.service',
      description: 'MOS vault agent',
      env: {
        MOS_VAULT_AGENT_SOCKET: '/run/mos-vault-agent/agent.sock',
        PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      },
      gated: false,
      name: 'mos-vault-agent.service',
      script: 'system-agents/vault/agent.cjs',
    }),
    'mos-homepage.service': homepageUnit(),
    [AI_TUNNEL_UNIT]: renderAiTunnelUnit({ root: `${stateRoot}/ai-tunnel` }),
    [TERMINAL_AGENT_UNIT]: renderTerminalAgentUnit({ mosRoot }),
    'mos-suite-manager.service': suiteManagerUnit(),
    'mos-https-agent.service': agentUnit({
      after: 'network-online.target caddy.service',
      description: 'MOS narrow HTTPS configuration agent',
      env: { MOS_FRONT_DOOR: frontDoor, MOS_HOME_HOST: homeHost, MOS_HTTPS_AGENT_SOCKET: '/run/mos-https-agent/agent.sock', MOS_HTTPS_TRANSACTION_ROOT: `${stateRoot}/https-agent/transactions`, MOS_STATE_ROOT: stateRoot, MOS_SUITE_MANAGER_PORT: suiteManagerPort },
      name: 'mos-https-agent.service',
      script: 'system-agents/https/agent.cjs',
    }),
    'mos-homepage-agent.service': agentUnit({
      after: 'network-online.target caddy.service mos-homepage.service',
      description: 'MOS narrow Homepage configuration agent',
      env: { MOS_HOMEPAGE_AGENT_SOCKET: '/run/mos-homepage-agent/agent.sock', MOS_HOMEPAGE_CONFIG_ROOT: `${stateRoot}/homepage/config`, MOS_HOMEPAGE_TRANSACTION_ROOT: `${stateRoot}/homepage-agent/transactions`, MOS_HOMEPAGE_HISTORY_ROOT: `${stateRoot}/homepage-agent/history` },
      name: 'mos-homepage-agent.service',
      script: 'system-agents/homepage/agent.cjs',
    }),
    'mos-app-agent.service': agentUnit({
      after: 'network-online.target docker.service caddy.service',
      description: 'MOS narrow app runtime agent',
      env: { MOS_APP_AGENT_SOCKET: '/run/mos-app-agent/agent.sock', MOS_APP_PACKAGE_ROOT: `${stateRoot}/app-packages`, MOS_APPS_ROOT: `${mosRoot}/apps` },
      name: 'mos-app-agent.service',
      extra: NO_CORE_DUMPS,
      script: 'system-agents/apps/agent.cjs',
      wants: 'network-online.target docker.service',
    }),
    [STORAGE_ATTACH_UNIT]: renderStorageAttachUnit({ mosRoot, stateRoot }),
    'mos-backup-agent.service': agentUnit({
      after: 'network-online.target docker.service',
      description: 'MOS backup and restore agent',
      // The update agent's socket, because a scheduled backup asks it whether an
      // update is running before starting: an update restarts this agent partway
      // through, so a backup begun underneath one would be cut off mid-write.
      env: { MOS_BACKUP_AGENT_SOCKET: '/run/mos-backup-agent/agent.sock', MOS_BACKUP_AGENT_STATE_DIR: `${stateRoot}/backup-agent`, MOS_REPO_DIR: repoRoot, MOS_STATE_DIR: `${stateRoot}/suite-manager`, MOS_STATE_ROOT: stateRoot, MOS_UPDATE_AGENT_SOCKET: '/run/mos-update-agent/agent.sock' },
      name: 'mos-backup-agent.service',
      script: 'system-agents/backup/agent.cjs',
      wants: 'network-online.target docker.service',
    }),
    'mos-update-agent.service': agentUnit({
      after: 'network-online.target docker.service',
      description: 'MOS managed update agent',
      // The backup agent's socket, because an update takes a backup of the whole
      // suite through it before it applies anything.
      env: { MOS_BACKUP_AGENT_SOCKET: '/run/mos-backup-agent/agent.sock', MOS_REPO_DIR: repoRoot, MOS_STATE_ROOT: stateRoot, MOS_UPDATE_AGENT_SOCKET: '/run/mos-update-agent/agent.sock' },
      name: 'mos-update-agent.service',
      script: 'system-agents/update/agent.cjs',
      wants: 'network-online.target docker.service',
    }),
    'mos-diagnostics-agent.service': agentUnit({
      after: 'network-online.target docker.service',
      description: 'MOS read-only diagnostics collection agent',
      // The state root, because the host patch state it reports on is written
      // under it by the installer, this script and the post-patch check.
      env: { MOS_DIAGNOSTICS_AGENT_SOCKET: '/run/mos-diagnostics-agent/agent.sock', MOS_STATE_ROOT: stateRoot },
      name: 'mos-diagnostics-agent.service',
      script: 'system-agents/diagnostics/agent.cjs',
      wants: 'network-online.target docker.service',
    }),
    'mos-lab-reset-agent.service': agentUnit({
      after: 'network-online.target docker.service',
      description: 'MOS lab reset agent',
      env: { MOS_INSTALL_ROOT: path.dirname(repoRoot), MOS_LAB_RESET_AGENT_SOCKET: '/run/mos-lab-reset-agent/agent.sock', MOS_REPO_DIR: repoRoot, MOS_STATE_ROOT: stateRoot },
      name: 'mos-lab-reset-agent.service',
      script: 'system-agents/lab-reset/agent.cjs',
      wants: 'network-online.target docker.service',
    }),
  };
}

function main() {
  if (!fs.existsSync(path.join(mosRoot, 'package.json'))) {
    throw new Error(`${mosRoot} does not look like a MOS checkout.`);
  }
  if (process.platform !== 'linux' && !dryRun) {
    throw new Error('MOS system reconciliation is supported on Linux installs only.');
  }
  if (typeof process.getuid === 'function' && process.getuid() !== 0 && !dryRun) {
    throw new Error('MOS system reconciliation must run as root.');
  }
  // Before anything restarts: Suite Manager would start on its old pages rather than serve these.
  const newPages = nextBuildDir(path.join(mosRoot, 'suite-manager', 'frontend', 'dist'));
  const missingPages = fs.existsSync(newPages) ? missingFromBuild(newPages) : [];
  if (missingPages.length) throw new Error(`The new Suite Manager pages are incomplete (missing ${missingPages.join(', ')}); nothing was restarted.`);

  log(`reconciling ${mosRoot}`);
  // Ubuntu's needrestart restarts every service on a replaced Node the moment apt
  // installs one, half way through this run; the restarts at the end are the ones that count.
  process.env.NEEDRESTART_SUSPEND = '1';
  ensureAgentGroup();
  installDir('/etc/mos', 0o750);
  installDir('/etc/mos/secrets', 0o750);
  installDir(`${stateRoot}/suite-manager`, 0o755);
  installDir(`${stateRoot}/homepage/config`, 0o755);
  // Suite Manager records the suite's address here and the root agents read it,
  // so the directory is the runtime user's and world-readable.
  installDir(`${stateRoot}/suite-address`, 0o755);
  if (!dryRun) run('chown', [`${runtimeUser}:${runtimeUser}`, `${stateRoot}/suite-address`]);
  installDir(`${stateRoot}/https-agent/transactions`, 0o700);
  installDir(`${stateRoot}/homepage-agent/transactions`, 0o700);
  installDir(`${stateRoot}/homepage-agent/history`, 0o700);
  installDir(`${stateRoot}/backup-agent`, 0o700);
  // Setgid so every snapshot the root app agent writes below inherits
  // mos-agent and stays readable by Suite Manager, which re-verifies
  // snapshot identity on each read. The agent sets the group explicitly too;
  // this keeps a directory created by anything else from losing it.
  installDir(`${stateRoot}/app-packages`, 0o2750);
  if (!dryRun) {
    run('chown', ['root:mos-agent', `${stateRoot}/app-packages`]);
    fs.chmodSync(`${stateRoot}/app-packages`, 0o2750);
  }
  installDir(`${stateRoot}/update-agent/jobs`, 0o700);
  // Readable by the diagnostics agent and by anyone reading a support bundle;
  // nothing in here is a secret, and a mode that hid it would only hide it from
  // the reader it exists for.
  installDir(`${stateRoot}/host-patches`, 0o755);

  // Rewritten on every managed update rather than only at install, because the
  // installer is the one path a machine that already exists never runs again.
  // A setting applied only there would reach reflashed machines and no others.
  writeFile(JOURNALD_CONFIG_PATH, renderJournaldConfig(), 0o644);
  if (!dryRun) run('systemctl', ['restart', 'systemd-journald'], { allowFailure: true });

  const caddyRebuilt = refreshCaddyBinary();
  if (!dryRun) ensureHostTools();
  refreshNode();
  refreshBackupEngine();
  // Applied on every managed update rather than only at install, for the reason
  // the journald config is: the installer is the one path a machine that already
  // exists never runs again, so a policy applied only there would reach
  // reflashed machines and no others. It records what it decided instead of
  // throwing — an update must not fail because apt could not reach an archive.
  applyHostPatching({ dryRun, log, repoRoot: mosRoot, stateRoot });
  const caddyUnitChanged = readTextOrNull(CADDY_SERVICE_OVERRIDE_PATH) !== renderCaddyServiceOverride();
  writeFile(CADDY_SERVICE_OVERRIDE_PATH, renderCaddyServiceOverride(), 0o644);
  // The installer takes the caddy package from Ubuntu now. Caddy's own repository,
  // which it used to add, failed every apt update on the machine while it was down.
  removeFile('/etc/apt/sources.list.d/caddy-stable.list');
  removeFile('/usr/share/keyrings/caddy-stable-archive-keyring.gpg');

  const homepageSeedMarker = path.join(stateRoot, 'homepage/config/.mos-defaults');
  if (!fs.existsSync(homepageSeedMarker) || dryRun) {
    for (const name of fs.readdirSync(path.join(mosRoot, 'infrastructure/homepage'))) {
      const source = path.join(mosRoot, 'infrastructure/homepage', name);
      const target = path.join(stateRoot, 'homepage/config', name);
      if (fs.statSync(source).isFile() && (!fs.existsSync(target) || dryRun)) {
        if (dryRun) log(`would seed ${target}`);
        else fs.copyFileSync(source, target);
      }
    }
    if (!dryRun) fs.writeFileSync(homepageSeedMarker, '');
  }
  // The YAML above is the owner's from then on.
  if (dryRun) log('would write the Homepage platform files');
  else writeHomepagePlatformFiles({ mosRoot, stateRoot });

  // Docker's units are not MOS-owned, so its gate is a drop-in. The socket is
  // gated as well as the service: it is socket-activated, so anything touching
  // /var/run/docker.sock would otherwise start a dockerd whose /var/lib/docker
  // is the empty directory the vault mounts over. containerd holds the image
  // store and container layers in /var/lib/containerd, gated the same way.
  for (const dropIn of ['containerd.service.d', 'docker.service.d', 'docker.socket.d']) {
    installDir(`/etc/systemd/system/${dropIn}`, 0o755);
    writeFile(`/etc/systemd/system/${dropIn}/mos-vault.conf`, `[Unit]\n${vaultRequirement()}`, 0o644);
  }

  for (const [name, content] of Object.entries(renderUnits())) unit(name, content);
  writeFile(STORAGE_UDEV_RULE_PATH, renderStorageUdevRule(), 0o644);
  if (!dryRun) run('udevadm', ['control', '--reload-rules'], { allowFailure: true });

  if (!fs.existsSync('/etc/caddy/mos-homepage-routes.caddy') || dryRun) writeFile('/etc/caddy/mos-homepage-routes.caddy', '# No user-managed Homepage routes.\n', 0o644);
  if (!fs.existsSync('/etc/caddy/mos-app-routes.caddy') || dryRun) writeFile('/etc/caddy/mos-app-routes.caddy', '# No app runtime routes.\n', 0o644);
  // Unconditional, unlike the Caddyfile above: this page is repo-owned content
  // with nothing in it for an owner to configure, and a machine updated from a
  // release that predates it would otherwise never receive the file its own
  // Caddyfile now points at.
  writeFile(path.join(UNAVAILABLE_PAGE_ROOT, UNAVAILABLE_PAGE_FILENAME), renderUnavailablePage(), 0o644);
  renderInstalledCaddyfile();

  run('systemctl', ['daemon-reload']);
  run('systemctl', ['enable', 'mos-vault.service']);
  run('systemctl', ['start', 'mos-vault.service'], { allowFailure: true });
  // Suite Manager last: it re-applies every app at start, through agents that should already run this code.
  for (const service of ['mos-vault-agent.service', 'mos-homepage.service', 'caddy.service', 'mos-https-agent.service', 'mos-homepage-agent.service', 'mos-app-agent.service', 'mos-backup-agent.service', 'mos-update-agent.service', 'mos-diagnostics-agent.service', 'mos-suite-manager.service']) {
    run('systemctl', ['enable', service]);
    // A restart refuses connections while Caddy waits out its open streams, so it is
    // reloaded, which keeps serving, unless the binary or its unit changed.
    const caddyReloads = service === 'caddy.service' && !caddyRebuilt && !caddyUnitChanged;
    run('systemctl', [caddyReloads ? 'reload-or-restart' : 'restart', service]);
  }
  // Running only while the owner has ChatGPT connected or an assistant has terminal access, so restarted only then.
  run('systemctl', ['try-restart', AI_TUNNEL_UNIT, TERMINAL_AGENT_UNIT], { allowFailure: true });
  if (disposableLab === '1') {
    run('systemctl', ['enable', 'mos-lab-reset-agent.service']);
    run('systemctl', ['restart', 'mos-lab-reset-agent.service']);
  }
  // After the restarts, so a drive the old backup agent still had mounted is free to open.
  const unannounced = unannouncedStorageDevices(stateRoot, blockDevices());
  if (unannounced.length) run('udevadm', ['trigger', '--action=add', ...unannounced], { allowFailure: true });
  log('system reconciliation complete');
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[mos:reconcile] ERROR: ${error.message}`);
    process.exit(1);
  }
}

module.exports = {
  HOST_TOOLS,
  homeHostFromContract,
  homepageUnit,
  parseEnvFile,
  renderUnits,
  resolveRuntimeConfig,
  suiteManagerUnit,
  unannouncedStorageDevices,
  vaultGateUnit,
};
