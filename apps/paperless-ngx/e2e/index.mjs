// Paperless-ngx's own end-to-end journey for the MOS E2E suite (test/e2e). Not
// package content: a package's e2e/ folder never ships and never changes its digest.
import { expect } from '@playwright/test';

const adminUsername = (env) => env.read('MOS_E2E_PAPERLESS_USERNAME', 'admin');
// The password is the random one the install typed, kept in run state.
const adminPassword = (state) => state.accountPassword;

async function signIn(page, env, state) {
  if (/\/accounts\/login/iu.test(page.url())) {
    await page.getByRole('textbox', { name: 'Username' }).fill(adminUsername(env));
    await page.getByRole('textbox', { name: 'Password' }).fill(adminPassword(state));
    await page.getByRole('button', { exact: true, name: 'Sign in' }).click();
  }
  await expect(page.getByRole('link', { exact: true, name: 'Documents' }), 'Paperless should open its dashboard once signed in').toBeVisible({ timeout: 60000 });
}

// Read with the browser's own session: the same API the Paperless UI calls.
async function apiCount(page, query) {
  return page.evaluate(async (search) => {
    const response = await fetch(`/api/documents/?${search}`, { headers: { Accept: 'application/json' } });
    return response.ok ? (await response.json()).count : -1;
  }, query);
}

async function documentId(page, title) {
  return page.evaluate(async (search) => {
    const response = await fetch(`/api/documents/?title__iexact=${encodeURIComponent(search)}`, { headers: { Accept: 'application/json' } });
    return response.ok ? (await response.json()).results?.[0]?.id ?? null : null;
  }, title);
}

// The stored original and the thumbnail Paperless generated from it, as files.
async function expectFiles(page, url, id) {
  const original = await page.request.get(new URL(`/api/documents/${id}/download/?original=true`, url).toString());
  expect(original.status(), 'the original document downloads').toBe(200);
  expect((await original.body()).subarray(0, 5).toString('latin1'), 'the original is still the uploaded PDF').toBe('%PDF-');
  const thumbnail = await page.request.get(new URL(`/api/documents/${id}/thumb/`, url).toString());
  expect(thumbnail.status(), 'the generated thumbnail is served').toBe(200);
}

// Since 3.4.0 the upload notification naming the file stays in the DOM, hidden.
async function expectListed(page, title) {
  await page.getByRole('link', { exact: true, name: 'Documents' }).click();
  await expect(page.getByText(title).filter({ visible: true }).first(), 'the document is listed').toBeVisible({ timeout: 30000 });
}

async function waitForDocument(page, query, minutes = 4) {
  await expect.poll(() => apiCount(page, query), { intervals: [3000], message: `Paperless should consume the upload (${query})`, timeout: minutes * 60 * 1000 }).toBe(1);
}

