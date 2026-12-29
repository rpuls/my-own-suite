const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { CodedError } = require('../../../../shared/coded-error.cjs');

const DATABASE_FILENAME = 'suite-manager.sqlite';

const MIGRATIONS = [
  {
    name: 'owner-and-sessions',
    sql: `
      CREATE TABLE owners (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE sessions (
        id INTEGER PRIMARY KEY,
        owner_id INTEGER NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        FOREIGN KEY (owner_id) REFERENCES owners(id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX sessions_owner_id_idx ON sessions(owner_id);
    `,
    version: 1,
  },
  {
    name: 'https-settings',
    sql: `
      CREATE TABLE https_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        base_domain TEXT,
        tls_mode TEXT NOT NULL DEFAULT 'off' CHECK (tls_mode IN ('off', 'cloudflare-dns01')),
        acme_email TEXT,
        provider TEXT CHECK (provider IS NULL OR provider = 'cloudflare'),
        configured_at TEXT,
        updated_at TEXT NOT NULL,
        pending_base_domain TEXT,
        pending_acme_email TEXT,
        last_apply_status TEXT NOT NULL DEFAULT 'never' CHECK (last_apply_status IN ('never', 'applying', 'applied', 'failed')),
        last_apply_at TEXT,
        last_apply_error_code TEXT,
        last_apply_diagnostics TEXT
      ) STRICT;

      INSERT INTO https_settings (id, updated_at) VALUES (1, CURRENT_TIMESTAMP);
    `,
    version: 2,
  },
  {
    name: 'homepage-revisions-and-operations',
    sql: `
      CREATE TABLE homepage_revisions (
        file TEXT PRIMARY KEY,
        revision TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE homepage_operations (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('applying', 'applied', 'failed')),
        file TEXT,
        revision TEXT,
        error_code TEXT,
        started_at TEXT NOT NULL,
        completed_at TEXT
      ) STRICT;
    `,
    version: 3,
  },
  {
    name: 'app-package-instances',
    sql: `
      CREATE TABLE app_instances (
        id TEXT PRIMARY KEY,
        package_id TEXT NOT NULL UNIQUE,
        package_version TEXT NOT NULL,
        manifest_digest TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('installing', 'installed', 'disabled', 'failed', 'uninstalling', 'uninstalled', 'needs-config')),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        display_name_snapshot TEXT NOT NULL,
        category_snapshot TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        installed_at TEXT
      ) STRICT;

      CREATE INDEX app_instances_package_id_idx ON app_instances(package_id);

      CREATE TABLE app_instance_config (
        instance_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT,
        source TEXT NOT NULL CHECK (source IN ('user', 'generated', 'default', 'system')),
        secret_ref TEXT,
        redacted_label TEXT,
        fingerprint TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (instance_id, key),
        FOREIGN KEY (instance_id) REFERENCES app_instances(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE app_instance_projections (
        instance_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('compose', 'caddy', 'homepage', 'env', 'health', 'backup')),
        content_json TEXT NOT NULL,
        digest TEXT NOT NULL,
        applied_digest TEXT,
        status TEXT NOT NULL CHECK (status IN ('rendered', 'applied', 'failed')),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (instance_id, kind),
        FOREIGN KEY (instance_id) REFERENCES app_instances(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE app_operations (
        id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('install', 'apply', 'disable', 'enable', 'uninstall', 'update', 'validate')),
        status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
        error_code TEXT,
        diagnostics TEXT,
        request_json TEXT,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        FOREIGN KEY (instance_id) REFERENCES app_instances(id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX app_operations_instance_id_idx ON app_operations(instance_id);
    `,
    version: 4,
  },
  {
    name: 'app-instance-guides',
    sql: `
      CREATE TABLE app_instance_guides (
        instance_id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('not-started', 'viewed', 'completed', 'skipped')),
        manifest_digest TEXT NOT NULL,
        first_viewed_at TEXT,
        completed_at TEXT,
        skipped_at TEXT,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (instance_id) REFERENCES app_instances(id) ON DELETE CASCADE
      ) STRICT;
    `,
    version: 5,
  },
  {
    name: 'app-integrations',
    sql: `
      CREATE TABLE app_integrations (
        id TEXT PRIMARY KEY,
        provider_instance_id TEXT NOT NULL,
        consumer_instance_id TEXT NOT NULL,
        provider_capability_id TEXT NOT NULL,
        consumer_integration_slot TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('planned', 'applying', 'active', 'degraded', 'disabled', 'removing', 'removed', 'failed')),
        desired_projection_digest TEXT,
        last_applied_projection_digest TEXT,
        consumed_export_digest TEXT,
        last_error_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (provider_instance_id, consumer_instance_id, provider_capability_id, consumer_integration_slot),
        FOREIGN KEY (provider_instance_id) REFERENCES app_instances(id) ON DELETE CASCADE,
        FOREIGN KEY (consumer_instance_id) REFERENCES app_instances(id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX app_integrations_provider_idx ON app_integrations(provider_instance_id);
      CREATE INDEX app_integrations_consumer_idx ON app_integrations(consumer_instance_id);
    `,
    version: 6,
  },
  {
    name: 'security-event-buckets',
    sql: `
      CREATE TABLE security_events (
        bucket_start TEXT NOT NULL,
        event_type TEXT NOT NULL CHECK (event_type IN ('login-throttled')),
        client_fingerprint TEXT NOT NULL,
        event_count INTEGER NOT NULL CHECK (event_count > 0),
        max_retry_seconds INTEGER NOT NULL CHECK (max_retry_seconds > 0),
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        PRIMARY KEY (bucket_start, event_type, client_fingerprint)
      ) STRICT;

      CREATE INDEX security_events_last_seen_idx ON security_events(last_seen_at);
    `,
    version: 7,
  },
  // The CHECK constraints below (and in `external-app-sources`) admit values the
  // code no longer produces: source kind `local`, trust `publisher-signed`,
  // privacy_status `invalidated`, source status `key-rotated`. They are
  // intentionally left permissive. A CHECK only constrains what is written, the
  // validators in package-contracts/external-source-registry are what actually
  // decide that, and none of them can emit these values — so a permissive CHECK
  // admits nothing. Tightening one means rebuilding the table in a new
  // migration, which is real risk bought for no enforcement.
  {
    name: 'installed-app-package-identity',
    sql: `
      ALTER TABLE app_instances ADD COLUMN package_digest TEXT;
      ALTER TABLE app_instances ADD COLUMN source_kind TEXT CHECK (source_kind IS NULL OR source_kind IN ('official-git', 'external-git', 'local'));
      ALTER TABLE app_instances ADD COLUMN source_repository TEXT;
      ALTER TABLE app_instances ADD COLUMN source_path TEXT;
      ALTER TABLE app_instances ADD COLUMN source_revision TEXT;
      ALTER TABLE app_instances ADD COLUMN source_trust TEXT CHECK (source_trust IS NULL OR source_trust IN ('mos-reviewed', 'publisher-signed', 'unverified'));
      ALTER TABLE app_instances ADD COLUMN snapshot_path TEXT;
      ALTER TABLE app_instances ADD COLUMN snapshot_state TEXT NOT NULL DEFAULT 'legacy-unmigrated' CHECK (snapshot_state IN ('legacy-unmigrated', 'installed', 'needs-package-recovery'));
      ALTER TABLE app_instances ADD COLUMN privacy_status TEXT CHECK (privacy_status IS NULL OR privacy_status IN ('reviewed', 'review-required', 'invalidated', 'unverified'));
      ALTER TABLE app_instances ADD COLUMN privacy_posture TEXT;
      ALTER TABLE app_instances ADD COLUMN privacy_reviewed_at TEXT;
    `,
    version: 8,
  },
  {
    name: 'app-update-operation-stages',
    sql: `
      ALTER TABLE app_operations ADD COLUMN stage TEXT;
      ALTER TABLE app_operations ADD COLUMN expected_installed_digest TEXT;
      ALTER TABLE app_operations ADD COLUMN candidate_digest TEXT;
      CREATE INDEX app_operations_active_update_idx ON app_operations(instance_id, kind, status);
    `,
    version: 9,
  },
  {
    name: 'app-update-recovery-state',
    sql: `
      ALTER TABLE app_instances ADD COLUMN update_recovery_state TEXT NOT NULL DEFAULT 'none'
        CHECK (update_recovery_state IN ('none', 'retry-safe', 'rollback-required', 'commit-required'));
      ALTER TABLE app_instances ADD COLUMN update_recovery_error TEXT;
    `,
    version: 10,
  },
  {
    name: 'external-app-sources',
    sql: `
      CREATE TABLE app_sources (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('external-git', 'local')),
        repository TEXT NOT NULL,
        catalog_path TEXT NOT NULL DEFAULT 'apps',
        revision TEXT,
        publisher TEXT,
        signature TEXT,
        trust TEXT NOT NULL CHECK (trust IN ('publisher-signed', 'unverified')),
        status TEXT NOT NULL DEFAULT 'active'
          CHECK (status IN ('active', 'unavailable', 'key-rotated', 'compromised', 'removed')),
        status_reason TEXT,
        added_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX app_sources_status_idx ON app_sources(status);
    `,
    version: 11,
  },
  {
    // The table was shaped around the only event that existed: a throttled
    // sign-in, which always has a client and always has a retry delay. A package
    // source serving something the gate refused has neither, so the columns are
    // generalised rather than bent — `subject` is whatever the event is about,
    // and a retry delay is now optional. SQLite cannot widen a CHECK in place,
    // so the enum can only grow by rebuilding the table around the existing rows.
    name: 'security-event-subjects',
    sql: `
      CREATE TABLE security_events_rebuilt (
        bucket_start TEXT NOT NULL,
        event_type TEXT NOT NULL CHECK (event_type IN (
          'login-throttled',
          'app-source-candidate-rejected',
          'app-source-download-throttled',
          'app-catalog-refresh-failed',
          'app-catalog-signature-invalid'
        )),
        subject TEXT NOT NULL,
        event_count INTEGER NOT NULL CHECK (event_count > 0),
        max_retry_seconds INTEGER CHECK (max_retry_seconds IS NULL OR max_retry_seconds > 0),
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        PRIMARY KEY (bucket_start, event_type, subject)
      ) STRICT;

      INSERT INTO security_events_rebuilt (
        bucket_start, event_type, subject, event_count, max_retry_seconds, first_seen_at, last_seen_at
      )
      SELECT bucket_start, event_type, client_fingerprint, event_count, max_retry_seconds, first_seen_at, last_seen_at
      FROM security_events;

      DROP TABLE security_events;
      ALTER TABLE security_events_rebuilt RENAME TO security_events;

      CREATE INDEX security_events_last_seen_idx ON security_events(last_seen_at);
    `,
    version: 12,
  },
  {
    // Owner acceptance of the MOS terms, recorded once per terms version. The
    // row is the acceptance itself, so an owner who accepted an older version
    // is asked again rather than silently carried forward.
    name: 'owner-terms-acceptance',
    sql: `
      CREATE TABLE owner_terms_acceptances (
        terms_version TEXT PRIMARY KEY,
        accepted_at TEXT NOT NULL
      ) STRICT;
    `,
    version: 13,
  },
  {
    // Owner preferences as rows rather than columns: the next preference is an
    // insert, not a migration. Values are stored as JSON so a preference is not
    // limited to the shape SQLite has a column type for, and an absent row means
    // the default the reading service documents.
    name: 'owner-preferences',
    sql: `
      CREATE TABLE owner_preferences (
        owner_id INTEGER NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, key),
        FOREIGN KEY (owner_id) REFERENCES owners(id) ON DELETE CASCADE
      ) STRICT;
    `,
    version: 14,
  },
  {
    // Environment variables an owner set on an installed app, for values the
    // package never asked for. Deliberately its own table rather than rows in
    // app_instance_config: that table is keyed by manifest setup-field ids,
    // whose grammar is `[a-z][A-Za-z0-9]*`, and an environment variable name is
    // UPPER_SNAKE_CASE. Owner environment is also a different thing — a
    // different key space, owned by the owner rather than by the package, kept
    // per service, and replaced as a whole set rather than merged.
    name: 'app-instance-owner-env',
    sql: `
      CREATE TABLE app_instance_env (
        instance_id TEXT NOT NULL,
        service TEXT NOT NULL,
        name TEXT NOT NULL,
        value_json TEXT,
        secret INTEGER NOT NULL CHECK (secret IN (0, 1)),
        secret_ref TEXT,
        fingerprint TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (instance_id, service, name),
        FOREIGN KEY (instance_id) REFERENCES app_instances(id) ON DELETE CASCADE
      ) STRICT;
    `,
    version: 15,
  },
  {
    name: 'smtp-settings',
    sql: `
      CREATE TABLE smtp_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        host TEXT,
        port INTEGER,
        security TEXT NOT NULL DEFAULT 'starttls' CHECK (security IN ('none', 'starttls', 'tls')),
        username TEXT,
        from_address TEXT,
        from_name TEXT,
        allow_invalid_cert INTEGER NOT NULL DEFAULT 0 CHECK (allow_invalid_cert IN (0, 1)),
        password_ref TEXT,
        configured_at TEXT,
        updated_at TEXT NOT NULL,
        last_verify_status TEXT NOT NULL DEFAULT 'never' CHECK (last_verify_status IN ('never', 'verifying', 'verified', 'failed')),
        last_verify_at TEXT,
        last_verify_error_code TEXT,
        last_verify_diagnostics TEXT
      ) STRICT;

      INSERT INTO smtp_settings (id, updated_at) VALUES (1, CURRENT_TIMESTAMP);
    `,
    version: 16,
  },
  {
    // The sign-in backoff used to live only in process memory, so restarting
    // Suite Manager handed an attacker their whole budget back — and a restart
    // is something an unauthenticated caller can provoke by other means. The
    // subject is always a digest: the account was already one, and the client
    // address is digested on the way in so the table never carries a raw IP —
    // an unsalted SHA-256 of an IPv4 address is still recoverable by
    // enumeration, so the one-hour TTL is what bounds the exposure.
    // Entries are short-lived by policy, so this table stays small and is
    // pruned on every write rather than by anything scheduled.
    name: 'login-throttle-persistence',
    sql: `
      CREATE TABLE login_throttle (
        scope TEXT NOT NULL CHECK (scope IN ('account', 'ip')),
        subject TEXT NOT NULL,
        failures INTEGER NOT NULL CHECK (failures > 0),
        blocked_until_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        PRIMARY KEY (scope, subject)
      ) STRICT;

      CREATE INDEX login_throttle_last_seen_idx ON login_throttle(last_seen_at);
    `,
    version: 17,
  },
  {
    // A browser that signed in successfully is remembered by the hash of a
    // random token it carries in a cookie, so the account-wide sign-in backoff
    // — the one bucket that cannot tell the owner from whoever is guessing
    // their email — is skipped for it. The alert row is when MOS last emailed
    // the owner about throttled sign-ins, so a week-long attack is one message
    // a day rather than one per attempt.
    name: 'known-browsers-and-sign-in-alerts',
    sql: `
      CREATE TABLE known_browsers (
        token_hash TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE sign_in_alert_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_sent_at TEXT
      ) STRICT;

      INSERT INTO sign_in_alert_state (id, last_sent_at) VALUES (1, NULL);
    `,
    version: 18,
  },
  {
    // The address the suite publishes on lives in a machine-local file, not in
    // this database: the database travels with a backup and the address does
    // not. What stays here is the bookkeeping of the one change of address that
    // can run at a time — its stage, its target and how it ended — so the
    // Settings screen can poll it while the web server restarts underneath.
    name: 'suite-address-changes',
    sql: `
      DROP TABLE https_settings;

      CREATE TABLE address_changes (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        status TEXT NOT NULL DEFAULT 'never' CHECK (status IN ('never', 'applying', 'applied', 'failed')),
        stage TEXT,
        target_json TEXT,
        result_json TEXT,
        started_at TEXT,
        finished_at TEXT,
        error_code TEXT,
        diagnostics TEXT
      ) STRICT;

      INSERT INTO address_changes (id) VALUES (1);
    `,
    version: 19,
  },
  {
    // SQLite cannot add a NOT NULL column without a default, so the table is
    // rebuilt. A session from before counts as used now, in toISOString's format,
    // so the update that brings expiry does not sign out the owner watching it.
    name: 'session-expiry',
    sql: `
      CREATE TABLE sessions_rebuilt (
        id INTEGER PRIMARY KEY,
        owner_id INTEGER NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        FOREIGN KEY (owner_id) REFERENCES owners(id) ON DELETE CASCADE
      ) STRICT;

      INSERT INTO sessions_rebuilt (id, owner_id, token_hash, created_at, last_seen_at)
      SELECT id, owner_id, token_hash, created_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM sessions;

      DROP TABLE sessions;
      ALTER TABLE sessions_rebuilt RENAME TO sessions;

      CREATE INDEX sessions_owner_id_idx ON sessions(owner_id);
    `,
    version: 20,
  },
  {
    // One row per folder rather than per app, so a folder can later move to
    // another drive or be encrypted on its own without reshaping this table.
    // Uninstall drops the rows; the folders themselves stay on the drive.
    name: 'app-instance-folders',
    sql: `
      CREATE TABLE app_instance_folders (
        instance_id TEXT NOT NULL,
        name TEXT NOT NULL,
        location_kind TEXT NOT NULL CHECK (location_kind IN ('drive')),
        drive_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (instance_id, name),
        FOREIGN KEY (instance_id) REFERENCES app_instances(id) ON DELETE CASCADE
      ) STRICT;
    `,
    version: 21,
  },
  {
    // A source is an app's package id, or 'mos' for MOS's own tools. Tool names
    // are the gateway's exposed names. Neither is a foreign key: rows of an
    // uninstalled app are pruned when the AI connections service reads its
    // catalog, and the activity log outlives the connection it names.
    name: 'ai-connections',
    sql: `
      CREATE TABLE ai_clients (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        preset TEXT NOT NULL,
        route TEXT NOT NULL CHECK (route IN ('direct', 'tunnel')),
        token_hash TEXT NOT NULL UNIQUE,
        default_level TEXT NOT NULL DEFAULT 'off' CHECK (default_level IN ('off', 'see', 'act')),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        created_at TEXT NOT NULL,
        last_used_at TEXT
      ) STRICT;
      CREATE TABLE ai_app_levels (
        client_id TEXT NOT NULL,
        source TEXT NOT NULL,
        level TEXT NOT NULL CHECK (level IN ('off', 'see', 'act')),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (client_id, source),
        FOREIGN KEY (client_id) REFERENCES ai_clients(id) ON DELETE CASCADE
      ) STRICT;
      CREATE TABLE ai_tool_exceptions (
        client_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        allowed INTEGER NOT NULL CHECK (allowed IN (0, 1)),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (client_id, tool),
        FOREIGN KEY (client_id) REFERENCES ai_clients(id) ON DELETE CASCADE
      ) STRICT;
      CREATE TABLE ai_tool_pins (
        tool TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        pinned_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE ai_activity (
        id INTEGER PRIMARY KEY,
        at TEXT NOT NULL,
        client_id TEXT,
        client_name TEXT,
        method TEXT NOT NULL,
        tool TEXT,
        tool_title TEXT,
        source_name TEXT,
        kind TEXT,
        outcome TEXT NOT NULL,
        duration_ms INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX ai_activity_at_idx ON ai_activity(at);
      CREATE INDEX ai_activity_client_idx ON ai_activity(client_id, id);
    `,
    version: 22,
  },
  {
    // The dashboard files as they were after each change, so an owner can step
    // back without a backup. Small text, kept to the most recent few.
    name: 'homepage-checkpoints',
    sql: `
      CREATE TABLE homepage_checkpoints (
        id INTEGER PRIMARY KEY,
        at TEXT NOT NULL,
        actor TEXT NOT NULL,
        summary TEXT NOT NULL,
        files TEXT NOT NULL,
        digest TEXT NOT NULL
      ) STRICT;
    `,
    version: 23,
  },
  {
    // The same call repeated back to back is one row with a count, so a loop cannot bury the real log.
    name: 'ai-activity-repeats',
    sql: `
      ALTER TABLE ai_activity ADD COLUMN repeats INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE ai_activity ADD COLUMN last_at TEXT NOT NULL DEFAULT '';
      UPDATE ai_activity SET last_at = at;
      DROP INDEX ai_activity_at_idx;
      CREATE INDEX ai_activity_last_at_idx ON ai_activity(last_at);
    `,
    version: 24,
  },
  {
    // An app uses at most one service. package_id is not a foreign key: an
    // uninstalled app's row is simply never read again.
    name: 'ai-services',
    sql: `
      CREATE TABLE ai_services (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        base_url TEXT NOT NULL,
        key_ref TEXT,
        model TEXT NOT NULL,
        embedding_model TEXT,
        created_at TEXT NOT NULL,
        tested_at TEXT,
        test_error TEXT
      ) STRICT;
      CREATE TABLE ai_service_apps (
        package_id TEXT PRIMARY KEY,
        service_id TEXT NOT NULL,
        FOREIGN KEY (service_id) REFERENCES ai_services(id) ON DELETE CASCADE
      ) STRICT;
    `,
    version: 25,
  },
  {
    // The MCP address a direct assistant was given, so a suite that moves can tell who still has the old one.
    name: 'ai-client-issued-url',
    sql: `
      ALTER TABLE ai_clients ADD COLUMN issued_url TEXT;
    `,
    version: 26,
  },
  {
    // Set while an app's first administrator does not exist yet; null means claimed,
    // which is what every app installed before accounts existed is.
    name: 'app-awaiting-account',
    sql: `
      ALTER TABLE app_instances ADD COLUMN awaiting_account_since TEXT;
    `,
    version: 27,
  },
  {
    // The branch or tag an added source follows; null follows the repository's default branch.
    name: 'app-source-ref',
    sql: `
      ALTER TABLE app_sources ADD COLUMN ref TEXT;
    `,
    version: 28,
  },
  {
    // The owner's choice to let one app sign them in with MOS. No row means the
    // default for the package's trust: official apps yes, external ones no.
    name: 'app-sign-in',
    sql: `
      CREATE TABLE app_sign_in (
        instance_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        updated_at TEXT NOT NULL,
        FOREIGN KEY (instance_id) REFERENCES app_instances(id) ON DELETE CASCADE
      ) STRICT;
    `,
    version: 29,
  },
  {
    // Only what was last applied, by identity: the content is rendered by the
    // running code, never read back. Applied rows keep no revision, so the next
    // start applies each app once; rows never applied say nothing and are dropped.
    name: 'app-applied-runtime',
    sql: `
      CREATE TABLE app_applied_runtime (
        instance_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('compose', 'caddy', 'health', 'homepage')),
        digest TEXT NOT NULL,
        platform_revision TEXT,
        status TEXT NOT NULL CHECK (status IN ('applied', 'failed')),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (instance_id, kind),
        FOREIGN KEY (instance_id) REFERENCES app_instances(id) ON DELETE CASCADE
      ) STRICT;

      INSERT INTO app_applied_runtime (instance_id, kind, digest, platform_revision, status, updated_at)
        SELECT instance_id, kind, applied_digest, NULL, status, updated_at
        FROM app_instance_projections
        WHERE applied_digest IS NOT NULL AND status IN ('applied', 'failed') AND kind IN ('compose', 'caddy', 'health', 'homepage');

      DROP TABLE app_instance_projections;
    `,
    version: 30,
  },
  {
    // An installed app can be an assistant: its row goes with the instance. SQLite
    // cannot widen a CHECK, and dropping a table its levels and exceptions point at
    // would cascade through them, so this rebuild runs with foreign keys off.
    name: 'ai-app-clients',
    foreignKeysOff: true,
    sql: `
      CREATE TABLE ai_clients_rebuilt (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        preset TEXT NOT NULL,
        route TEXT NOT NULL CHECK (route IN ('direct', 'tunnel', 'app')),
        token_hash TEXT NOT NULL UNIQUE,
        default_level TEXT NOT NULL DEFAULT 'off' CHECK (default_level IN ('off', 'see', 'act')),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        issued_url TEXT,
        instance_id TEXT UNIQUE REFERENCES app_instances(id) ON DELETE CASCADE,
        CHECK ((route = 'app') = (instance_id IS NOT NULL))
      ) STRICT;

      INSERT INTO ai_clients_rebuilt (id, name, preset, route, token_hash, default_level, enabled, created_at, last_used_at, issued_url)
      SELECT id, name, preset, route, token_hash, default_level, enabled, created_at, last_used_at, issued_url FROM ai_clients;

      DROP TABLE ai_clients;
      ALTER TABLE ai_clients_rebuilt RENAME TO ai_clients;
    `,
    version: 31,
  },
  {
    // A connection's values are read from the provider on every apply. The copies a
    // connect used to write into the consumer's own config outlived the provider and
    // failed every later apply of the consumer, so they go.
    name: 'connection-values-derived',
    sql: `DELETE FROM app_instance_config WHERE source = 'system' AND key LIKE 'integration%';`,
    version: 32,
  },
  {
    // Sign-in with MOS follows the package's oidc declaration; the owner's choice is gone.
    name: 'app-sign-in-derived',
    sql: 'DROP TABLE app_sign_in;',
    version: 33,
  },
  {
    // A service holds its loopback port from first use until uninstall, so two apps never share one.
    name: 'app-service-ports',
    sql: `
      CREATE TABLE app_service_ports (
        instance_id TEXT NOT NULL,
        service_id TEXT NOT NULL,
        port INTEGER NOT NULL UNIQUE,
        PRIMARY KEY (instance_id, service_id),
        FOREIGN KEY (instance_id) REFERENCES app_instances(id) ON DELETE CASCADE
      ) STRICT;
    `,
    version: 34,
  },
  {
    // An End of terminal access the host has not confirmed yet. MOS keeps asking
    // the host until it does, and never shows that grant as open again meanwhile.
    name: 'terminal-access-ends',
    sql: `
      CREATE TABLE terminal_access_ends (
        client_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (client_id, expires_at)
      ) STRICT;
    `,
    version: 35,
  },
];

