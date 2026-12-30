const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  HOST_TOOLS,
  homepageUnit,
  resolveRuntimeConfig,
  renderUnits,
  suiteManagerUnit,
  unannouncedStorageDevices,
  vaultGateUnit,
} = require('../../scripts/reconcile-system.cjs');
const { CADDY_BUILD_IMAGES, JOURNALD_CONFIG_PATH, PROGRESS_ROUTE, renderJournaldConfig, renderUnavailablePage, UNAVAILABLE_PAGE_FILENAME, UNAVAILABLE_PAGE_ROOT } = require('../../infrastructure/control-plane-runtime.cjs');
const { renderBootstrapPlan } = require('../../scripts/installers/bootstrap-contract.cjs');

test('system reconciliation preserves the installed Home host from the bootstrap contract', (context) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-reconcile-'));
  context.after(() => fs.rmSync(tempDir, { force: true, recursive: true }));

  fs.writeFileSync(path.join(tempDir, 'bootstrap-contract.env'), [
    "MOS_FRONT_DOOR='usb-autoinstall'",
    "MOS_DOMAIN='mos.home'",
    "MOS_RUNTIME_USER='mos'",
    "MOS_SUITE_MANAGER_PORT='3100'",
    "MOS_HOMEPAGE_PORT='3200'",
    'MOS_HOME_URL="http://home.mos.home/"',
    '',
  ].join('\n'));

  const config = resolveRuntimeConfig({
    MOS_REPO_DIR: '/opt/mos/repo',
    MOS_STATE_ROOT: tempDir,
  });
  const unit = suiteManagerUnit(config);
  const homepage = homepageUnit(config);

  assert.equal(config.homeHost, 'home.mos.home');
  assert.equal(config.frontDoor, 'usb-autoinstall');
  // This contract predates the flag, which is exactly the shape that used to be
  // inferred from the front door and put a wipe endpoint on published images.
  assert.equal(config.disposableLab, '0');
  assert.match(unit, /Environment=MOS_HOME_HOST=home\.mos\.home/u);
  assert.match(unit, /Environment=MOS_FRONT_DOOR=usb-autoinstall/u);
  assert.match(unit, /Environment=MOS_DISPOSABLE_LAB=0/u);
  assert.match(unit, /Environment=MOS_LAB_RESET_AGENT_SOCKET=\/run\/mos-lab-reset-agent\/agent\.sock/u);
  assert.match(unit, new RegExp(`Environment=MOS_APP_PACKAGE_ROOT=${tempDir.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}\\/app-packages`, 'u'));
  assert.doesNotMatch(unit, /home\.localhost/u);
  assert.match(homepage, /HOMEPAGE_ALLOWED_HOSTS=home\.mos\.home/u);
  assert.match(homepage, new RegExp(`${tempDir.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}\\/homepage\\/config:\\/app\\/config`, 'u'));
  assert.doesNotMatch(homepage, /\$MOS_(HOME_HOST|STATE_ROOT|HOMEPAGE_PORT)/u);
});

// Reconciliation must provision the package root exactly as the installer's
// bootstrap does, or a managed update leaves a root the installer would have
// made readable. The reconcile path itself only runs as root, so pin the
// contract at the source, as the other script contracts here are pinned.
test('system reconciliation provisions the app package root readable by Suite Manager', () => {
  const script = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'reconcile-system.cjs'), 'utf8');

  // Setgid: snapshots the root agent writes below must inherit mos-agent,
  // because Suite Manager reads them to re-verify installed package identity.
  assert.match(script, /installDir\(`\$\{stateRoot\}\/app-packages`, 0o2750\)/u);
  assert.match(script, /run\('chown', \['root:mos-agent', `\$\{stateRoot\}\/app-packages`\]\)/u);
  // Applied after the chown, which can clear the setgid bit.
  assert.match(script, /chmodSync\(`\$\{stateRoot\}\/app-packages`, 0o2750\)/u);
});

