#!/usr/bin/env node

const { CodedError } = require('../../shared/coded-error.cjs');
const { TERMINAL_AGENT_SOCKET } = require('../../shared/terminal-access.cjs');
const { routeTable, serveOnSocket } = require('../lib/agent-server.cjs');
const { TerminalAgentCore } = require('./agent-core.cjs');

const core = new TerminalAgentCore({ clientId: process.env.MOS_TERMINAL_CLIENT, expiresAt: process.env.MOS_TERMINAL_EXPIRES_AT });

if (core.msLeft() === 0) {
  process.stdout.write('[mos-terminal-agent] no open grant, stopping\n');
  process.exit(0);
}

const server = routeTable({
  'GET /v1/status': () => core.status(),
  'POST /v1/run': (body) => core.runCommand(body),
}, {
  bodyLimit: 64 * 1024,
  failure(error) {
    const known = error instanceof CodedError && Number.isInteger(error.statusCode);
    return {
      payload: { code: known ? error.code : 'TERMINAL_RUN_FAILED', error: known ? error.message : 'The command could not be started.' },
      statusCode: known ? error.statusCode : 500,
    };
  },
});

serveOnSocket(server, { name: 'mos-terminal-agent', socketPath: process.env.MOS_TERMINAL_AGENT_SOCKET || TERMINAL_AGENT_SOCKET });

setTimeout(() => {
  process.stdout.write('[mos-terminal-agent] terminal access ended\n');
  process.exit(0);
}, core.msLeft());