function assertNoForeignKeyViolations(database, migration) {
  const violations = database.prepare('PRAGMA foreign_key_check').all();
  if (violations.length > 0) {
    throw new Error(`Migration ${migration.version} (${migration.name}) left ${violations.length} broken references, first in ${violations[0].table}.`);
  }
}

class OwnerAlreadyExistsError extends CodedError {
  constructor(cause) {
    super('OWNER_ALREADY_EXISTS', 'The MOS owner account already exists.', { statusCode: 409 });
    this.cause = cause;
  }
}

class SuiteManagerStore {
  constructor(stateDir) {
    if (!stateDir) {
      throw new Error('stateDir is required.');
    }

    this.stateDir = stateDir;
    this.databasePath = path.join(stateDir, DATABASE_FILENAME);
    const databaseExisted = fs.existsSync(this.databasePath);

    fs.mkdirSync(this.stateDir, { recursive: true });

    try {
      this.database = new DatabaseSync(this.databasePath);
      this.configure();
      this.migrate();
    } catch (error) {
      this.database?.close();
      if (!databaseExisted) {
        for (const suffix of ['', '-shm', '-wal']) {
          fs.rmSync(`${this.databasePath}${suffix}`, { force: true });
        }
      }
      throw error;
    }
  }

  configure() {
    this.database.exec('PRAGMA foreign_keys = ON;');
    this.database.exec('PRAGMA busy_timeout = 5000;');
    this.database.exec('PRAGMA journal_mode = WAL;');
  }

