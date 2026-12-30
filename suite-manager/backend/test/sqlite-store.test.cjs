const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const {
  DATABASE_FILENAME,
  MIGRATIONS,
  SuiteManagerStore,
} = require('../src/state/suite-manager-store.cjs');

async function tempStateDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'mos-sqlite-'));
}

function owner() {
  return {
    createdAt: '2026-06-20T10:00:00.000Z',
    email: 'owner@example.com',
    name: 'Suite Owner',
    passwordHash: 'scrypt$N=16384$stored-salt$stored-password-hash',
  };
}

function session(tokenHash = 'stored-session-hash') {
  return {
    createdAt: '2026-06-20T10:00:00.000Z',
    tokenHash,
  };
}

test('fresh state creates the SQLite schema and records every migration', async () => {
  const stateDir = await tempStateDir();
  const store = new SuiteManagerStore(stateDir);
  store.close();

  const databasePath = path.join(stateDir, DATABASE_FILENAME);
  assert.equal(fs.existsSync(databasePath), true);

  const database = new DatabaseSync(databasePath, { readOnly: true });
  const tables = database.prepare(`
    SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name
  `).all().map((row) => row.name);
  const migrations = database.prepare(`
    SELECT version, name FROM schema_migrations ORDER BY version
  `).all().map(({ name, version }) => ({ name, version }));
  database.close();

  assert.deepEqual(tables, [
    'address_changes',
    'ai_activity',
    'ai_app_levels',
    'ai_clients',
    'ai_service_apps',
    'ai_services',
    'ai_tool_exceptions',
    'ai_tool_pins',
    'app_applied_runtime',
    'app_instance_config',
    'app_instance_env',
    'app_instance_folders',
    'app_instance_guides',
    'app_instances',
    'app_integrations',
    'app_operations',
    'app_service_ports',
    'app_sources',
    'homepage_checkpoints',
    'homepage_operations',
    'homepage_revisions',
    'known_browsers',
    'login_throttle',
    'owner_preferences',
    'owner_terms_acceptances',
    'owners',
    'schema_migrations',
    'security_events',
    'sessions',
    'sign_in_alert_state',
    'smtp_settings',
    'terminal_access_ends',
  ]);
  assert.deepEqual(migrations, MIGRATIONS.map(({ name, version }) => ({ name, version })));
});

test('owner preferences round-trip per key, survive restart, and belong to an owner that exists', async () => {
  const stateDir = await tempStateDir();
  let store = new SuiteManagerStore(stateDir);
  store.createOwnerAndSession(owner(), session());
  const ownerId = store.getOwner().id;

  assert.deepEqual(store.getOwnerPreferences(ownerId), {});
  store.setOwnerPreference({ at: '2026-08-30T10:00:00.000Z', key: 'technicalControls', ownerId, value: true });
  store.setOwnerPreference({ at: '2026-08-30T10:01:00.000Z', key: 'technicalControls', ownerId, value: false });
  assert.deepEqual(store.getOwnerPreferences(ownerId), { technicalControls: false });

  // The row is owner-scoped for real, not by convention.
  assert.throws(() => store.setOwnerPreference({ at: '2026-08-30T10:02:00.000Z', key: 'technicalControls', ownerId: 2, value: true }));
  store.close();

  store = new SuiteManagerStore(stateDir);
  assert.deepEqual(store.getOwnerPreferences(ownerId), { technicalControls: false });
  store.close();
});

// The address itself is not in this database — it travels with a backup and
// the address does not. What is here is the bookkeeping of one change at a
// time: which stage it reached and how it ended, never a credential.
test('an address change is bookkept one at a time, stage by stage, and never persists a token', async () => {
  const stateDir = await tempStateDir();
  const store = new SuiteManagerStore(stateDir);
  assert.deepEqual(store.getAddressChange(), { diagnostics: null, errorCode: null, finishedAt: null, result: null, stage: null, startedAt: null, status: 'never', target: null });

  const target = { baseDomain: 'mos.example.com', host: 'home.mos.example.com', kind: 'domain' };
  assert.equal(store.beginAddressChange({ at: 'one', target }), true);
  assert.equal(store.beginAddressChange({ at: 'two', target }), false, 'a second change cannot begin while one runs');
  store.advanceAddressChange({ stage: 'caddy' });
  assert.deepEqual(store.getAddressChange(), { diagnostics: null, errorCode: null, finishedAt: null, result: null, stage: 'caddy', startedAt: 'one', status: 'applying', target });
  store.completeAddressChange({ at: 'three', result: { status: 'applied' } });
  const applied = store.getAddressChange();
  assert.equal(applied.status, 'applied');
  assert.equal(applied.finishedAt, 'three');
  assert.deepEqual(applied.result, { status: 'applied' });

  assert.equal(store.beginAddressChange({ at: 'four', target: { host: 'home.10-0-0-5.local.myownsuite.org', kind: 'easy-door' } }), true);
  store.failAddressChange({ at: 'five', diagnostics: 'HTTPS could not be applied.', errorCode: 'ADDRESS_CHANGE_FAILED' });
  const failed = store.getAddressChange();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.errorCode, 'ADDRESS_CHANGE_FAILED');
  assert.equal(failed.target.kind, 'easy-door');
  assert.equal(store.beginAddressChange({ at: 'six', target }), true, 'a finished change makes way for the next');
  store.close();

  const database = new DatabaseSync(path.join(stateDir, DATABASE_FILENAME), { readOnly: true });
  const columns = database.prepare('PRAGMA table_info(address_changes)').all().map(({ name }) => name);
  const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'https_settings'").all();
  database.close();
  assert.equal(columns.some((name) => /token|caddy|domain/u.test(name)), false);
  assert.deepEqual(tables, [], 'the row that used to hold the address is gone');
});

