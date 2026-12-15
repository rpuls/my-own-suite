// Stirling PDF's own end-to-end journey for the MOS E2E suite (test/e2e). Not
// package content: a package's e2e/ folder never ships and never changes its digest.
import crypto from 'node:crypto';
import fs from 'node:fs';

import { expect } from '@playwright/test';

async function submitLogin(page, username, password) {
  await page.getByRole('textbox', { name: 'Username' }).fill(username);
  await page.getByRole('textbox', { name: 'Password' }).fill(password);
  await page.getByRole('button', { exact: true, name: 'Login' }).click();
}

// A release from before accounts left Stirling PDF on its published default, and the update keeps
// whatever login an install has, so on such a lab the journey sets a random password itself.
const PUBLISHED_DEFAULT = { password: 'stirling', username: 'admin' };

async function replaceDefault(page, state) {
  await submitLogin(page, PUBLISHED_DEFAULT.username, PUBLISHED_DEFAULT.password);
  const dialog = page.getByRole('dialog').filter({ hasText: 'Set Your Password' });
  await expect(dialog).toBeVisible({ timeout: 30000 });
  state.accountPassword = `stirling-pdf-${crypto.randomBytes(12).toString('base64url')}`;
  await dialog.getByRole('textbox', { exact: true, name: 'New Password' }).fill(state.accountPassword);
  await dialog.getByRole('textbox', { exact: true, name: 'Confirm New Password' }).fill(state.accountPassword);
  await dialog.getByRole('button', { name: 'Change Password' }).click();
  await expect(page).toHaveURL(/\/login/iu, { timeout: 30000 });
}

// MOS replaced the published default with the owner's login before the address opened.
// The password is the random one the install typed: Stirling PDF cannot take a canary later.
async function signIn(page, state, setup) {
  await expect(page.locator('body')).toContainText(/Stirling|Login|Tools/iu, { timeout: 90000 });
  // A kept session shows /login for an instant on its way to the tools, so the form counts only once the tools stay away.
  const tools = page.getByRole('textbox', { name: 'Search tools...' });
  await expect(tools.or(page.getByRole('textbox', { name: 'Username' }))).toBeVisible({ timeout: 60000 });
  if (await tools.waitFor({ timeout: 10000 }).then(() => true, () => false)) {
    await page.keyboard.press('Escape');
    return;
  }
  if (await page.getByText('Default Login Credentials').waitFor({ timeout: 5000 }).then(() => true, () => false)) {
    if (state.accountPassword) throw new Error('Stirling PDF still offers its published default login, so MOS did not replace it.');
    await replaceDefault(page, state);
  }
  await submitLogin(page, setup.adminUsername || PUBLISHED_DEFAULT.username, state.accountPassword);
  await expect(page.getByRole('textbox', { name: 'Search tools...' }), 'Stirling PDF should open its tools once signed in').toBeVisible({ timeout: 60000 });
  // The "Welcome to Stirling V2" tour opens over the tools on first sign-in.
  await page.keyboard.press('Escape');
}

async function mergeTwo(page, make, stamp) {
  const files = [];
  for (const part of [1, 2]) {
    files.push(await make.pdf(`part-${part}`, `<h1>MOS E2E part ${part}</h1><p>Run ${stamp}</p>`));
  }
  await page.getByRole('link', { exact: true, name: 'Merge' }).click();
  await page.locator('input[type=file]').first().setInputFiles(files);
  await expect(page.getByText(/2 files selected/iu)).toBeVisible({ timeout: 30000 });
  await page.getByRole('button', { name: 'Go to file editor' }).click();
  const [merged] = await Promise.all([
    page.waitForResponse((response) => response.url().includes('/api/v1/general/merge-pdfs'), { timeout: 60000 }),
    page.getByRole('button', { name: /^Merge \(2 files\)$/u }).click(),
  ]);
  expect(merged.status(), 'the Stirling server should merge the files').toBe(200);
  await expect(page.getByText(/^merged_.*\.pdf$/u).first(), 'the merged file should be offered for review').toBeVisible({ timeout: 60000 });
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.getByRole('button', { exact: true, name: 'Download' }).click()]);
  const bytes = fs.readFileSync(await download.path());
  expect(bytes.subarray(0, 5).toString('latin1'), 'the download should be a PDF').toBe('%PDF-');
  // Page objects sit in compressed object streams, so the count is read from Stirling's own viewer.
  await expect(page.getByText('/ 2', { exact: true }).first(), 'the merged PDF should hold both pages').toBeVisible({ timeout: 30000 });
}

export default {
  showcase: { 'app-update-review': 4 },

  async landed({ page }) {
    await expect(page.locator('body')).toContainText(/Stirling|PDF|Login/iu, { timeout: 90000 });
  },

  async journey({ make, page, setup, shot, state, step }) {
    await step('sign in as the owner MOS set up', () => signIn(page, state, setup));
    await shot('tools');
    await step('merge two PDFs and download the result', () => mergeTwo(page, make, Date.now().toString(36)));
    await shot('merge-review');
  },

  async verify({ page, setup, shot, state, step }) {
    await step('sign in with the owner\'s login', () => signIn(page, state, setup));
    await shot('tools');
  },
};
