// The `account` block of a package manifest, read the same way by Suite Manager,
// which checks the owner's sign-in before anything is built, and by the app agent,
// which runs the command. The password is never stored: this module only checks it.

const PLATFORM_MIN_PASSWORD_LENGTH = 8;
// In UTF-16 code units, as the app agent measures every account value it accepts.
const ACCOUNT_VALUE_MAX_LENGTH = 1024;
const COMMAND_TIMEOUT_MS = 120_000;
const COMMAND_ERRORS = new Set(['failed', 'not-ready', 'password-rejected', 'username-rejected']);

// Null when the manifest declares no account, or one whose shape cannot be run.
function accountOf(manifest) {
  const block = manifest?.account;
  if (!block || typeof block !== 'object' || Array.isArray(block)) return null;
  const { command, service } = block;
  if (typeof service !== 'string' || !Array.isArray(command) || !command.length
      || command.some((part) => typeof part !== 'string' || !part || part.includes('${')) || !command[0].startsWith('/')) {
    return null;
  }
  const limits = block.password && typeof block.password === 'object' ? block.password : {};
  return {
    command: [...command],
    maxBytes: Number.isInteger(limits.maxBytes) ? limits.maxBytes : null,
    minLength: Math.max(PLATFORM_MIN_PASSWORD_LENGTH, Number.isInteger(limits.minLength) ? limits.minLength : 0),
    reset: block.reset !== false,
    service,
    usernameField: typeof block.username?.field === 'string' ? block.username.field : null,
    usernamePattern: typeof block.username?.pattern === 'string' ? block.username.pattern : null,
  };
}

// The reason a sign-in cannot be used, in the owner's words, or null.
function accountInputProblem(account, { password, username }) {
  if (typeof password !== 'string' || [...password].length < account.minLength) {
    return { field: 'password', message: `Choose a password of at least ${account.minLength} characters.` };
  }
  if (password.length > ACCOUNT_VALUE_MAX_LENGTH) {
    return { field: 'password', message: `Choose a password of at most ${ACCOUNT_VALUE_MAX_LENGTH} characters.` };
  }
  if (account.maxBytes && Buffer.byteLength(password) > account.maxBytes) {
    return { field: 'password', message: `This app takes passwords of at most ${account.maxBytes} bytes; choose a shorter one.` };
  }
  if (/[\u0000-\u001f\u007f]/u.test(password)) return { field: 'password', message: 'A password cannot contain control characters.' };
  if (account.usernameField) {
    if (typeof username !== 'string' || !username.trim()) return { field: 'username', message: 'Choose a sign-in name.' };
    if (account.usernamePattern && !new RegExp(`^(?:${account.usernamePattern})$`, 'u').test(username)) {
      return { field: 'username', message: 'This app does not accept that sign-in name.' };
    }
  }
  return null;
}

// The command's last line: { result } on success, { error, detail } otherwise.
function parseAccountAnswer(output) {
  const lines = String(output || '').trim().split('\n');
  try {
    const answer = JSON.parse(lines[lines.length - 1]);
    if (answer?.result === 'created' || answer?.result === 'updated') return { result: answer.result };
    if (COMMAND_ERRORS.has(answer?.error)) return { detail: typeof answer.detail === 'string' ? answer.detail : '', error: answer.error };
  } catch {}
  return { detail: 'The command gave no answer MOS understands.', error: 'failed' };
}

function commandShaped(command) {
  return Array.isArray(command) && command.length > 0 && command[0]?.startsWith?.('/')
    && command.every((part) => typeof part === 'string' && part && !part.includes('${'));
}

// The AI tools export's `auth.token`: the commands that issue and revoke the token
// MOS's AI gateway signs in with. Null when the package has none, or one that cannot run.
function aiTokenCommandsOf(manifest) {
  const exported = Object.values(manifest?.exports || {}).find((capability) => capability?.type === 'mcp-server');
  const token = exported?.auth?.token;
  if (!token || typeof token.service !== 'string' || !commandShaped(token.issue) || !commandShaped(token.revoke)) return null;
  return { issue: [...token.issue], revoke: [...token.revoke], service: token.service };
}

// Issue answers { token }; revoke answers { result: 'revoked' }.
function parseAiTokenAnswer(output, verb) {
  const lines = String(output || '').trim().split('\n');
  try {
    const answer = JSON.parse(lines[lines.length - 1]);
    if (verb === 'issue' && typeof answer?.token === 'string' && answer.token) return { token: answer.token };
    if (verb === 'revoke' && answer?.result === 'revoked') return { result: 'revoked' };
  } catch {}
  return null;
}

module.exports = { ACCOUNT_VALUE_MAX_LENGTH, COMMAND_TIMEOUT_MS, PLATFORM_MIN_PASSWORD_LENGTH, accountInputProblem, accountOf, aiTokenCommandsOf, commandShaped, parseAccountAnswer, parseAiTokenAnswer };
