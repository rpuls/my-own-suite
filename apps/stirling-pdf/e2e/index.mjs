// Stirling PDF's own end-to-end journey for the MOS E2E suite (test/e2e). Not
// package content: a package's e2e/ folder never ships and never changes its digest.
import fs from 'node:fs';

import { expect } from '@playwright/test';

const adminPassword = (env) => env.read('MOS_E2E_STIRLING_PASSWORD', 'stirling-test-password');

async function submitLogin(page, username, password) {
  await page.getByRole('textbox', { name: 'Username' }).fill(username);
  await page.getByRole('textbox', { name: 'Password' }).fill(password);
  await page.getByRole('button', { exact: true, name: 'Login' }).click();
}

// MOS replaced the published default with the owner's login before the address opened.
async function signIn(page, env, setup) {
  await expect(page.locator('body')).toContainText(/Stirling|Login|Tools/iu, { timeout: 90000 });
  if (!/\/login/iu.test(page.url())) {
    await page.keyboard.press('Escape');
    return;
  }
  if (await page.getByText('Default Login Credentials').waitFor({ timeout: 5000 }).then(() => true, () => false)) {
    throw new Error('Stirling PDF still offers its published default login, so MOS did not replace it.');
  }
  await submitLogin(page, setup.adminUsername, adminPassword(env));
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

  secrets({ env }) {
    return [{ label: 'admin password', value: adminPassword(env) }];
  },

  async landed({ page }) {
    await expect(page.locator('body')).toContainText(/Stirling|PDF|Login/iu, { timeout: 90000 });
  },

  account({ env }) {
    return { password: adminPassword(env) };
  },

  async journey({ env, make, page, setup, shot, step }) {
    await step('sign in as the owner MOS set up', () => signIn(page, env, setup));
    await shot('tools');
    await step('merge two PDFs and download the result', () => mergeTwo(page, make, Date.now().toString(36)));
    await shot('merge-review');
  },

  async verify({ env, page, setup, shot, step }) {
    await step('sign in with the owner\'s login', () => signIn(page, env, setup));
    await shot('tools');
  },
};