  migrate() {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      ) STRICT;
    `);

    for (const migration of MIGRATIONS) {
      // The pragma is a no-op inside a transaction, so it is switched around it.
      if (migration.foreignKeysOff) this.database.exec('PRAGMA foreign_keys = OFF;');
      try {
        this.transaction(() => {
          const applied = this.database.prepare(
            'SELECT 1 FROM schema_migrations WHERE version = ?',
          ).get(migration.version);
          if (applied) {
            return;
          }
          this.database.exec(migration.sql);
          if (migration.foreignKeysOff) assertNoForeignKeyViolations(this.database, migration);
          this.database.prepare(`
            INSERT INTO schema_migrations (version, name, applied_at)
            VALUES (?, ?, ?)
          `).run(migration.version, migration.name, new Date().toISOString());
        });
      } finally {
        if (migration.foreignKeysOff) this.database.exec('PRAGMA foreign_keys = ON;');
      }
    }
  }

  transaction(operation) {
    this.database.exec('BEGIN IMMEDIATE;');
    try {
      const result = operation();
      this.database.exec('COMMIT;');
      return result;
    } catch (error) {
      this.database.exec('ROLLBACK;');
      throw error;
    }
  }

  getOwner() {
    return this.database.prepare(`
      SELECT created_at AS createdAt, email, id, name, password_hash AS passwordHash
      FROM owners
      WHERE id = 1
    `).get() || null;
  }

  findLiveSession({ createdAfter, seenAfter, tokenHash }) {
    return this.database.prepare(`
      SELECT last_seen_at AS lastSeenAt
      FROM sessions
      WHERE token_hash = ? AND created_at > ? AND last_seen_at > ?
    `).get(tokenHash, createdAfter, seenAfter) || null;
  }

  markSessionSeen({ at, tokenHash }) {
    this.database.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(at, tokenHash);
  }

  getTermsAcceptance(termsVersion) {
    return this.database.prepare(`
      SELECT accepted_at AS acceptedAt, terms_version AS termsVersion
      FROM owner_terms_acceptances
      WHERE terms_version = ?
    `).get(termsVersion) || null;
  }

  recordTermsAcceptance({ acceptedAt, termsVersion }) {
    this.database.prepare(`
      INSERT INTO owner_terms_acceptances (terms_version, accepted_at)
      VALUES (?, ?)
      ON CONFLICT (terms_version) DO NOTHING
    `).run(termsVersion, acceptedAt);
  }

  // Every stored preference for one owner, decoded.
  getOwnerPreferences(ownerId) {
    const rows = this.database.prepare(`
      SELECT key, value_json AS valueJson
      FROM owner_preferences
      WHERE owner_id = ?
    `).all(ownerId);
    const preferences = {};
    for (const row of rows) preferences[row.key] = JSON.parse(row.valueJson);
    return preferences;
  }

  setOwnerPreference({ at, key, ownerId, value }) {
    this.database.prepare(`
      INSERT INTO owner_preferences (owner_id, key, value_json, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (owner_id, key) DO UPDATE
        SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(ownerId, key, JSON.stringify(value), at);
  }

