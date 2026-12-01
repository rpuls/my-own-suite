'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  TOPICS,
  buildSupportBundle,
  collectRedactionSecrets,
  fullFilesystems,
  readTopic,
  summarizeTrouble,
} = require('../src/diagnostics/support-bundle.cjs');

const now = () => new Date('2026-09-01T12:00:00.000Z');

function healthyCollection() {
  return {
    collectedAt: '2026-09-01T12:00:00.000Z',
    containers: [{ image: 'mos-app-vaultwarden:1', labels: { 'mos.package': 'vaultwarden' }, log: 'started', name: 'mos-app-vaultwarden', state: 'running', status: 'Up 2 hours', troubled: false }],
    host: { disk: 'Filesystem Size Used Avail Use% Mounted\n/dev/sda2 60G 20G 38G 35% /', kernel: 'Linux mos 6.8.0', node: 'v22.23.4' },
    incomplete: [],
    networks: [
      { containers: ['mos-app-paperless-ngx-broker', 'mos-app-paperless-ngx-paperless', 'mos-app-x-abcdef01-scan-bridge'], driver: 'bridge', name: 'mos-app-paperless-ngx' },
      { containers: ['mos-app-vaultwarden'], driver: 'bridge', name: 'bridge' },
    ],
    units: [{ active: 'active', enabled: 'enabled', log: 'ready', name: 'mos-suite-manager.service', sub: 'running', troubled: false }],
    webServer: [
      { content: 'home.mos.example.com {\n  reverse_proxy 127.0.0.1:3100\n}', path: '/etc/caddy/Caddyfile' },
      { content: null, path: '/etc/caddy/mos-homepage-routes.caddy' },
    ],
  };
}

test('a secret that reached a container log is masked, and the report counts it', () => {
  const secret = 'sup3r-secret-admin-token-value';
  const collection = healthyCollection();
  collection.containers[0].log = `starting with ADMIN_TOKEN=${secret}\nretrying with ${secret}`;

  const { text } = buildSupportBundle({ collection, now, secrets: [secret] });

  assert.ok(!text.includes(secret), 'the secret survived into the bundle');
  assert.ok(text.includes('ADMIN_TOKEN=[redacted]'));
  assert.match(text, /Values masked in this file {2}2/u);
  assert.match(text, /Known secrets checked for {3}1/u);
});

test('an export with no known secrets says so instead of implying it masked something', () => {
  const { text } = buildSupportBundle({ collection: healthyCollection(), now, secrets: [] });

  assert.match(text, /Values masked in this file {2}0/u);
  assert.ok(text.includes('WARNING: no secrets were known to this export'));
  assert.ok(text.includes('Treat this file as unredacted'));
});

test('the redaction report itself is never masked away', () => {
  // The report is appended after redaction on purpose: a secret that happened to
  // equal a digit string must not be able to eat the count that proves masking
  // ran.
  const { text } = buildSupportBundle({ collection: healthyCollection(), now, secrets: ['123456'] });

  assert.match(text, /Known secrets checked for {3}1/u);
});

test('the file leads with what looks wrong', () => {
  const collection = healthyCollection();
  collection.units.push({ active: 'failed', enabled: 'enabled', log: 'exited', name: 'mos-app-agent.service', sub: 'failed', troubled: true });
  collection.containers.push({ image: 'mos-app-immich:1', labels: {}, log: 'killed', name: 'mos-app-immich', state: 'exited', status: 'Exited (137) 5 minutes ago', troubled: true });

  const { text } = buildSupportBundle({
    apps: [{ displayName: 'Immich', installedAt: '2026-08-01T00:00:00.000Z', lastFailure: { completedAt: '2026-09-01T11:42:03.000Z', diagnostics: 'container exited with 137', errorCode: 'APP_HEALTH_FAILED', kind: 'apply' }, packageId: 'immich', packageVersion: '1.0.0', status: 'installed' }],
    collection,
    now,
    secrets: ['unused-secret-value'],
  });

  const summary = text.slice(text.indexOf('WHAT LOOKS WRONG'), text.indexOf('PLATFORM'));
  assert.ok(summary.includes('mos-app-agent.service is failed'));
  assert.ok(summary.includes('mos-app-immich is Exited (137) 5 minutes ago'));
  assert.ok(summary.includes('Immich last failed: APP_HEALTH_FAILED'));
  // The persisted reason from the failed apply is carried through in full.
  assert.ok(text.includes('container exited with 137'));
});

