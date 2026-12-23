const DEFAULT_REPO_URL = 'https://github.com/rpuls/my-own-suite.git';
const DEFAULT_REPO_REF = 'staging';
const DEFAULT_LOCAL_DOMAIN = 'localhost';
const DEFAULT_INSTALL_ROOT = '/opt/mos';
const DEFAULT_STATE_ROOT = '/var/lib/mos';
const DEFAULT_RUNTIME_USER = 'mos';
const DEFAULT_SUITE_MANAGER_PORT = 3100;
const CONTROL_PLANE_COMPONENTS = ['suite-manager', 'caddy', 'homepage', 'https-agent', 'homepage-agent', 'app-agent', 'backup-agent', 'update-agent', 'lab-reset-agent'];
const FRONT_DOORS = ['cloud-init', 'public-vps', 'usb-autoinstall', 'ssh-bootstrap'];

const OWNER_KEYS = [
  'ownerEmail',
  'ownerPassword',
  'ownerName',
  'MOS_OWNER_EMAIL',
  'MOS_OWNER_PASSWORD',
  'MOS_OWNER_NAME',
  'MOS_SMOKE_OWNER_EMAIL',
  'MOS_SMOKE_OWNER_PASSWORD',
  'MOS_SMOKE_OWNER_NAME',
];

const APP_KEYS = [
  'apps',
  'optionalApps',
  'selectedApps',
  'appEnv',
  'MOS_APPS',
  'MOS_SELECTED_APPS',
];

function normalizeRef(ref) {
  const value = String(ref || '').trim();
  return value || DEFAULT_REPO_REF;
}

function normalizeRepoUrl(repoUrl) {
  const value = String(repoUrl || '').trim();
  return value || DEFAULT_REPO_URL;
}

function defaultDomainFor(input = {}) {
  const explicit = String(input.domain || '').trim();
  if (explicit) {
    return explicit;
  }

  const publicIpv4 = String(input.publicIpv4 || '').trim();
  if (publicIpv4) {
    return `${publicIpv4}.sslip.io`;
  }

  return DEFAULT_LOCAL_DOMAIN;
}

function publicUrlsFor(domain, scheme = 'http') {
  const homeHost = `home.${domain}`;

  return {
    home: `${scheme}://${homeHost}/`,
    homepage: `${scheme}://${homeHost}/`,
    setup: `${scheme}://${homeHost}/suite-manager/`,
    suiteManager: `${scheme}://${homeHost}/suite-manager/`,
  };
}

function createBootstrapConfig(input = {}) {
  const domain = defaultDomainFor(input);
  const frontDoor = input.frontDoor || 'ssh-bootstrap';
  const publicScheme = PUBLIC_CLOUD_FRONT_DOORS.includes(frontDoor) ? 'https' : 'http';

  return {
    components: [...CONTROL_PLANE_COMPONENTS],
    domain,
    frontDoor,
    homepagePort: HOMEPAGE_PORT,
    installRoot: input.installRoot || DEFAULT_INSTALL_ROOT,
    disposableLab: input.disposableLab === true,
    noPreconfig: true,
    publicUrls: publicUrlsFor(domain, publicScheme),
    repoRef: normalizeRef(input.repoRef),
    repoUrl: normalizeRepoUrl(input.repoUrl),
    runtimeUser: input.runtimeUser || DEFAULT_RUNTIME_USER,
    suiteManagerPort: Number(input.suiteManagerPort || DEFAULT_SUITE_MANAGER_PORT),
    stateRoot: input.stateRoot || DEFAULT_STATE_ROOT,
    version: 1,
  };
}

function validateBootstrapInput(input = {}) {
  const errors = [];

  for (const key of OWNER_KEYS) {
    if (input[key]) {
      errors.push(`Owner credential input is not allowed before first boot: ${key}.`);
    }
  }

  for (const key of APP_KEYS) {
    const value = input[key];
    if (Array.isArray(value) ? value.length > 0 : Boolean(value)) {
      errors.push(`App selection/config input is not allowed during control-plane bootstrap: ${key}.`);
    }
  }

  if (input.frontDoor && !FRONT_DOORS.includes(input.frontDoor)) {
    errors.push(`Unknown MOS installer front door: ${input.frontDoor}.`);
  }

  return errors;
}