// AGENTS.md rule 7: a managed update must not leave a machine running old
// platform-owned state after reporting success. Host settings have two owners —
// the installer, which a machine that already exists never runs again, and this
// reconciler, which every managed update runs — so a setting written by only one
// of them silently reaches only reflashed machines or only updated ones. This
// asserts both paths emit the identical journald configuration from the one
// shared definition, which is the property that made the split safe.
test('the installer and a managed update write the identical journald configuration', () => {
  const rendered = renderJournaldConfig();
  const installer = renderBootstrapPlan({}).sshBootstrap;

  assert.match(rendered, /^\[Journal\]$/mu);
  // Stated rather than left to `Storage=auto`, which is persistent only for as
  // long as /var/log/journal happens to exist.
  assert.match(rendered, /^Storage=persistent$/mu);
  // The half that was actually missing: upstream leaves SystemMaxUse unset, so
  // the journal may grow to a tenth of the disk the apps are also using.
  assert.match(rendered, /^SystemMaxUse=\d+M$/mu);

  assert.ok(
    installer.includes(`cat > ${JOURNALD_CONFIG_PATH} <<'MOS_JOURNALD'\n${rendered}MOS_JOURNALD`),
    'the installer must write the shared journald definition verbatim',
  );

  const reconciler = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'reconcile-system.cjs'), 'utf8');
  assert.ok(
    reconciler.includes('writeFile(JOURNALD_CONFIG_PATH, renderJournaldConfig()'),
    'the managed-update path must write the same shared definition, not a copy of it',
  );
});

// The same rule-7 hazard for a whole unit rather than a config file. A new agent
// wired into the installer alone would exist on reflashed machines and nowhere
// else, and the feature that depends on it — the diagnostics export — would fail
// only for the owners who have been running MOS the longest.
test('a managed update installs the diagnostics agent, not just a fresh install', () => {
  const installer = renderBootstrapPlan({}).sshBootstrap;
  const reconciler = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'reconcile-system.cjs'), 'utf8');

  for (const source of [installer, reconciler]) {
    assert.ok(source.includes('system-agents/diagnostics/agent.cjs'), 'both paths must install the diagnostics agent unit');
    assert.ok(source.includes('/run/mos-diagnostics-agent'), 'both paths must provision the agent socket directory');
    assert.ok(
      source.includes('MOS_DIAGNOSTICS_AGENT_SOCKET=/run/mos-diagnostics-agent/agent.sock'),
      'both paths must tell Suite Manager where the socket is',
    );
  }

  // Enabled and started, not merely written: a unit file nobody starts is the
  // partially applied update this rule exists to prevent.
  assert.ok(installer.includes('systemctl enable mos-diagnostics-agent.service'));
  assert.ok(reconciler.includes("'mos-diagnostics-agent.service'"));
});

// Terminal access is root for an AI, so nothing but a grant may start it: not boot, and not an update.
test('both paths write the terminal access unit, never enabled, and an update only restarts one already running', () => {
  const installer = renderBootstrapPlan({}).sshBootstrap;
  const reconciler = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'reconcile-system.cjs'), 'utf8');
  const unit = renderUnits()['mos-terminal-agent.service'];

  assert.ok(installer.includes('system-agents/terminal/agent.cjs'));
  assert.match(unit, /^ConditionPathExists=\/run\/systemd\/system\/mos-terminal-agent\.service\.d\/grant\.conf$/mu);
  assert.match(unit, /^Restart=no$/mu);
  assert.doesNotMatch(unit, /\[Install\]/u);
  assert.doesNotMatch(installer, /systemctl (enable|restart|start) mos-terminal-agent/u);
  assert.doesNotMatch(reconciler, /\['(enable|restart|start)', [^\]]*TERMINAL_AGENT_UNIT/u);
  assert.match(reconciler, /'try-restart', AI_TUNNEL_UNIT, TERMINAL_AGENT_UNIT/u);
});

// The mirror of the rule-7 hazard above: a fresh install runs the installer and
// never the reconciler, so an engine installed only by the reconciler is missing
// on exactly the machines nobody has updated yet. That shipped — a brand new
// machine's first backup failed on a missing storage engine — so pin both paths.
test('a fresh install installs the backup storage engine, not just a managed update', () => {
  const installer = renderBootstrapPlan({}).sshBootstrap;
  const reconciler = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'reconcile-system.cjs'), 'utf8');

  for (const source of [installer, reconciler]) {
    assert.ok(source.includes('system-agents/backup/engines/engine-install.cjs'), 'both paths must install the engine from the one pinned installer');
    assert.ok(source.includes('/usr/local/libexec/mos'), 'both paths must place the engine where the backup agent looks for it');
  }
  // restic publishes its Linux builds bzip2-compressed and nothing else, and an
  // Ubuntu server image does not carry bzip2.
  assert.match(installer, /^apt-get install -y bzip2 /mu);
  assert.ok(reconciler.includes("['bzip2', 'bzip2']"));
});