export default {
  setupValue({ env, field }) {
    if (field.id === 'adminUsername') return adminUsername(env);
    return undefined;
  },

  // Whether the app accepts this password, asked the way its own clients sign in.
  async signsIn({ env, password, request, url }) {
    return (await request.post(new URL('/api/token/', url).toString(), { data: { password, username: adminUsername(env) } })).ok();
  },

  secrets({ state }) {
    return [{ label: 'admin password', value: adminPassword(state) }];
  },

  async landed({ page }) {
    await expect(page.locator('body')).toContainText(/Paperless|Username|Sign in|Dashboard/iu, { timeout: 90000 });
  },

  // A generated invoice goes in through the dashboard upload, is consumed, and
  // comes back out of the full-text index by a word only its contents carry.
  async journey({ env, make, page, shot, state, step, url }) {
    await step('sign in', () => signIn(page, env, state));
    await shot('dashboard');
    const reference = `MOSE2E${Date.now().toString(36).toUpperCase()}`;
    const title = `invoice-${reference.toLowerCase()}`;
    const file = await make.pdf(title, `<h1>Invoice ${reference}</h1><p>Amount due: 42 EUR. Payment reference ${reference}.</p>`);
    await step('upload a document', async () => {
      await page.locator('input[type=file]').first().setInputFiles(file);
      await waitForDocument(page, `title__iexact=${encodeURIComponent(title)}`);
    });
    await step('find it by its contents', async () => {
      await waitForDocument(page, `query=${encodeURIComponent(reference)}`, 2);
    });
    await step('its original and thumbnail are stored', async () => expectFiles(page, url, await documentId(page, title)));
    Object.assign(state, { reference, title });
    await expectListed(page, title);
    await shot('documents');
  },

  // The document the journey uploaded, found, read, noted and filed by a scripted assistant.
  async ai({ call, expect, state, step }) {
    if (!state.reference) throw new Error('Paperless ai needs the document its journey uploaded (run app:paperless-ngx first, or carry it in with --continue).');
    const tag = `mos-e2e-ai-${state.reference.toLowerCase()}`;
    let documentId;
    await step('find the document by a word on its page', async () => {
      const found = await call('search_documents', { query: state.reference });
      expect(found.text).toContain(state.title);
      documentId = Number(/#(\d+) "/u.exec(found.text)?.[1]);
      expect(documentId, 'the search names the document number').toBeGreaterThan(0);
    });
    await step('read its text and see the labels', async () => {
      expect((await call('get_document', { document_id: documentId })).text).toContain(state.reference);
      expect((await call('list_labels')).text).toContain('Tags:');
    });
    await step('add a note and file it under a new tag', async () => {
      expect((await call('add_note', { document_id: documentId, note: `Checked by the MOS E2E assistant ${state.reference}` })).isError).toBe(false);
      expect((await call('update_document', { add_tags: [tag], document_id: documentId })).text).toContain(tag);
      expect((await call('search_documents', { tag })).text).toContain(state.title);
      expect((await call('get_document', { document_id: documentId })).text).toContain('Checked by the MOS E2E assistant');
      expect((await call('update_document', { document_id: documentId, remove_tags: [tag] })).text).not.toContain(tag);
    });
  },

  // The filing suggestions the document page's AI button asks for, on the document the journey
  // uploaded: Paperless sends its text to the AI service and offers the model's answer as its title.
  async aiService({ ai, env, page, state, step }) {
    if (!state.reference) throw new Error('Paperless aiService needs the document its journey uploaded (run app:paperless-ngx first, or carry it in with --continue).');
    await step('sign in', () => signIn(page, env, state));
    const id = await documentId(page, state.title);
    await step('ask the AI service for filing suggestions', async () => {
      const answer = await page.evaluate(async (document) => {
        const response = await fetch(`/api/documents/${document}/ai_suggestions/`, { headers: { Accept: 'application/json' } });
        return { status: response.status, text: await response.text() };
      }, id);
      expect(answer.status, `Paperless answered: ${answer.text.slice(0, 300)}`).toBe(200);
      expect(JSON.parse(answer.text).title, "the suggested title is the model's answer").toBe(ai.reply);
    });
    const sentText = ai.received().some((request) => request.kind === 'chat' && JSON.stringify(request.body).includes(state.reference));
    expect(sentText, "the document's text reached the AI service").toBe(true);
  },

  async suiteSignIn({ env, freshPage, signInToSuite, step, url }) {
    const page = await freshPage();
    await page.goto(new URL('/accounts/login/', url).toString());
    await step('sign in with My Own Suite', async () => {
      await page.locator('a, button').filter({ hasText: 'My Own Suite' }).first().click();
      // allauth may ask once more on its own page before it leaves for the provider.
      await page.waitForURL((address) => address.host !== new URL(url).host || address.pathname.startsWith('/accounts/oidc/'));
      if (new URL(page.url()).host === new URL(url).host) await page.getByRole('button', { name: /continue/iu }).click();
      await signInToSuite(page);
    });
    await expect(page.getByRole('link', { exact: true, name: 'Documents' }), 'Paperless should open its dashboard').toBeVisible({ timeout: 60000 });
    const user = await page.evaluate(async () => (await (await fetch('/api/ui_settings/', { headers: { Accept: 'application/json' } })).json()).user);
    expect(user?.username, 'signed in as the administrator MOS created').toBe(adminUsername(env));
  },

  async verify({ env, page, shot, state, step, url }) {
    if (!state.title) throw new Error('Paperless verify needs the document its journey uploaded (run app:paperless-ngx first, or carry it in with --continue).');
    await step('sign in', () => signIn(page, env, state));
    await shot('dashboard');
    await step('the document and its search index are still there', async () => {
      expect(await apiCount(page, `title__iexact=${encodeURIComponent(state.title)}`), 'the uploaded document').toBe(1);
      expect(await apiCount(page, `query=${encodeURIComponent(state.reference)}`), 'a full-text match on its contents').toBe(1);
      await expectFiles(page, url, await documentId(page, state.title));
    });
    await expectListed(page, state.title);
    await shot('documents');
  },
};