test('a machine with nothing wrong says so without claiming the problem is not there', () => {
  const { text } = buildSupportBundle({ collection: healthyCollection(), now, secrets: ['x'] });

  assert.ok(text.includes('Nothing obviously wrong was detected'));
  assert.ok(text.includes('the problem may still be in it'));
});

test('an unreachable diagnostics agent becomes a finding rather than an empty file', () => {
  const { text } = buildSupportBundle({
    collection: { containers: [], host: {}, incomplete: ['diagnostics agent unreachable (DIAGNOSTICS_AGENT_UNAVAILABLE)'], units: [] },
    now,
    secrets: ['x'],
  });

  assert.ok(text.includes('Some information could not be collected: diagnostics agent unreachable'));
  assert.ok(text.includes('MY OWN SUITE — DIAGNOSTICS'));
});

test('the filename is stable enough to ask an owner for by name', () => {
  const { filename } = buildSupportBundle({ collection: healthyCollection(), now });

  assert.equal(filename, 'mos-diagnostics-2026-09-01-12-00-00.txt');
});

test('nearly-full filesystems are found, and roomy ones are not', () => {
  const df = [
    'Filesystem      Size  Used Avail Use% Mounted on',
    '/dev/sda2        60G   56G  1.2G  98% /',
    '/dev/sda3       100G   10G   85G  11% /var/lib/docker',
  ].join('\n');

  assert.deepEqual(fullFilesystems(df).length, 1);
  assert.ok(fullFilesystems(df)[0].includes('98%'));
  assert.deepEqual(fullFilesystems(''), []);
  assert.deepEqual(fullFilesystems(undefined), []);
});

test('the summary reports a full disk, which is the cause an owner never checks', () => {
  const collection = healthyCollection();
  collection.host.disk = 'Filesystem Size Used Avail Use% Mounted\n/dev/sda2 60G 59G 0.5G 99% /';

  assert.ok(summarizeTrouble({ collection }).some((line) => line.startsWith('Filesystem is nearly full')));
});

test('secrets are gathered from the files on disk, including orphaned ones', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-secrets-'));
  fs.mkdirSync(path.join(root, 'instance-a'), { recursive: true });
  fs.mkdirSync(path.join(root, 'instance-gone'), { recursive: true });
  fs.writeFileSync(path.join(root, 'instance-a', 'ADMIN_TOKEN.secret'), 'live-secret-value\n');
  fs.writeFileSync(path.join(root, 'instance-gone', 'OLD_TOKEN.secret'), 'orphaned-secret-value');
  fs.writeFileSync(path.join(root, 'instance-a', 'notes.txt'), 'not a secret');

  const secrets = collectRedactionSecrets({ httpsSecretPath: path.join(root, 'nonexistent.env'), secretDir: root });

  assert.ok(secrets.includes('live-secret-value'), 'trailing newline was not trimmed');
  // An instance whose rows were deleted still has secrets on disk, and a stale
  // log line is exactly where one of those would surface.
  assert.ok(secrets.includes('orphaned-secret-value'));
  assert.ok(!secrets.includes('not a secret'));
  fs.rmSync(root, { force: true, recursive: true });
});