function assertValidBootstrapInput(input = {}) {
  const errors = validateBootstrapInput(input);
  if (errors.length > 0) {
    const error = new Error(errors.join('\n'));
    error.validationErrors = errors;
    throw error;
  }
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function renderBootstrapEnv(config) {
  return [
    ['MOS_REPO_URL', config.repoUrl],
    ['MOS_REPO_REF', config.repoRef],
    ['MOS_FRONT_DOOR', config.frontDoor],
    ['MOS_DOMAIN', config.domain],
    ['MOS_INSTALL_ROOT', config.installRoot],
    ['MOS_STATE_ROOT', config.stateRoot],
    ['MOS_RUNTIME_USER', config.runtimeUser],
    ['MOS_SUITE_MANAGER_PORT', String(config.suiteManagerPort)],
    ['MOS_HOMEPAGE_PORT', String(config.homepagePort)],
    ['MOS_COMPONENTS', config.components.join(',')],
    ['MOS_DISPOSABLE_LAB', config.disposableLab ? '1' : '0'],
    ['MOS_OWNER_SETUP', 'suite-manager-browser'],
    ['MOS_APP_SELECTION', 'suite-manager-after-install'],
  ]
    .map(([key, value]) => `${key}=${shellQuote(value)}`)
    .join('\n');
}

function renderBootstrapShell(config) {
  const cloudBootstrap = PUBLIC_CLOUD_FRONT_DOORS.includes(config.frontDoor);
  const initialScheme = cloudBootstrap ? 'https' : 'http';
  const caddyfile = renderCaddyfile({ publicCloud: cloudBootstrap });
  const script = `#!/usr/bin/env bash
set -euo pipefail

${renderBootstrapEnv(config)}
export MOS_REPO_URL MOS_REPO_REF MOS_FRONT_DOOR MOS_DOMAIN MOS_INSTALL_ROOT MOS_STATE_ROOT MOS_RUNTIME_USER MOS_SUITE_MANAGER_PORT MOS_HOMEPAGE_PORT MOS_COMPONENTS MOS_DISPOSABLE_LAB MOS_OWNER_SETUP MOS_APP_SELECTION

if [ "$MOS_DOMAIN" = "localhost" ]; then
  MOS_HOME_HOST="home.localhost"
else
  MOS_HOME_HOST="home.$MOS_DOMAIN"
fi

MOS_HOME_URL="${initialScheme}://$MOS_HOME_HOST/"
MOS_SETUP_URL="${initialScheme}://$MOS_HOME_HOST/suite-manager/"
MOS_SUITE_MANAGER_URL="$MOS_SETUP_URL"
MOS_HOMEPAGE_UPSTREAM="http://127.0.0.1:$MOS_HOMEPAGE_PORT"
export MOS_HOME_HOST MOS_HOME_URL MOS_SETUP_URL MOS_SUITE_MANAGER_URL MOS_HOMEPAGE_UPSTREAM

echo "[mos] Bootstrapping MOS control plane from ${config.repoUrl}#${config.repoRef}"
echo "[mos] Components: ${config.components.join(', ')}"
echo "[mos] MOS first-run URL: $MOS_HOME_URL"
echo "[mos] Suite Manager URL: $MOS_SUITE_MANAGER_URL"
echo "[mos] Owner setup happens in Suite Manager after first boot."
echo "[mos] App choices happen in Suite Manager after install."

export DEBIAN_FRONTEND=noninteractive

# Rendered from the same definition reconcile-system.cjs writes on every managed
# update, so a machine that was updated rather than reflashed ends up with the
# identical journal settings. See control-plane-runtime.cjs for why.
mkdir -p ${JOURNALD_CONFIG_PATH.slice(0, JOURNALD_CONFIG_PATH.lastIndexOf('/'))}
cat > ${JOURNALD_CONFIG_PATH} <<'MOS_JOURNALD'
${renderJournaldConfig()}MOS_JOURNALD
systemctl restart systemd-journald || true

apt-get update
apt-get install -y bzip2 ca-certificates caddy cifs-utils curl cryptsetup-bin docker.io exfatprogs git gnupg ntfs-3g ufw
# Ubuntu's caddy package only supplies the caddy user, its unit and /etc/caddy; the
# binary that runs is the one built below. Held, so unattended upgrades never restart
# Caddy to update a binary nothing runs.
apt-mark hold caddy
# The TPM half is best effort: a machine without these still gets an encrypted
# vault that its owner unlocks by hand, so failing the whole install over them
# would be the wrong trade. On Ubuntu 24.04 systemd-cryptenroll and the TPM2
# token plugin ship inside the systemd package, but the three tss2 libraries
# systemd loads for them on demand are only Suggests, and a server install has
# been seen with two of the three. tpm2-tools reads the chip's lockout counter.
apt-get install -y libtss2-esys-3.0.2-0t64 libtss2-mu-4.0.1-0t64 libtss2-rc0t64 tpm2-tools \\
  || echo '[mos] The TPM libraries did not install; this machine will ask for its recovery key after every restart unless a later update installs them.' >&2
systemctl enable --now docker.service
echo '[mos] Pulling the pinned Homepage image while the control plane builds.'
docker pull ${shellQuote(HOMEPAGE_IMAGE)} &
homepage_pull_pid="$!"

# Every MOS unit runs /usr/bin/node, so a Node elsewhere on the PATH does not count.
if [ ! -x /usr/bin/node ] || [ "$(/usr/bin/node -p 'Number(process.versions.node.split(".")[0])')" -lt 22 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

if ! id -u "$MOS_RUNTIME_USER" >/dev/null 2>&1; then
  useradd --system --create-home --shell /usr/sbin/nologin "$MOS_RUNTIME_USER"
fi

install -d -m 0755 "$MOS_INSTALL_ROOT" "$MOS_STATE_ROOT" "$MOS_STATE_ROOT/suite-manager" "$MOS_STATE_ROOT/homepage/config" "$MOS_STATE_ROOT/suite-address"
cat > "$MOS_STATE_ROOT/bootstrap-contract.env" <<MOS_BOOTSTRAP_ENV
${renderBootstrapEnv(config)}
MOS_HOME_URL="$MOS_HOME_URL"
MOS_SETUP_URL="$MOS_SETUP_URL"
MOS_SUITE_MANAGER_URL="$MOS_SUITE_MANAGER_URL"
MOS_BOOTSTRAP_STATUS='installing-control-plane'
MOS_BOOTSTRAP_NOTE='Install Suite Manager, Caddy, Homepage, and host-agent placeholder only; create owner in browser.'
MOS_BOOTSTRAP_ENV

if [ -d "$MOS_INSTALL_ROOT/repo/.git" ]; then
  git -C "$MOS_INSTALL_ROOT/repo" fetch --prune origin
else
  rm -rf "$MOS_INSTALL_ROOT/repo"
  git clone "$MOS_REPO_URL" "$MOS_INSTALL_ROOT/repo"
fi

git -C "$MOS_INSTALL_ROOT/repo" checkout "$MOS_REPO_REF"
git -C "$MOS_INSTALL_ROOT/repo" reset --hard "$MOS_REPO_REF"

npm --prefix "$MOS_INSTALL_ROOT/repo" ci
npm --prefix "$MOS_INSTALL_ROOT/repo" run build:client

docker build --file "$MOS_INSTALL_ROOT/repo/infrastructure/caddy/Dockerfile" --tag mos-caddy-builder "$MOS_INSTALL_ROOT/repo"
caddy_builder_container="$(docker create mos-caddy-builder)"
install -d -m 0755 /usr/local/libexec/mos
docker cp "$caddy_builder_container:/caddy" /usr/local/libexec/mos/caddy.next
docker rm "$caddy_builder_container"
docker image rm ${CADDY_BUILD_IMAGES.join(' ')} >/dev/null 2>&1 || true
chmod 0755 /usr/local/libexec/mos/caddy.next
mv /usr/local/libexec/mos/caddy.next /usr/local/libexec/mos/caddy
# Read once into a file: grep -q quits at its first match, and under pipefail the
# list-modules it cut off would fail this check at random.
caddy_modules="$(mktemp)"
/usr/local/libexec/mos/caddy list-modules > "$caddy_modules"
${CADDY_REQUIRED_MODULES.map((module) => `if ! grep -qxF '${module}' "$caddy_modules"; then
  echo '[mos] The repo-built Caddy binary is missing ${module}.' >&2
  exit 1
fi`).join('\n')}
rm -f "$caddy_modules"

# The backup agent runs the storage engine binary, which lives beside Caddy and
# is not a package. reconcile-system.cjs installs it on every managed update; a
# fresh install never runs that, so without this line a new machine's first
# backup fails on a missing engine. Both paths call the same pinned installer.
# A download that fails must not abort the install: the machine is otherwise
# complete, the backup agent names the missing engine, and the next update
# retries it.
if ! node "$MOS_INSTALL_ROOT/repo/system-agents/backup/engines/engine-install.cjs" /usr/local/libexec/mos >/dev/null; then
  echo '[mos] Could not install the backup storage engine; backups report it until the next platform update.' >&2
fi

# Ubuntu's own security patches, pinned to the security pocket. Applied from the
# same definition reconcile-system.cjs applies on every managed update, so a
# machine that was updated rather than reflashed ends up with the identical
# policy. It never throws: a machine that could not be set up says so on the
# Updates screen, which beats failing an install over it.
MOS_STATE_ROOT="$MOS_STATE_ROOT" node "$MOS_INSTALL_ROOT/repo/infrastructure/host-patching.cjs"

if ! getent group mos-agent >/dev/null; then
  groupadd --system mos-agent
fi
usermod -a -G mos-agent "$MOS_RUNTIME_USER"
install -d -m 0750 /etc/mos /etc/mos/secrets /var/lib/mos/https-agent /var/lib/mos/homepage-agent "$MOS_STATE_ROOT/app-packages"
if [ "$MOS_FRONT_DOOR" = 'cloud-init' ] || [ "$MOS_FRONT_DOOR" = 'public-vps' ]; then
  MOS_OWNER_CLAIM_TOKEN="$(openssl rand -hex 32)"
  cat > /etc/mos/secrets/owner-claim.env <<MOS_OWNER_CLAIM
MOS_OWNER_CLAIM_TOKEN=$MOS_OWNER_CLAIM_TOKEN
MOS_OWNER_CLAIM
  chown root:mos-agent /etc/mos/secrets/owner-claim.env
  chmod 0640 /etc/mos/secrets/owner-claim.env
  ufw allow OpenSSH >/dev/null
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
  ufw --force enable >/dev/null
fi
# The agents' /run directories are declared on their units, not made here: /run
# is emptied on every boot, so a directory made at install time covered exactly
# one of them and every boot after it relied on the agent making its own with
# the right group by accident.
install -d -m 0700 /var/lib/mos/https-agent/transactions
install -d -m 0700 /var/lib/mos/homepage-agent/transactions /var/lib/mos/homepage-agent/history
install -d -m 0700 /var/lib/mos/backup-agent
install -d -m 0700 /var/lib/mos/update-agent /var/lib/mos/update-agent/jobs

install -d -m 0755 /etc/systemd/system/caddy.service.d
cat > ${CADDY_SERVICE_OVERRIDE_PATH} <<'MOS_CADDY_OVERRIDE'
${renderCaddyServiceOverride()}MOS_CADDY_OVERRIDE

homepage_seed_marker="$MOS_STATE_ROOT/homepage/config/.mos-defaults"
for source_file in "$MOS_INSTALL_ROOT/repo/infrastructure/homepage/"*; do
  target_file="$MOS_STATE_ROOT/homepage/config/$(basename "$source_file")"
  if [ ! -e "$homepage_seed_marker" ] || [ ! -e "$target_file" ]; then
    cp -a "$source_file" "$target_file"
  fi
done
touch "$homepage_seed_marker"
chown -R "$MOS_RUNTIME_USER:$MOS_RUNTIME_USER" "$MOS_STATE_ROOT"
chown -R 1000:1000 "$MOS_STATE_ROOT/homepage/config"
chown -R root:root "$MOS_STATE_ROOT/https-agent"
chown root:mos-agent "$MOS_STATE_ROOT/app-packages"
# Setgid: snapshots the root app agent writes here must inherit mos-agent so
# Suite Manager can read them back. Applied after chown, which can clear it.
chmod 2750 "$MOS_STATE_ROOT/app-packages"
chmod 0700 "$MOS_STATE_ROOT/https-agent" "$MOS_STATE_ROOT/https-agent/transactions"

# The gate. Every unit that holds owner data requires it, so while it has not
# succeeded there is no dockerd, no Suite Manager and no agent — and while it
# has, they start exactly as they always did. It runs early, before basic.target,
# because on a machine's very first boot this is what claims the rest of the
# disk, and nothing should be writing to a filesystem that is about to grow.
cat > /etc/systemd/system/mos-vault.service <<MOS_VAULT_UNIT
[Unit]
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
ExecStart=/usr/bin/node $MOS_INSTALL_ROOT/repo/system-agents/vault/open.cjs
StandardOutput=journal+console
StandardError=journal+console
# First boot copies the baked Docker images into the vault. Long enough for a
# slow eMMC to finish, and bounded so a wedged copy is a failure rather than a
# machine that hangs at boot forever.
TimeoutStartSec=1800

[Install]
WantedBy=sysinit.target
MOS_VAULT_UNIT

# Deliberately not gated on the vault: this is the one MOS process that runs
# while the disk is locked, and the only thing that can ask for the key.
cat > /etc/systemd/system/mos-vault-agent.service <<MOS_VAULT_AGENT_UNIT
[Unit]
Description=MOS vault agent
After=network-online.target caddy.service
Wants=network-online.target

[Service]
Type=simple
User=root
Group=mos-agent
UMask=0007
RuntimeDirectory=mos-vault-agent
RuntimeDirectoryMode=2770
WorkingDirectory=$MOS_INSTALL_ROOT/repo
Environment=NODE_ENV=production
Environment=MOS_VAULT_AGENT_SOCKET=/run/mos-vault-agent/agent.sock
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ExecStart=/usr/bin/node $MOS_INSTALL_ROOT/repo/system-agents/vault/agent.cjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
MOS_VAULT_AGENT_UNIT

# Docker's own units, which MOS does not own, reached through drop-ins. The
# socket is gated as well as the service: it is socket-activated, so anything
# touching /var/run/docker.sock would otherwise start a dockerd whose
# /var/lib/docker is the empty directory the vault mounts over. containerd holds
# the image store and container layers in /var/lib/containerd, gated the same way.
install -d -m 0755 /etc/systemd/system/containerd.service.d /etc/systemd/system/docker.service.d /etc/systemd/system/docker.socket.d
cat > /etc/systemd/system/containerd.service.d/mos-vault.conf <<'MOS_CONTAINERD_VAULT'
[Unit]
Requires=mos-vault.service
After=mos-vault.service
MOS_CONTAINERD_VAULT
cat > /etc/systemd/system/docker.service.d/mos-vault.conf <<'MOS_DOCKER_VAULT'
[Unit]
Requires=mos-vault.service
After=mos-vault.service
MOS_DOCKER_VAULT
cat > /etc/systemd/system/docker.socket.d/mos-vault.conf <<'MOS_DOCKER_SOCKET_VAULT'
[Unit]
Requires=mos-vault.service
After=mos-vault.service
MOS_DOCKER_SOCKET_VAULT

cat > /etc/systemd/system/mos-homepage.service <<MOS_HOMEPAGE_UNIT
${renderHomepageSystemdUnit()}
MOS_HOMEPAGE_UNIT

# Enabled only when the owner connects ChatGPT; written so a fresh machine has the units an updated one has.
cat > /etc/systemd/system/${AI_TUNNEL_UNIT} <<MOS_AI_TUNNEL_UNIT
${renderAiTunnelUnit({ root: '$MOS_STATE_ROOT/ai-tunnel' })}MOS_AI_TUNNEL_UNIT

# Never enabled: started only with an owner's grant, which a restart ends.
cat > /etc/systemd/system/${TERMINAL_AGENT_UNIT} <<MOS_TERMINAL_AGENT_UNIT
${renderTerminalAgentUnit({ mosRoot: '$MOS_INSTALL_ROOT/repo' })}MOS_TERMINAL_AGENT_UNIT

cat > /etc/systemd/system/mos-suite-manager.service <<MOS_SUITE_MANAGER_UNIT
[Unit]
Description=MOS Suite Manager
After=mos-homepage.service mos-vault.service network-online.target
Requires=mos-vault.service
Wants=mos-homepage.service network-online.target

[Service]
Type=simple
User=$MOS_RUNTIME_USER
WorkingDirectory=$MOS_INSTALL_ROOT/repo
Environment=NODE_ENV=production
Environment=MOS_STATE_DIR=$MOS_STATE_ROOT/suite-manager
Environment=MOS_FRONTEND_DIST_DIR=$MOS_INSTALL_ROOT/repo/suite-manager/frontend/dist
Environment=MOS_SUITE_MANAGER_HOST=127.0.0.1
Environment=MOS_SUITE_MANAGER_PORT=$MOS_SUITE_MANAGER_PORT
Environment=MOS_FRONT_DOOR=$MOS_FRONT_DOOR
Environment=MOS_HOME_HOST=$MOS_HOME_HOST
Environment=MOS_HOMEPAGE_UPSTREAM=$MOS_HOMEPAGE_UPSTREAM
Environment=MOS_HTTPS_AGENT_SOCKET=/run/mos-https-agent/agent.sock
Environment=MOS_HOMEPAGE_AGENT_SOCKET=/run/mos-homepage-agent/agent.sock
Environment=MOS_APP_AGENT_SOCKET=/run/mos-app-agent/agent.sock
Environment=MOS_APP_PACKAGE_ROOT=$MOS_STATE_ROOT/app-packages
Environment=MOS_BACKUP_AGENT_SOCKET=/run/mos-backup-agent/agent.sock
Environment=MOS_UPDATE_AGENT_SOCKET=/run/mos-update-agent/agent.sock
Environment=MOS_DISPOSABLE_LAB=$MOS_DISPOSABLE_LAB
Environment=MOS_LAB_RESET_AGENT_SOCKET=/run/mos-lab-reset-agent/agent.sock
EnvironmentFile=-/etc/mos/secrets/owner-claim.env
ExecStartPre=+/usr/bin/node $MOS_INSTALL_ROOT/repo/suite-manager/backend/src/server/frontend-release.cjs $MOS_INSTALL_ROOT/repo/suite-manager/frontend/dist
ExecStart=/usr/bin/node $MOS_INSTALL_ROOT/repo/suite-manager/backend/src/server/start.cjs
LimitCORE=0
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
MOS_SUITE_MANAGER_UNIT

cat > /etc/systemd/system/mos-https-agent.service <<MOS_HTTPS_AGENT_UNIT
[Unit]
Description=MOS narrow HTTPS configuration agent
After=network-online.target caddy.service mos-vault.service
Requires=mos-vault.service
Wants=network-online.target

[Service]
Type=simple
User=root
Group=mos-agent
UMask=0007
RuntimeDirectory=mos-https-agent
RuntimeDirectoryMode=2770
WorkingDirectory=$MOS_INSTALL_ROOT/repo
Environment=NODE_ENV=production
Environment=MOS_HTTPS_AGENT_SOCKET=/run/mos-https-agent/agent.sock
Environment=MOS_HTTPS_TRANSACTION_ROOT=$MOS_STATE_ROOT/https-agent/transactions
Environment=MOS_SUITE_MANAGER_PORT=$MOS_SUITE_MANAGER_PORT
Environment=MOS_HOME_HOST=$MOS_HOME_HOST
Environment=MOS_FRONT_DOOR=$MOS_FRONT_DOOR
Environment=MOS_STATE_ROOT=$MOS_STATE_ROOT
ExecStart=/usr/bin/node $MOS_INSTALL_ROOT/repo/system-agents/https/agent.cjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
MOS_HTTPS_AGENT_UNIT

cat > /etc/systemd/system/mos-homepage-agent.service <<MOS_HOMEPAGE_AGENT_UNIT
[Unit]
Description=MOS narrow Homepage configuration agent
After=network-online.target caddy.service mos-homepage.service mos-vault.service
Requires=mos-vault.service
Wants=network-online.target

[Service]
Type=simple
User=root
Group=mos-agent
UMask=0007
RuntimeDirectory=mos-homepage-agent
RuntimeDirectoryMode=2770
WorkingDirectory=$MOS_INSTALL_ROOT/repo
Environment=NODE_ENV=production
Environment=MOS_HOMEPAGE_AGENT_SOCKET=/run/mos-homepage-agent/agent.sock
Environment=MOS_HOMEPAGE_CONFIG_ROOT=$MOS_STATE_ROOT/homepage/config
Environment=MOS_HOMEPAGE_TRANSACTION_ROOT=$MOS_STATE_ROOT/homepage-agent/transactions
Environment=MOS_HOMEPAGE_HISTORY_ROOT=$MOS_STATE_ROOT/homepage-agent/history
ExecStart=/usr/bin/node $MOS_INSTALL_ROOT/repo/system-agents/homepage/agent.cjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
MOS_HOMEPAGE_AGENT_UNIT

cat > /etc/systemd/system/mos-app-agent.service <<MOS_APP_AGENT_UNIT
[Unit]
Description=MOS narrow app runtime agent
After=network-online.target docker.service caddy.service mos-vault.service
Requires=mos-vault.service
Requires=docker.service
Wants=network-online.target

[Service]
Type=simple
User=root
Group=mos-agent
UMask=0007
RuntimeDirectory=mos-app-agent
RuntimeDirectoryMode=2770
WorkingDirectory=$MOS_INSTALL_ROOT/repo
Environment=NODE_ENV=production
Environment=MOS_APP_AGENT_SOCKET=/run/mos-app-agent/agent.sock
Environment=MOS_APP_PACKAGE_ROOT=$MOS_STATE_ROOT/app-packages
Environment=MOS_APPS_ROOT=$MOS_INSTALL_ROOT/repo/apps
ExecStart=/usr/bin/node $MOS_INSTALL_ROOT/repo/system-agents/apps/agent.cjs
LimitCORE=0
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
MOS_APP_AGENT_UNIT

# Rendered from the same definitions reconcile-system.cjs writes on every
# managed update, which a fresh install never runs.
cat > /etc/systemd/system/${STORAGE_ATTACH_UNIT} <<MOS_STORAGE_ATTACH_UNIT
${renderStorageAttachUnit()}MOS_STORAGE_ATTACH_UNIT
cat > ${STORAGE_UDEV_RULE_PATH} <<'MOS_STORAGE_UDEV_RULE'
${renderStorageUdevRule()}MOS_STORAGE_UDEV_RULE
udevadm control --reload-rules || true

cat > /etc/systemd/system/mos-backup-agent.service <<MOS_BACKUP_AGENT_UNIT
[Unit]
Description=MOS backup and restore agent
After=network-online.target docker.service mos-vault.service
Requires=mos-vault.service
Requires=docker.service
Wants=network-online.target

[Service]
Type=simple
User=root
Group=mos-agent
UMask=0007
RuntimeDirectory=mos-backup-agent
RuntimeDirectoryMode=2770
WorkingDirectory=$MOS_INSTALL_ROOT/repo
Environment=NODE_ENV=production
Environment=MOS_BACKUP_AGENT_SOCKET=/run/mos-backup-agent/agent.sock
Environment=MOS_BACKUP_AGENT_STATE_DIR=$MOS_STATE_ROOT/backup-agent
Environment=MOS_UPDATE_AGENT_SOCKET=/run/mos-update-agent/agent.sock
Environment=MOS_STATE_ROOT=$MOS_STATE_ROOT
Environment=MOS_STATE_DIR=$MOS_STATE_ROOT/suite-manager
Environment=MOS_REPO_DIR=$MOS_INSTALL_ROOT/repo
ExecStart=/usr/bin/node $MOS_INSTALL_ROOT/repo/system-agents/backup/agent.cjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
MOS_BACKUP_AGENT_UNIT

cat > /etc/systemd/system/mos-update-agent.service <<MOS_UPDATE_AGENT_UNIT
[Unit]
Description=MOS managed update agent
After=network-online.target docker.service mos-vault.service
Requires=mos-vault.service
Requires=docker.service
Wants=network-online.target

[Service]
Type=simple
User=root
Group=mos-agent
UMask=0007
RuntimeDirectory=mos-update-agent
RuntimeDirectoryMode=2770
WorkingDirectory=$MOS_INSTALL_ROOT/repo
Environment=NODE_ENV=production
Environment=MOS_UPDATE_AGENT_SOCKET=/run/mos-update-agent/agent.sock
Environment=MOS_BACKUP_AGENT_SOCKET=/run/mos-backup-agent/agent.sock
Environment=MOS_REPO_DIR=$MOS_INSTALL_ROOT/repo
Environment=MOS_STATE_ROOT=$MOS_STATE_ROOT
ExecStart=/usr/bin/node $MOS_INSTALL_ROOT/repo/system-agents/update/agent.cjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
MOS_UPDATE_AGENT_UNIT

cat > /etc/systemd/system/mos-diagnostics-agent.service <<MOS_DIAGNOSTICS_AGENT_UNIT
[Unit]
Description=MOS read-only diagnostics collection agent
After=network-online.target docker.service mos-vault.service
Requires=mos-vault.service
Wants=network-online.target docker.service

[Service]
Type=simple
User=root
Group=mos-agent
UMask=0007
RuntimeDirectory=mos-diagnostics-agent
RuntimeDirectoryMode=2770
WorkingDirectory=$MOS_INSTALL_ROOT/repo
Environment=NODE_ENV=production
Environment=MOS_DIAGNOSTICS_AGENT_SOCKET=/run/mos-diagnostics-agent/agent.sock
Environment=MOS_STATE_ROOT=$MOS_STATE_ROOT
ExecStart=/usr/bin/node $MOS_INSTALL_ROOT/repo/system-agents/diagnostics/agent.cjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
MOS_DIAGNOSTICS_AGENT_UNIT

cat > /etc/systemd/system/mos-lab-reset-agent.service <<MOS_LAB_RESET_AGENT_UNIT
[Unit]
Description=MOS lab reset agent
After=mos-vault.service network-online.target docker.service
Requires=mos-vault.service docker.service
Wants=network-online.target

[Service]
Type=simple
User=root
Group=mos-agent
UMask=0007
RuntimeDirectory=mos-lab-reset-agent
RuntimeDirectoryMode=2770
WorkingDirectory=$MOS_INSTALL_ROOT/repo
Environment=NODE_ENV=production
Environment=MOS_LAB_RESET_AGENT_SOCKET=/run/mos-lab-reset-agent/agent.sock
Environment=MOS_INSTALL_ROOT=$MOS_INSTALL_ROOT
Environment=MOS_REPO_DIR=$MOS_INSTALL_ROOT/repo
Environment=MOS_STATE_ROOT=$MOS_STATE_ROOT
ExecStart=/usr/bin/node $MOS_INSTALL_ROOT/repo/system-agents/lab-reset/agent.cjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
MOS_LAB_RESET_AGENT_UNIT

# The Caddyfile below points its error handler at this page, and a fresh
# install never runs reconcile-system.cjs, which is the other writer of it.
install -d -m 0755 ${UNAVAILABLE_PAGE_ROOT}
cat > ${UNAVAILABLE_PAGE_ROOT}/${UNAVAILABLE_PAGE_FILENAME} <<'MOS_UNAVAILABLE_PAGE'
${renderUnavailablePage()}MOS_UNAVAILABLE_PAGE
cat > /etc/caddy/Caddyfile <<MOS_CADDY
${caddyfile}
MOS_CADDY
cat > /etc/caddy/mos-homepage-routes.caddy <<'MOS_HOMEPAGE_ROUTES'
# No user-managed Homepage routes.
MOS_HOMEPAGE_ROUTES
cat > /etc/caddy/mos-app-routes.caddy <<'MOS_APP_ROUTES'
# No app runtime routes.
MOS_APP_ROUTES

systemctl daemon-reload
systemctl enable mos-vault.service
systemctl enable mos-vault-agent.service
systemctl restart mos-vault-agent.service
if ! wait "$homepage_pull_pid"; then
  echo '[mos] Pulling the pinned Homepage image failed.' >&2
  exit 1
fi
systemctl enable mos-homepage.service
systemctl restart mos-homepage.service

homepage_ready='0'
for attempt in $(seq 1 90); do
  if curl -fsS -H "Host: $MOS_HOME_HOST" "$MOS_HOMEPAGE_UPSTREAM" >/dev/null; then
    homepage_ready='1'
    break
  fi
  sleep 2
done
if [ "$homepage_ready" != '1' ]; then
  echo "[mos] Homepage did not become ready on its private loopback endpoint." >&2
  exit 1
fi

systemctl enable mos-suite-manager.service
systemctl restart mos-suite-manager.service
systemctl enable caddy.service
systemctl restart caddy.service
systemctl enable mos-https-agent.service
systemctl restart mos-https-agent.service
systemctl enable mos-homepage-agent.service
systemctl restart mos-homepage-agent.service
systemctl enable mos-app-agent.service
systemctl restart mos-app-agent.service
systemctl enable mos-backup-agent.service
systemctl restart mos-backup-agent.service
systemctl enable mos-update-agent.service
systemctl restart mos-update-agent.service
systemctl enable mos-diagnostics-agent.service
systemctl restart mos-diagnostics-agent.service
if [ "$MOS_DISPOSABLE_LAB" = '1' ]; then
  systemctl enable mos-lab-reset-agent.service
  systemctl restart mos-lab-reset-agent.service
fi
udevadm ${storageColdplugArgs().join(' ')} || true

cat >> "$MOS_STATE_ROOT/bootstrap-contract.env" <<'MOS_BOOTSTRAP_DONE'
MOS_BOOTSTRAP_STATUS='ready-for-owner-setup'
MOS_BOOTSTRAP_DONE

echo "[mos] Wrote bootstrap contract to $MOS_STATE_ROOT/bootstrap-contract.env"
echo "[mos] MOS is ready for first-run owner setup at $MOS_SETUP_URL"

${cloudBootstrap
  ? `mos_setup_url="$MOS_SETUP_URL?claim=$MOS_OWNER_CLAIM_TOKEN"
mos_setup_note="This link carries a one-time owner setup key — open it now, create your account, then it stops working. Keep it private."`
  : `mos_setup_url="$MOS_SETUP_URL"
mos_setup_note="Open it to create your owner account and finish first-run setup."
mos_lan_ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{ for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit } }')"
[ -n "$mos_lan_ip" ] || mos_lan_ip="$(hostname -I 2>/dev/null | awk '{print $1}')"`}

if [ -t 1 ] && [ -z "\${NO_COLOR:-}" ]; then
  B=$'\\033[1m'; D=$'\\033[2m'; G=$'\\033[32m'; C=$'\\033[36m'; Y=$'\\033[33m'; R=$'\\033[0m'
else
  B=''; D=''; G=''; C=''; Y=''; R=''
fi

printf '\\n\\n'
printf '%s\\n' "\${G}      ███╗   ███╗  ██████╗  ███████╗\${R}"
printf '%s\\n' "\${G}      ████╗ ████║ ██╔═══██╗ ██╔════╝\${R}"
printf '%s\\n' "\${G}      ██╔████╔██║ ██║   ██║ ███████╗\${R}"
printf '%s\\n' "\${G}      ██║╚██╔╝██║ ██║   ██║ ╚════██║\${R}"
printf '%s\\n' "\${G}      ██║ ╚═╝ ██║ ╚██████╔╝ ███████║\${R}"
printf '%s\\n' "\${G}      ╚═╝     ╚═╝  ╚═════╝  ╚══════╝\${R}"
printf '\\n'
printf '%s\\n' "   \${G}\${B}✓  Installation complete\${R}   \${D}My Own Suite is up and running.\${R}"
printf '\\n'
printf '%s\\n' "   \${D}──────────────────────────────────────────────────────────────\${R}"
printf '\\n'
printf '%s\\n' "   \${B}Finish setup — open this link in your browser:\${R}"
printf '\\n'
printf '%s\\n' "      \${C}\${B}\${mos_setup_url}\${R}"
printf '\\n'
printf '%s\\n' "   \${Y}▸\${R}  \${mos_setup_note}"
printf '\\n'
printf '%s\\n' "   \${D}Server\${R}   \${MOS_DOMAIN}"
printf '%s\\n' "   \${D}Home\${R}     \${MOS_HOME_URL}"
if [ -n "\${mos_lan_ip:-}" ]; then
  printf '%s\\n' "   \${D}LAN IP\${R}   \${mos_lan_ip}"
  printf '\\n'
  printf '%s\\n' "   \${Y}▸\${R}  If the link does not open, add a DNS override in your router or"
  printf '%s\\n' "      local DNS pointing \${B}*.\${MOS_DOMAIN}\${R} to \${B}\${mos_lan_ip}\${R}, then reload the page."
fi
printf '\\n'
printf '%s\\n' "   \${D}──────────────────────────────────────────────────────────────\${R}"
printf '\\n\\n'
`;

  return script.replace(/\r\n/g, '\n');
}