test('security events aggregate, persist, expire, and stay hard-capped', async () => {
  const stateDir = await tempStateDir();
  let store = new SuiteManagerStore(stateDir);
  store.recordSecurityEvent({
    at: '2026-07-13T10:05:00.000Z',
    eventType: 'login-throttled',
    retryAfterSeconds: 2,
    subject: 'client-a',
  });
  store.recordSecurityEvent({
    at: '2026-07-13T10:55:00.000Z',
    eventType: 'login-throttled',
    retryAfterSeconds: 8,
    subject: 'client-a',
  });
  assert.deepEqual(store.getSecurityEventSummary({ since: '2026-07-13T00:00:00.000Z' }), {
    byType: [{ eventCount: 2, eventType: 'login-throttled', lastSeenAt: '2026-07-13T10:55:00.000Z', subjectCount: 1 }],
    eventCount: 2,
    lastSeenAt: '2026-07-13T10:55:00.000Z',
  });
  let rows = store.database.prepare('SELECT * FROM security_events').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event_count, 2);
  assert.equal(rows[0].max_retry_seconds, 8);
  store.close();

  store = new SuiteManagerStore(stateDir);
  assert.equal(store.getSecurityEventSummary({ since: '2026-07-13T00:00:00.000Z' }).eventCount, 2);
  store.recordSecurityEvent({
    at: '2026-05-01T10:00:00.000Z',
    eventType: 'login-throttled',
    retryAfterSeconds: 1,
    subject: 'expired-client',
  });
  store.recordSecurityEvent({
    at: '2026-07-13T11:00:00.000Z',
    eventType: 'login-throttled',
    maxRows: 2,
    retryAfterSeconds: 1,
    subject: 'client-b',
  });
  store.recordSecurityEvent({
    at: '2026-07-13T12:00:00.000Z',
    eventType: 'login-throttled',
    maxRows: 2,
    retryAfterSeconds: 1,
    subject: 'client-c',
  });
  rows = store.database.prepare('SELECT subject FROM security_events ORDER BY last_seen_at').all();
  assert.deepEqual(rows.map((row) => row.subject), ['client-b', 'client-c']);
  store.close();
});

// A package source has no client and no retry delay, and a summary that added it
// to a throttled sign-in would report a number that means nothing.
test('app source events count alongside sign-in throttling without borrowing its shape', async () => {
  const stateDir = await tempStateDir();
  const store = new SuiteManagerStore(stateDir);
  store.recordSecurityEvent({ at: '2026-07-13T10:05:00.000Z', eventType: 'login-throttled', retryAfterSeconds: 2, subject: 'client-a' });
  store.recordSecurityEvent({ at: '2026-07-13T10:10:00.000Z', eventType: 'app-source-candidate-rejected', subject: 'src-abcdef012345' });
  store.recordSecurityEvent({ at: '2026-07-13T10:40:00.000Z', eventType: 'app-source-candidate-rejected', subject: 'src-abcdef012345' });
  store.recordSecurityEvent({ at: '2026-07-13T10:45:00.000Z', eventType: 'app-catalog-signature-invalid', subject: 'fedcba098765' });

  assert.deepEqual(store.getSecurityEventSummary({ since: '2026-07-13T00:00:00.000Z' }), {
    byType: [
      { eventCount: 1, eventType: 'app-catalog-signature-invalid', lastSeenAt: '2026-07-13T10:45:00.000Z', subjectCount: 1 },
      { eventCount: 2, eventType: 'app-source-candidate-rejected', lastSeenAt: '2026-07-13T10:40:00.000Z', subjectCount: 1 },
      { eventCount: 1, eventType: 'login-throttled', lastSeenAt: '2026-07-13T10:05:00.000Z', subjectCount: 1 },
    ],
    eventCount: 4,
    lastSeenAt: '2026-07-13T10:45:00.000Z',
  });
  const rejected = store.database.prepare("SELECT * FROM security_events WHERE event_type = 'app-source-candidate-rejected'").all();
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].event_count, 2);
  assert.equal(rejected[0].max_retry_seconds, null);
  store.close();
});

// The enum could only grow by rebuilding the table, and a rebuild that loses the
// rows it was widening for would quietly discard the record of every sign-in
// anyone was throttled on.
test('rebuilding the security event table keeps the events recorded before it', async () => {
  const stateDir = await tempStateDir();
  const database = new DatabaseSync(path.join(stateDir, DATABASE_FILENAME));
  database.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);
  for (const migration of MIGRATIONS.filter(({ version }) => version < 12)) {
    database.exec(migration.sql);
    database.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
      .run(migration.version, migration.name, '2026-07-13T00:00:00.000Z');
  }
  database.prepare(`
    INSERT INTO security_events (
      bucket_start, event_type, client_fingerprint, event_count, max_retry_seconds, first_seen_at, last_seen_at
    ) VALUES ('2026-07-13T10:00:00.000Z', 'login-throttled', 'client-a', 4, 8, '2026-07-13T10:05:00.000Z', '2026-07-13T10:55:00.000Z')
  `).run();
  database.close();

  const upgraded = new SuiteManagerStore(stateDir);
  const rows = upgraded.database.prepare('SELECT * FROM security_events').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].subject, 'client-a');
  assert.equal(rows[0].event_count, 4);
  assert.equal(rows[0].max_retry_seconds, 8);
  // The counter keeps counting into the row the rebuild carried over.
  upgraded.recordSecurityEvent({ at: '2026-07-13T10:58:00.000Z', eventType: 'login-throttled', retryAfterSeconds: 2, subject: 'client-a' });
  assert.equal(upgraded.database.prepare('SELECT event_count FROM security_events').get().event_count, 5);
  upgraded.close();
});

