const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const STATE_FILENAME = 'oidc-provider.json';

function freshState() {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    cookieKeys: [crypto.randomBytes(32).toString('base64url')],
    signingKey: { ...privateKey.export({ format: 'jwk' }), alg: 'RS256', kid: crypto.randomBytes(8).toString('hex'), use: 'sig' },
    // The owner's identity in every app. Never the owner row id (always 1) nor the
    // email, which the owner can change: apps link their account to this value.
    subject: crypto.randomUUID(),
  };
}

function isComplete(state) {
  return Boolean(state?.subject && state.signingKey?.d && Array.isArray(state.cookieKeys) && state.cookieKeys.length);
}

// Kept beside the database so a backup and a restore carry it: a new subject
// would make every app treat the owner as a stranger.
function loadOidcState(stateDir) {
  const target = path.join(stateDir, STATE_FILENAME);
  let found = true;
  try {
    const stored = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (isComplete(stored)) return stored;
  } catch (error) {
    found = error.code !== 'ENOENT';
  }
  // A damaged file is set aside, never overwritten: it holds the subject every app links to.
  if (found) fs.renameSync(target, `${target}.damaged-${Date.now()}`);
  const state = freshState();
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  return state;
}

module.exports = { STATE_FILENAME, loadOidcState };
