// Immich's own end-to-end journey for the MOS E2E suite (test/e2e). Not package
// content: a package's e2e/ folder never ships and never changes its digest.
import { expect } from '@playwright/test';

// Not the owner's address, so an account command that took the owner's email instead would fail the journey.
const adminEmail = (env) => env.read('MOS_E2E_IMMICH_EMAIL', `photos-${env.owner.email}`);
// The password is the random one the install typed, kept in run state.
const adminPassword = (state) => state.accountPassword;
const PHOTO_COLOURS = ['#2f7d4a', '#b4233c', '#1f5fbf'];

// The web client's own API, called with its own session.
function api(page, path, { body, method = 'GET' } = {}) {
  return page.evaluate(async (request) => {
    const response = await fetch(request.path, {
      body: request.body ? JSON.stringify(request.body) : undefined,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      method: request.method,
    });
    return { body: await response.json().catch(() => null), status: response.status };
  }, { body, method, path });
}

// Theme, language, privacy and the mobile app, each step's button naming the
// next one, until Done lands on the timeline.
async function finishOnboarding(page) {
  for (let step = 0; step < 10 && /\/auth\/onboarding/u.test(page.url()); step += 1) {
    const done = page.getByRole('button', { exact: true, name: 'Done' });
    if (await done.isVisible().catch(() => false)) {
      await done.click();
      break;
    }
    await page.getByRole('button').last().click();
    await page.waitForTimeout(1000);
  }
  await expect(page).toHaveURL(/\/photos/u, { timeout: 30000 });
}

async function signIn(page, env, state, { firstVisit }) {
  await expect(page.locator('body')).toContainText(/Immich|Welcome|Login|Search your photos/iu, { timeout: 90000 });
  if (await page.getByRole('link', { name: 'Getting Started' }).isVisible().catch(() => false)) {
    throw new Error(firstVisit ? 'Immich offered its own sign-up, so MOS did not create the administrator.' : 'Immich is back at first-run setup, so its database did not survive.');
  }
  if (/\/auth\/login/u.test(page.url())) {
    await page.getByRole('textbox', { name: 'Email' }).fill(adminEmail(env));
    await page.getByRole('textbox', { name: 'Password' }).fill(adminPassword(state));
    await page.getByRole('button', { name: 'Login' }).click();
    await expect(page).not.toHaveURL(/\/auth\/login/u, { timeout: 30000 });
  }
  if (/\/auth\/onboarding/u.test(page.url())) await finishOnboarding(page);
  await expect(page.getByRole('link', { name: 'Photos' }), 'Immich should open its timeline').toBeVisible({ timeout: 60000 });
}

// The album's title is an editable field on its own page.
async function expectAlbumPage(page, name, count) {
  await expect(page.getByRole('textbox', { name: 'Edit Title' })).toHaveValue(name, { timeout: 30000 });
  await expect(page.getByText(new RegExp(`${count} items`, 'u')).first()).toBeVisible();
}

async function photosFrom(page, stamp) {
  const search = await api(page, '/api/search/metadata', { body: { originalFileName: `photo-${stamp}` }, method: 'POST' });
  return search.body?.assets?.items || [];
}

// A photo copied onto the drive added in its settings, which Immich shows from its
// Photos library without uploading it.
async function drivePhotoFound(page, name) {
  const search = await api(page, '/api/search/metadata', { body: { originalFileName: name }, method: 'POST' });
  return (search.body?.assets?.items || []).find((asset) => asset.libraryId) || null;
}