// A fresh install never runs the reconciler, so its apt line must carry every host tool too.
test('both install paths give the host every tool the reconciler installs', () => {
  const installer = renderBootstrapPlan({}).sshBootstrap;
  const reconciler = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'reconcile-system.cjs'), 'utf8');
  const aptLine = installer.split('\n').find((line) => line.startsWith('apt-get install -y bzip2 ')).split(' ');
  for (const [, aptPackage] of HOST_TOOLS) assert.ok(aptLine.includes(aptPackage), aptPackage);
  assert.ok(reconciler.includes('ensureHostTools();'));
});

test('both install paths turn core dumps off for Suite Manager and the app agent', () => {
  const installer = renderBootstrapPlan({}).sshBootstrap;
  const units = renderUnits();
  for (const [heredoc, unit] of [['MOS_SUITE_MANAGER_UNIT', 'mos-suite-manager.service'], ['MOS_APP_AGENT_UNIT', 'mos-app-agent.service']]) {
    assert.match(installer.split(heredoc)[1], /^LimitCORE=0$/mu, heredoc);
    assert.match(units[unit], /^LimitCORE=0$/mu, unit);
  }
});

test('a managed update moves the host Node to the newest patch release of its line', () => {
  const reconciler = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'reconcile-system.cjs'), 'utf8');
  assert.ok(reconciler.includes("['install', '-y', '--only-upgrade', 'nodejs']"));
  assert.ok(reconciler.indexOf('  refreshNode();') < reconciler.indexOf("run('systemctl', ['daemon-reload']);"), 'Node must be upgraded before the services restart onto it');
});

// The Caddyfile every path writes points its error handler at a page under
// /etc/caddy/mos-status. The reconciler wrote that page and the installer did
// not, so a fresh install — and the published image — answered a restore with a
// bare 404 until its first managed update.
test('a fresh install writes the control-plane status page, not just a managed update', () => {
  const installer = renderBootstrapPlan({}).sshBootstrap;
  const reconciler = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'reconcile-system.cjs'), 'utf8');
  const page = renderUnavailablePage();

  assert.ok(
    installer.includes(`cat > ${UNAVAILABLE_PAGE_ROOT}/${UNAVAILABLE_PAGE_FILENAME} <<'MOS_UNAVAILABLE_PAGE'
${page}MOS_UNAVAILABLE_PAGE`),
    'the installer must write the shared status page verbatim',
  );
  assert.ok(installer.indexOf('MOS_UNAVAILABLE_PAGE') < installer.indexOf('cat > /etc/caddy/Caddyfile'), 'the page must exist before the Caddyfile that points at it');
  assert.ok(reconciler.includes('writeFile(path.join(UNAVAILABLE_PAGE_ROOT, UNAVAILABLE_PAGE_FILENAME), renderUnavailablePage()'), 'the managed-update path must write the same page');
  assert.ok(installer.includes('handle_errors'), 'a fresh install points Caddy at the page');
  // The progress file the page polls is served from the same directory by its
  // own route, in every rendering of the Caddyfile.
  assert.ok(installer.includes(`handle ${PROGRESS_ROUTE} {`), 'a fresh install serves the progress file');
  assert.ok(installer.includes(`install -d -m 0755 ${UNAVAILABLE_PAGE_ROOT}`), 'the directory the agent writes into exists from install');
  assert.ok(reconciler.includes('renderMachineCaddyfile({'), 'the managed-update path re-renders the installed Caddyfile from the machine\'s facts');
  assert.ok(reconciler.indexOf('renderInstalledCaddyfile();') > reconciler.indexOf('refreshCaddyBinary();'), 'it is checked against the binary the update just installed');
});

test('the Caddy build images are removed once the binary is copied out, on install and on update', () => {
  const installer = renderBootstrapPlan({}).sshBootstrap;
  const reconciler = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'reconcile-system.cjs'), 'utf8');
  assert.match(CADDY_BUILD_IMAGES[1], /^caddy:[^@]+-builder@sha256:[0-9a-f]{64}$/u, 'the base is read from the Dockerfile pin');
  assert.ok(installer.indexOf(`docker image rm ${CADDY_BUILD_IMAGES.join(' ')}`) > installer.indexOf('/usr/local/libexec/mos/caddy.next'));
  assert.ok(reconciler.indexOf("run('docker', ['image', 'rm', ...CADDY_BUILD_IMAGES]") > reconciler.indexOf("run('docker', ['cp', "));
});

