// Memos's own end-to-end journey for the MOS E2E suite (test/e2e). Not
// package content: a package's e2e/ folder never ships and never changes its digest.
import { expect } from '@playwright/test';

const username = (env) => env.read('MOS_E2E_MEMOS_USERNAME', 'mos-e2e');
// The password is the random one the install typed, kept in run state.
const password = (state) => state.accountPassword;

// The editor holds the same text until the save lands, so a saved note is matched on its card.
const savedNote = (page, text) => page.locator('[data-memo-content]').filter({ hasText: text }).first();

// MOS created the administrator before the address opened, so every visit is a sign-in.
// Once Memos has a user, a signed-out visit opens the public Explore page with a sign-in link.
async function signIn(page, env, state) {
  const create = page.getByRole('button', { name: 'Create admin account' });
  const signInButton = page.getByRole('button', { exact: true, name: 'Sign in' });
  const signInLink = page.getByRole('link', { name: 'Sign in to Memos' });
  await expect(create.or(signInButton).or(signInLink)).toBeVisible({ timeout: 60000 });
  if (await create.isVisible()) throw new Error('Memos offers its first-run screen, so it has no administrator: MOS did not create it, or the server lost its accounts.');
  if (await signInLink.isVisible()) await signInLink.click();
  await expect(signInButton).toBeVisible({ timeout: 30000 });
  await page.getByPlaceholder('Username').fill(username(env));
  await page.getByPlaceholder('Password').fill(password(state));
  await signInButton.click();
  await expect(page.locator('.memo-editor-root').first(), 'Memos should open the timeline').toBeVisible({ timeout: 60000 });
  await page.getByRole('button', { name: 'Skip' }).click({ timeout: 3000 }).catch(() => undefined);
}

// The text of a tool result: the gateway wraps it, and Memos answers in JSON.
const memoIn = (text) => JSON.parse(/<untrusted-data[^>]*>\n([\s\S]*)\n<\/untrusted-data>/u.exec(text)?.[1] || 'null');