  // Rotating the owner password ends every session in the same transaction that
  // stores the new hash: a password changed because it may have leaked has to
  // take the sessions that password opened with it. The caller signs back in
  // with the session it is issued afterwards.
  replaceOwnerPassword(passwordHash) {
    this.transaction(() => {
      this.database.prepare('UPDATE owners SET password_hash = ? WHERE id = 1').run(passwordHash);
      this.database.prepare('DELETE FROM sessions').run();
      this.database.prepare('DELETE FROM known_browsers').run();
    });
  }

  // Browsers the owner has signed in from, by token hash. Bounded so a script
  // signing in over and over cannot grow the table, and a browser not seen for
  // longer than `maxAgeMs` is forgotten on its next visit.
  rememberBrowser({ at, maxRows = 20, tokenHash }) {
    this.transaction(() => {
      this.database.prepare(`
        INSERT INTO known_browsers (token_hash, created_at, last_seen_at)
        VALUES (?, ?, ?)
        ON CONFLICT (token_hash) DO UPDATE SET last_seen_at = excluded.last_seen_at
      `).run(tokenHash, at, at);
      this.database.prepare(`
        DELETE FROM known_browsers
        WHERE token_hash IN (
          SELECT token_hash FROM known_browsers ORDER BY last_seen_at DESC, rowid DESC LIMIT -1 OFFSET ?
        )
      `).run(maxRows);
    });
  }

  isKnownBrowser({ at, maxAgeMs, tokenHash }) {
    const row = this.database.prepare('SELECT last_seen_at AS lastSeenAt FROM known_browsers WHERE token_hash = ?').get(tokenHash);
    if (!row) return false;
    if (Date.parse(at) - Date.parse(row.lastSeenAt) > maxAgeMs) {
      this.database.prepare('DELETE FROM known_browsers WHERE token_hash = ?').run(tokenHash);
      return false;
    }
    this.database.prepare('UPDATE known_browsers SET last_seen_at = ? WHERE token_hash = ?').run(at, tokenHash);
    return true;
  }

  getSignInAlertSentAt() {
    return this.database.prepare('SELECT last_sent_at AS lastSentAt FROM sign_in_alert_state WHERE id = 1').get()?.lastSentAt || null;
  }

  markSignInAlertSent(at) {
    this.database.prepare('UPDATE sign_in_alert_state SET last_sent_at = ? WHERE id = 1').run(at);
  }

  // Re-stores the same password under stronger hashing parameters. Deliberately
  // not `replaceOwnerPassword`: the password did not change, so taking every
  // session with it would sign the owner out of their other browsers for an
  // upgrade they never asked for and cannot see. With `replacing`, the write
  // lands only if the stored hash is still the one that was verified, so a
  // password changed while the upgrade was being computed is never reverted.
  upgradeOwnerPasswordHash(passwordHash, { replacing = null } = {}) {
    if (replacing === null) {
      this.database.prepare('UPDATE owners SET password_hash = ? WHERE id = 1').run(passwordHash);
      return true;
    }
    return this.database.prepare('UPDATE owners SET password_hash = ? WHERE id = 1 AND password_hash = ?').run(passwordHash, replacing).changes > 0;
  }

  // Sign-in backoff that survives a restart. Entries expire by policy within the
  // hour, so the whole table is read back at startup rather than queried per
  // attempt, and every write prunes what has aged out.
  getLoginThrottleEntries() {
    return this.database.prepare(`
      SELECT
        blocked_until_at AS blockedUntilAt,
        failures,
        last_seen_at AS lastSeenAt,
        scope,
        subject
      FROM login_throttle
      ORDER BY last_seen_at ASC, rowid ASC
    `).all().map((row) => ({ ...row, failures: Number(row.failures) }));
  }

  saveLoginThrottleEntry({ blockedUntilAt, failures, lastSeenAt, scope, subject }) {
    this.database.prepare(`
      INSERT INTO login_throttle (scope, subject, failures, blocked_until_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(scope, subject) DO UPDATE SET
        failures = excluded.failures,
        blocked_until_at = excluded.blocked_until_at,
        last_seen_at = excluded.last_seen_at
    `).run(scope, subject, failures, blockedUntilAt, lastSeenAt);
  }

  deleteLoginThrottleEntry({ scope, subject }) {
    this.database.prepare('DELETE FROM login_throttle WHERE scope = ? AND subject = ?').run(scope, subject);
  }

  // Inclusive, because the in-memory expiry it mirrors is: an entry whose age has
  // exactly reached the TTL is gone from memory, and a row that outlived it would
  // be read back at the next start as a fact memory had already dropped.
  pruneLoginThrottleEntries({ lastSeenAtOrBefore }) {
    this.database.prepare('DELETE FROM login_throttle WHERE last_seen_at <= ?').run(lastSeenAtOrBefore);
  }

  // The one change of address that can run at a time, and how the last one
  // ended. `target` is the address being moved to, never a credential.
  getAddressChange() {
    const row = this.database.prepare(`
      SELECT status, stage, target_json AS targetJson, result_json AS resultJson,
             started_at AS startedAt, finished_at AS finishedAt,
             error_code AS errorCode, diagnostics
      FROM address_changes
      WHERE id = 1
    `).get();
    const parse = (json) => { try { return json ? JSON.parse(json) : null; } catch { return null; } };
    return {
      diagnostics: row.diagnostics,
      errorCode: row.errorCode,
      finishedAt: row.finishedAt,
      result: parse(row.resultJson),
      stage: row.stage,
      startedAt: row.startedAt,
      status: row.status,
      target: parse(row.targetJson),
    };
  }

  // Refuses a second change while one is running: the update is conditional on
  // the row, so two requests racing for it cannot both begin.
  beginAddressChange({ at, target }) {
    const result = this.database.prepare(`
      UPDATE address_changes
      SET status = 'applying', stage = NULL, target_json = ?, result_json = NULL,
          started_at = ?, finished_at = NULL, error_code = NULL, diagnostics = NULL
      WHERE id = 1 AND status != 'applying'
    `).run(JSON.stringify(target), at);
    return result.changes === 1;
  }

  advanceAddressChange({ stage }) {
    this.database.prepare(`UPDATE address_changes SET stage = ? WHERE id = 1 AND status = 'applying'`).run(stage);
  }

  completeAddressChange({ at, result = null }) {
    this.database.prepare(`
      UPDATE address_changes
      SET status = 'applied', result_json = ?, finished_at = ?, error_code = NULL, diagnostics = NULL
      WHERE id = 1
    `).run(result ? JSON.stringify(result) : null, at);
  }

  failAddressChange({ at, diagnostics = null, errorCode }) {
    this.database.prepare(`
      UPDATE address_changes
      SET status = 'failed', finished_at = ?, error_code = ?, diagnostics = ?
      WHERE id = 1
    `).run(at, errorCode, diagnostics);
  }

  getSmtpSettings() {
    return this.database.prepare(`
      SELECT
        allow_invalid_cert AS allowInvalidCert,
        configured_at AS configuredAt,
        from_address AS fromAddress,
        from_name AS fromName,
        host,
        last_verify_at AS lastVerifyAt,
        last_verify_diagnostics AS lastVerifyDiagnostics,
        last_verify_error_code AS lastVerifyErrorCode,
        last_verify_status AS lastVerifyStatus,
        password_ref AS passwordRef,
        port,
        security,
        updated_at AS updatedAt,
        username
      FROM smtp_settings
      WHERE id = 1
    `).get();
  }

  // Writes the relay an owner configured. `passwordRef` is the secret-file
  // reference or null; it is only ever changed when a new password was supplied,
  // so an edit that left the password field blank keeps the stored secret. Any
  // save resets verification to 'never' because the thing that was verified may
  // no longer be what is stored.
  saveSmtpSettings({ allowInvalidCert = false, at, fromAddress, fromName = null, host, keepPasswordRef = false, passwordRef = null, port, security, username = null }) {
    const passwordClause = keepPasswordRef ? '' : 'password_ref = ?,';
    const bindings = [
      host,
      port,
      security,
      username || null,
      fromAddress,
      fromName || null,
      allowInvalidCert ? 1 : 0,
      ...(keepPasswordRef ? [] : [passwordRef]),
      at,
      at,
    ];
    this.database.prepare(`
      UPDATE smtp_settings
      SET host = ?, port = ?, security = ?, username = ?, from_address = ?, from_name = ?,
          allow_invalid_cert = ?, ${passwordClause}
          configured_at = COALESCE(configured_at, ?), updated_at = ?,
          last_verify_status = 'never', last_verify_at = NULL,
          last_verify_error_code = NULL, last_verify_diagnostics = NULL
      WHERE id = 1
    `).run(...bindings);
  }

  beginSmtpVerify(at) {
    this.database.prepare(`
      UPDATE smtp_settings
      SET last_verify_status = 'verifying', last_verify_at = ?, updated_at = ?,
          last_verify_error_code = NULL, last_verify_diagnostics = NULL
      WHERE id = 1
    `).run(at, at);
  }

  completeSmtpVerify(at) {
    this.database.prepare(`
      UPDATE smtp_settings
      SET last_verify_status = 'verified', last_verify_at = ?, updated_at = ?,
          last_verify_error_code = NULL, last_verify_diagnostics = NULL
      WHERE id = 1
    `).run(at, at);
  }

