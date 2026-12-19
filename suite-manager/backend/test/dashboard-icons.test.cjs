const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { DashboardIconFiles, ICON_PATH_PREFIX, searchIcons, tileIconFor } = require('../src/homepage/dashboard-icons.cjs');
const INDEX = require('../src/homepage/dashboard-icons.json');

const ids = (query, limit) => searchIcons(query, { limit }).map((icon) => icon.id);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

test('the committed index is names at one pinned commit, without who changed them', () => {
  assert.match(INDEX.commit, /^[0-9a-f]{40}$/u);
  assert.equal(INDEX.repository, 'homarr-labs/dashboard-icons');
  const entries = Object.entries(INDEX.icons);
  assert.ok(entries.length > 1000);
  for (const [id, entry] of entries) {
    assert.match(id, /^[a-z0-9][a-z0-9._-]*$/u);
    assert.ok(['png', 'svg'].includes(entry[0]) && entry.length === 3, id);
  }
  assert.doesNotMatch(fs.readFileSync(require.resolve('../src/homepage/dashboard-icons.json'), 'utf8'), /@|"author"|"update"/u);
});

test('every term must match, in the name, an alias or a category', () => {
  assert.equal(ids('home assistant', 1)[0], 'home-assistant', 'terms split on spaces and the exact name comes first');
  assert.equal(ids('web browser', 1)[0], 'firefox', 'an alias finds the icon, and a common app leads');
  assert.ok(ids('monitoring network', 200).includes('8311'), 'categories are searched too');
  assert.deepEqual(ids('firefox zzzz'), [], 'one term that matches nothing rules the icon out');
});

test('an exact name leads, then names that start with the query, then shorter names', () => {
  const found = ids('firefox', 4);
  assert.equal(found[0], 'firefox');
  assert.ok(found.slice(1).every((id) => id.startsWith('firefox')));
  assert.deepEqual(ids('', 2), ['home-assistant', 'jellyfin'], 'with nothing typed, common apps come first');
  assert.equal(searchIcons('').length, 48, 'results are capped');
  assert.deepEqual(searchIcons('firefox', { limit: 1 }), [{ id: 'firefox', name: 'Firefox', src: `${ICON_PATH_PREFIX}firefox` }]);
});

test("a name the set knows becomes the suite's own copy, and anything else stays as typed", () => {
  assert.equal(tileIconFor('Firefox '), `${ICON_PATH_PREFIX}firefox`);
  for (const typed of ['mdi-link', '/images/github.svg', 'https://example.com/a.png', 'no-such-icon-anywhere']) assert.equal(tileIconFor(typed), typed);
});

function iconFiles(t, fetchImpl) {
  const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-icons-'));
  t.after(() => fs.rmSync(cacheRoot, { force: true, recursive: true }));
  return { cacheRoot, files: new DashboardIconFiles({ cacheRoot, fetchImpl }) };
}

test('an icon is fetched once from the pinned commit and served from the cache after', async (t) => {
  const asked = [];
  const { cacheRoot, files } = iconFiles(t, async (url) => { asked.push(url); return new Response(SVG); });
  fs.mkdirSync(path.join(cacheRoot, 'an-older-pin'), { recursive: true });
  const [first, second] = await Promise.all([files.file('firefox'), files.file('firefox')]);
  assert.equal(first, second);
  assert.equal(await files.file('firefox'), first);
  assert.deepEqual(asked, [`https://raw.githubusercontent.com/homarr-labs/dashboard-icons/${INDEX.commit}/svg/firefox.svg`]);
  assert.deepEqual(fs.readdirSync(cacheRoot), [INDEX.commit], 'icons from an earlier pin are dropped');
});

test('an unknown name, an unreachable host and a file that is not an image are refused', async (t) => {
  const offline = iconFiles(t, async () => { throw new TypeError('fetch failed'); }).files;
  await assert.rejects(offline.file('no-such-icon-anywhere'), { code: 'DASHBOARD_ICON_NOT_FOUND', statusCode: 404 });
  await assert.rejects(offline.file('firefox'), { code: 'DASHBOARD_ICON_UNAVAILABLE', statusCode: 502 });
  const page = iconFiles(t, async () => new Response('<html>not an icon</html>')).files;
  await assert.rejects(page.file('firefox'), { code: 'DASHBOARD_ICON_UNAVAILABLE' });
});
