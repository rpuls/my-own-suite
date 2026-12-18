#!/bin/bash
set -euo pipefail

# MOS package wrapper. Immich has no SMTP environment variables — outbound
# notification email lives in Immich's system config — so MOS writes the owner's
# shared relay (${smtp.*}, projected in as MOS_SMTP_*) into the JSON config file
# the server reads at startup (IMMICH_CONFIG_FILE). The baked base config, which
# disables Immich's own version check and FUTO Backups, is merged with a notifications.smtp
# block generated from the environment on every start. With no relay the block is
# omitted, so any SMTP the owner set inside Immich's admin UI is left untouched.
# Immich reads this file fresh each boot, so regenerating it here — before the
# real start.sh runs — takes effect. Failure never blocks startup: the base
# config is restored so the server still boots (just without a MOS-set relay).
BASE_CONFIG="/etc/immich/immich-config.base.json"
RUNTIME_CONFIG="${IMMICH_CONFIG_FILE:-/etc/immich/immich-config.json}"

mkdir -p "$(dirname "$RUNTIME_CONFIG")" 2>/dev/null || true

if ! MOS_BASE_CONFIG="$BASE_CONFIG" MOS_RUNTIME_CONFIG="$RUNTIME_CONFIG" node <<'JS'
const fs = require('fs');
const base = (() => {
  try { return JSON.parse(fs.readFileSync(process.env.MOS_BASE_CONFIG, 'utf8')); } catch { return {}; }
})();
const e = process.env;
const bool = (v) => ['1', 'true', 'yes', 'on'].includes(String(v || '').trim().toLowerCase());
const host = (e.MOS_SMTP_HOST || '').trim();
const config = { ...base };
if (host) {
  const fromAddress = (e.MOS_SMTP_FROM || '').trim();
  const fromName = (e.MOS_SMTP_FROM_NAME || '').trim();
  const port = Number.parseInt(e.MOS_SMTP_PORT || '', 10);
  config.notifications = {
    ...(base.notifications || {}),
    smtp: {
      enabled: true,
      from: fromName ? `${fromName} <${fromAddress}>` : fromAddress,
      replyTo: '',
      transport: {
        host,
        // secure = implicit TLS (port 465); STARTTLS is negotiated when false.
        ignoreCert: bool(e.MOS_SMTP_ALLOW_INVALID_CERT),
        password: e.MOS_SMTP_PASSWORD || '',
        port: Number.isInteger(port) ? port : 587,
        secure: bool(e.MOS_SMTP_IMPLICIT_TLS),
        username: e.MOS_SMTP_USERNAME || '',
      },
    },
  };
}
// "Sign in with My Own Suite". link_owner ties the owner's MOS identity to the administrator;
// without the email scope Immich cannot match any other account, and auto-register stays off.
const issuer = (e.MOS_OIDC_ISSUER || '').trim();
if (issuer) {
  config.oauth = {
    ...(base.oauth || {}),
    autoLaunch: false,
    autoRegister: false,
    buttonText: 'Sign in with My Own Suite',
    clientId: e.MOS_OIDC_CLIENT_ID || '',
    clientSecret: e.MOS_OIDC_CLIENT_SECRET || '',
    enabled: true,
    issuerUrl: issuer,
    // Phone apps keep the password: Immich's relay would hand the code to any app claiming app.immich://.
    mobileOverrideEnabled: false,
    scope: 'openid profile',
    tokenEndpointAuthMethod: 'client_secret_post',
  };
}
fs.writeFileSync(process.env.MOS_RUNTIME_CONFIG, `${JSON.stringify(config, null, 2)}\n`);
JS
then
  echo "MOS: could not generate Immich config with the relay; starting from the base config"
  cp "$BASE_CONFIG" "$RUNTIME_CONFIG" 2>/dev/null || true
fi


# The administrator and the API key in KEY_FILE are made by mos-account, which MOS
# runs once the server is healthy. On every start with that key, a background job
# makes sure the Photos library over the folder MOS mounted exists, and scans it.
START=/usr/src/app/server/bin/start.sh
KEY_FILE=/usr/src/app/upload/.mos-api-key