test('opening a database drops the connection values a connect used to copy into the consumer', async () => {
  const stateDir = await tempStateDir();
  const database = new DatabaseSync(path.join(stateDir, DATABASE_FILENAME));
  database.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT;');
  for (const migration of MIGRATIONS.filter(({ version }) => version < 32)) {
    database.exec(migration.sql);
    database.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, '2026-12-15T00:00:00.000Z');
  }
  database.exec('PRAGMA foreign_keys = OFF;');
  const insert = database.prepare('INSERT INTO app_instance_config (instance_id, key, value_json, source, secret_ref, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
  insert.run('seafile-instance', 'integrationDocumentEditorOnlyofficeJwtSecret', null, 'system', '/state/secrets/onlyoffice-instance/jwtSecret.secret', '2026-12-15T00:00:00.000Z');
  insert.run('seafile-instance', 'integrationDocumentEditorOnlyofficeApijsUrl', '"https://onlyoffice.example.test/"', 'system', null, '2026-12-15T00:00:00.000Z');
  insert.run('seafile-instance', 'adminEmail', '"owner@example.test"', 'user', null, '2026-12-15T00:00:00.000Z');
  database.close();

  const upgraded = new SuiteManagerStore(stateDir);
  assert.deepEqual(upgraded.database.prepare('SELECT key FROM app_instance_config').all().map((row) => row.key), ['adminEmail']);
  upgraded.close();
});

