// Roadmap H2. The prebuilt-image work in `image-builder/` bakes the control plane
// by running `renderBootstrapShell` output inside a VM. That is only safe while
// the same function keeps rendering the cloud paths byte-for-byte, because the
// published cloud walkthrough documents their exact on-screen output.
//
// A failure here is not a bug in this test. It means the cloud installer changed,
// and the recording that documents it is now wrong. Update the digest only
// together with a deliberate decision to re-record.
//
// Moved 2026-09-01 for the journald persistence block (roadmap I5). The script
// bytes changed in all five renderings; not one `echo` line did, so nothing the
// walkthrough shows on screen moved and no re-recording was needed. That is the
// bar for updating these without re-recording: compare the echo lines, not the
// digests, and if any of them differ the recording is genuinely stale.
//
// Moved again 2026-09-06 to install the backup storage engine, which only the
// managed-update path had. One echo line was added and it writes to stderr on a
// failed download, which a successful walkthrough never reaches; the engine
// installer's own progress is sent to /dev/null for that reason.

// Moved 2026-09-07 for the control-plane status page (roadmap A6): every Suite
// Manager site block gained a `handle_errors` handler so a restore answers with
// a page instead of a bare 502. All five digests moved this time rather than
// only the last, because the handler went into `renderPublicCloudCaddyfile()`
// as well as `renderCaddyfile()`. No `echo` line changed in any rendering — the
// bar stated above — so the walkthrough recording is still accurate.
//
// Moved the same day, all five again: the installer now writes that status page
// itself, since a fresh install never runs the reconciler that was its only
// writer. No `echo` line changed.
//
// Moved 2026-09-09, all five again: the backup and update agent units each gained
// the other's socket path, because a MOS update now backs the suite up first and a
// scheduled backup waits while an update runs. Two `Environment=` lines; no `echo`
// line changed, so the walkthrough recording still shows what an install prints.
//
// Moved 2026-09-16 for host OS patching (roadmap AL1): the installer now applies
// Ubuntu's unattended security-upgrade policy, and the diagnostics agent unit
// carries the state root so it can read the patch state. One command line and
// one `Environment=` line; no `echo` line changed, so the walkthrough recording
// still shows what an install prints.
//
// Moved 2026-09-17 for restore progress (roadmap C8): every Suite Manager site
// block gained the route that serves the backup agent's progress file, and the
// status page gained the inline script that polls it. All five again, for the
// same reason as 2026-09-07. The thirteen `echo` lines of every rendering were
// compared before and after and not one changed, so the walkthrough recording
// still shows what an install prints.

// Moved 2026-09-17 for the encrypted vault (roadmap AL2): the installer installs
// cryptsetup, writes the two vault units and the Docker drop-ins, and every unit
// that holds owner data gained `Requires=mos-vault.service`. All five again. The
// thirteen `echo` lines of every rendering were compared before and after and not
// one changed, so the walkthrough recording still shows what an install prints.
//
// Moved again 2026-09-18, on evidence from the first hardware install: the TPM
// apt line now names the three tss2 libraries systemd loads on demand (Ubuntu
// ships them as Suggests; the lab machine had two of three, and enrollment failed
// with "TPM2 support is not installed") plus tpm2-tools, with a warning `echo`
// that prints only when that run fails. A normal install prints exactly what it did.
//
// Moved once more the same day: the Homepage and lab-reset units gained
// `Requires=mos-vault.service`, so every unit the installer writes now carries
// the same requirement (test/unit/vault-gating.test.cjs holds that rule). No
// `echo` line changed.
//
// Moved 2026-09-20 for the recorded suite address (roadmap A11): the installer
// creates the `suite-address` directory Suite Manager records the address in.
// One argument on one `install -d` line, in all five renderings; the thirteen
// `echo` lines were compared before and after and not one changed.
//
// Moved 2026-09-22 for grouped restore progress: the status page lists the
// job's groups rather than its stages, opens the one that is running, and
// styles the parts inside it. Page markup, CSS and script only, in all five
// renderings; the thirteen `echo` lines were compared before and after and not
// one changed.
//
// Moved 2026-09-25: each agent unit now declares the `/run` directory its socket
// lives in, and the eight `install -d` lines that made those directories once at
// install time are gone — `/run` is emptied by every boot, so they covered the
// install's own boot and nothing after it. Unit directives and one removed block
// of `install -d`, in all five renderings; the thirteen `echo` lines were
// compared before and after and not one changed.
//
// Moved 2026-10-02, all five: the vault gate also orders and gates containerd,
// whose /var/lib/containerd holds Docker 29's image store and container layers,
// and the Homepage unit re-renders its root page after every start. A drop-in
// and two unit lines; no `echo` line was added or changed.
//
// Moved 2026-10-03, all five, for trusted HTTPS on the Easy Door (roadmap H8):
// the Caddy build gained the acme-dns module and the installer refuses a binary
// without it, one more check beside the Cloudflare one, whose `echo` writes to
// stderr only when the build is wrong; and the HTTPS agent unit gained three
// `Environment=` lines. No existing `echo` line changed.
//
// Moved 2026-10-04, all five: once the Caddy binary is copied out, the installer
// removes the two build images it came from, about 480 MB left on every machine.
// One `docker image rm` line with its output sent to /dev/null; no `echo` line
// was added or changed.
//
// Moved 2026-10-06, all five: the installer fetches Node unless /usr/bin/node, the
// path every MOS unit runs, is 22 or newer, not unless any Node on the PATH is. A
// fresh machine has neither, so it installs exactly as before; no `echo` line changed.
//
// Moved 2026-10-09, all four: the digitalocean-smoke front door is gone with its harness,
// and with it the droplet-metadata lookup only it ran. No `echo` line changed.
//
// Moved again 2026-10-09, all four: the caddy package comes from Ubuntu, held, after
// Caddy's own apt repository went down for everyone. No `echo` line changed.
//
// Moved 2026-10-15, all four: Dependabot repinned the caddy:2.11.6-builder image
// digest, which the installer's `docker image rm` line names. That one line; no
// `echo` line changed.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