// The socket is the only door to a root process that reads host state, so its
// group and mode are the whole access control. Suite Manager reaches it as a
// member of mos-agent; nothing else on the machine should.
test('the diagnostics agent socket is owned by root and reachable only through mos-agent', () => {
  const installer = renderBootstrapPlan({}).sshBootstrap;

  const unit = installer.slice(installer.indexOf('mos-diagnostics-agent.service <<'), installer.indexOf('MOS_DIAGNOSTICS_AGENT_UNIT\n\n'));
  assert.match(unit, /^User=root$/mu);
  assert.match(unit, /^Group=mos-agent$/mu);
  assert.match(unit, /^UMask=0007$/mu);
  // The directory the socket lives in is systemd's to make, on every boot, with
  // this mode. /run is emptied by each one, so an install-time mkdir covered the
  // install's own boot and nothing after it.
  assert.match(unit, /^RuntimeDirectory=mos-diagnostics-agent$/mu);
  assert.match(unit, /^RuntimeDirectoryMode=2770$/mu);
});

// AGENTS.md rule 7: a managed update may not leave a machine running half of a
// change. The reconciler writes its own unit definitions rather than the
// installer's, so the vault reaching an existing install is not implied by the
// installer carrying it — and the Caddyfile that same reconcile upgrades now
// contains a route that posts to the vault agent. A machine that got the route
// and not the agent is the state this test exists to prevent.
test('reconciliation gives an existing machine the vault gate the new Caddy route needs', () => {
  const gate = vaultGateUnit({ mosRoot: '/opt/mos/repo' });

  assert.match(gate, /ExecStart=\/usr\/bin\/node \/opt\/mos\/repo\/system-agents\/vault\/open\.cjs/u);
  assert.match(gate, /Type=oneshot/u);
  assert.match(gate, /RemainAfterExit=yes/u);
  // Ahead of dockerd and its socket, which is what stops a socket-activated
  // daemon from starting against the directory the vault mounts over.
  assert.match(gate, /Before=basic\.target containerd\.service docker\.service docker\.socket/u);
  // Never before the installer: mos-self-install copies this filesystem onto
  // the internal disk, so anything written ahead of it travels in that copy.
  assert.match(gate, /After=.*mos-self-install\.service/u);

  const units = renderUnits();
  assert.equal(units['mos-vault.service'], vaultGateUnit());
  assert.ok(units['mos-vault-agent.service']);
  const reconciler = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'reconcile-system.cjs'), 'utf8');
  assert.match(reconciler, /docker\.socket\.d/u);
  // The one unit that speaks for a locked machine must never wait for it.
  assert.doesNotMatch(units['mos-vault-agent.service'], /mos-vault\.service/u);
});

// The installer writes `Requires=mos-vault.service` into Suite Manager and every
// agent; the reconciler rewrites those same units on every platform update. If
// its renderers left the requirement out, the first update after install would
// let Suite Manager start against the empty directory the vault mounts over and
// initialise a fresh store on the plaintext partition. The requirement is not
// decided per machine: the gate exits 0 where there is no vault, so every unit
// carries it everywhere, and the whole rule is held in one place — see
// test/unit/vault-gating.test.cjs for the rule over every unit source.
test('reconciled units always wait for the vault gate', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-reconcile-vault-'));
  const config = resolveRuntimeConfig({ MOS_REPO_DIR: '/opt/mos/repo', MOS_STATE_ROOT: tempDir });
  assert.equal('vault' in config, false, 'nothing about the units depends on reading the disk');
  assert.match(suiteManagerUnit(config), /^Requires=mos-vault\.service$/mu);
  assert.match(suiteManagerUnit(config), /^After=mos-vault\.service$/mu);
});

test('a managed update announces only drives MOS has never opened', (context) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-reconcile-'));
  context.after(() => fs.rmSync(tempDir, { force: true, recursive: true }));
  fs.writeFileSync(path.join(tempDir, 'storage.json'), JSON.stringify({ buckets: {}, drives: { 'app-drive': { apps: ['immich'] } }, version: 2 }));
  const devices = [
    { fstype: 'ext4', path: '/dev/sdb1', uuid: 'app-drive' },
    { fstype: 'exfat', path: '/dev/sdc1', uuid: 'old-backup-drive' },
    { fstype: 'crypto_LUKS', path: '/dev/sda3', uuid: 'vault' },
    { fstype: null, path: '/dev/sdd', uuid: null },
  ];

  assert.deepEqual(unannouncedStorageDevices(tempDir, devices), ['/dev/sdc1']);
});
