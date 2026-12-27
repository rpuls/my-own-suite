'use strict';

const { CodedError } = require('../../shared/coded-error.cjs');
const { CommandFailure, runCommand } = require('../lib/command-output.cjs');
const { TERMINAL_COMMAND_MAX_CHARS, TERMINAL_COMMAND_TIMEOUT } = require('../../shared/terminal-access.cjs');

const COMMAND_ENV = Object.freeze({
  DEBIAN_FRONTEND: 'noninteractive',
  HOME: '/root',
  LANG: 'C.UTF-8',
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  TERM: 'dumb',
});

// The unit runs with group mos-agent and umask 0007 only so Suite Manager can reach its socket;
// a command is root's own, so the files it makes are root:root and readable as usual.
const ROOT_GID = 0;
const ROOT_UMASK = 'umask 022';

function refusal(message) {
  return new CodedError('TERMINAL_REQUEST_INVALID', message, { statusCode: 400 });
}

function runRequest(body) {
  const keys = Object.keys(body || {});
  if (keys.some((key) => !['command', 'timeoutSeconds'].includes(key))) throw refusal('The request has fields this agent does not take.');
  const { command, timeoutSeconds = TERMINAL_COMMAND_TIMEOUT.default } = body;
  if (typeof command !== 'string' || !command.trim()) throw refusal('Send a command to run.');
  if (command.length > TERMINAL_COMMAND_MAX_CHARS) throw refusal(`A command is at most ${TERMINAL_COMMAND_MAX_CHARS} characters.`);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > TERMINAL_COMMAND_TIMEOUT.max) {
    throw refusal(`The time limit is 1 to ${TERMINAL_COMMAND_TIMEOUT.max} seconds.`);
  }
  return { command, timeoutSeconds };
}

// The grant arrives in the environment from the drop-in; the agent refuses once its
// time is up, whatever systemd's own limit says after a restart reset it.
class TerminalAgentCore {
  constructor({ clientId, expiresAt, log = (line) => process.stdout.write(`${line}\n`), now = () => Date.now(), run = runCommand }) {
    this.clientId = clientId || null;
    this.expiresAt = expiresAt || null;
    this.log = log;
    this.now = now;
    this.run = run;
  }

  msLeft() {
    const end = Date.parse(this.expiresAt);
    return Number.isNaN(end) || !this.clientId ? 0 : Math.max(0, end - this.now());
  }

  status() {
    return { clientId: this.clientId, expiresAt: this.expiresAt, open: this.msLeft() > 0 };
  }

  // Each command goes to the journal as the record of what was run, and the output stays out of it.
  async runCommand(body) {
    const { command, timeoutSeconds } = runRequest(body);
    if (this.msLeft() === 0) throw new CodedError('TERMINAL_ACCESS_ENDED', 'Terminal access has ended.', { statusCode: 403 });
    this.log(`[mos-terminal-agent] ${this.clientId} ran ${JSON.stringify(command)}`);
    try {
      const { output } = await this.run('/bin/bash', ['-c', `${ROOT_UMASK}\n${command}`], { cwd: '/root', env: COMMAND_ENV, fullOutput: true, gid: ROOT_GID, timeoutMs: timeoutSeconds * 1_000 });
      return { exitCode: 0, output, signal: null, timedOut: false };
    } catch (error) {
      if (!(error instanceof CommandFailure)) throw error;
      return { exitCode: error.exitCode, output: error.output, signal: error.signal, timedOut: error.timedOut };
    }
  }
}

module.exports = { TerminalAgentCore, runRequest };