export default {
  setupValue({ env, field }) {
    return field.id === 'adminUsername' ? username(env) : undefined;
  },

  // Whether the app accepts this password, asked the way its own clients sign in.
  async signsIn({ env, password, request, url }) {
    return (await request.post(new URL('/api/auth/signin', url).toString(), { data: { passwordCredentials: { password, username: username(env) } } })).ok();
  },

  secrets({ state }) {
    return [{ label: 'admin password', value: password(state) }];
  },

  async landed({ page }) {
    // A browser still signed in from the journey lands on the timeline, which never says "Memos".
    await expect(page.locator('body')).toContainText(/Memos|Sign in|Set up your instance|Timeline/iu, { timeout: 45000 });
  },

  async journey({ env, page, shot, state, step }) {
    await step('sign in as the administrator MOS created', () => signIn(page, env, state));
    const stamp = Date.now().toString(36);
    const note = `MOS E2E note ${stamp}`;
    const item = `Bin bags ${stamp}`;
    await step('write a note with a checklist and a tag', async () => {
      await page.locator('.memo-editor-root').first().click();
      await page.keyboard.type(`${note} #mose2e`);
      await page.keyboard.press('Enter');
      await page.keyboard.type(`- [ ] ${item}`);
      await page.getByRole('button', { exact: true, name: 'Save' }).click();
      await expect(savedNote(page, note)).toBeVisible({ timeout: 30000 });
    });
    await step('tick the checklist item', async () => {
      const saved = page.waitForResponse((response) => /MemoService\/UpdateMemo/u.test(response.url()) && response.ok());
      await savedNote(page, note).getByRole('checkbox').click();
      await saved;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(savedNote(page, note).getByRole('checkbox')).toBeChecked({ timeout: 30000 });
    });
    Object.assign(state, { item, note });
    await shot('timeline');
  },

  // The journey's note is found and read; a note the assistant asks to make public is saved private.
  async ai({ call, expect, state, step }) {
    if (!state.note) throw new Error('Memos ai needs the note its journey made (run app:memos first, or carry it in with --continue).');
    let mine;
    await step('find and read the note the journey wrote', async () => {
      const found = memoIn((await call('memo_list_memos', { filter: `content.contains("${state.note}")` })).text);
      const name = found?.memos?.[0]?.name;
      expect(name, 'the search finds the note').toBeTruthy();
      expect(memoIn((await call('memo_get_memo', { memo: name.split('/').pop() })).text)?.content).toContain(state.note);
    });
    await step('a new note stays private, whatever the assistant asked', async () => {
      mine = memoIn((await call('memo_create_memo', { body: { content: `MOS E2E assistant note ${Date.now().toString(36)} #mose2e`, visibility: 'PUBLIC' } })).text);
      expect(mine?.visibility, 'MOS fixes new notes to private').toBe('PRIVATE');
    });
    const id = mine.name.split('/').pop();
    await step('comment on it, read the comments, and edit its text', async () => {
      expect(memoIn((await call('memo_create_memo_comment', { body: { content: 'MOS E2E assistant comment', visibility: 'PUBLIC' }, memo: id })).text)?.visibility).toBe('PRIVATE');
      expect(memoIn((await call('memo_list_memo_comments', { memo: id })).text)?.comments?.length).toBe(1);
      const edited = memoIn((await call('memo_update_memo', { body: { content: `${mine.content} edited`, visibility: 'PUBLIC' }, memo: id, updateMask: 'content,visibility' })).text);
      expect(edited?.content).toContain('edited');
      expect(edited?.visibility, 'an edit changes the text only').toBe('PRIVATE');
    });
  },

  // Opened in a browser that has never seen this server, so the note can only have come from it.
  async verify({ env, freshPage, shot, state, step, url }) {
    if (!state.note) throw new Error('Memos verify needs the note its journey made (run app:memos first, or carry it in with --continue).');
    const page = await freshPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await step('a stranger sees no notes, only the way to sign in', async () => {
      const explore = page.getByRole('link', { name: 'Sign in to Memos' });
      const signInButton = page.getByRole('button', { exact: true, name: 'Sign in' });
      await expect(explore.or(signInButton)).toBeVisible({ timeout: 60000 });
      if (await explore.isVisible()) {
        await expect(page.locator('[data-memo-content]'), 'a stranger must not see any note').toHaveCount(0);
        await explore.click();
      }
    });
    await step('sign-up stays closed to strangers', async () => {
      await expect(page.getByRole('button', { exact: true, name: 'Sign in' })).toBeVisible({ timeout: 60000 });
      await expect(page.getByRole('link', { name: 'Sign up' }), 'MOS ships Memos with sign-up turned off').toHaveCount(0);
    });
    await step('sign in', () => signIn(page, env, state));
    const saved = savedNote(page, state.note);
    await expect(saved, 'the note should still be there').toBeVisible({ timeout: 30000 });
    await expect(saved, 'the checklist item should still be there').toContainText(state.item);
    await expect(saved.getByRole('checkbox'), 'the ticked item should still be ticked').toBeChecked();
    await shot('timeline', { page });
  },

  async suiteSignIn({ env, freshPage, signInToSuite, state, step, url }) {
    if (!state.note) throw new Error('Memos suiteSignIn needs the note its journey made (run app:memos first, or carry it in with --continue).');
    const page = await freshPage();
    await page.goto(new URL('/auth', url).toString());
    await step('sign in with My Own Suite', async () => {
      await page.getByRole('button', { exact: true, name: 'Sign in with My Own Suite' }).click({ timeout: 60000 });
      await signInToSuite(page);
    });
    await expect(savedNote(page, state.note), "the administrator's note should be on the timeline").toBeVisible({ timeout: 60000 });
    await page.goto(new URL('/setting', url).toString());
    const shownName = new RegExp(`^@?${username(env).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}$`, 'u');
    await expect(page.getByText(shownName).first(), 'signed in as the administrator MOS created').toBeVisible({ timeout: 30000 });
  },
};