// An app agent left behind by a half-applied update is invisible everywhere
// else: the apps keep running, and only installing, updating or removing one
// reports it. The file has to name it, and name both numbers.
test('an app agent on another contract version is a finding, and both numbers are in PLATFORM', () => {
  const { APP_AGENT_CONTRACT_VERSION } = require('../../../shared/app-agent-contract.cjs');
  const render = (appAgentContractVersion) => buildSupportBundle({
    collection: healthyCollection(),
    now,
    platform: { appAgentContractVersion },
    secrets: ['x'],
  }).text;

  const behind = render(APP_AGENT_CONTRACT_VERSION - 1);
  assert.ok(behind.includes(`reports contract version ${APP_AGENT_CONTRACT_VERSION - 1} but this MOS needs ${APP_AGENT_CONTRACT_VERSION}`));
  assert.ok(behind.includes(`App agent          contract ${APP_AGENT_CONTRACT_VERSION - 1}, MOS needs ${APP_AGENT_CONTRACT_VERSION}`));

  const unreachable = render(null);
  assert.ok(unreachable.includes('The app runtime agent could not be reached'));
  assert.ok(unreachable.includes('App agent          contract unreachable'));

  const current = render(APP_AGENT_CONTRACT_VERSION);
  assert.ok(current.includes('Nothing obviously wrong was detected'));
  assert.ok(current.includes(`App agent          contract ${APP_AGENT_CONTRACT_VERSION}, MOS needs ${APP_AGENT_CONTRACT_VERSION}`));
});

test('a missing secret directory yields no secrets rather than throwing', () => {
  assert.deepEqual(collectRedactionSecrets({ httpsSecretPath: '/nope', secretDir: '/does/not/exist' }), []);
  assert.deepEqual(collectRedactionSecrets({}), []);
});

test('a failed platform update and a failed HTTPS apply lead the summary, with their reasons in PLATFORM', () => {
  const { text } = buildSupportBundle({
    collection: healthyCollection(),
    now,
    platform: {
      lastCheck: { at: '2026-09-02T07:00:00.000Z', diagnostics: 'github.com answered a plain request from this server for this repository with HTTP 401 "Repository not found.".\n\nDetails:\n- plain request from this server, no login: GET https://github.com/rpuls/my-own-suite.git/info/refs?service=git-upload-pack\n  HTTP 401 Unauthorized', reason: 'github.com answered a plain request from this server for this repository with HTTP 401 "Repository not found.".' },
      lastHttpsApply: { at: '2026-08-30T09:00:00.000Z', diagnostics: 'Caddy rejected the new configuration.\n\nDetails:\n- caddy validate for the new configuration exited with code 1.', errorCode: 'HTTPS_CADDY_VALIDATION_FAILED', status: 'failed' },
      lastUpdate: { at: '2026-09-01T11:00:00.000Z', error: 'npm run build:client exited with code 3.', output: 'vite: JavaScript heap out of memory', stage: 'failed', status: 'failed' },
      version: '0.17.0',
    },
    secrets: ['x'],
  });

  const summary = text.slice(text.indexOf('WHAT LOOKS WRONG'), text.indexOf('PLATFORM'));
  assert.ok(summary.includes('The last update check failed: github.com answered a plain request from this server for this repository with HTTP 401 "Repository not found.".'));
  assert.ok(summary.includes('The last platform update failed at 2026-09-01T11:00:00.000Z: npm run build:client exited with code 3.'));
  assert.ok(summary.includes('The last HTTPS apply failed: HTTPS_CADDY_VALIDATION_FAILED at 2026-08-30T09:00:00.000Z.'));
  const platform = text.slice(text.indexOf('PLATFORM'), text.indexOf('HOST'));
  assert.ok(platform.includes('Update check       failed at 2026-09-02T07:00:00.000Z\n  github.com answered a plain request'));
  assert.ok(platform.includes('  Details:\n  - plain request from this server, no login: GET https://github.com/rpuls/my-own-suite.git/info/refs?service=git-upload-pack\n    HTTP 401 Unauthorized'));
  assert.ok(platform.includes('Last update        failed at 2026-09-01T11:00:00.000Z\n  npm run build:client exited with code 3.\n    vite: JavaScript heap out of memory'));
  assert.ok(platform.includes('Last HTTPS apply   failed (HTTPS_CADDY_VALIDATION_FAILED) at 2026-08-30T09:00:00.000Z\n  Caddy rejected the new configuration.'));
});

