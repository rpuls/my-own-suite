const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { DashboardIconFiles, ICON_PATH_PREFIX, searchIcons, suiteIcon, withSuiteIcons } = require('../src/homepage/dashboard-icons.cjs');
const INDEX = require('../src/homepage/dashboard-icons.json');

const ids = (query, limit) => searchIcons(query, { limit }).map((icon) => icon.id);

test('the committed index is names at one pinned commit, without who changed them', () => {
  assert.match(INDEX.commit, /^[0-9a-f]{40}$/u);
  assert.equal(INDEX.repository, 'homarr-labs/dashboard-icons');
  const entries = Object.entries(INDEX.icons);
  assert.ok(entries.length > 1000);
  for (const [id, entry] of entries) {
    assert.match(id, /^[a-z0-9][a-z0-9._-]*$/u);
    assert.match(entry[0], /^(?:svg\/[a-z0-9._-]+\.svg|webp\/[a-z0-9._-]+\.webp)$/u, id);
    assert.equal(entry.length, 3, id);
  }
  assert.doesNotMatch(fs.readFileSync(require.resolve('../src/homepage/dashboard-icons.json'), 'utf8'), /@|"author"|"update"/u);
});

test('icons that are not dashboard apps or services are left out of the index', () => {
  const excluded = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'scripts', 'dashboard-icons-excluded.json'), 'utf8'));
  for (const id of Object.values(excluded.icons).flat()) assert.equal(INDEX.icons[id], undefined, id);
  for (const [id, entry] of Object.entries(INDEX.icons)) {
    assert.ok(!entry[2].some((category) => excluded.categories.includes(category)), id);
  }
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

test("a name the set knows becomes the suite's own copy, a path stays, and an unknown name has no icon", () => {
  for (const typed of ['Firefox ', 'firefox.png', 'firefox.svg', 'firefox.webp']) assert.equal(suiteIcon(typed), `${ICON_PATH_PREFIX}firefox`, typed);
  for (const typed of ['/images/github.svg', `${ICON_PATH_PREFIX}firefox`, 'https://example.com/a.png']) assert.equal(suiteIcon(typed), typed);
  for (const typed of ['mdi-link', 'si-github', 'sh-immich']) assert.equal(suiteIcon(typed), typed, 'sets MOS does not install are left for the owner to decide');
  assert.equal(suiteIcon('no-such-icon-anywhere'), null);
});

test('every icon in a Homepage file is moved onto the suite, at any depth, keeping the rest of the file', () => {
  const content = `# kept comment
- Media:
    - Budget:
        href: /suite-manager/open/a
        icon: actual-budget.png
    - Lab:
        - Gone:
            href: http://192.168.1.1/
            icon: no-such-icon-anywhere
            description: Router
        - Docs:
            href: https://example.com/
            icon: mdi-book
`;
  const served = withSuiteIcons(content);
  assert.match(served, /^# kept comment/u);
  assert.match(served, new RegExp(`icon: ${ICON_PATH_PREFIX}actual-budget\n`, 'u'));
  assert.doesNotMatch(served, /no-such-icon-anywhere/u);
  assert.match(served, /description: Router/u, 'a tile without a known icon keeps everything else');
  assert.match(served, /icon: mdi-book/u);
  assert.equal(withSuiteIcons(served), served, 'a file already on the suite comes back as the same string');
  assert.equal(withSuiteIcons('a: [unclosed'), 'a: [unclosed', 'content that is not YAML is left for the agent to refuse');
});

function installed(t, files) {
  const installRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-icons-'));
  t.after(() => fs.rmSync(installRoot, { force: true, recursive: true }));
  const directory = path.join(installRoot, INDEX.commit);
  fs.mkdirSync(path.join(directory, 'svg'), { recursive: true });
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(directory, file), content);
  return new DashboardIconFiles({ installRoot });
}

test('an icon is served from the set installed with MOS, and nothing is fetched', (t) => {
  const icons = installed(t, { '.staged': INDEX.commit, 'svg/firefox.svg': '<svg/>', 'svg/dagster-light.svg': '<svg/>' });
  assert.match(icons.file('firefox'), /svg[\\/]firefox\.svg$/u);
  assert.match(icons.file('dagster'), /dagster-light\.svg$/u, 'an icon published only as variants is served as its light one');
  assert.throws(() => icons.file('no-such-icon-anywhere'), { code: 'DASHBOARD_ICON_NOT_FOUND', statusCode: 404 });
  assert.throws(() => icons.file('github'), { code: 'DASHBOARD_ICON_NOT_INSTALLED', statusCode: 404 });
});

test('a set whose install did not finish serves nothing', (t) => {
  const icons = installed(t, { 'svg/firefox.svg': '<svg/>' });
  assert.throws(() => icons.file('firefox'), { code: 'DASHBOARD_ICON_NOT_INSTALLED' });
});