function renderCloudInit(config) {
  const indented = renderBootstrapShell(config)
    .split('\n')
    .map((line) => `      ${line}`)
    .join('\n');

  return `#cloud-config
package_update: true
packages:
  - ca-certificates
  - curl
  - git
write_files:
  - path: /usr/local/sbin/mos-bootstrap-control-plane
    permissions: '0755'
    content: |
${indented}
runcmd:
  - [ bash, /usr/local/sbin/mos-bootstrap-control-plane ]
`;
}

function renderSshBootstrapCommand(config) {
  return `sudo bash -s <<'MOS_BOOTSTRAP'
${renderBootstrapShell(config)}
MOS_BOOTSTRAP`;
}

function renderUsbSeedConfig(config) {
  const usbConfig = { ...config, frontDoor: 'usb-autoinstall' };
  return `${renderBootstrapEnv(usbConfig)}
MOS_SUITE_MANAGER_URL=${shellQuote(config.publicUrls.suiteManager)}
MOS_HOMEPAGE_URL=${shellQuote(config.publicUrls.homepage)}
`;
}

function renderBootstrapPlan(input = {}) {
  assertValidBootstrapInput(input);
  const config = createBootstrapConfig(input);

  return {
    cloudInit: renderCloudInit(config),
    config,
    env: renderBootstrapEnv(config),
    shell: renderBootstrapShell(config),
    sshBootstrap: renderSshBootstrapCommand(config),
    usbSeed: renderUsbSeedConfig(config),
  };
}

