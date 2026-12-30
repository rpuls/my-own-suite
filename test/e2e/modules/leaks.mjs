import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import { apiJson } from '../support/api.mjs';
import { e2eRoot } from '../support/env.mjs';
import { runOnLab } from '../support/lab-shell.mjs';
import { installedPackages } from '../support/packages.mjs';
import { exportDiagnosticsBundle } from './diagnostics.mjs';

const { BACKUPS_DIR, STORAGE_MOUNT_ROOT } = createRequire(import.meta.url)('../../../shared/storage-contract.cjs');

const quoted = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

// Every place a password could be left on the lab, searched for the passwords on stdin, one
// per line, so none of them is ever a command line. It prints each surface and its hits as
// "surface<TAB>hits<TAB>where", never what matched.
// The file search splits on NUL (-z): a large binary read as one -a line held 2 GB on a full lab.
// Drives under the storage root are the owner's and are never read, except the one this run made.
// A search cut short (a signal, exit 128 and up) is a finding of its own, never a pass.
function searchScript({ labDrive = null, skipDirNames = [], skipPaths = [] } = {}) {
  const excludeDirs = ['proc', 'sys', 'dev', path.posix.basename(STORAGE_MOUNT_ROOT), ...skipDirNames].map((name) => `--exclude-dir=${quoted(name)}`).join(' ');
  const roots = ['/', ...(labDrive ? [`${STORAGE_MOUNT_ROOT}/${labDrive}`] : [])].map(quoted).join(' ');
  const dropPaths = skipPaths.length ? ` | grep -vF ${skipPaths.map((prefix) => `-e ${quoted(`${prefix}/`)}`).join(' ')}` : '';
  return [
    'set -u',
    'mapfile -t canaries',
    "patterns() { printf '%s\\n' \"${canaries[@]}\"; }",
    'hits() { grep -caF -f <(patterns) || true; }',
    'found=$(mktemp)',
    `grep -rlazF -f <(patterns) ${excludeDirs} ${roots} > "$found" 2>/dev/null; searched=$?`,
    "if [ \"$searched\" -ge 128 ]; then printf 'file search\\t1\\tcut short (exit %s)\\n' \"$searched\"; fi",
    `files=$(cat "$found"${dropPaths} | head -n 20 | paste -sd ','); rm -f "$found"`,
    "printf 'files\\t%s\\t%s\\n' \"$(printf '%s' \"$files\" | tr ',' '\\n' | grep -c . || true)\" \"$files\"",
    "printf 'docker inspect\\t%s\\t\\n' \"$(docker inspect $(docker ps -aq) 2>/dev/null | hits)\"",
    "printf 'process environments\\t%s\\t\\n' \"$(for f in /proc/[0-9]*/environ; do cat \"$f\" 2>/dev/null; echo; done | tr '\\0' '\\n' | hits)\"",
    "printf 'process command lines\\t%s\\t\\n' \"$(for f in /proc/[0-9]*/cmdline; do cat \"$f\" 2>/dev/null; echo; done | tr '\\0' '\\n' | hits)\"",
    "printf 'journal\\t%s\\t\\n' \"$(journalctl -o cat --no-pager 2>/dev/null | hits)\"",
  ].join('\n');
}

// A run on the lab itself writes what it typed into its own results (state, traces); MOS never does.
const runOutput = (shell) => (shell?.target === 'local' ? [path.join(e2eRoot, 'results')] : []);

// Searches the server and the diagnostics export for `passwords` ({ app, value } each); any hit fails.
async function expectNowhere(ctx, passwords, { skipDirNames = [] } = {}) {
  const script = searchScript({ labDrive: ctx.labDrive, skipDirNames, skipPaths: runOutput(ctx.env.labShell) });
  const report = await test.step('search the server for the passwords', () => runOnLab(ctx.env.labShell, script, { input: `${passwords.map((item) => item.value).join('\n')}\n` }));
  const found = report.trim().split('\n').map((line) => line.split('\t')).filter(([, count]) => Number(count) > 0);
  const bundle = await test.step('export the diagnostics file', () => exportDiagnosticsBundle(ctx.page, ctx.url('/')));
  const inBundle = passwords.filter((item) => bundle.includes(item.value)).map((item) => item.app.id);
  expect(found.map(([surface, count, where]) => `${surface}: ${count}${where ? ` (${where})` : ''}`), 'an app password was found on the server').toEqual([]);
  expect(inBundle, 'an app password is in the diagnostics export').toEqual([]);
}

const canary = (id) => `${id}-canary-${crypto.randomBytes(9).toString('base64url')}`;

async function setPassword(ctx, id, password) {
  await apiJson(ctx.page, `/suite-manager/api/apps/packages/${encodeURIComponent(id)}/account/reset`, {
    body: JSON.stringify({ ownerPassword: ctx.env.owner.password, password }),
    method: 'POST',
  });
}

// The install password every app with an account was given in this run, as the run typed it.
function installPasswords(ctx, apps) {
  return apps.map((app) => ({ app, value: ctx.state(app.id).accountPassword })).filter((item) => item.value);
}

// The sign-in passwords this run put into apps whose account MOS created: a fresh random
// canary for each app that can take a new one, and the install password for every app.
async function plantCanaries(ctx, apps) {
  const planted = [];
  for (const item of installPasswords(ctx, apps)) {
    if (item.app.account.reset) {
      const fresh = canary(item.app.id);
      await test.step(`give ${item.app.name} a canary password`, () => setPassword(ctx, item.app.id, fresh));
      planted.push({ app: item.app, restore: item.value, value: fresh });
    }
    planted.push({ ...item, restore: null });
  }
  return planted;
}

async function accountApps(ctx) {
  await ctx.page.goto(ctx.url('/suite-manager/'), { waitUntil: 'domcontentloaded' });
  return (await installedPackages(ctx.page)).filter((app) => app.account && !app.instance?.awaitingAccount);
}

// No app password MOS handled may be found anywhere on the server: not in a file, a
// container's config, a process, the journal, or the diagnostics export.
export async function accountLeaks(ctx) {
  const apps = await accountApps(ctx);
  if (!apps.length) throw new Error('No installed app has an account MOS created, so there is no password to look for.');
  const planted = await plantCanaries(ctx, apps);
  try {
    await expectNowhere(ctx, planted);
  } finally {
    for (const item of planted.filter((entry) => entry.restore)) await setPassword(ctx, item.app.id, item.restore);
  }
}

// After an upgrade: the passwords typed at install, which the release before kept as setup
// values, must be gone from the server once each app has updated. Backup folders are left out,
// since a backup made before the update rightly still holds what the server held then.
export async function installLeaks(ctx) {
  const passwords = installPasswords(ctx, await accountApps(ctx));
  if (!passwords.length) throw new Error('No installed app with an account has an install password from this run, so there is nothing to look for.');
  await expectNowhere(ctx, passwords, { skipDirNames: [BACKUPS_DIR] });
}