test('an update that worked and HTTPS that was never applied are one line each, and not trouble', () => {
  const { text } = buildSupportBundle({
    collection: healthyCollection(),
    now,
    platform: { lastCheck: { at: '2026-09-02T07:00:00.000Z', diagnostics: null, reason: null }, lastHttpsApply: { status: null }, lastUpdate: { at: '2026-09-01T11:00:00.000Z', stage: 'succeeded', status: 'succeeded' } },
    secrets: ['x'],
  });

  assert.ok(text.includes('Nothing obviously wrong was detected'));
  assert.ok(text.includes('Update check       ok at 2026-09-02T07:00:00.000Z\nLast update        succeeded at 2026-09-01T11:00:00.000Z\nLast HTTPS apply   never\n'));
});

test('the host section names the Node.js every MOS service runs on', () => {
  const { text } = buildSupportBundle({ collection: healthyCollection(), now, platform: {}, secrets: ['x'] });
  const host = text.slice(text.indexOf('HOST'), text.indexOf('HOST PATCHES'));
  assert.ok(host.includes('Kernel:\nLinux mos 6.8.0\nNode.js:\nv22.23.4\n'));
});

// The catalog is the other conversation this server has with GitHub, and it was
// in no section of this file: a server whose catalog had never once refreshed
// exported "Nothing obviously wrong was detected".
test('a catalog that cannot be read is named in what looks wrong, and says what still works', () => {
  const catalog = {
    advisories: { count: null, error: null, fetchedAt: null, freshness: 'unavailable', revision: null },
    checkedAt: '2026-09-01T11:00:00.000Z',
    error: { at: '2026-09-01T11:00:00.000Z', code: 'CATALOG_VERSION_SKEW', failures: 3, message: 'The published app catalog is not what MOS 0.20.0 reads, so it was not used: catalog.packages.immich.appVersion must be a non-empty string.', retryAt: null, step: 'reading the catalog' },
    fetchedAt: null,
    nextCheckAt: '2026-09-01T11:20:00.000Z',
    freshness: 'unavailable',
    repository: 'https://github.com/rpuls/my-own-suite',
    revision: null,
  };

  const { text } = buildSupportBundle({ catalog, collection: healthyCollection(), now, secrets: [] });

  assert.ok(!text.includes('Nothing obviously wrong was detected'));
  assert.match(text, /The app catalog could not be read \(CATALOG_VERSION_SKEW\)/u);
  assert.match(text, /Apps still update from the packages this MOS version shipped with/u);
  // And the evidence behind the finding, beside the update check it is parallel to.
  assert.match(text, /App catalog {8}unavailable/u);
  assert.match(text, /Catalog check {6}failed, 3 in a row at 2026-09-01T11:00:00\.000Z, next 2026-09-01T11:20:00\.000Z/u);
  assert.match(text, /Catalog error {6}CATALOG_VERSION_SKEW while reading the catalog/u);
  assert.match(text, /Catalog source {5}https:\/\/github\.com\/rpuls\/my-own-suite/u);
});

test('a fresh catalog is evidence rather than a finding, and a stale one is a finding', () => {
  const fresh = {
    advisories: { count: 2, error: null, fetchedAt: '2026-09-01T11:00:00.000Z', freshness: 'fresh', revision: 'b'.repeat(40) },
    error: null,
    fetchedAt: '2026-09-01T11:00:00.000Z',
    freshness: 'fresh',
    repository: 'https://github.com/rpuls/my-own-suite',
    revision: 'b'.repeat(40),
  };

  const healthy = buildSupportBundle({ catalog: fresh, collection: healthyCollection(), now, secrets: [] }).text;
  assert.ok(healthy.includes('Nothing obviously wrong was detected'));
  assert.match(healthy, /App catalog {8}fresh at bbbbbbbbbbbb, fetched 2026-09-01T11:00:00\.000Z/u);
  assert.match(healthy, /Advisories {9}fresh, 2 published/u);

  const stale = buildSupportBundle({ catalog: { ...fresh, freshness: 'stale' }, collection: healthyCollection(), now, secrets: [] }).text;
  assert.match(stale, /The app catalog was last fetched at 2026-09-01T11:00:00\.000Z and is out of date/u);
});