test('an existing version-one database receives the named HTTPS migration', async () => {
  const stateDir = await tempStateDir();
  const databasePath = path.join(stateDir, DATABASE_FILENAME);
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
    ${MIGRATIONS[0].sql}
  `);
  database.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, ?, ?)')
    .run(MIGRATIONS[0].name, '2026-06-20T00:00:00.000Z');
  database.close();

  const upgraded = new SuiteManagerStore(stateDir);
  assert.equal(upgraded.getAddressChange().status, 'never');
  const migrations = upgraded.database.prepare('SELECT name FROM schema_migrations ORDER BY version').all();
  assert.deepEqual(migrations.map(({ name }) => name), [
    'owner-and-sessions',
    'https-settings',
    'homepage-revisions-and-operations',
    'app-package-instances',
    'app-instance-guides',
    'app-integrations',
    'security-event-buckets',
    'installed-app-package-identity',
    'app-update-operation-stages',
    'app-update-recovery-state',
    'external-app-sources',
    'security-event-subjects',
    'owner-terms-acceptance',
    'owner-preferences',
    'app-instance-owner-env',
    'smtp-settings',
    'login-throttle-persistence',
    'known-browsers-and-sign-in-alerts',
    'suite-address-changes',
    'session-expiry',
    'app-instance-folders',
    'ai-connections',
    'homepage-checkpoints',
    'ai-activity-repeats',
    'ai-services',
    'ai-client-issued-url',
    'app-awaiting-account',
    'app-source-ref',
    'app-sign-in',
    'app-applied-runtime',
    'ai-app-clients',
    'connection-values-derived',
    'app-sign-in-derived',
    'app-service-ports',
    'terminal-access-ends',
  ]);
  upgraded.close();
});

test('an owner\'s choice to turn an app\'s sign-in off or on is dropped, since the package now decides', async () => {
  const stateDir = await tempStateDir();
  const database = new DatabaseSync(path.join(stateDir, DATABASE_FILENAME));
  database.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT;');
  for (const migration of MIGRATIONS.filter(({ version }) => version <= 32)) {
    database.exec(migration.sql);
    database.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, '2026-12-01T00:00:00.000Z');
  }
  database.prepare(`
    INSERT INTO app_instances (id, package_id, package_version, display_name_snapshot, category_snapshot, manifest_digest, status, enabled, created_at, updated_at)
    VALUES ('instance-one', 'example-app', '0.1.0', 'Example App', 'tools', 'sha256:manifest', 'installed', 1, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
  `).run();
  database.prepare("INSERT INTO app_sign_in (instance_id, enabled, updated_at) VALUES ('instance-one', 0, '2026-12-02T00:00:00.000Z')").run();
  database.close();

  const upgraded = new SuiteManagerStore(stateDir);
  assert.equal(upgraded.database.prepare("SELECT 1 FROM sqlite_master WHERE name = 'app_sign_in'").get(), undefined);
  assert.equal(upgraded.getAppInstanceByPackageId('example-app').id, 'instance-one');
  upgraded.close();
});

test('a database from before applied runtimes keeps only what was applied, with no platform revision', async () => {
  const stateDir = await tempStateDir();
  const database = new DatabaseSync(path.join(stateDir, DATABASE_FILENAME));
  database.exec('PRAGMA foreign_keys = ON; CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT;');
  for (const migration of MIGRATIONS.filter(({ version }) => version <= 29)) {
    database.exec(migration.sql);
    database.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, '2026-06-20T00:00:00.000Z');
  }
  database.prepare(`
    INSERT INTO app_instances (id, package_id, package_version, display_name_snapshot, category_snapshot, manifest_digest, status, enabled, created_at, updated_at)
    VALUES ('instance-one', 'example-app', '0.1.0', 'Example App', 'tools', 'sha256:manifest', 'installed', 1, '2026-06-20T00:00:00.000Z', '2026-06-20T00:00:00.000Z')
  `).run();
  const insertProjection = database.prepare(`
    INSERT INTO app_instance_projections (instance_id, kind, content_json, digest, applied_digest, status, updated_at)
    VALUES ('instance-one', ?, '{}', ?, ?, ?, '2026-06-21T00:00:00.000Z')
  `);
  insertProjection.run('compose', 'sha256:compose', 'sha256:compose', 'applied');
  insertProjection.run('caddy', 'sha256:caddy-new', 'sha256:caddy-old', 'rendered');
  insertProjection.run('health', 'sha256:health', null, 'rendered');
  insertProjection.run('homepage', 'sha256:homepage', 'sha256:homepage', 'applied');
  database.close();

  const upgraded = new SuiteManagerStore(stateDir);
  assert.deepEqual(upgraded.getAppAppliedRuntime('instance-one'), [
    { digest: 'sha256:compose', kind: 'compose', platformRevision: null, status: 'applied', updatedAt: '2026-06-21T00:00:00.000Z' },
    { digest: 'sha256:homepage', kind: 'homepage', platformRevision: null, status: 'applied', updatedAt: '2026-06-21T00:00:00.000Z' },
  ]);
  assert.equal(upgraded.database.prepare("SELECT 1 FROM sqlite_master WHERE name = 'app_instance_projections'").get(), undefined);
  upgraded.close();
});

test('a session from before expiry existed counts as used at the upgrade, and keeps its age', async () => {
  const stateDir = await tempStateDir();
  const database = new DatabaseSync(path.join(stateDir, DATABASE_FILENAME));
  database.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);
  for (const migration of MIGRATIONS.filter(({ version }) => version < 20)) {
    database.exec(migration.sql);
    database.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
      .run(migration.version, migration.name, '2026-09-01T00:00:00.000Z');
  }
  database.prepare("INSERT INTO owners (id, name, email, password_hash, created_at) VALUES (1, 'Suite Owner', 'owner@example.com', 'hash', '2026-06-20T10:00:00.000Z')").run();
  database.prepare("INSERT INTO sessions (owner_id, token_hash, created_at) VALUES (1, 'old-session-hash', '2026-09-01T10:00:00.000Z')").run();
  database.close();

  const upgradedAt = new Date(Date.now() - 1000).toISOString();
  const upgraded = new SuiteManagerStore(stateDir);
  const live = upgraded.findLiveSession({ createdAfter: '2026-07-01T00:00:00.000Z', seenAfter: upgradedAt, tokenHash: 'old-session-hash' });
  assert.match(live.lastSeenAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u);
  assert.equal(upgraded.findLiveSession({ createdAfter: '2026-09-01T10:00:00.000Z', seenAfter: upgradedAt, tokenHash: 'old-session-hash' }), null);
  upgraded.close();
});

test('existing app rows migrate without inventing package source identity', async () => {
  const stateDir = await tempStateDir();
  const database = new DatabaseSync(path.join(stateDir, DATABASE_FILENAME));
  database.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);
  for (const migration of MIGRATIONS.filter(({ version }) => version < 8)) {
    database.exec(migration.sql);
    database.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
      .run(migration.version, migration.name, '2026-07-13T00:00:00.000Z');
  }
  database.prepare(`
    INSERT INTO app_instances (
      id, package_id, package_version, manifest_digest, status, enabled,
      display_name_snapshot, category_snapshot, created_at, updated_at, installed_at
    ) VALUES (?, ?, ?, ?, 'installed', 1, ?, ?, ?, ?, ?)
  `).run('legacy-instance', 'example-app', '0.1.0', 'sha256:legacy-manifest', 'Example App', 'tools', 'one', 'one', 'one');
  database.close();

  const upgraded = new SuiteManagerStore(stateDir);
  const instance = upgraded.getAppInstanceByPackageId('example-app');
  assert.equal(instance.packageDigest, null);
  assert.equal(instance.snapshotPath, null);
  assert.equal(instance.updateRecoveryState, 'none');
  assert.equal(instance.sourceKind, null);
  assert.equal(instance.sourceRevision, null);
  assert.equal(instance.privacyStatus, null);
  upgraded.close();
});

test('app instance state stays package-generic and stores projection digests', async () => {
  const store = new SuiteManagerStore(await tempStateDir());
  const at = '2026-06-27T10:00:00.000Z';
  store.installAppInstance({
    at,
    instance: {
      categorySnapshot: 'tools',
      displayNameSnapshot: 'Example App',
      id: 'instance-one',
      manifestDigest: 'sha256:manifest',
      packageDigest: `sha256:${'a'.repeat(64)}`,
      packageId: 'example-app',
      packageVersion: '0.1.0',
      privacy: { posture: 'privacy-configured', reviewedAt: '2026-06-26T10:00:00.000Z', status: 'reviewed' },
      snapshotPath: '/var/lib/mos/app-packages/instance-one/installed',
      source: {
        kind: 'official-git',
        path: 'apps/example-app',
        repository: 'https://github.com/rpuls/my-own-suite',
        revision: '0123456789abcdef0123456789abcdef01234567',
        trust: 'mos-reviewed',
      },
    },
    operationId: 'operation-one',
    request: { dryRunOnly: true },
  });

  const instance = store.getAppInstanceByPackageId('example-app');
  assert.equal(instance.status, 'installed');
  assert.equal(instance.enabled, true);
  assert.equal(instance.manifestDigest, 'sha256:manifest');
  assert.equal(instance.packageDigest, `sha256:${'a'.repeat(64)}`);
  assert.equal(instance.packageVersion, '0.1.0');
  assert.equal(instance.snapshotPath, '/var/lib/mos/app-packages/instance-one/installed');
  assert.equal(instance.sourceKind, 'official-git');
  assert.equal(instance.sourceTrust, 'mos-reviewed');
  assert.equal(instance.sourceRevision, '0123456789abcdef0123456789abcdef01234567');
  assert.equal(instance.privacyStatus, 'reviewed');
  assert.equal(instance.privacyPosture, 'privacy-configured');

  assert.deepEqual(store.getAppAppliedRuntime(instance.id), []);

  store.applyAppProjections({
    applied: [{ digest: 'sha256:compose', kind: 'compose' }, { digest: 'sha256:caddy', kind: 'caddy' }],
    at: '2026-06-27T10:05:00.000Z',
    instanceId: instance.id,
    operationId: 'operation-two',
    platformRevision: 'a'.repeat(40),
    request: { target: 'runtime' },
  });
  assert.deepEqual(store.getAppAppliedRuntime(instance.id).map(({ digest, kind, platformRevision, status }) => ({ digest, kind, platformRevision, status })), [
    { digest: 'sha256:caddy', kind: 'caddy', platformRevision: 'a'.repeat(40), status: 'applied' },
    { digest: 'sha256:compose', kind: 'compose', platformRevision: 'a'.repeat(40), status: 'applied' },
  ]);

  const columns = store.database.prepare('PRAGMA table_info(app_instances)').all().map(({ name }) => name);
  assert.equal(columns.some((name) => /stirling|seafile|immich|vaultwarden/u.test(name)), false);
  store.close();
});

test('app update operations persist digest-bound stages and reject overlap', async () => {
  const store = new SuiteManagerStore(await tempStateDir());
  const at = '2026-07-14T10:00:00.000Z';
  store.installAppInstance({
    at,
    instance: {
      categorySnapshot: 'tools', displayNameSnapshot: 'Example', id: 'update-instance',
      manifestDigest: 'sha256:manifest', packageDigest: `sha256:${'a'.repeat(64)}`,
      packageId: 'update-example', packageVersion: '1.0.0', privacy: { posture: 'review-required', reviewedAt: null, status: 'review-required' },
      snapshotPath: '/var/lib/mos/app-packages/update-instance/installed',
      source: { kind: 'official-git', path: 'apps/update-example', repository: 'https://github.com/rpuls/my-own-suite', revision: 'a'.repeat(40), trust: 'mos-reviewed' },
    },
    operationId: 'install-update-instance',
  });
  store.beginAppUpdate({ at, candidateDigest: `sha256:${'b'.repeat(64)}`, expectedInstalledDigest: `sha256:${'a'.repeat(64)}`, instanceId: 'update-instance', operationId: 'update-one' });
  assert.throws(() => store.beginAppUpdate({ at, candidateDigest: `sha256:${'c'.repeat(64)}`, expectedInstalledDigest: `sha256:${'a'.repeat(64)}`, instanceId: 'update-instance', operationId: 'update-two' }), /APP_UPDATE_ALREADY_RUNNING/u);
  assert.equal(store.advanceAppUpdate({ instanceId: 'update-instance', operationId: 'update-one', stage: 'candidate-staged' }).stage, 'candidate-staged');
  store.close();

  const reopened = new SuiteManagerStore(store.stateDir);
  const operation = reopened.getAppOperation('update-one');
  assert.equal(operation.status, 'running');
  assert.equal(operation.stage, 'candidate-staged');
  assert.equal(operation.expectedInstalledDigest, `sha256:${'a'.repeat(64)}`);
  assert.equal(operation.candidateDigest, `sha256:${'b'.repeat(64)}`);
  reopened.failAppUpdate({ at, diagnostics: 'Suite Manager restarted while this update was running.', errorCode: 'APP_UPDATE_INTERRUPTED', instanceId: 'update-instance', operationId: 'update-one', stage: 'recovery-required' });
  assert.equal(reopened.getAppOperation('update-one').status, 'failed');
  assert.equal(reopened.latestFailedAppOperation('update-instance').diagnostics, 'Suite Manager restarted while this update was running.');
  reopened.close();
});

test('app health refresh records validation operations and projection truth', async () => {
  const store = new SuiteManagerStore(await tempStateDir());
  const at = '2026-06-27T10:00:00.000Z';
  store.installAppInstance({
    at,
    instance: {
      categorySnapshot: 'tools',
      displayNameSnapshot: 'Example App',
      id: 'instance-one',
      manifestDigest: 'sha256:manifest',
      packageId: 'example-app',
      packageVersion: '0.1.0',
    },
    operationId: 'operation-one',
    request: { dryRunOnly: true },
  });
  const health = () => store.getAppAppliedRuntime('instance-one').map(({ digest, kind, platformRevision, status }) => ({ digest, kind, platformRevision, status }));

  store.recordAppHealthCheck({
    at: '2026-06-27T10:05:00.000Z',
    digest: 'sha256:health',
    errorCode: 'APP_HEALTH_FAILED',
    healthy: false,
    instanceId: 'instance-one',
    operationId: 'operation-two',
    platformRevision: 'a'.repeat(40),
    request: { target: 'health' },
  });
  assert.deepEqual(health(), [{ digest: 'sha256:health', kind: 'health', platformRevision: 'a'.repeat(40), status: 'failed' }]);

  store.recordAppHealthCheck({
    at: '2026-06-27T10:06:00.000Z',
    digest: 'sha256:health-next',
    healthy: true,
    instanceId: 'instance-one',
    operationId: 'operation-three',
    platformRevision: 'b'.repeat(40),
    request: { target: 'health' },
  });
  assert.deepEqual(health(), [{ digest: 'sha256:health-next', kind: 'health', platformRevision: 'b'.repeat(40), status: 'applied' }]);

  store.recordAppHealthCheck({
    at: '2026-06-27T10:07:00.000Z',
    digest: 'sha256:health-latest',
    errorCode: 'APP_HEALTH_FAILED',
    healthy: false,
    instanceId: 'instance-one',
    operationId: 'operation-four',
    platformRevision: 'c'.repeat(40),
    request: { target: 'health' },
  });
  assert.deepEqual(health(), [{ digest: 'sha256:health-next', kind: 'health', platformRevision: 'b'.repeat(40), status: 'failed' }]);

  const operations = store.database.prepare(`
    SELECT error_code AS errorCode, kind, status FROM app_operations WHERE kind = 'validate' ORDER BY started_at
  `).all().map((row) => ({ errorCode: row.errorCode, kind: row.kind, status: row.status }));
  assert.deepEqual(operations, [
    { errorCode: 'APP_HEALTH_FAILED', kind: 'validate', status: 'failed' },
    { errorCode: null, kind: 'validate', status: 'succeeded' },
    { errorCode: 'APP_HEALTH_FAILED', kind: 'validate', status: 'failed' },
  ]);
  store.close();
});

test('app lifecycle transitions preserve stopped app metadata and delete state on uninstall', async () => {
  const store = new SuiteManagerStore(await tempStateDir());
  const at = '2026-06-27T10:00:00.000Z';
  store.installAppInstance({
    at,
    config: [
      {
        fingerprint: 'sha256:secret',
        key: 'adminToken',
        redactedLabel: 'Generated token',
        secretRef: '/state/app-secrets/instance-one/adminToken.secret',
        source: 'generated',
      },
    ],
    instance: {
      categorySnapshot: 'tools',
      displayNameSnapshot: 'Example App',
      id: 'instance-one',
      manifestDigest: 'sha256:manifest',
      packageId: 'example-app',
      packageVersion: '0.1.0',
    },
    operationId: 'operation-one',
    request: { dryRunOnly: true },
  });
  store.applyAppProjections({
    applied: [
      { digest: 'sha256:compose', kind: 'compose' },
      { digest: 'sha256:caddy', kind: 'caddy' },
      { digest: 'sha256:health', kind: 'health' },
    ],
    at: '2026-06-27T10:01:00.000Z',
    instanceId: 'instance-one',
    operationId: 'operation-two',
    request: { target: 'runtime' },
  });
  store.applyAppProjections({
    applied: [{ digest: 'sha256:homepage', kind: 'homepage' }],
    at: '2026-06-27T10:02:00.000Z',
    instanceId: 'instance-one',
    operationId: 'operation-three',
    request: { target: 'homepage' },
  });

  store.markAppDisabled({
    at: '2026-06-27T10:03:00.000Z',
    instanceId: 'instance-one',
    operationId: 'operation-four',
    request: { preserveData: true },
  });
  let instance = store.getAppInstanceByPackageId('example-app');
  assert.equal(instance.status, 'disabled');
  assert.equal(instance.enabled, false);
  assert.deepEqual(store.getAppConfig('instance-one').map(({ fingerprint, key, secret, secretRef }) => ({ fingerprint, key, secret, secretRef })), [
    { fingerprint: 'sha256:secret', key: 'adminToken', secret: true, secretRef: '/state/app-secrets/instance-one/adminToken.secret' },
  ]);
  assert.deepEqual(store.getAppAppliedRuntime('instance-one').map(({ digest, kind, status }) => ({ digest, kind, status })), [
    { digest: 'sha256:caddy', kind: 'caddy', status: 'applied' },
    { digest: 'sha256:homepage', kind: 'homepage', status: 'applied' },
  ]);

  store.markAppEnabled({
    at: '2026-06-27T10:04:00.000Z',
    instanceId: 'instance-one',
    operationId: 'operation-five',
    request: { target: 'runtime' },
  });
  instance = store.getAppInstanceByPackageId('example-app');
  assert.equal(instance.status, 'installed');
  assert.equal(instance.enabled, true);

  store.deleteAppInstance({
    instanceId: 'instance-one',
  });
  instance = store.getAppInstanceByPackageId('example-app');
  assert.equal(instance, null);
  assert.equal(store.getAppConfig('instance-one').length, 0);
  assert.equal(store.getAppAppliedRuntime('instance-one').length, 0);

  const operations = store.database.prepare(`
    SELECT kind, status FROM app_operations WHERE kind IN ('disable', 'enable', 'uninstall') ORDER BY started_at
  `).all().map((row) => ({ kind: row.kind, status: row.status }));
  assert.deepEqual(operations, []);
  store.close();
});

test('app guide state is persisted per app instance', async () => {
  const store = new SuiteManagerStore(await tempStateDir());
  const at = '2026-06-27T10:00:00.000Z';
  store.installAppInstance({
    at,
    instance: {
      categorySnapshot: 'office',
      displayNameSnapshot: 'Example App',
      id: 'instance-one',
      manifestDigest: 'sha256:manifest',
      packageId: 'example-app',
      packageVersion: '0.1.0',
    },
    operationId: 'operation-one',
    request: { dryRunOnly: true },
  });

  assert.equal(store.getAppGuideState('instance-one'), null);
  let guide = store.setAppGuideStatus({
    at: '2026-06-27T10:01:00.000Z',
    instanceId: 'instance-one',
    status: 'viewed',
  });
  assert.equal(guide.status, 'viewed');
  assert.equal(guide.firstViewedAt, '2026-06-27T10:01:00.000Z');
  assert.equal(guide.completedAt, null);

  guide = store.setAppGuideStatus({
    at: '2026-06-27T10:02:00.000Z',
    instanceId: 'instance-one',
    status: 'completed',
  });
  assert.equal(guide.status, 'completed');
  assert.equal(guide.firstViewedAt, '2026-06-27T10:01:00.000Z');
  assert.equal(guide.completedAt, '2026-06-27T10:02:00.000Z');
  assert.equal(guide.manifestDigest, 'sha256:manifest');
  store.close();
});

test('owner and initial session creation rolls back as one atomic operation', async () => {
  const store = new SuiteManagerStore(await tempStateDir());

  assert.throws(() => store.createOwnerAndSession(owner(), session(null)), /NOT NULL constraint failed/);
  assert.equal(store.getOwner(), null);
  store.close();
});

test('database constraints enforce one owner account', async () => {
  const store = new SuiteManagerStore(await tempStateDir());
  store.createOwnerAndSession(owner(), session());

  assert.throws(
    () => store.database.prepare(`
      INSERT INTO owners (id, name, email, password_hash, created_at)
      VALUES (2, 'Other', 'other@example.com', 'hash', 'now')
    `).run(),
    /CHECK constraint failed/,
  );
  store.close();
});

test('external sources persist separately and removing one never uninstalls its snapshot', async () => {
  const store = new SuiteManagerStore(await tempStateDir());
  const record = {
    addedAt: '2026-07-15T10:00:00.000Z',
    catalogPath: 'apps',
    id: 'src-abc123def456',
    kind: 'external-git',
    publisher: 'community',
    repository: 'https://code.example/community/apps',
    revision: null,
    signature: null,
    status: 'active',
    statusReason: null,
    trust: 'unverified',
    updatedAt: '2026-07-15T10:00:00.000Z',
  };
  store.insertAppSource(record);
  assert.deepEqual(store.listAppSources().map((source) => source.id), ['src-abc123def456']);

  store.installAppInstance({
    at: '2026-07-15T10:05:00.000Z',
    instance: {
      categorySnapshot: 'tools',
      displayNameSnapshot: 'Community Notes',
      id: 'x-abc123de-community-notes',
      manifestDigest: 'sha256:manifest',
      packageDigest: `sha256:${'c'.repeat(64)}`,
      packageId: 'community-notes',
      packageVersion: '1.0.0',
      snapshotPath: '/var/lib/mos/app-packages/x-abc123de-community-notes/installed',
      source: { kind: 'external-git', path: 'apps/community-notes', repository: 'https://code.example/community/apps', revision: '89abcdef0123456789abcdef0123456789abcdef', trust: 'unverified' },
    },
    operationId: 'operation-external-one',
    request: { dryRunOnly: true },
  });

  const resolved = store.updateAppSourceRevision({ at: '2026-07-15T10:06:00.000Z', id: record.id, revision: '89abcdef0123456789abcdef0123456789abcdef' });
  assert.equal(resolved.revision, '89abcdef0123456789abcdef0123456789abcdef');

  const removed = store.updateAppSourceStatus({ at: '2026-07-15T10:10:00.000Z', id: record.id, status: 'removed', statusReason: 'Removed by owner.' });
  assert.equal(removed.status, 'removed');
  assert.equal(store.getAppSource(record.id).statusReason, 'Removed by owner.');

  const instance = store.getAppInstanceByPackageId('community-notes');
  assert.equal(instance.status, 'installed');
  assert.equal(instance.sourceTrust, 'unverified');
  store.close();
});

async function storeWithInstalledApp() {
  const store = new SuiteManagerStore(await tempStateDir());
  store.installAppInstance({
    at: '2026-09-01T10:00:00.000Z',
    instance: {
      categorySnapshot: 'tools',
      displayNameSnapshot: 'Example App',
      id: 'instance-one',
      manifestDigest: 'sha256:manifest',
      packageDigest: `sha256:${'a'.repeat(64)}`,
      packageId: 'example-app',
      packageVersion: '0.1.0',
      privacy: { posture: 'privacy-configured', reviewedAt: '2026-08-30T10:00:00.000Z', status: 'reviewed' },
      snapshotPath: '/var/lib/mos/app-packages/instance-one/installed',
      source: {
        kind: 'official-git',
        path: 'apps/example-app',
        repository: 'https://github.com/rpuls/my-own-suite',
        revision: '0123456789abcdef0123456789abcdef01234567',
        trust: 'mos-reviewed',
      },
    },
    operationId: 'operation-install',
    request: {},
  });
  return store;
}

test('a failed app operation records the reason instead of discarding it', async () => {
  const store = await storeWithInstalledApp();
  const recorded = store.recordFailedAppOperation({
    at: '2026-09-01T10:05:00.000Z',
    diagnostics: 'The app image could not be built.\n\nDetails:\n- no space left on device',
    errorCode: 'APP_BUILD_FAILED',
    instanceId: 'instance-one',
    kind: 'apply',
    operationId: 'operation-failed',
    request: { packageId: 'example-app', target: 'runtime' },
  });

  assert.equal(recorded.status, 'failed');
  assert.equal(recorded.errorCode, 'APP_BUILD_FAILED');
  assert.match(recorded.diagnostics, /no space left on device/u);
  assert.equal(store.getAppOperation('operation-failed').diagnostics, recorded.diagnostics);
  store.close();
});

test('the latest failure is reported only while it is still the last word on the app', async () => {
  const store = await storeWithInstalledApp();
  store.recordFailedAppOperation({
    at: '2026-09-01T10:05:00.000Z',
    diagnostics: 'The app container could not be started.',
    errorCode: 'APP_RUN_FAILED',
    instanceId: 'instance-one',
    kind: 'apply',
    operationId: 'operation-failed',
    request: {},
  });
  assert.equal(store.latestFailedAppOperation('instance-one').errorCode, 'APP_RUN_FAILED');

  // A successful apply after the failure means the owner already fixed it, and
  // a screen that kept showing the old reason would be reporting a live problem.
  store.applyAppProjections({
    applied: [{ digest: 'sha256:compose', kind: 'compose' }],
    at: '2026-09-01T10:10:00.000Z',
    instanceId: 'instance-one',
    operationId: 'operation-recovered',
    request: { target: 'runtime' },
  });
  assert.equal(store.latestFailedAppOperation('instance-one'), null);
  store.close();
});

test('an app with no failure on record reports none', async () => {
  const store = await storeWithInstalledApp();
  assert.equal(store.latestFailedAppOperation('instance-one'), null);
  store.close();
});

test('assistants, their levels, exceptions and activity keep every row through the app-client rebuild', async () => {
  const stateDir = await tempStateDir();
  const database = new DatabaseSync(path.join(stateDir, DATABASE_FILENAME));
  database.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT;');
  database.exec('PRAGMA foreign_keys = ON;');
  for (const migration of MIGRATIONS.filter(({ version }) => version < 31)) {
    database.exec(migration.sql);
    database.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, '2026-12-01T00:00:00.000Z');
  }
  const at = '2026-12-01T10:00:00.000Z';
  database.prepare("INSERT INTO ai_clients (id, name, preset, route, token_hash, default_level, created_at, issued_url) VALUES ('c1', 'Claude', 'claude', 'direct', 'h1', 'see', ?, 'https://home.example.net/ai/mcp')").run(at);
  database.prepare("INSERT INTO ai_clients (id, name, preset, route, token_hash, created_at) VALUES ('c2', 'ChatGPT', 'chatgpt', 'tunnel', 'h2', ?)").run(at);
  database.prepare("INSERT INTO ai_app_levels (client_id, source, level, updated_at) VALUES ('c1', 'memos', 'act', ?)").run(at);
  database.prepare("INSERT INTO ai_tool_exceptions (client_id, tool, allowed, updated_at) VALUES ('c1', 'memos_memo_delete', 0, ?)").run(at);
  database.prepare("INSERT INTO ai_activity (at, last_at, client_id, client_name, method, outcome, duration_ms) VALUES (?, ?, 'c1', 'Claude', 'tools/call', 'ok', 3)").run(at, at);
  database.close();

  const upgraded = new SuiteManagerStore(stateDir);
  const count = (table) => upgraded.database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  assert.deepEqual([count('ai_clients'), count('ai_app_levels'), count('ai_tool_exceptions'), count('ai_activity')], [2, 1, 1, 1]);
  assert.deepEqual({ ...upgraded.database.prepare("SELECT default_level, issued_url, instance_id FROM ai_clients WHERE id = 'c1'").get() }, { default_level: 'see', instance_id: null, issued_url: 'https://home.example.net/ai/mcp' });
  assert.equal(upgraded.database.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.throws(() => upgraded.database.prepare("INSERT INTO ai_clients (id, name, preset, route, token_hash, created_at) VALUES ('c3', 'App', 'app', 'app', 'h3', ?)").run(at), /CHECK/u);
  upgraded.close();
});

test('two apps that want one loopback port each hold a different one, kept until uninstall', async () => {
  const store = new SuiteManagerStore(await tempStateDir());
  const span = { base: 18000, span: 1000 };
  const install = (id) => store.installAppInstance({
    at: '2026-12-28T10:00:00.000Z',
    instance: { categorySnapshot: 'tools', displayNameSnapshot: id, id, manifestDigest: 'sha256:m', packageId: id, packageVersion: '0.1.0' },
    operationId: `op-${id}`,
  });
  install('first');
  install('second');

  assert.deepEqual([...store.appServicePorts('first', new Map([['web', 18999]]), span)], [['web', 18999]]);
  assert.deepEqual([...store.appServicePorts('second', new Map([['web', 18999], ['api', 18999]]), span)], [['web', 18000], ['api', 18001]]);
  assert.deepEqual([...store.appServicePorts('second', new Map([['web', 18500]]), span)], [['web', 18000]]);

  store.deleteAppInstance({ instanceId: 'first' });
  install('third');
  assert.deepEqual([...store.appServicePorts('third', new Map([['web', 18999]]), span)], [['web', 18999]]);

  store.moveAppServicePort('third', 18999, span);
  assert.deepEqual([...store.appServicePorts('third', new Map([['web', 18999]]), span)], [['web', 18002]]);
  store.moveAppServicePort('third', 18500, span);
  assert.deepEqual([...store.appServicePorts('third', new Map([['web', 18999]]), span)], [['web', 18002]]);
});
