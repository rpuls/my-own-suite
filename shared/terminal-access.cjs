'use strict';

// Terminal access: one AI assistant the owner chose may run commands on the host
// as root until a set time. The grant exists only as a runtime drop-in under /run,
// so a restart, a reinstall or a restore from backup always ends it.

const TERMINAL_AGENT_UNIT = 'mos-terminal-agent.service';
const TERMINAL_AGENT_SOCKET = '/run/mos-terminal-agent/agent.sock';
const TERMINAL_GRANT_DROPIN = `/run/systemd/system/${TERMINAL_AGENT_UNIT}.d/grant.conf`;
const TERMINAL_DURATIONS = Object.freeze({ '1h': 3_600, '24h': 86_400, '7d': 604_800 });
const TERMINAL_MAX_SECONDS = Math.max(...Object.values(TERMINAL_DURATIONS));
const TERMINAL_COMMAND_TIMEOUT = Object.freeze({ default: 60, max: 300 });
const TERMINAL_COMMAND_MAX_CHARS = 16 * 1024;
const CLIENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

// Never enabled, so nothing starts it at boot; only the app agent starts it, and only with a grant in place.
function renderTerminalAgentUnit({ mosRoot }) {
  return `[Unit]
Description=MOS terminal access for one AI assistant
After=network-online.target docker.service mos-vault.service
Requires=mos-vault.service
ConditionPathExists=${TERMINAL_GRANT_DROPIN}

[Service]
Type=simple
User=root
Group=mos-agent
UMask=0007
RuntimeDirectory=mos-terminal-agent
RuntimeDirectoryMode=2770
WorkingDirectory=/root
Environment=NODE_ENV=production
Environment=HOME=/root
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=MOS_TERMINAL_AGENT_SOCKET=${TERMINAL_AGENT_SOCKET}
ExecStart=/usr/bin/node ${mosRoot}/system-agents/terminal/agent.cjs
Restart=no
`;
}

function renderTerminalGrant({ clientId, expiresAt, seconds }) {
  return `[Service]
Environment=MOS_TERMINAL_CLIENT=${clientId}
Environment=MOS_TERMINAL_EXPIRES_AT=${expiresAt}
RuntimeMaxSec=${seconds}
`;
}

function parseTerminalGrant(text) {
  const value = (key) => new RegExp(`^Environment=${key}=(\\S+)$`, 'mu').exec(String(text || ''))?.[1] ?? null;
  const clientId = value('MOS_TERMINAL_CLIENT');
  const expiresAt = value('MOS_TERMINAL_EXPIRES_AT');
  if (!clientId || !CLIENT_ID_PATTERN.test(clientId) || !expiresAt || Number.isNaN(Date.parse(expiresAt))) return null;
  return { clientId, expiresAt };
}

module.exports = {
  CLIENT_ID_PATTERN,
  TERMINAL_AGENT_SOCKET,
  TERMINAL_AGENT_UNIT,
  TERMINAL_COMMAND_MAX_CHARS,
  TERMINAL_COMMAND_TIMEOUT,
  TERMINAL_DURATIONS,
  TERMINAL_GRANT_DROPIN,
  TERMINAL_MAX_SECONDS,
  parseTerminalGrant,
  renderTerminalAgentUnit,
  renderTerminalGrant,
};
