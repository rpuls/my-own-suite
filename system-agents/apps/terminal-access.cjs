const fsp = require('node:fs/promises');
const path = require('node:path');

const { CodedError } = require('../../shared/coded-error.cjs');
const {
  CLIENT_ID_PATTERN,
  TERMINAL_AGENT_UNIT,
  TERMINAL_GRANT_DROPIN,
  TERMINAL_MAX_SECONDS,
  parseTerminalGrant,
  renderTerminalGrant,
} = require('../../shared/terminal-access.cjs');

const SYSTEMCTL = '/usr/bin/systemctl';
const MIN_SECONDS = 60;

function refusal(message) {
  return new CodedError('TERMINAL_ACCESS_REQUEST_INVALID', message, { statusCode: 400 });
}

// The terminal agent's unit is written by the installer and every update and is
// never enabled; this gives it a grant under /run and starts it, or takes both away.
class TerminalAccess {
  constructor({ dropIn = TERMINAL_GRANT_DROPIN, execute, now = () => Date.now() }) {
    this.dropIn = dropIn;
    this.execute = execute;
    this.now = now;
  }

  async grant() {
    const grant = parseTerminalGrant(await fsp.readFile(this.dropIn, 'utf8').catch(() => ''));
    if (!grant || Date.parse(grant.expiresAt) <= this.now()) return null;
    const running = await this.execute(SYSTEMCTL, ['is-active', '--quiet', TERMINAL_AGENT_UNIT], { timeoutMs: 10_000 }).then(() => true, () => false);
    return running ? grant : null;
  }

  async status() {
    return { grant: await this.grant() };
  }

  startRequest(body) {
    const keys = Object.keys(body || {}).sort().join(',');
    if (keys !== 'clientId,expiresAt') throw refusal('The terminal access request has the wrong fields.');
    const { clientId, expiresAt } = body;
    if (typeof clientId !== 'string' || !CLIENT_ID_PATTERN.test(clientId)) throw refusal('That is not an assistant id.');
    const end = typeof expiresAt === 'string' ? Date.parse(expiresAt) : Number.NaN;
    const seconds = Math.ceil((end - this.now()) / 1_000);
    if (Number.isNaN(end) || seconds < MIN_SECONDS || seconds > TERMINAL_MAX_SECONDS + MIN_SECONDS) throw refusal('That is not a time terminal access can end at.');
    return { clientId, expiresAt: new Date(end).toISOString(), seconds };
  }

  async start(body) {
    const request = this.startRequest(body);
    await fsp.mkdir(path.dirname(this.dropIn), { recursive: true });
    await fsp.writeFile(`${this.dropIn}.next`, renderTerminalGrant(request), { mode: 0o644 });
    await fsp.rename(`${this.dropIn}.next`, this.dropIn);
    await this.execute(SYSTEMCTL, ['daemon-reload'], { timeoutMs: 60_000 });
    await this.execute(SYSTEMCTL, ['restart', TERMINAL_AGENT_UNIT], { timeoutMs: 30_000 });
    return { grant: { clientId: request.clientId, expiresAt: request.expiresAt } };
  }

  // Ending access must always work, so no step of it may stop the next.
  async stop() {
    await this.execute(SYSTEMCTL, ['stop', TERMINAL_AGENT_UNIT], { timeoutMs: 30_000 }).catch(() => {});
    await fsp.rm(this.dropIn, { force: true });
    await this.execute(SYSTEMCTL, ['daemon-reload'], { timeoutMs: 60_000 }).catch(() => {});
    return { grant: null };
  }
}

function terminalAccessRoutes(access) {
  return {
    'GET /v1/terminal-access': () => access.status(),
    'POST /v1/terminal-access/start': (body) => access.start(body),
    'POST /v1/terminal-access/stop': () => access.stop(),
  };
}

module.exports = { TerminalAccess, terminalAccessRoutes };
