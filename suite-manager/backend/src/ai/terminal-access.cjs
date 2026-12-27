'use strict';

const { CodedError } = require('../../../../shared/coded-error.cjs');
const { TERMINAL_AGENT_SOCKET, TERMINAL_COMMAND_TIMEOUT, TERMINAL_DURATIONS } = require('../../../../shared/terminal-access.cjs');
const { requestAgent } = require('../agent-request.cjs');

const ANSWER_MARGIN_MS = 15_000;

class TerminalAccessError extends CodedError {
  constructor(code, message, statusCode = 400) {
    super(code, message, { statusCode });
  }
}

class TerminalAgentClient {
  constructor({ socketPath = process.env.MOS_TERMINAL_AGENT_SOCKET || TERMINAL_AGENT_SOCKET } = {}) {
    this.socketPath = socketPath;
  }

  async run({ command, timeoutSeconds }) {
    const answer = await requestAgent({
      body: { command, timeoutSeconds },
      method: 'POST',
      path: '/v1/run',
      socketPath: this.socketPath,
      timeoutMs: timeoutSeconds * 1_000 + ANSWER_MARGIN_MS,
    }).catch((error) => {
      throw new TerminalAccessError('TERMINAL_AGENT_UNAVAILABLE', error.timedOut ? 'The server did not answer in time.' : 'Terminal access is not running on the server.', 503);
    });
    if (answer.ok) return answer.body;
    throw new TerminalAccessError(answer.body.code || 'TERMINAL_RUN_REFUSED', answer.body.error || 'The server refused the command.', 409);
  }
}

// The grant is the host's: the app agent holds it under /run, so Suite Manager
// only mirrors it, and a server restart, which ends it there, ends it here too.
class TerminalAccess {
  constructor({ aiStore, appAgent, now = () => new Date(), onChanged = () => {}, terminalAgent = new TerminalAgentClient() }) {
    this.aiStore = aiStore;
    this.appAgent = appAgent;
    this.now = now;
    this.onChanged = onChanged;
    this.terminalAgent = terminalAgent;
    this.mirrored = null;
    this.expiryTimer = null;
  }

  current() {
    return this.mirrored && Date.parse(this.mirrored.expiresAt) > this.now().getTime() ? this.mirrored : null;
  }

  allows(client) {
    const grant = this.current();
    return Boolean(grant && client?.enabled && client.route !== 'app' && grant.clientId === client.id);
  }

  status() {
    return { durations: Object.keys(TERMINAL_DURATIONS), grant: this.current() };
  }

  mirror(grant) {
    const before = this.current()?.clientId ?? null;
    this.mirrored = grant?.clientId && grant?.expiresAt ? { clientId: grant.clientId, expiresAt: grant.expiresAt } : null;
    clearTimeout(this.expiryTimer);
    const left = this.mirrored ? Date.parse(this.mirrored.expiresAt) - this.now().getTime() : 0;
    if (left > 0) {
      this.expiryTimer = setTimeout(() => this.mirror(null), left);
      this.expiryTimer.unref?.();
    }
    const after = this.current()?.clientId ?? null;
    for (const clientId of new Set([before, after])) if (clientId) this.onChanged(clientId);
  }

  // A grant for an assistant MOS no longer has is ended, since no row could offer to end it.
  async refresh() {
    let grant = null;
    try {
      grant = (await this.appAgent.request('GET', '/v1/terminal-access'))?.grant ?? null;
    } catch {}
    if (grant?.clientId && !this.aiStore.clientById(grant.clientId)) {
      await this.end().catch(() => {});
      return;
    }
    this.mirror(grant);
  }

  async grant(clientId, duration) {
    const client = this.aiStore.clientById(clientId);
    if (!client) throw new TerminalAccessError('AI_CLIENT_NOT_FOUND', 'That assistant is not in MOS.', 404);
    if (client.route === 'app') throw new TerminalAccessError('TERMINAL_APP_CLIENT', 'An assistant installed in your suite never gets terminal access.', 409);
    if (!client.enabled) throw new TerminalAccessError('TERMINAL_CLIENT_OFF', `Turn ${client.name} on first.`, 409);
    if (!Object.hasOwn(TERMINAL_DURATIONS, duration)) throw new TerminalAccessError('TERMINAL_DURATION_INVALID', 'Choose how long the access lasts.');
    const held = this.current();
    if (held && held.clientId !== clientId) throw new TerminalAccessError('TERMINAL_HELD_BY_OTHER', `Another assistant has terminal access right now. End it there to give it to ${client.name}.`, 409);
    const expiresAt = new Date(this.now().getTime() + TERMINAL_DURATIONS[duration] * 1_000).toISOString();
    const answer = await this.appAgent.request('POST', '/v1/terminal-access/start', { clientId, expiresAt });
    this.mirror(answer.grant);
  }

  // Mirrored as ended even when the agent did not answer: switching off must always look switched off.
  async end() {
    try {
      await this.appAgent.request('POST', '/v1/terminal-access/stop', {});
    } finally {
      this.mirror(null);
    }
  }

  async clientGone(clientId) {
    if (this.current()?.clientId === clientId) await this.end().catch(() => {});
  }

  async run(client, { command, timeoutSeconds = TERMINAL_COMMAND_TIMEOUT.default }) {
    if (!this.allows(client)) throw new TerminalAccessError('TERMINAL_ACCESS_ENDED', 'Terminal access has ended.', 403);
    try {
      return await this.terminalAgent.run({ command, timeoutSeconds });
    } catch (error) {
      if (['TERMINAL_AGENT_UNAVAILABLE', 'TERMINAL_ACCESS_ENDED'].includes(error.code)) await this.refresh();
      throw error;
    }
  }
}

module.exports = { TerminalAccess, TerminalAccessError, TerminalAgentClient };