const { renderBootstrapPlan } = require('../../scripts/installers/bootstrap-contract.cjs');

// Moved 2026-10-17, all five, for app folders on a storage drive (roadmap S2):
// the installer writes the storage attach unit and its udev rule. No `echo` line
// changed, so the walkthrough recording still shows what an install prints.
//
// Moved 2026-10-18, all four: the installer's apt line gained ntfs-3g, for Check
// drive's ntfsfix (roadmap S8), and the storage attach unit a SyslogIdentifier so the
// diagnostics file can read every drive's runs. No `echo` line changed.
//
// Moved 2026-10-19, all four: the storage udev rule also names ext4, because a Linux
// drive kept for backups is opened by the storage module when it is plugged back in.
// One word in one rule; no `echo` line changed.
//
// Moved again the same day, all four: every site's error handler first serves the
// page the app agent writes for an app it paused, so an app whose drive was ejected
// says so at its own address. Caddyfile only; no `echo` line changed.
//
// Moved 2026-10-23, the default SSH bootstrap only: the Easy Door matcher names the
// label with its install id. One Caddyfile line; the fifteen `echo` lines are unchanged.
//
// Moved 2026-10-25, all four: the Caddy module check reads list-modules into a file
// once, because `grep -q` under pipefail failed it at random. No `echo` line changed.
//
// Moved 2026-10-27, all four: Suite Manager's unit swaps in the new pages as it starts
// (ExecStartPre), so pages never run ahead of the server during an update. No `echo` line changed.
//
// Moved 2026-11-16, all four: Caddy 2.11.9, so the `docker image rm` line names the
// caddy:2.11.9-builder image and digest. That one line; no `echo` line changed.
//
// Moved 2026-11-19, all four: the installer writes the ChatGPT tunnel's unit, left
// disabled until the owner connects ChatGPT. No `echo` line changed.
//
// Moved 2026-11-30, all four: the apt line gained cifs-utils and exfatprogs, which the
// reconciler already installed, and two units LimitCORE=0. No `echo` line changed.
//
// Moved again the same day, all four: Dependabot repinned the caddy:2.11.9-builder image
// digest, which the installer's `docker image rm` line names. That one line; no
// `echo` line changed.
//
// Moved 2026-12-21, all four: Dependabot repinned the caddy:2.11.9-builder image
// digest again (cda07fe to 409a9e5). Only the `docker image rm` line differs; no
// `echo` line changed.
//
// Moved 2026-12-23, all four: the installer writes the terminal access agent's unit,
// never enabled. No `echo` line changed.

function digest(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

const lockedRenderings = [
  {
    digest: '3a8f95f453f2aeac588b11bc9da5c86daa763039c0c6bbb8513925809339c96e',
    input: { frontDoor: 'public-vps', publicIpv4: '203.0.113.10' },
    name: 'the public VPS one-line installer',
    output: 'sshBootstrap',
  },
  {
    digest: '3c07a8d296554c6f0104183c5f4347480c461970144162bc22c8180881ab81c6',
    input: { frontDoor: 'public-vps', publicIpv4: '203.0.113.10' },
    name: 'the public VPS cloud-init payload',
    output: 'cloudInit',
  },
  {
    digest: '8929f06060f2f02b028d20456ffb5c9fa70c55d3a678f3699d4f2f8ed89f9d0b',
    input: { frontDoor: 'cloud-init', publicIpv4: '203.0.113.10' },
    name: 'the cloud-init front door',
    output: 'cloudInit',
  },
  {
    // The only locked rendering that writes `renderCaddyfile()` rather than
    // `renderPublicCloudCaddyfile()`, so a change to the local Caddyfile lands
    // here and nowhere else in this list. Moved for the Easy Door site block
    // and for its install id; nothing the installer prints changed either time.
    // All four moved for the drive coldplug at the end of the bootstrap, and for the
    // unavailable page's light theme; neither prints anything.
    digest: 'aedf7583e4cfb62aea0d00c21c830965714cbba9365a9310a1c380c5daaf1b9f',
    input: {},
    name: 'the default SSH bootstrap',
    output: 'sshBootstrap',
  },
];

for (const locked of lockedRenderings) {
  test(`${locked.name} renders byte-identically`, () => {
    const rendered = renderBootstrapPlan(locked.input)[locked.output];
    assert.equal(
      digest(rendered),
      locked.digest,
      `${locked.name} (${locked.output}) changed. The recorded cloud walkthrough documents this exact ` +
      'output, so re-record it or revert the change before updating this digest.',
    );
  });
}

test('the USB front door still shares one definition with the cloud paths', () => {
  const usb = renderBootstrapPlan({ domain: 'mos.home', frontDoor: 'usb-autoinstall' });
  const cloud = renderBootstrapPlan({ frontDoor: 'public-vps', publicIpv4: '203.0.113.10' });

  // Same components, same install root, same owner-setup contract: the prebuilt
  // image must stay a second packaging of one machine, never a second machine.
  assert.deepEqual(usb.config.components, cloud.config.components);
  assert.equal(usb.config.installRoot, cloud.config.installRoot);
  assert.equal(usb.config.stateRoot, cloud.config.stateRoot);
  assert.equal(usb.config.noPreconfig, cloud.config.noPreconfig);
  assert.match(usb.env, /MOS_OWNER_SETUP='suite-manager-browser'/);
  assert.match(usb.env, /MOS_DISPOSABLE_LAB='0'/);
});