// Advisories are fetched after the catalog, so a catalog error already explains
// their absence. Reporting both reads as two problems.
test('an advisory failure is reported on its own account only', () => {
  const base = { error: null, fetchedAt: '2026-09-01T11:00:00.000Z', freshness: 'fresh', repository: 'https://github.com/rpuls/my-own-suite', revision: 'b'.repeat(40) };
  const advisories = { count: null, error: { code: 'ADVISORIES_SIGNATURE_INVALID', message: 'Official advisory feed is not signed by the key this MOS release trusts.' }, fetchedAt: null, freshness: 'unavailable', revision: null };

  const alone = summarizeTrouble({ catalog: { ...base, advisories } });
  assert.equal(alone.filter((line) => line.includes('Privacy advisories could not be read')).length, 1);

  const withCatalogError = summarizeTrouble({ catalog: { ...base, advisories, error: { code: 'CATALOG_FETCH_FAILED', message: 'Official catalog request failed.' } } });
  assert.deepEqual(withCatalogError.filter((line) => line.includes('Privacy advisories could not be read')), []);
});

// Whether two apps can reach each other is not in any projection MOS stores, and
// it is the question behind both "the plugin cannot see Paperless" and "why can
// this app reach that one at all".
test('the bundle carries the network map, naming what shares each network', () => {
  const { text } = buildSupportBundle({ collection: healthyCollection(), now, secrets: [] });

  assert.match(text, /^NETWORKS$/mu);
  // A package's own containers and a plugin joined to them, under one network.
  assert.match(text, /mos-app-paperless-ngx {2}· {2}bridge\n {2}mos-app-paperless-ngx-broker\n {2}mos-app-paperless-ngx-paperless\n {2}mos-app-x-abcdef01-scan-bridge/u);
  // An app still on the default bridge is one that has not been restarted onto
  // its own network yet, which is the only place that shows.
  assert.match(text, /^bridge {2}· {2}bridge\n {2}mos-app-vaultwarden$/mu);
});

test('a bundle from a machine whose Docker could not be reached says so instead of showing an empty map', () => {
  const collection = { ...healthyCollection(), incomplete: ['networks'], networks: [] };
  const { text } = buildSupportBundle({ collection, now, secrets: [] });

  assert.match(text, /The Docker networks could not be listed\./u);
});

