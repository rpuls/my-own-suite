const assert = require('node:assert/strict');
const test = require('node:test');
const { HomepageConfigError, publicUrlFor } = require('../../shared/homepage-contract.cjs');
const {
  addEntry,
  projectServices,
  reconcileManagedUrls,
  removeEntryById,
  renderCaddyRoutes,
  revisionFor,
  validateYaml,
} = require('./document.cjs');
const { HomepageAgentCore } = require('./agent-core.cjs');

const seed = `# retained comment
- My Own Suite:
    - Suite Manager:
        href: /suite-manager/
        description: Control plane
        icon: mdi:cube
`;
const domainState = { baseDomain: 'mos.example.com', scheme: 'https' };
const link = { description: 'Useful docs', group: 'Links', icon: 'mdi-link', name: 'Docs', url: 'https://example.com/docs' };
const service = { description: 'Office printer', group: 'Home services', host: '192.168.1.20', icon: 'mdi-printer', name: 'Printer', port: 8080, protocol: 'http', subdomain: 'printer' };
const calendarLink = {
  ...link,
  name: 'Calendar',
  widget: {
    integrations: [{ color: 'cyan', name: 'My Calendar', type: 'ical', url: 'https://radicale.mos.example.com/__mos/ical/token-value' }],
    maxEvents: 8,
    showTime: true,
    type: 'calendar',
    view: 'monthly',
  },
};
const id = '12345678-1234-4123-8123-123456789abc';

function adapter(content = seed) {
  const transactions = [];
  return {
    transactions,
    async readHomepageFile() { return content; },
    async applyTransaction(input) { transactions.push(input); content = input.files['services.template.yaml'] || content; return { steps: ['staged', 'validated', 'written'] }; },
  };
}

test('allowlist rejects traversal and YAML parser reports structured errors', async () => {
  const fake = adapter();
  await assert.rejects(() => new HomepageAgentCore(fake).read({ file: '../Caddyfile' }), (error) => error.code === 'HOMEPAGE_FILE_NOT_ALLOWED');
  assert.throws(() => validateYaml('- broken: [', 'services.template.yaml'), (error) => error.code === 'INVALID_HOMEPAGE_YAML' && error.details.length > 0);
});

test('guided links preserve comments and stable IDs make retries idempotent', () => {
  const first = addEntry(seed, link, { id });
  assert.match(first.content, /retained comment/u);
  assert.match(first.content, new RegExp(id, 'u'));
  const retry = addEntry(first.content, link, { id });
  assert.equal(retry.changed, false);
  assert.equal(retry.content, first.content);
});

test('guided package links can include a constrained calendar widget', () => {
  const added = addEntry(seed, calendarLink, { id });
  const projection = projectServices(added.content, domainState);

  assert.match(projection, /widget:/u);
  assert.match(projection, /type: calendar/u);
  assert.match(projection, /url: https:\/\/radicale\.mos\.example\.com\/__mos\/ical\/token-value/u);
  assert.throws(() => addEntry(seed, {
    ...calendarLink,
    widget: {
      ...calendarLink.widget,
      integrations: [{ ...calendarLink.widget.integrations[0], url: 'https://user:secret@radicale.mos.example.com/calendar.ics' }],
    },
  }, { id }), /without credentials/u);
});

test('a guided link takes only an icon Homepage can draw', () => {
  for (const icon of ['mdi-link', 'firefox.png', '/images/github.svg', 'https://example.com/icon.png']) addEntry(seed, { ...link, icon }, { id });
  assert.throws(() => addEntry(seed, { ...link, icon: 'mdi:link' }, { id }), { code: 'INVALID_GUIDED_FIELD' });
});

test('guided link removal uses stable MOS IDs and leaves other entries alone', () => {
  const first = addEntry(seed, link, { id });
  const secondId = '22345678-1234-4123-8123-123456789abc';
  const second = addEntry(first.content, { ...link, name: 'Other Docs' }, { id: secondId });
  const removed = removeEntryById(second.content, id);

  assert.equal(removed.changed, true);
  assert.doesNotMatch(removed.content, new RegExp(id, 'u'));
  assert.match(removed.content, new RegExp(secondId, 'u'));
  assert.equal(removeEntryById(removed.content, id).changed, false);
});