  failSmtpVerify({ at, diagnostics = null, errorCode }) {
    this.database.prepare(`
      UPDATE smtp_settings
      SET last_verify_status = 'failed', last_verify_at = ?, updated_at = ?,
          last_verify_error_code = ?, last_verify_diagnostics = ?
      WHERE id = 1
    `).run(at, at, errorCode, diagnostics);
  }

  // Forgets the relay entirely, back to a never-configured row. The password
  // secret file is deleted by the caller; this clears the reference to it.
  clearSmtpSettings(at) {
    this.database.prepare(`
      UPDATE smtp_settings
      SET host = NULL, port = NULL, security = 'starttls', username = NULL,
          from_address = NULL, from_name = NULL, allow_invalid_cert = 0,
          password_ref = NULL, configured_at = NULL, updated_at = ?,
          last_verify_status = 'never', last_verify_at = NULL,
          last_verify_error_code = NULL, last_verify_diagnostics = NULL
      WHERE id = 1
    `).run(at);
  }

  recordHomepageRevision({ at, file, revision }) {
    this.database.prepare(`
      INSERT INTO homepage_revisions (file, revision, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(file) DO UPDATE SET revision = excluded.revision, updated_at = excluded.updated_at
    `).run(file, revision, at);
  }

  startHomepageOperation({ at, id, kind }) {
    this.database.prepare(`
      INSERT INTO homepage_operations (id, kind, status, started_at) VALUES (?, ?, 'applying', ?)
    `).run(id, kind, at);
  }

  completeHomepageOperation({ at, file, id, revision }) {
    this.transaction(() => {
      this.database.prepare(`
        UPDATE homepage_operations SET status = 'applied', file = ?, revision = ?, completed_at = ? WHERE id = ?
      `).run(file, revision, at, id);
      this.recordHomepageRevision({ at, file, revision });
    });
  }

  latestHomepageCheckpoint() {
    return this.database.prepare('SELECT id, at, actor, summary, files, digest FROM homepage_checkpoints ORDER BY id DESC LIMIT 1').get() || null;
  }

  homepageCheckpoint(id) {
    return this.database.prepare('SELECT id, at, actor, summary, files, digest FROM homepage_checkpoints WHERE id = ?').get(id) || null;
  }

  homepageCheckpoints() {
    return this.database.prepare('SELECT id, at, actor, summary FROM homepage_checkpoints ORDER BY id DESC').all();
  }

  addHomepageCheckpoint({ actor, at, digest, files, keep, summary }) {
    this.transaction(() => {
      this.database.prepare('INSERT INTO homepage_checkpoints (at, actor, summary, files, digest) VALUES (?, ?, ?, ?, ?)').run(at, actor, summary, files, digest);
      this.database.prepare('DELETE FROM homepage_checkpoints WHERE id NOT IN (SELECT id FROM homepage_checkpoints ORDER BY id DESC LIMIT ?)').run(keep);
    });
  }

  deleteHomepageCheckpoint(id) {
    return this.database.prepare('DELETE FROM homepage_checkpoints WHERE id = ?').run(id).changes === 1;
  }

  deleteHomepageCheckpointsBefore(id) {
    this.database.prepare('DELETE FROM homepage_checkpoints WHERE id < ?').run(id);
  }

  failHomepageOperation({ at, errorCode, id }) {
    this.database.prepare(`
      UPDATE homepage_operations SET status = 'failed', error_code = ?, completed_at = ? WHERE id = ?
    `).run(errorCode, at, id);
  }

  // Hour-bucketed counters, not a log: the question these answer is "is this
  // happening, and how often", and a row per occurrence would be an unbounded
  // record an attacker controls the size of. `subject` is whatever the event is
  // about and is always an opaque identifier — a client fingerprint, a package
  // source id — never a URL, so a credential or a query parameter has nowhere to
  // land here even if a caller has one in hand.
  recordSecurityEvent({
    at,
    eventType,
    maxRows = 5_000,
    retentionDays = 30,
    retryAfterSeconds = null,
    subject,
  }) {
    const occurredAt = new Date(at);
    if (Number.isNaN(occurredAt.getTime())) {
      throw new Error('Security event timestamp must be valid.');
    }
    const bucketStart = new Date(occurredAt);
    bucketStart.setUTCMinutes(0, 0, 0);
    const cutoff = new Date(occurredAt.getTime() - (retentionDays * 24 * 60 * 60 * 1_000)).toISOString();

    this.transaction(() => {
      this.database.prepare(`
        INSERT INTO security_events (
          bucket_start, event_type, subject, event_count,
          max_retry_seconds, first_seen_at, last_seen_at
        )
        VALUES (?, ?, ?, 1, ?, ?, ?)
        ON CONFLICT(bucket_start, event_type, subject) DO UPDATE SET
          event_count = security_events.event_count + 1,
          max_retry_seconds = MAX(security_events.max_retry_seconds, excluded.max_retry_seconds),
          last_seen_at = excluded.last_seen_at
      `).run(
        bucketStart.toISOString(),
        eventType,
        subject,
        retryAfterSeconds,
        occurredAt.toISOString(),
        occurredAt.toISOString(),
      );
      this.database.prepare('DELETE FROM security_events WHERE last_seen_at < ?').run(cutoff);
      const count = this.database.prepare('SELECT COUNT(*) AS count FROM security_events').get().count;
      const excess = Math.max(0, Number(count) - maxRows);
      if (excess > 0) {
        this.database.prepare(`
          DELETE FROM security_events
          WHERE rowid IN (
            SELECT rowid FROM security_events ORDER BY last_seen_at ASC, rowid ASC LIMIT ?
          )
        `).run(excess);
      }
    });
  }

  // Broken out by type, because these do not add up to anything: a throttled
  // sign-in and a source serving a package the gate refused are different facts
  // about different things, and a single total would report seven of one as
  // indistinguishable from seven of the other.
  getSecurityEventSummary({ since }) {
    const byType = this.database.prepare(`
      SELECT
        event_type AS eventType,
        COALESCE(SUM(event_count), 0) AS eventCount,
        COUNT(DISTINCT subject) AS subjectCount,
        MAX(last_seen_at) AS lastSeenAt
      FROM security_events
      WHERE last_seen_at >= ?
      GROUP BY event_type
      ORDER BY event_type
    `).all(since).map((row) => ({
      eventCount: Number(row.eventCount),
      eventType: row.eventType,
      lastSeenAt: row.lastSeenAt || null,
      subjectCount: Number(row.subjectCount),
    }));
    return {
      byType,
      eventCount: byType.reduce((total, row) => total + row.eventCount, 0),
      lastSeenAt: byType.reduce((latest, row) => (!latest || row.lastSeenAt > latest ? row.lastSeenAt : latest), null),
    };
  }

  getAppInstances() {
    return this.database.prepare(`
      SELECT
        category_snapshot AS categorySnapshot,
        created_at AS createdAt,
        display_name_snapshot AS displayNameSnapshot,
        enabled,
        id,
        installed_at AS installedAt,
        manifest_digest AS manifestDigest,
        package_digest AS packageDigest,
        package_id AS packageId,
        package_version AS packageVersion,
        privacy_posture AS privacyPosture,
        privacy_reviewed_at AS privacyReviewedAt,
        privacy_status AS privacyStatus,
        snapshot_path AS snapshotPath,
        source_kind AS sourceKind,
        source_path AS sourcePath,
        source_repository AS sourceRepository,
        source_revision AS sourceRevision,
        source_trust AS sourceTrust,
        status,
        update_recovery_error AS updateRecoveryError,
        update_recovery_state AS updateRecoveryState,
        awaiting_account_since AS awaitingAccountSince,
        updated_at AS updatedAt
      FROM app_instances
      ORDER BY package_id
    `).all().map((row) => ({ ...row, enabled: row.enabled === 1 }));
  }

  getAppInstanceByPackageId(packageId) {
    const row = this.database.prepare(`
      SELECT
        category_snapshot AS categorySnapshot,
        created_at AS createdAt,
        display_name_snapshot AS displayNameSnapshot,
        enabled,
        id,
        installed_at AS installedAt,
        manifest_digest AS manifestDigest,
        package_digest AS packageDigest,
        package_id AS packageId,
        package_version AS packageVersion,
        privacy_posture AS privacyPosture,
        privacy_reviewed_at AS privacyReviewedAt,
        privacy_status AS privacyStatus,
        snapshot_path AS snapshotPath,
        source_kind AS sourceKind,
        source_path AS sourcePath,
        source_repository AS sourceRepository,
        source_revision AS sourceRevision,
        source_trust AS sourceTrust,
        status,
        update_recovery_error AS updateRecoveryError,
        update_recovery_state AS updateRecoveryState,
        awaiting_account_since AS awaitingAccountSince,
        updated_at AS updatedAt
      FROM app_instances
      WHERE package_id = ?
    `).get(packageId);
    return row ? { ...row, enabled: row.enabled === 1 } : null;
  }

  markAppAccountClaimed({ at, instanceId }) {
    this.database.prepare('UPDATE app_instances SET awaiting_account_since = NULL, updated_at = ? WHERE id = ?').run(at, instanceId);
  }

  getAppAppliedRuntime(instanceId) {
    return this.database.prepare(`
      SELECT
        digest,
        kind,
        platform_revision AS platformRevision,
        status,
        updated_at AS updatedAt
      FROM app_applied_runtime
      WHERE instance_id = ?
      ORDER BY kind
    `).all(instanceId).map((row) => ({ ...row }));
  }

  getAppConfig(instanceId) {
    return this.database.prepare(`
      SELECT
        fingerprint,
        key,
        redacted_label AS redactedLabel,
        secret_ref AS secretRef,
        source,
        updated_at AS updatedAt,
        value_json AS valueJson
      FROM app_instance_config
      WHERE instance_id = ?
      ORDER BY key
    `).all(instanceId).map((row) => ({
      ...row,
      secret: Boolean(row.secretRef),
      value: row.valueJson === null || row.valueJson === undefined ? undefined : JSON.parse(row.valueJson),
      valueJson: undefined,
    }));
  }

