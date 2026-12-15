import { expect } from '@playwright/test';

import { apiJson, apiPathFor } from '../support/api.mjs';
import { ensureOwnerSession } from '../support/auth.mjs';
import { redact } from '../support/env.mjs';
import { openSuiteManager } from '../support/navigation.mjs';

const STALL_LIMIT_MS = 10 * 60 * 1000;

// Changes whenever the move gets further, so a full suite rebuilding app after app is never cut off.
function progressMark(change) {
  return JSON.stringify([change?.status, change?.stage, change?.live?.apps?.queue?.map((entry) => entry.state)]);
}

const ADDRESS_STATUS_PATH = '/suite-manager/api/settings/address';

// A change of address answers 202 and runs on while the web server restarts
// under the browser's connection, so the outcome is read from the status where
// the page is. A move that closes the page's own name makes the page hand over
// to the new one, and the test follows that link and signs in there, as an owner would.
async function waitForAddressChange(page, env) {
  let deadline = Date.now() + STALL_LIMIT_MS;
  let mark = '';
  let lastStatus = null;
  let handedOverTo = null;
  while (Date.now() < deadline) {
    const status = await apiJson(page, ADDRESS_STATUS_PATH).catch(() => null);
    if (status) lastStatus = status;
    else handedOverTo = await followHandover(page, env, handedOverTo);
    const change = lastStatus?.lastChange;
    if (progressMark(change) !== mark) {
      mark = progressMark(change);
      deadline = Date.now() + STALL_LIMIT_MS;
    }
    if (change?.status === 'failed') {
      throw new Error(`The address change failed with token ${redact(env.cloudflareApiToken)}: ${change.errorCode || 'unknown'}${change.diagnostics ? `\n${change.diagnostics}` : ''}`);
    }
    if (change?.status === 'applied' && lastStatus.address?.baseDomain === env.dns01BaseDomain) {
      return lastStatus.address.url;
    }
    await page.waitForTimeout(3000);
  }
  const change = lastStatus?.lastChange;
  const lastState = change ? `${change.status}${change.stage ? ` (${change.stage})` : ''}${change.errorCode ? ` (${change.errorCode})` : ''}` : 'unavailable';
  throw new Error(`The address change made no progress for ${STALL_LIMIT_MS / 60000} minutes with token ${redact(env.cloudflareApiToken)}. Last status: ${lastState}`);
}

async function followHandover(page, env, handedOverTo) {
  const link = page.locator('#set-address').getByRole('link', { name: /^Open Settings at / });
  const target = handedOverTo || (await link.isVisible().catch(() => false) ? await link.getAttribute('href') : null);
  if (target) await ensureOwnerSession(page, env, apiPathFor(target, '/suite-manager/')).catch(() => undefined);
  return target;
}

async function gotoAppliedHome(page, homeUrl) {
  const deadline = Date.now() + 2 * 60 * 1000;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      await page.goto(homeUrl, { timeout: 30000, waitUntil: 'domcontentloaded' });
      await expect(page.locator('body')).toContainText('My Own Suite', { timeout: 30000 });
      return;
    } catch (error) {
      lastError = error;
      await page.waitForTimeout(5000);
    }
  }
  const address = await apiJson(page, apiPathFor(homeUrl, '/suite-manager/api/settings/address')).catch((error) => ({ error: error.message }));
  throw new Error(`The DNS-01 home address did not become reachable. Last error: ${lastError?.message || 'unknown'}. url=${page.url()} address=${JSON.stringify(address)}`);
}

export async function dns01(ctx) {
  const { env, page } = ctx;
  if (!env.dns01Configured) {
    throw new Error('dns01 needs MOS_E2E_DNS01_BASE_DOMAIN and CLOUDFLARE_API_TOKEN in test/e2e/.env.');
  }
  await openSuiteManager(page, 'Settings', ctx.url('/'));
  const status = await apiJson(page, '/suite-manager/api/settings/address');
  expect(status.agentAvailable, 'The HTTPS agent should be available before DNS-01').toBe(true);
  if (status.lastChange?.status === 'applied' && status.address?.baseDomain === env.dns01BaseDomain) {
    ctx.homeUrl = status.address.url.replace(/\/$/u, '');
    await ensureOwnerSession(page, env, ctx.url('/suite-manager/'));
    return;
  }

  // A move already running, such as one a cut-off run started, is waited for rather than started again.
  if (status.lastChange?.status !== 'applying') {
    await page.locator('#set-address').getByRole('button', { name: /^(Edit|Use your own domain)$/u }).click();
    await page.getByLabel('Base domain').fill(env.dns01BaseDomain);
    await page.getByLabel('Certificate contact email').fill(env.dns01AcmeEmail);
    await page.getByLabel('Cloudflare API token').fill(env.cloudflareApiToken);
    await page.getByRole('button', { name: 'Move my suite to this domain' }).click();
    await expect(page.locator('#set-address').getByText(/^Moving your suite to |^Waiting for /u), 'the move should show its progress in the address panel').toBeVisible({ timeout: 60000 });
  }
  const homeUrl = await waitForAddressChange(page, env);
  expect(homeUrl).toContain(`home.${env.dns01BaseDomain}`);

  await gotoAppliedHome(page, homeUrl);
  ctx.homeUrl = homeUrl.replace(/\/$/u, '');
  await ensureOwnerSession(page, env, ctx.url('/suite-manager/'));
}