test('home services generate a clean projection and a separate escaped Caddy route', () => {
  const added = addEntry(seed, service, { homeService: true, id });
  const projection = projectServices(added.content, domainState);
  const routes = renderCaddyRoutes(added.content, domainState);
  assert.match(projection, /https:\/\/printer\.mos\.example\.com\//u);
  assert.doesNotMatch(projection, /mos:/u);
  assert.equal(routes, 'https://printer.mos.example.com {\n  reverse_proxy http://192.168.1.20:8080\n}\n');
  assert.deepEqual(publicUrlFor({ subdomain: 'printer' }, domainState), 'https://printer.mos.example.com/');
});

// An app already served over HTTPS at home is reached at `https://<address>`,
// with no port in it, and the URL parser drops `:443` from the long form too —
// so both arrived here as "no port" and the form refused the one address its
// owner actually uses. The recorded upstream still names a port; the scheme is
// what supplies it.
test('an app on its scheme default port is accepted and recorded with that port', () => {
  for (const [protocol, port] of [['https', 443], ['http', 80]]) {
    const entry = { ...service, host: '192.168.60.10', port, protocol, subdomain: 'kvm1' };
    const added = addEntry(seed, entry, { homeService: true, id });
    assert.equal(
      renderCaddyRoutes(added.content, domainState),
      `https://kvm1.mos.example.com {\n  reverse_proxy ${protocol}://192.168.60.10:${port}\n}\n`,
      `${protocol} on ${port}`,
    );
  }
});

test('strict proxy metadata rejects duplicates, credentials, directives, and reserved hosts', () => {
  const added = addEntry(seed, service, { homeService: true, id });
  assert.throws(() => addEntry(added.content, { ...service, name: 'Other' }, { homeService: true }), /already used/u);
  for (const invalid of [
    { ...service, host: 'user:secret@192.168.1.20' },
    { ...service, host: '192.168.1.20\nrespond hacked' },
    { ...service, subdomain: 'home' },
    { ...service, port: 70000 },
  ]) assert.throws(() => addEntry(seed, invalid, { homeService: true }));
});

test('agent requires the expected revision and projects only services template saves', async () => {
  const fake = adapter();
  const core = new HomepageAgentCore(fake);
  await assert.rejects(() => core.apply({ content: seed, domainState, expectedRevision: 'old', file: 'services.template.yaml' }), (error) => error.code === 'HOMEPAGE_REVISION_CONFLICT' && error.statusCode === 409);
  const changed = `${seed}\n- Links: []\n`;
  await core.apply({ content: changed, domainState, expectedRevision: revisionFor(seed), file: 'services.template.yaml' });
  assert.deepEqual(Object.keys(fake.transactions[0].files).sort(), ['services.template.yaml', 'services.yaml']);
  assert.equal(fake.transactions[0].restartHomepage, true);
  assert.match(fake.transactions[0].caddyRoutes, /No user-managed/u);
});

test('agent removes guided links through the same transactional projection path', async () => {
  const added = addEntry(seed, link, { id });
  const fake = adapter(added.content);
  const core = new HomepageAgentCore(fake);

  const result = await core.removeLink({ domainState, expectedRevision: revisionFor(added.content), id });

  assert.equal(result.changed, true);
  assert.equal(result.id, id);
  assert.deepEqual(Object.keys(fake.transactions[0].files).sort(), ['services.template.yaml', 'services.yaml']);
  assert.doesNotMatch(fake.transactions[0].files['services.template.yaml'], new RegExp(id, 'u'));
});

// A managed tile's href is the one thing on the dashboard that must not name a
// door: Homepage serves one file to every visitor, so an absolute address is
// only correct through the door that installed the app.
test('managed app tiles link relatively while owner-entered links keep their own URL', () => {
  const appId = '32345678-1234-4123-8123-123456789abc';
  const added = addEntry(seed, { ...link, name: 'Stirling', url: 'http://stirling-pdf.mos.home/' }, { id: appId, managed: true });

  assert.match(added.content, new RegExp(`href: /suite-manager/open/${appId}`, 'u'));
  assert.doesNotMatch(added.content, /stirling-pdf\.mos\.home/u);
  assert.match(addEntry(seed, link, { id }).content, /href: https:\/\/example\.com\/docs/u);
  // Relaxing the managed href must not relax what an owner may paste.
  assert.throws(() => addEntry(seed, { ...link, url: 'javascript:alert(1)' }, { id }), (error) => error.code === 'INVALID_LINK_URL');
  assert.throws(() => addEntry(seed, { ...link, url: '/suite-manager/open/whatever' }, { id }), (error) => error.code === 'INVALID_LINK_URL');
});

test('managed URL reconciliation updates only MOS-owned app IDs and keeps random links untouched', () => {
  const appId = '32345678-1234-4123-8123-123456789abc';
  const randomId = '42345678-1234-4123-8123-123456789abc';
  const withApp = addEntry(seed, { ...link, name: 'Stirling', url: 'http://stirling-pdf.mos.home/' }, { id: appId }).content;
  const withRandom = addEntry(withApp, { ...link, name: 'Docs', url: 'https://example.com/docs' }, { id: randomId }).content;

  // The app tile went in absolute, which is what applying a domain re-stamps.
  const reconciled = reconcileManagedUrls(withRandom, [{ id: appId }]);

  assert.equal(reconciled.changed, true);
  assert.match(reconciled.content, new RegExp(`href: /suite-manager/open/${appId}`, 'u'));
  assert.doesNotMatch(reconciled.content, /stirling-pdf\.mos\.home/u);
  assert.match(reconciled.content, /href: https:\/\/example\.com\/docs/u);
  assert.throws(() => reconcileManagedUrls(withRandom, [{ id: 'not-a-uuid' }]), (error) => error.code === 'INVALID_HOMEPAGE_ID');
});

test("an app tile's icon moves off the name MOS gave it, and never off one the owner chose", () => {
  const appId = '32345678-1234-4123-8123-123456789abc';
  const ownIcon = '/suite-manager/api/apps/packages/stirling-pdf/icon';
  const placed = addEntry(seed, { ...link, icon: 'stirling-pdf', name: 'Stirling' }, { id: appId, managed: true }).content;
  const restamped = reconcileManagedUrls(placed, [{ icon: { from: 'stirling-pdf', to: ownIcon }, id: appId }]);
  assert.equal(restamped.changed, true);
  assert.match(restamped.content, new RegExp(`icon: ${ownIcon}`, 'u'));

  const chosen = addEntry(seed, { ...link, icon: 'pdf', name: 'Stirling' }, { id: appId, managed: true }).content;
  assert.equal(reconcileManagedUrls(chosen, [{ icon: { from: 'stirling-pdf', to: ownIcon }, id: appId }]).changed, false);
  assert.throws(() => reconcileManagedUrls(placed, [{ icon: { to: ownIcon }, id: appId }]), { code: 'INVALID_GUIDED_FIELD' });
});

test('agent reconciles app URLs while regenerating separate home-service routes', async () => {
  const appId = '32345678-1234-4123-8123-123456789abc';
  const withApp = addEntry(seed, { ...link, name: 'Stirling', url: 'http://stirling-pdf.mos.home/' }, { id: appId }).content;
  const withService = addEntry(withApp, service, { homeService: true, id }).content;
  const fake = adapter(withService);
  const core = new HomepageAgentCore(fake);

  await core.reconcileUrls({
    domainState,
    entries: [{ id: appId }],
    expectedRevision: revisionFor(withService),
  });

  assert.match(fake.transactions[0].files['services.template.yaml'], new RegExp(`href: /suite-manager/open/${appId}`, 'u'));
  assert.match(fake.transactions[0].files['services.yaml'], /https:\/\/printer\.mos\.example\.com\//u);
  assert.equal(fake.transactions[0].caddyRoutes, 'https://printer.mos.example.com {\n  reverse_proxy http://192.168.1.20:8080\n}\n');
});

const nestedSeed = `- MOS Cloud:
    - My Files:
        - TrueNAS:
            href: https://truenas.mos.example.com
            description: NAS admin
            icon: truenas
            mos:
              id: 52345678-1234-4123-8123-123456789abc
              managedBy: user
              proxy:
                subdomain: truenas
                upstream: http://192.168.1.30:81
    - Tools:
        - Stirling:
            href: http://stirling-pdf.mos.home/
            description: PDF tools
            icon: stirling-pdf
            mos:
              id: 62345678-1234-4123-8123-123456789abc
              managedBy: user
- Resources:
    - Docs:
        href: https://example.com/docs
        description: Docs
`;

test('nested subgroups project, route, and validate like top-level entries', () => {
  const projection = projectServices(nestedSeed, domainState);
  assert.match(projection, /https:\/\/truenas\.mos\.example\.com\//u);
  assert.doesNotMatch(projection, /mos:/u);
  assert.match(projection, /My Files:/u);
  assert.equal(renderCaddyRoutes(nestedSeed, domainState), 'https://truenas.mos.example.com {\n  reverse_proxy http://192.168.1.30:81\n}\n');

  // Invalid metadata inside a subgroup must be rejected, never silently skipped.
  assert.throws(
    () => validateYaml(nestedSeed.replace('managedBy: user', 'managedBy: intruder'), 'services.template.yaml'),
    (error) => error.code === 'INVALID_MOS_METADATA',
  );
  const tooDeep = `- A:\n    - B:\n        - C:\n            - Service:\n                href: https://example.com\n`;
  assert.throws(() => validateYaml(tooDeep, 'services.template.yaml'), (error) => error.code === 'INVALID_SERVICES_TEMPLATE');
});

test('guided edits reach entries inside nested subgroups', () => {
  const added = addEntry(nestedSeed, { ...link, group: 'Tools' }, { id });
  assert.doesNotMatch(added.content, /\n- Tools:/u);
  assert.match(added.content, new RegExp(id, 'u'));

  const removed = removeEntryById(added.content, '52345678-1234-4123-8123-123456789abc');
  assert.equal(removed.changed, true);
  assert.doesNotMatch(removed.content, /TrueNAS/u);
  assert.match(removed.content, /Stirling/u);

  const reconciled = reconcileManagedUrls(nestedSeed, [{ id: '62345678-1234-4123-8123-123456789abc' }]);
  assert.equal(reconciled.changed, true);
  assert.match(reconciled.content, /href: \/suite-manager\/open\/62345678-1234-4123-8123-123456789abc/u);
});

test('agent API has no arbitrary command, path, file, or service operation', async () => {
  const core = new HomepageAgentCore(adapter());
  const status = await core.status();
  assert.deepEqual(status.capabilities, ['homepage.read', 'homepage.apply', 'homepage.apply-files', 'homepage.add-link', 'homepage.add-managed-app', 'homepage.add-home-service', 'homepage.remove-link', 'homepage.reconcile-urls']);
  await assert.rejects(() => core.apply({ command: 'sh', file: 'services.template.yaml' }), HomepageConfigError);
});

test('several files apply in one transaction, and a stale revision changes none of them', async () => {
  const files = { 'services.template.yaml': seed, 'settings.yaml': 'title: Home\n' };
  const transactions = [];
  const core = new HomepageAgentCore({
    async readHomepageFile(file) { return files[file]; },
    async applyTransaction(input) { transactions.push(input); return { steps: ['staged', 'validated', 'written'] }; },
  });
  const nextServices = seed.replace('Control plane', 'Your suite');
  const result = await core.applyFiles({
    domainState,
    files: [
      { content: nextServices, expectedRevision: revisionFor(seed), file: 'services.template.yaml' },
      { content: 'title: My Home\n', expectedRevision: revisionFor('title: Home\n'), file: 'settings.yaml' },
    ],
  });
  assert.equal(result.changed, true);
  assert.equal(transactions.length, 1);
  assert.deepEqual(Object.keys(transactions[0].files).sort(), ['services.template.yaml', 'services.yaml', 'settings.yaml']);
  await assert.rejects(() => core.applyFiles({
    domainState,
    files: [
      { content: nextServices, expectedRevision: revisionFor(seed), file: 'services.template.yaml' },
      { content: 'title: Other\n', expectedRevision: 'sha256:stale', file: 'settings.yaml' },
    ],
  }), (error) => error.code === 'HOMEPAGE_REVISION_CONFLICT');
  assert.equal(transactions.length, 1);
});