// "That address answers nothing" and "that address is proxied somewhere wrong"
// are the same screen to an owner, and the web server's own configuration is
// the only thing that tells them apart. A bundle that leaves it out cannot
// answer the question it was collected for.
test('the bundle carries the web server configuration, including the files that are not there', () => {
  const { text } = buildSupportBundle({ collection: healthyCollection(), now, secrets: [] });

  assert.match(text, /^WEB SERVER$/mu);
  assert.match(text, /\/etc\/caddy\/Caddyfile/u);
  assert.match(text, /reverse_proxy 127\.0\.0\.1:3100/u);
  // A missing routes file is a fact about the machine, not a failed read.
  assert.match(text, /mos-homepage-routes\.caddy\n {2}\(not present/u);
});

// An app reading an empty folder looks healthy everywhere else, so a drive that
// would not open has to be named here, with the kernel line that says why.
test('a drive its apps cannot use leads the summary, with the attach runs and kernel lines under STORAGE DRIVES', () => {
  const collection = { ...healthyCollection(), storage: { attach: '[mos-storage] drive 20C2CDDCC2CDB676 mounted; restarted 2 container(s)', kernel: 'ntfs3: sdc1: volume is dirty and "force" flag is not set!' } };
  const drives = [
    { apps: ['immich', 'jellyfin'], detail: 'ntfs3: sdc1: volume is dirty and "force" flag is not set!', fileSystem: 'ntfs', id: '20C2CDDCC2CDB676', label: 'Ext HDD', reason: 'Your apps can read this drive, but nothing can be saved to it until it is checked.', state: 'read-only' },
    { apps: [], fileSystem: 'exfat', id: '1A2B-3C4D', label: 'Spare', state: 'available' },
  ];
  const { text } = buildSupportBundle({ collection, drives, now, secrets: [] });

  assert.match(text, /• Drive Ext HDD \(used by immich, jellyfin\) needs a check\./u);
  assert.match(text, /^STORAGE DRIVES$/mu);
  assert.match(text, /^Ext HDD {2}· {2}read-only {2}· {2}ntfs {2}· {2}20C2CDDCC2CDB676$/mu);
  assert.doesNotMatch(text, /^Spare/mu);
  assert.match(text, /Drive events \(plug-ins, Eject, Check drive\):\n {2}\[mos-storage\] drive 20C2CDDCC2CDB676 mounted/u);
  assert.match(text, /Kernel lines about drives:\n {2}ntfs3: sdc1: volume is dirty/u);
});

function topicReader(collection, asked) {
  const secretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-topic-'));
  fs.mkdirSync(path.join(secretDir, 'inst-vw'));
  fs.writeFileSync(path.join(secretDir, 'inst-vw', 'ADMIN_TOKEN.secret'), 'vaultwarden-admin-token');
  const instances = [
    { displayNameSnapshot: 'Vaultwarden', id: 'inst-vw', installedAt: '2026-08-01', packageId: 'vaultwarden', packageVersion: '1.2.0', status: 'installed' },
    { displayNameSnapshot: 'Memos', id: 'inst-memos', installedAt: '2026-08-02', packageId: 'memos', packageVersion: '0.2.2', status: 'installed' },
  ];
  return (topic, app = null) => readTopic(topic, {
    agent: { collect: async (question) => { asked.push(question); return collection; } },
    app,
    secretDir,
    store: { getAddressChange: () => ({}), getAppInstances: () => instances, latestFailedAppOperation: () => null },
  });
}

test('one topic reads only the collectors it needs, and is masked like the file', async () => {
  const asked = [];
  const collection = { ...healthyCollection(), containers: [{ ...healthyCollection().containers[0], log: 'admin token vaultwarden-admin-token accepted' }] };
  const read = topicReader(collection, asked);

  const containers = await read('containers', 'vaultwarden');
  assert.deepEqual(asked, [{ app: 'vaultwarden', only: ['containers'] }]);
  assert.ok(containers.startsWith(`${'─'.repeat(74)}\nCONTAINERS\n`));
  assert.ok(!containers.includes('vaultwarden-admin-token'));
  assert.ok(containers.includes('[redacted]'));
});

test('the apps topic narrows to one app, and a topic needing no agent asks it nothing', async () => {
  const asked = [];
  const apps = await topicReader(healthyCollection(), asked)('apps', 'memos');
  assert.deepEqual(asked, []);
  assert.ok(apps.includes('Memos (memos)'));
  assert.ok(!apps.includes('Vaultwarden'));
});

test('the summary sweeps everything, and an unknown topic is refused with the real ones', async () => {
  const asked = [];
  const read = topicReader(healthyCollection(), asked);
  assert.ok((await read('summary')).includes('WHAT LOOKS WRONG'));
  assert.deepEqual(asked, [{ app: null, only: null }]);
  await assert.rejects(read('everything'), { code: 'DIAGNOSTICS_UNKNOWN_TOPIC', message: /Topics: summary, platform, host/u });
});

test('the file prints one section per topic, in the order of the topic list', () => {
  const { text } = buildSupportBundle({ collection: healthyCollection(), now });
  const titles = Object.values(TOPICS).map((topic) => topic.title);
  const positions = titles.map((title) => text.indexOf(`\n${title}\n`));
  assert.ok(positions.every((position) => position > 0));
  assert.deepEqual([...positions].sort((left, right) => left - right), positions);
});

function aiFacts({ testError = null } = {}) {
  return {
    connections: {
      clients: [{ defaultLevel: 'off', enabled: true, id: 'c1', lastUsedAt: null, levels: { 'paperless-ngx': 'see' }, name: 'Claude Code', route: 'direct' }],
      mcpUrl: 'https://home.mos.example.com/ai/mcp',
      sources: [{ error: 'MOS could not read the tools Paperless-ngx offers: refused', id: 'paperless-ngx', name: 'Paperless-ngx', running: true, token: null, tools: [] }],
    },
    services: {
      apps: [{ name: 'ONLYOFFICE', running: true, serviceId: 's1' }, { name: 'Paperless-ngx', running: true, serviceId: null }],
      services: [{ baseUrl: 'http://192.168.1.20:1234/v1', embeddingModel: null, id: 's1', keyConfigured: false, model: 'qwen3', name: 'LM Studio', place: 'home', test: { at: '2026-09-01T11:00:00.000Z', error: testError } }],
    },
    tunnel: null,
    unread: [],
  };
}

test('the AI section names each service with its last test and the apps that ask it', () => {
  const { text } = buildSupportBundle({ ai: aiFacts(), collection: healthyCollection(), now, secrets: ['x'] });
  assert.match(text, /\nAI\n/u);
  assert.match(text, /LM Studio {2}http:\/\/192\.168\.1\.20:1234\/v1 {2}\(home\)/u);
  assert.match(text, /last test 2026-09-01T11:00:00\.000Z answered/u);
  assert.match(text, /asked by ONLYOFFICE/u);
  assert.match(text, /Apps with AI features left off: Paperless-ngx/u);
  assert.match(text, /Claude Code {2}direct · on/u);
});

test('a service that failed its test is trouble only while an app asks it', () => {
  const failing = aiFacts({ testError: 'did not answer within 120 seconds' });
  assert.ok(summarizeTrouble({ ai: failing }).some((line) => line.startsWith('AI service LM Studio, which ONLYOFFICE asks, did not answer')));
  failing.services.apps[0].serviceId = null;
  assert.ok(!summarizeTrouble({ ai: failing }).some((line) => line.startsWith('AI service')));
});

test('an app whose tools cannot be read is trouble once an assistant may use it', () => {
  const facts = aiFacts();
  assert.ok(summarizeTrouble({ ai: facts }).some((line) => line.startsWith('Assistants may use Paperless-ngx, but MOS could not read')));
  facts.connections.clients[0].levels = {};
  assert.ok(!summarizeTrouble({ ai: facts }).some((line) => line.startsWith('Assistants may use')));
});

test('the ai topic asks for AI facts, and the host topic does not', async () => {
  let asked = 0;
  const context = {
    agent: { collect: async () => healthyCollection() },
    aiFacts: async () => { asked += 1; return aiFacts(); },
    secretDir: fs.mkdtempSync(path.join(os.tmpdir(), 'mos-ai-topic-')),
    store: { getAddressChange: () => ({}), getAppInstances: () => [], latestFailedAppOperation: () => null },
  };
  assert.match(await readTopic('ai', context), /asked by ONLYOFFICE/u);
  await readTopic('host', context);
  assert.equal(asked, 1);
});

test('each key in a JSON secret file is masked where a log line carries it alone', () => {
  const { redactValuesWithReport } = require('../src/redaction.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-secrets-'));
  fs.mkdirSync(path.join(root, 'ai-tunnel'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ai-tunnel', 'keys.secret'), JSON.stringify({ clientId: 'c1', gatewayKey: 'gateway-key-value-123', runtimeKey: 'sk-proj-runtime-value-456', tunnelId: 'tunnel_abc' }));
  const secrets = collectRedactionSecrets({ httpsSecretPath: path.join(root, 'nonexistent.env'), secretDir: root });
  const { text } = redactValuesWithReport('tunnel started with gateway-key-value-123 and sk-proj-runtime-value-456', secrets);
  assert.ok(!text.includes('gateway-key-value-123'));
  assert.ok(!text.includes('sk-proj-runtime-value-456'));
  fs.rmSync(root, { force: true, recursive: true });
});