export default {
  setupValue({ env, field }) {
    if (field.id === 'adminEmail' || /email/iu.test(field.label || '')) return adminEmail(env);
    return null;
  },

  // Storage use moves with every upload anywhere on the server; it says nothing about this app's screens.
  masks(page) {
    return [page.getByRole('meter', { name: 'Storage space' }), page.getByText(/GiB of .* GiB used/u)];
  },

  // Whether the app accepts this password, asked the way its own clients sign in.
  async signsIn({ env, password, request, url }) {
    return (await request.post(new URL('/api/auth/login', url).toString(), { data: { email: adminEmail(env), password } })).ok();
  },

  secrets({ state }) {
    return [{ label: 'admin password', value: adminPassword(state) }];
  },

  async landed({ page }) {
    await expect(page.locator('body')).toContainText(/Immich|Welcome|Login|Search your photos/iu, { timeout: 90000 });
  },

  async journey({ drive, env, make, page, shot, state, step, url }) {
    await step('sign in as the administrator MOS created', () => signIn(page, env, state, { firstVisit: true }));
    const stamp = Date.now().toString(36);
    const files = [];
    for (const [index, colour] of PHOTO_COLOURS.entries()) {
      files.push(await make.png(`photo-${stamp}-${index + 1}`, `<body style="margin:0;background:${colour};display:grid;place-items:center;height:100vh;font:48px sans-serif;color:#fff">MOS E2E ${stamp} #${index + 1}</body>`, { height: 600, width: 900 }));
    }
    await step('upload photos', async () => {
      const chooser = page.waitForEvent('filechooser', { timeout: 15000 });
      await page.getByRole('button', { exact: true, name: 'Upload' }).click();
      await (await chooser).setFiles(files);
      await expect.poll(async () => (await photosFrom(page, stamp)).length, { intervals: [3000], message: 'Immich should list every uploaded photo', timeout: 180000 }).toBe(files.length);
    });
    await step('its background jobs make previews', async () => {
      const [first] = await photosFrom(page, stamp);
      const preview = new URL(`/api/assets/${first.id}/thumbnail?size=preview`, url).toString();
      await expect.poll(async () => (await page.request.get(preview)).status(), { intervals: [3000], message: 'Immich should generate a preview', timeout: 180000 }).toBe(200);
    });
    const albumName = `MOS E2E ${stamp}`;
    await step('put them in an album', async () => {
      const ids = (await photosFrom(page, stamp)).map((asset) => asset.id);
      const album = await api(page, '/api/albums', { body: { albumName, assetIds: ids }, method: 'POST' });
      expect(album.status, 'creating the album').toBe(201);
      state.albumId = album.body.id;
    });
    if (state.drive) {
      await step('copy a photo onto the drive and plug it back in', async () => {
        const name = `drive-${stamp}`;
        const photo = await make.png(name, `<body style="margin:0;background:#7a3fb0;display:grid;place-items:center;height:100vh;font:48px sans-serif;color:#fff">From the drive ${stamp}</body>`, { height: 600, width: 900 });
        await drive.put('Photos', photo, `${name}.png`);
        await drive.replug();
        await expect.poll(async () => Boolean(await drivePhotoFound(page, name).catch(() => null)), { intervals: [5000], message: 'Immich should show the photo copied onto the drive', timeout: 300000 }).toBe(true);
        state.drivePhoto = name;
      });
    }
    Object.assign(state, { albumName, photos: files.length, stamp });
    await page.goto(new URL('/photos', url).toString());
    await expect(page.getByRole('link', { name: 'Photos' })).toBeVisible({ timeout: 30000 });
    await shot('photos');
    await page.goto(new URL(`/albums/${state.albumId}`, url).toString());
    await expectAlbumPage(page, albumName, files.length);
    await shot('album');
  },

  async suiteSignIn({ env, freshPage, signInToSuite, step, url }) {
    const page = await freshPage();
    await page.goto(new URL('/auth/login', url).toString());
    await step('sign in with My Own Suite', async () => {
      await page.getByRole('button', { name: 'Sign in with My Own Suite' }).click();
      await signInToSuite(page);
    });
    await expect(page.getByRole('link', { name: 'Photos' }), 'Immich should open its timeline').toBeVisible({ timeout: 60000 });
    expect((await api(page, '/api/users/me')).body?.email, 'signed in as the administrator MOS created').toBe(adminEmail(env));
  },

  async verify({ env, page, shot, state, step, url }) {
    if (!state.stamp) throw new Error('Immich verify needs the photos its journey uploaded (run app:immich first, or carry it in with --continue).');
    await step('sign in', () => signIn(page, env, state, { firstVisit: false }));
    await step('the photos, their files and the album are still there', async () => {
      const photos = await photosFrom(page, state.stamp);
      expect(photos.length, 'every uploaded photo').toBe(state.photos);
      for (const photo of photos) {
        const original = await page.request.get(new URL(`/api/assets/${photo.id}/original`, url).toString());
        expect(original.status(), `the original file of ${photo.originalFileName}`).toBe(200);
        const preview = await page.request.get(new URL(`/api/assets/${photo.id}/thumbnail?size=preview`, url).toString());
        expect(preview.status(), `the preview Immich generated for ${photo.originalFileName}`).toBe(200);
      }
      const album = await api(page, `/api/albums/${state.albumId}`);
      expect(album.body?.albumName).toBe(state.albumName);
      expect(album.body?.assets?.length ?? album.body?.assetCount).toBe(state.photos);
    });
    if (state.drivePhoto) {
      await step('the photo on the drive is still there', async () => {
        await expect.poll(async () => Boolean(await drivePhotoFound(page, state.drivePhoto).catch(() => null)), { intervals: [5000], message: 'the photo from the drive should still be listed', timeout: 300000 }).toBe(true);
      });
    }
    await page.goto(new URL('/photos', url).toString());
    await expect(page.getByRole('link', { name: 'Photos' })).toBeVisible({ timeout: 30000 });
    await shot('photos');
    await page.goto(new URL(`/albums/${state.albumId}`, url).toString());
    await expectAlbumPage(page, state.albumName, state.photos);
    await shot('album');
  },
};