scan_photos() {
  MOS_SERVER_PID=$1 MOS_KEY_FILE="$KEY_FILE" MOS_PHOTOS_PATH=/media/photos node <<'JS'
const fs = require('fs');
const api = 'http://127.0.0.1:2283/api';
const server = Number(process.env.MOS_SERVER_PID);
const photos = process.env.MOS_PHOTOS_PATH;
const log = (message) => console.log(`MOS: ${message}`);
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const running = () => { try { process.kill(server, 0); return true; } catch { return false; } };

async function call(method, path, key, body) {
  const response = await fetch(`${api}${path}`, {
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(key ? { 'x-api-key': key } : {}) },
    method,
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}`);
  return response.status === 204 ? null : response.json();
}

async function serverAnswers() {
  for (let attempt = 0; attempt < 600 && running(); attempt += 1) {
    try { if ((await call('GET', '/server/ping')).res === 'pong') return true; } catch {}
    await sleep(2000);
  }
  return false;
}

(async () => {
  if (!await serverAnswers()) { log('Immich did not answer; the Photos library is retried at the next start'); return; }
  const key = fs.readFileSync(process.env.MOS_KEY_FILE, 'utf8').trim();
  try { await call('GET', '/users/me', key); } catch { log(`Immich refused the API key in ${process.env.MOS_KEY_FILE}; the Photos library is left as it is`); return; }
  if (!fs.existsSync(photos)) return;
  try {
    let library = (await call('GET', '/libraries', key)).find((item) => item.importPaths.includes(photos));
    if (!library) {
      const owner = await call('GET', '/users/me', key);
      library = await call('POST', '/libraries', key, { importPaths: [photos], name: 'Photos', ownerId: owner.id });
      log('added the Photos library');
    }
    await call('POST', `/libraries/${library.id}/scan`, key);
    log('asked Immich to scan the Photos library');
  } catch (error) {
    log(`could not set up the Photos library (${error.message}); retried at the next start`);
  }
})();
JS
}

# Ties the owner's MOS identity to the oldest administrator once. A later unlink inside
# Immich is respected: the owner links again from Immich's account settings.
link_owner() {
  MOS_SERVER_PID=$1 node <<'JS'
const fs = require('fs');
const postgres = require('/usr/src/app/server/node_modules/postgres');
const server = Number(process.env.MOS_SERVER_PID);
const subject = process.env.MOS_OIDC_SUBJECT.trim();
const marker = '/usr/src/app/upload/.mos-oidc-linked';
const log = (message) => console.log(`MOS: ${message}`);
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const running = () => { try { process.kill(server, 0); return true; } catch { return false; } };

async function serverAnswers() {
  for (let attempt = 0; attempt < 600 && running(); attempt += 1) {
    try {
      if ((await fetch('http://127.0.0.1:2283/api/server/ping', { signal: AbortSignal.timeout(5000) })).ok) return true;
    } catch {}
    await sleep(2000);
  }
  return false;
}

(async () => {
  if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === subject) return;
  if (!await serverAnswers()) return;
  const env = process.env;
  const sql = postgres({ database: env.DB_DATABASE_NAME, host: env.DB_HOSTNAME, max: 1, password: env.DB_PASSWORD, port: Number(env.DB_PORT || 5432), username: env.DB_USERNAME });
  try {
    const linked = await sql`
      UPDATE "user" SET "oauthId" = ${subject}
      WHERE id = (SELECT id FROM "user" WHERE "isAdmin" AND "deletedAt" IS NULL ORDER BY "createdAt", id LIMIT 1)
        AND NOT EXISTS (SELECT 1 FROM "user" WHERE "oauthId" = ${subject})
      RETURNING id`;
    if ((await sql`SELECT 1 FROM "user" WHERE "oauthId" = ${subject} AND "isAdmin"`).length) fs.writeFileSync(marker, `${subject}\n`, { mode: 0o600 });
    if (linked.length) log('linked My Own Suite sign-in to the administrator');
  } catch (error) {
    log(`could not link My Own Suite sign-in (${error.message}); retried at the next start`);
  } finally {
    await sql.end();
  }
})();
JS
}

# The base image starts via `tini -- /bin/bash -c start.sh`; start.sh sets up
# mimalloc, ffmpeg lib paths, secrets and the threadpool before exec'ing node.
# Hand off to it unchanged; exec keeps this PID, which the scan watches.
[ -s "$KEY_FILE" ] && scan_photos $$ &
[ -n "${MOS_OIDC_SUBJECT:-}" ] && link_owner $$ &
exec "$START" "$@"