module.exports = {
  CONTROL_PLANE_COMPONENTS,
  DEFAULT_REPO_REF,
  DEFAULT_REPO_URL,
  FRONT_DOORS,
  createBootstrapConfig,
  defaultDomainFor,
  publicUrlsFor,
  renderBootstrapEnv,
  renderBootstrapPlan,
  renderBootstrapShell,
  renderCloudInit,
  renderSshBootstrapCommand,
  shellQuote,
  renderUsbSeedConfig,
  validateBootstrapInput,
};
const {
  CADDY_BUILD_IMAGES,
  CADDY_REQUIRED_MODULES,
  CADDY_SERVICE_OVERRIDE_PATH,
  HOMEPAGE_IMAGE,
  HOMEPAGE_PORT,
  JOURNALD_CONFIG_PATH,
  PUBLIC_CLOUD_FRONT_DOORS,
  renderCaddyfile,
  renderCaddyServiceOverride,
  renderHomepageSystemdUnit,
  renderJournaldConfig,
  renderStorageAttachUnit,
  renderStorageUdevRule,
  renderUnavailablePage,
  storageColdplugArgs,
  STORAGE_ATTACH_UNIT,
  STORAGE_UDEV_RULE_PATH,
  UNAVAILABLE_PAGE_FILENAME,
  UNAVAILABLE_PAGE_ROOT,
} = require('../../infrastructure/control-plane-runtime.cjs');
const { AI_TUNNEL_UNIT, renderAiTunnelUnit } = require('../../shared/ai-tunnel.cjs');
const { TERMINAL_AGENT_UNIT, renderTerminalAgentUnit } = require('../../shared/terminal-access.cjs');
