import crypto from 'node:crypto';

import { expect, test } from '@playwright/test';

import { apiJson } from '../support/api.mjs';
import { loadAppModule } from '../support/catalog.mjs';
import { runOnLab } from '../support/lab-shell.mjs';
import { installedPackages } from '../support/packages.mjs';
import { exportDiagnosticsBundle } from './diagnostics.mjs';

// Every place a password could be left on the lab, searched for the canaries on stdin, one
// per line, so none of them is ever a command line. It prints each surface and its hits as
// "surface<TAB>hits<TAB>where", never what matched.
const SEARCH = [
  'set -u',
  'mapfile -t canaries',
  "patterns() { printf '%s\\n' \"${canaries[@]}\"; }",
  'hits() { grep -caF -f <(patterns) || true; }',
  "files=$(grep -rlaF -f <(patterns) --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev / 2>/dev/null | head -n 20 | paste -sd ',')",
  "printf 'files\\t%s\\t%s\\n' \"$(printf '%s' \"$files\" | tr ',' '\\n' | grep -c . || true)\" \"$files\"",
  "printf 'docker inspect\\t%s\\t\\n' \"$(docker inspect $(docker ps -aq) 2>/dev/null | hits)\"",
  "printf 'process environments\\t%s\\t\\n' \"$(for f in /proc/[0-9]*/environ; do cat \"$f\" 2>/dev/null; echo; done | tr '\\0' '\\n' | hits)\"",
  "printf 'process command lines\\t%s\\t\\n' \"$(for f in /proc/[0-9]*/cmdline; do cat \"$f\" 2>/dev/null; echo; done | tr '\\0' '\\n' | hits)\"",
  "printf 'journal\\t%s\\t\\n' \"$(journalctl -o cat --no-pager 2>/dev/null | hits)\"",
].join('\n');

const canary = (id) => `${id}-canary-${crypto.randomBytes(9).toString('base64url')}`;

async function setPassword(ctx, id, password) {
  await apiJson(ctx.page, `/suite-manager/api/apps/packages/${encodeURIComponent(id)}/account/reset`, {
    body: JSON.stringify({ ownerPassword: ctx.env.owner.password, password }),
    method: 'POST',
  });
}

// The sign-in passwords this run put into apps whose account MOS created: a fresh random
// canary for each app that can take a new one, the password typed at install for the rest.
async function plantCanaries(ctx, apps) {
  const planted = [];
  for (const app of apps) {
    const module = await loadAppModule(app.id);
    const typed = ctx.state(app.id).accountPassword || module?.account?.({ env: ctx.env })?.password;
    if (app.account.reset && typed) {
      const fresh = canary(app.id);
      await test.step(`give ${app.name} a canary password`, () => setPassword(ctx, app.id, fresh));
      planted.push({ app, restore: typed, value: fresh });
    } else if (typed) {
      planted.push({ app, restore: null, value: typed });
    }
  }
  return planted;
}

// No app password MOS handled may be found anywhere on the server: not in a file, a
// container's config, a process, the journal, or the diagnostics export.
export async function accountLeaks(ctx) {
  const { page } = ctx;
  await page.goto(ctx.url('/suite-manager/'), { waitUntil: 'domcontentloaded' });
  const apps = (await installedPackages(page)).filter((app) => app.account && !app.instance?.awaitingAccount);
  if (!apps.length) throw new Error('No installed app has an account MOS created, so there is no password to look for.');
  const planted = await plantCanaries(ctx, apps);
  try {
    const report = await test.step('search the server for the passwords', () => runOnLab(ctx.env.labShell, SEARCH, { input: `${planted.map((item) => item.value).join('\n')}\n` }));
    const found = report.trim().split('\n').map((line) => line.split('\t')).filter(([, count]) => Number(count) > 0);
    const bundle = await test.step('export the diagnostics file', () => exportDiagnosticsBundle(page, ctx.url('/')));
    const inBundle = planted.filter((item) => bundle.includes(item.value)).map((item) => item.app.id);
    expect(found.map(([surface, count, where]) => `${surface}: ${count}${where ? ` (${where})` : ''}`), 'an app password was found on the server').toEqual([]);
    expect(inBundle, 'an app password is in the diagnostics export').toEqual([]);
  } finally {
    for (const item of planted.filter((entry) => entry.restore)) await setPassword(ctx, item.app.id, item.restore);
  }
}