  // Owner-set environment for one instance, ordered so a stored set renders in
  // the same order every time. `secret` is the stored column rather than a
  // derivation of secret_ref, because a secret whose file is missing is still a
  // secret row and must not read as a plain value.
  getAppEnv(instanceId) {
    return this.database.prepare(`
      SELECT
        fingerprint,
        name,
        secret,
        secret_ref AS secretRef,
        service,
        updated_at AS updatedAt,
        value_json AS valueJson
      FROM app_instance_env
      WHERE instance_id = ?
      ORDER BY service, name
    `).all(instanceId).map((row) => ({
      ...row,
      secret: row.secret === 1,
      value: row.valueJson === null || row.valueJson === undefined ? undefined : JSON.parse(row.valueJson),
      valueJson: undefined,
    }));
  }

  // The submitted set replaces the stored one outright: a name the owner removed
  // from the dialog is a name they deleted, and merging would make removal
  // impossible without a second verb.
  //
  // Values are serialized here rather than by the caller, so a row read back out
  // of getAppEnv can be written straight back in — which is exactly what a
  // rollback does, and what silently stored NULL when the caller owned the JSON.
  // An owner env value is always a string, so JSON.stringify is the whole
  // encoding.
  replaceAppEnvRows({ at, instanceId, rows }) {
    this.database.prepare('DELETE FROM app_instance_env WHERE instance_id = ?').run(instanceId);
    for (const row of rows) {
      this.database.prepare(`
        INSERT INTO app_instance_env (
          instance_id, service, name, value_json, secret, secret_ref, fingerprint, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        instanceId,
        row.service,
        row.name,
        row.value === undefined || row.value === null ? null : JSON.stringify(row.value),
        row.secret ? 1 : 0,
        row.secretRef ?? null,
        row.fingerprint ?? null,
        at,
      );
    }
  }

  getAppGuideState(instanceId) {
    return this.database.prepare(`
      SELECT
        completed_at AS completedAt,
        first_viewed_at AS firstViewedAt,
        instance_id AS instanceId,
        manifest_digest AS manifestDigest,
        skipped_at AS skippedAt,
        status,
        updated_at AS updatedAt
      FROM app_instance_guides
      WHERE instance_id = ?
    `).get(instanceId) || null;
  }

  getAppIntegrations() {
    return this.database.prepare(`
      SELECT
        consumer_instance_id AS consumerInstanceId,
        consumer_integration_slot AS consumerIntegrationSlot,
        consumed_export_digest AS consumedExportDigest,
        created_at AS createdAt,
        desired_projection_digest AS desiredProjectionDigest,
        id,
        last_applied_projection_digest AS lastAppliedProjectionDigest,
        last_error_code AS lastErrorCode,
        provider_capability_id AS providerCapabilityId,
        provider_instance_id AS providerInstanceId,
        status,
        updated_at AS updatedAt
      FROM app_integrations
      ORDER BY created_at
    `).all();
  }

  // Owner-added external package sources. This table is deliberately independent
  // of app_instances with no foreign key or cascade, so removing a source never
  // uninstalls an already-installed snapshot.
  listAppSources() {
    return this.database.prepare(`
      SELECT
        added_at AS addedAt,
        catalog_path AS catalogPath,
        id,
        kind,
        publisher,
        ref,
        repository,
        revision,
        signature,
        status,
        status_reason AS statusReason,
        trust,
        updated_at AS updatedAt
      FROM app_sources
      ORDER BY added_at
    `).all();
  }

  getAppSource(id) {
    return this.database.prepare(`
      SELECT
        added_at AS addedAt,
        catalog_path AS catalogPath,
        id,
        kind,
        publisher,
        ref,
        repository,
        revision,
        signature,
        status,
        status_reason AS statusReason,
        trust,
        updated_at AS updatedAt
      FROM app_sources
      WHERE id = ?
    `).get(id) || null;
  }

  insertAppSource(record) {
    this.database.prepare(`
      INSERT INTO app_sources (
        id, kind, repository, ref, catalog_path, revision, publisher, signature, trust, status, status_reason, added_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id,
      record.kind,
      record.repository,
      record.ref ?? null,
      record.catalogPath,
      record.revision ?? null,
      record.publisher ?? null,
      record.signature ?? null,
      record.trust,
      record.status,
      record.statusReason ?? null,
      record.addedAt,
      record.updatedAt,
    );
    return this.getAppSource(record.id);
  }

  updateAppSourceRevision({ at, id, revision }) {
    this.database.prepare(`
      UPDATE app_sources SET revision = ?, updated_at = ? WHERE id = ?
    `).run(revision, at, id);
    return this.getAppSource(id);
  }

  // Drops a source's row so the same repository can be registered again. An
  // installed app records the repository and catalog path it came from itself, so
  // nothing hangs off this row: its apps stay manageable either way, and a source
  // added again derives the same id and re-adopts them for updates.
  deleteAppSource(id) {
    this.database.prepare('DELETE FROM app_sources WHERE id = ?').run(id);
  }

  updateAppSourceStatus({ at, id, status, statusReason = null }) {
    this.database.prepare(`
      UPDATE app_sources SET status = ?, status_reason = ?, updated_at = ? WHERE id = ?
    `).run(status, statusReason, at, id);
    return this.getAppSource(id);
  }

  putAppConfigSecret({ at, fingerprint, instanceId, key, redactedLabel, secretRef, source }) {
    this.database.prepare(`
      INSERT INTO app_instance_config (instance_id, key, value_json, source, secret_ref, redacted_label, fingerprint, updated_at)
      VALUES (?, ?, NULL, ?, ?, ?, ?, ?)
      ON CONFLICT (instance_id, key) DO UPDATE SET
        source = excluded.source, secret_ref = excluded.secret_ref, redacted_label = excluded.redacted_label,
        fingerprint = excluded.fingerprint, updated_at = excluded.updated_at
    `).run(instanceId, key, source, secretRef, redactedLabel, fingerprint, at);
  }

  deleteAppConfigRows({ instanceId, keys }) {
    const remove = this.database.prepare('DELETE FROM app_instance_config WHERE instance_id = ? AND key = ?');
    for (const key of keys) remove.run(instanceId, key);
  }

  beginAppIntegration({ at, consumerInstanceId, consumerIntegrationSlot, consumedExportDigest, desiredProjectionDigest, id, providerCapabilityId, providerInstanceId }) {
    this.database.prepare(`
      INSERT INTO app_integrations (
        id, provider_instance_id, consumer_instance_id, provider_capability_id, consumer_integration_slot,
        status, desired_projection_digest, consumed_export_digest, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, 'applying', ?, ?, ?, ?)
      ON CONFLICT(provider_instance_id, consumer_instance_id, provider_capability_id, consumer_integration_slot) DO UPDATE SET
        status = 'applying',
        desired_projection_digest = excluded.desired_projection_digest,
        consumed_export_digest = excluded.consumed_export_digest,
        last_error_code = NULL,
        updated_at = excluded.updated_at
    `).run(
      id,
      providerInstanceId,
      consumerInstanceId,
      providerCapabilityId,
      consumerIntegrationSlot,
      desiredProjectionDigest,
      consumedExportDigest,
      at,
      at,
    );
  }

  completeAppIntegration({ at, consumerInstanceId, consumerIntegrationSlot, lastAppliedProjectionDigest, providerCapabilityId, providerInstanceId }) {
    this.database.prepare(`
      UPDATE app_integrations
      SET status = 'active',
          last_applied_projection_digest = ?,
          last_error_code = NULL,
          updated_at = ?
      WHERE provider_instance_id = ?
        AND consumer_instance_id = ?
        AND provider_capability_id = ?
        AND consumer_integration_slot = ?
    `).run(lastAppliedProjectionDigest, at, providerInstanceId, consumerInstanceId, providerCapabilityId, consumerIntegrationSlot);
  }

  failAppIntegration({ at, consumerInstanceId, consumerIntegrationSlot, errorCode, providerCapabilityId, providerInstanceId }) {
    this.database.prepare(`
      UPDATE app_integrations
      SET status = 'failed',
          last_error_code = ?,
          updated_at = ?
      WHERE provider_instance_id = ?
        AND consumer_instance_id = ?
        AND provider_capability_id = ?
        AND consumer_integration_slot = ?
    `).run(errorCode, at, providerInstanceId, consumerInstanceId, providerCapabilityId, consumerIntegrationSlot);
  }

  markAppIntegrationStatus({ at, errorCode = null, id, status }) {
    this.database.prepare(`
      UPDATE app_integrations
      SET status = ?,
          last_error_code = ?,
          updated_at = ?
      WHERE id = ?
    `).run(status, errorCode, at, id);
  }

  markAppIntegrationsForInstance({ at, errorCode = null, instanceId, status }) {
    this.database.prepare(`
      UPDATE app_integrations
      SET status = ?,
          last_error_code = ?,
          updated_at = ?
      WHERE provider_instance_id = ?
         OR consumer_instance_id = ?
    `).run(status, errorCode, at, instanceId, instanceId);
  }

  setAppGuideStatus({ at, instanceId, status }) {
    if (!['viewed', 'completed', 'skipped'].includes(status)) {
      throw new Error('Invalid app guide status.');
    }
    const instance = this.database.prepare(`
      SELECT manifest_digest AS manifestDigest
      FROM app_instances
      WHERE id = ?
    `).get(instanceId);
    if (!instance) {
      throw new Error('App instance was not found.');
    }
    this.database.prepare(`
      INSERT INTO app_instance_guides (
        instance_id, status, manifest_digest, first_viewed_at, completed_at, skipped_at, updated_at
      )
      VALUES (
        ?, ?, ?, CASE WHEN ? = 'viewed' THEN ? ELSE NULL END,
        CASE WHEN ? = 'completed' THEN ? ELSE NULL END,
        CASE WHEN ? = 'skipped' THEN ? ELSE NULL END,
        ?
      )
      ON CONFLICT(instance_id) DO UPDATE SET
        status = excluded.status,
        manifest_digest = excluded.manifest_digest,
        first_viewed_at = COALESCE(app_instance_guides.first_viewed_at, excluded.first_viewed_at, excluded.updated_at),
        completed_at = CASE WHEN excluded.status = 'completed' THEN excluded.updated_at ELSE app_instance_guides.completed_at END,
        skipped_at = CASE WHEN excluded.status = 'skipped' THEN excluded.updated_at ELSE app_instance_guides.skipped_at END,
        updated_at = excluded.updated_at
    `).run(
      instanceId,
      status,
      instance.manifestDigest,
      status,
      at,
      status,
      at,
      status,
      at,
      at,
    );
    return this.getAppGuideState(instanceId);
  }

  beginAppUpdate({ at, candidateDigest, expectedInstalledDigest, instanceId, operationId, request = {} }) {
    this.transaction(() => {
      const active = this.database.prepare(`
        SELECT id FROM app_operations
        WHERE instance_id = ? AND kind = 'update' AND status IN ('queued', 'running')
      `).get(instanceId);
      if (active) throw new Error('APP_UPDATE_ALREADY_RUNNING');
      this.database.prepare(`
        INSERT INTO app_operations (
          id, instance_id, kind, status, stage, expected_installed_digest, candidate_digest,
          request_json, started_at
        ) VALUES (?, ?, 'update', 'running', 'candidate-verified', ?, ?, ?, ?)
      `).run(operationId, instanceId, expectedInstalledDigest, candidateDigest, JSON.stringify(request), at);
      this.database.prepare(`UPDATE app_instances SET update_recovery_state = 'none', update_recovery_error = NULL WHERE id = ?`).run(instanceId);
    });
  }

  advanceAppUpdate({ instanceId, operationId, stage }) {
    const result = this.database.prepare(`
      UPDATE app_operations SET stage = ?
      WHERE id = ? AND instance_id = ? AND kind = 'update' AND status = 'running'
    `).run(stage, operationId, instanceId);
    if (result.changes !== 1) throw new Error('APP_UPDATE_OPERATION_NOT_RUNNING');
    return this.getAppOperation(operationId);
  }

  failAppUpdate({ at, diagnostics = null, errorCode, instanceId, operationId, recoveryState = 'none', stage }) {
    this.transaction(() => {
      this.database.prepare(`
        UPDATE app_operations
        SET status = 'failed', stage = ?, error_code = ?, diagnostics = ?, completed_at = ?
        WHERE id = ? AND instance_id = ? AND kind = 'update' AND status = 'running'
      `).run(stage, errorCode, diagnostics, at, operationId, instanceId);
      this.database.prepare(`
        UPDATE app_instances SET update_recovery_state = ?, update_recovery_error = ?, updated_at = ? WHERE id = ?
      `).run(recoveryState, recoveryState === 'none' ? null : errorCode, at, instanceId);
    });
    return this.getAppOperation(operationId);
  }

  // The update operations a previous process left running, oldest first. What
  // each interrupted stage means for recovery is update-saga policy, so it is
  // decided by the update domain and handed back to failAppUpdate; this only
  // reports what is on record.
  interruptedAppUpdates() {
    return this.database.prepare(`
      SELECT id, instance_id AS instanceId, stage FROM app_operations
      WHERE kind = 'update' AND status = 'running' ORDER BY started_at
    `).all();
  }

  // `config` carries only the setup values the candidate newly requires; values
  // the instance already holds are left alone, so committing an update never
  // rewrites or rotates them.
  //
  // `fromRecovery` commits the same way against an update that already failed
  // after its snapshot was promoted: the disk swap happened, only this record
  // is missing, and re-running the failed operation is not possible. It still
  // demands the exact candidate digest, so recovery can only ever commit the
  // update that actually promoted.
  completeAppUpdate({ applied, at, config = [], folders = [], fromRecovery = false, instanceId, operationId, instance, platformRevision = null, snapshotPath }) {
    const expectedStatus = fromRecovery ? 'failed' : 'running';
    this.transaction(() => {
      this.insertAppInstanceFolders(instanceId, folders, at);
      const operation = this.database.prepare(`
        SELECT candidate_digest AS candidateDigest FROM app_operations
        WHERE id = ? AND instance_id = ? AND kind = 'update' AND status = ?
      `).get(operationId, instanceId, expectedStatus);
      if (!operation || operation.candidateDigest !== instance.packageDigest) throw new Error('APP_UPDATE_OPERATION_NOT_RUNNING');
      this.database.prepare(`
        UPDATE app_instances SET
          package_version = ?, manifest_digest = ?, display_name_snapshot = ?, category_snapshot = ?,
          package_digest = ?, source_kind = ?, source_repository = ?, source_path = ?, source_revision = ?, source_trust = ?,
          snapshot_path = ?, privacy_status = ?, privacy_posture = ?, privacy_reviewed_at = ?,
          update_recovery_state = 'none', update_recovery_error = NULL, updated_at = ?
        WHERE id = ?
      `).run(
        instance.packageVersion, instance.manifestDigest, instance.displayNameSnapshot, instance.categorySnapshot,
        instance.packageDigest, instance.source.kind, instance.source.repository, instance.source.path, instance.source.revision, instance.source.trust,
        snapshotPath, instance.privacy.status, instance.privacy.posture, instance.privacy.reviewedAt, at, instanceId,
      );
      for (const item of config) {
        this.database.prepare(`
          INSERT INTO app_instance_config (
            instance_id, key, value_json, source, secret_ref, redacted_label, fingerprint, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          instanceId,
          item.key,
          item.valueJson ?? null,
          item.source,
          item.secretRef ?? null,
          item.redactedLabel ?? null,
          item.fingerprint ?? null,
          at,
        );
      }
      this.database.prepare('DELETE FROM app_applied_runtime WHERE instance_id = ?').run(instanceId);
      this.upsertAppliedRuntime({ applied, at, instanceId, platformRevision });
      this.database.prepare('DELETE FROM app_instance_guides WHERE instance_id = ?').run(instanceId);
      this.database.prepare(`
        UPDATE app_operations SET status = 'succeeded', stage = 'completed', error_code = NULL, completed_at = ?
        WHERE id = ? AND instance_id = ? AND kind = 'update' AND status = ?
      `).run(at, operationId, instanceId, expectedStatus);
    });
    return this.getAppOperation(operationId);
  }

  // The most recent update operation for an instance, with its recorded request.
  // Recovery reads this to learn what the interrupted update was doing and what
  // it stashed for exactly this situation.
  latestAppUpdateOperation(instanceId) {
    const row = this.database.prepare(`
      SELECT id, instance_id AS instanceId, kind, status, stage,
             expected_installed_digest AS expectedInstalledDigest,
             candidate_digest AS candidateDigest, error_code AS errorCode,
             request_json AS requestJson,
             started_at AS startedAt, completed_at AS completedAt
      FROM app_operations
      WHERE instance_id = ? AND kind = 'update'
      ORDER BY started_at DESC, rowid DESC
      LIMIT 1
    `).get(instanceId);
    if (!row) return null;
    let request = {};
    try { request = JSON.parse(row.requestJson || '{}'); } catch {}
    return { ...row, request, requestJson: undefined };
  }

  clearAppUpdateRecovery({ at, instanceId }) {
    this.database.prepare(`
      UPDATE app_instances SET update_recovery_state = 'none', update_recovery_error = NULL, updated_at = ? WHERE id = ?
    `).run(at, instanceId);
  }

  getAppOperation(operationId) {
    const row = this.database.prepare(`
      SELECT id, instance_id AS instanceId, kind, status, stage,
             expected_installed_digest AS expectedInstalledDigest,
             candidate_digest AS candidateDigest, error_code AS errorCode,
             diagnostics, started_at AS startedAt, completed_at AS completedAt
      FROM app_operations WHERE id = ?
    `).get(operationId);
    return row || null;
  }

  // The operation that failed used to leave nothing behind: the reason reached
  // the owner's screen once and was never written down, so by the time anyone
  // asked what happened there was only the error code. `diagnostics` is expected
  // to arrive already redacted and bounded — once it is here it is also in every
  // backup bundle, which is why cleaning it on the way out would be too late.
  recordFailedAppOperation({ at, diagnostics = null, errorCode, instanceId, kind, operationId, request = {} }) {
    this.database.prepare(`
      INSERT INTO app_operations (
        id, instance_id, kind, status, error_code, diagnostics, request_json, started_at, completed_at
      )
      VALUES (?, ?, ?, 'failed', ?, ?, ?, ?, ?)
    `).run(operationId, instanceId, kind, errorCode, diagnostics, JSON.stringify(request), at, at);
    return this.getAppOperation(operationId);
  }

  // Only failures that are still the latest word on an instance are worth
  // showing: a failed apply followed by a successful one is history, and a
  // screen that kept surfacing it would be reporting a problem the owner has
  // already fixed.
  latestFailedAppOperation(instanceId) {
    const row = this.database.prepare(`
      SELECT id, instance_id AS instanceId, kind, status, stage, error_code AS errorCode,
             diagnostics, started_at AS startedAt, completed_at AS completedAt
      FROM app_operations
      WHERE instance_id = ?
      ORDER BY started_at DESC, rowid DESC
      LIMIT 1
    `).get(instanceId);
    return row && row.status === 'failed' ? row : null;
  }

  upsertAppliedRuntime({ applied, at, instanceId, platformRevision }) {
    const upsert = this.database.prepare(`
      INSERT INTO app_applied_runtime (instance_id, kind, digest, platform_revision, status, updated_at)
      VALUES (?, ?, ?, ?, 'applied', ?)
      ON CONFLICT(instance_id, kind) DO UPDATE SET
        digest = excluded.digest,
        platform_revision = excluded.platform_revision,
        status = 'applied',
        updated_at = excluded.updated_at
    `);
    for (const { digest, kind } of applied) upsert.run(instanceId, kind, digest, platformRevision, at);
  }

  applyAppProjections({ applied, at, instanceId, operationId, platformRevision = null, request = {} }) {
    this.transaction(() => {
      this.upsertAppliedRuntime({ applied, at, instanceId, platformRevision });
      this.database.prepare(`
        INSERT INTO app_operations (
          id, instance_id, kind, status, request_json, started_at, completed_at
        )
        VALUES (?, ?, 'apply', 'succeeded', ?, ?, ?)
      `).run(operationId, instanceId, JSON.stringify(request), at, at);
      this.database.prepare(`
        UPDATE app_instances
        SET updated_at = ?
        WHERE id = ?
      `).run(at, instanceId);
    });
  }

  // A failed check keeps the digest and revision of the last apply that worked,
  // so a later look still knows what the host was last known to run.
  recordAppHealthCheck({ at, digest, errorCode = null, healthy, instanceId, operationId, platformRevision = null, request = {} }) {
    this.transaction(() => {
      this.database.prepare(`
        INSERT INTO app_applied_runtime (instance_id, kind, digest, platform_revision, status, updated_at)
        VALUES (?, 'health', ?, ?, ?, ?)
        ON CONFLICT(instance_id, kind) DO UPDATE SET
          digest = CASE WHEN excluded.status = 'applied' THEN excluded.digest ELSE app_applied_runtime.digest END,
          platform_revision = CASE WHEN excluded.status = 'applied' THEN excluded.platform_revision ELSE app_applied_runtime.platform_revision END,
          status = excluded.status,
          updated_at = excluded.updated_at
      `).run(instanceId, digest, platformRevision, healthy ? 'applied' : 'failed', at);
      this.database.prepare(`
        INSERT INTO app_operations (
          id, instance_id, kind, status, error_code, request_json, started_at, completed_at
        )
        VALUES (?, ?, 'validate', ?, ?, ?, ?, ?)
      `).run(operationId, instanceId, healthy ? 'succeeded' : 'failed', errorCode, JSON.stringify(request), at, at);
      this.database.prepare(`
        UPDATE app_instances
        SET updated_at = ?
        WHERE id = ?
      `).run(at, instanceId);
    });
  }

  markAppDisabled({ at, instanceId, operationId, request = {} }) {
    this.transaction(() => {
      this.database.prepare(`
        DELETE FROM app_applied_runtime
        WHERE instance_id = ? AND kind IN ('compose', 'health')
      `).run(instanceId);
      this.database.prepare(`
        UPDATE app_instances
        SET enabled = 0, status = 'disabled', updated_at = ?
        WHERE id = ?
      `).run(at, instanceId);
      this.database.prepare(`
        INSERT INTO app_operations (
          id, instance_id, kind, status, request_json, started_at, completed_at
        )
        VALUES (?, ?, 'disable', 'succeeded', ?, ?, ?)
      `).run(operationId, instanceId, JSON.stringify(request), at, at);
    });
  }

  markAppEnabled({ at, instanceId, operationId, request = {} }) {
    this.transaction(() => {
      this.database.prepare(`
        UPDATE app_instances
        SET enabled = 1, status = 'installed', updated_at = ?
        WHERE id = ?
      `).run(at, instanceId);
      this.database.prepare(`
        INSERT INTO app_operations (
          id, instance_id, kind, status, request_json, started_at, completed_at
        )
        VALUES (?, ?, 'enable', 'succeeded', ?, ?, ?)
      `).run(operationId, instanceId, JSON.stringify(request), at, at);
    });
  }

  deleteAppInstance({ instanceId }) {
    this.transaction(() => {
      this.database.prepare('DELETE FROM app_instances WHERE id = ?').run(instanceId);
    });
  }

  // Each service's held port, giving a service without one its preferred port, or
  // the next free one in the span when another service on the server holds that.
  appServicePorts(instanceId, preferred, { base, span }) {
    const heldPorts = () => new Map(this.database.prepare('SELECT service_id AS serviceId, port FROM app_service_ports WHERE instance_id = ?').all(instanceId).map((row) => [row.serviceId, row.port]));
    let held = heldPorts();
    if ([...preferred.keys()].some((serviceId) => !held.has(serviceId))) {
      held = this.transaction(() => {
        const current = heldPorts();
        const taken = new Set(this.database.prepare('SELECT port FROM app_service_ports').all().map((row) => row.port));
        for (const [serviceId, wanted] of preferred) {
          if (current.has(serviceId)) continue;
          let port = wanted;
          for (let tried = 0; taken.has(port); tried += 1) {
            if (tried >= span) throw new Error('Every loopback port for apps is taken.');
            port = base + (port - base + 1) % span;
          }
          this.database.prepare('INSERT INTO app_service_ports (instance_id, service_id, port) VALUES (?, ?, ?)').run(instanceId, serviceId, port);
          taken.add(port);
          current.set(serviceId, port);
        }
        return current;
      });
    }
    return new Map([...preferred.keys()].map((serviceId) => [serviceId, held.get(serviceId)]));
  }

  // A program outside MOS took the port, so the service moves to the next one in the
  // span no service holds. The table never learns about outside programs otherwise.
  moveAppServicePort(instanceId, port, { base, span }) {
    this.transaction(() => {
      const held = this.database.prepare('SELECT service_id AS serviceId FROM app_service_ports WHERE instance_id = ? AND port = ?').get(instanceId, port);
      if (!held) return;
      const taken = new Set(this.database.prepare('SELECT port FROM app_service_ports').all().map((row) => row.port));
      let next = port;
      for (let tried = 0; taken.has(next); tried += 1) {
        if (tried >= span) throw new Error('Every loopback port for apps is taken.');
        next = base + (next - base + 1) % span;
      }
      this.database.prepare('UPDATE app_service_ports SET port = ? WHERE instance_id = ? AND service_id = ?').run(next, instanceId, held.serviceId);
    });
  }

  getAppInstanceFolders(instanceId) {
    return this.database.prepare(`
      SELECT drive_id AS driveId, location_kind AS locationKind, name
      FROM app_instance_folders
      WHERE instance_id = ?
      ORDER BY name
    `).all(instanceId).map((row) => ({ ...row }));
  }

  insertAppInstanceFolders(instanceId, folders, at) {
    for (const folder of folders) {
      this.database.prepare(`
        INSERT INTO app_instance_folders (instance_id, name, location_kind, drive_id, created_at)
        VALUES (?, ?, 'drive', ?, ?)
      `).run(instanceId, folder.name, folder.driveId, at);
    }
  }

  removeAppInstanceFolders(instanceId, names) {
    for (const name of names) {
      this.database.prepare('DELETE FROM app_instance_folders WHERE instance_id = ? AND name = ?').run(instanceId, name);
    }
  }

  installAppInstance({ at, config = [], folders = [], instance, operationId, request = {} }) {
    this.transaction(() => {
      this.database.prepare(`
        INSERT INTO app_instances (
          id, package_id, package_version, manifest_digest, status, enabled,
          display_name_snapshot, category_snapshot, created_at, updated_at, installed_at,
          package_digest, source_kind, source_repository, source_path, source_revision, source_trust,
          snapshot_path, snapshot_state, privacy_status, privacy_posture, privacy_reviewed_at, awaiting_account_since
        )
        VALUES (?, ?, ?, ?, 'installed', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'installed', ?, ?, ?, ?)
      `).run(
        instance.id,
        instance.packageId,
        instance.packageVersion,
        instance.manifestDigest,
        instance.displayNameSnapshot,
        instance.categorySnapshot,
        at,
        at,
        at,
        instance.packageDigest ?? null,
        instance.source?.kind ?? null,
        instance.source?.repository ?? null,
        instance.source?.path ?? null,
        instance.source?.revision ?? null,
        instance.source?.trust ?? null,
        instance.snapshotPath ?? null,
        instance.privacy?.status ?? null,
        instance.privacy?.posture ?? null,
        instance.privacy?.reviewedAt ?? null,
        instance.awaitingAccount ? at : null,
      );

      for (const item of config) {
        this.database.prepare(`
          INSERT INTO app_instance_config (
            instance_id, key, value_json, source, secret_ref, redacted_label, fingerprint, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          instance.id,
          item.key,
          item.valueJson ?? null,
          item.source,
          item.secretRef ?? null,
          item.redactedLabel ?? null,
          item.fingerprint ?? null,
          at,
        );
      }

      this.insertAppInstanceFolders(instance.id, folders, at);

      this.database.prepare(`
        INSERT INTO app_operations (
          id, instance_id, kind, status, request_json, started_at, completed_at
        )
        VALUES (?, ?, 'install', 'succeeded', ?, ?, ?)
      `).run(operationId, instance.id, JSON.stringify(request), at, at);
    });
  }

  createOwnerAndSession(owner, session) {
    this.transaction(() => {
      this.insertOwner(owner);
      this.insertSession(session);
    });
  }

  // Every new session sweeps out the ones outside the live window, so the table
  // holds only sessions that could still sign the owner in.
  createSession(session, { createdAfter, seenAfter }) {
    this.database.prepare('DELETE FROM sessions WHERE created_at <= ? OR last_seen_at <= ?').run(createdAfter, seenAfter);
    this.insertSession(session);
  }

  deleteSession(tokenHash) {
    this.database.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  insertOwner(owner) {
    try {
      this.database.prepare(`
        INSERT INTO owners (id, name, email, password_hash, created_at)
        VALUES (1, ?, ?, ?, ?)
      `).run(owner.name, owner.email, owner.passwordHash, owner.createdAt);
    } catch (error) {
      if (error.code?.startsWith('ERR_SQLITE_CONSTRAINT')) {
        throw new OwnerAlreadyExistsError(error);
      }
      throw error;
    }
  }

  insertSession(session) {
    this.database.prepare(`
      INSERT INTO sessions (owner_id, token_hash, created_at, last_seen_at)
      VALUES (1, ?, ?, ?)
    `).run(session.tokenHash, session.createdAt, session.createdAt);
  }

  close() {
    this.database.close();
  }
}

module.exports = {
  DATABASE_FILENAME,
  MIGRATIONS,
  OwnerAlreadyExistsError,
  SuiteManagerStore,
};
