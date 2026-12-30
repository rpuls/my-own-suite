const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { TerminalAccess } = require('./terminal-access.cjs');

const CLIENT = '3f2b8c1e-4a5d-4e6f-8a9b-0c1d2e3f4a5b';
const NOW = Date.parse('2026-12-23T12:00:00.000Z');

function harness({ active = true } = {}) {
  const dropIn = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mos-terminal-')), 'mos-terminal-agent.service.d', 'grant.conf');
  const commands = [];
  const access = new TerminalAccess({
    dropIn,
    execute: async (file, args) => {
      commands.push(args.join(' '));
      if (args[0] === 'is-active' && !active) throw new Error('inactive');
    },
    now: () => NOW,
  });
  return { access, commands, dropIn };
}

test('start writes the grant under /run with a matching systemd limit, then starts the agent', async () => {
  const h = harness();
  const answer = await h.access.start({ clientId: CLIENT, expiresAt: '2026-12-23T13:00:00.000Z' });
  assert.deepEqual(answer, { grant: { clientId: CLIENT, expiresAt: '2026-12-23T13:00:00.000Z' } });
  const dropIn = fs.readFileSync(h.dropIn, 'utf8');
  assert.match(dropIn, new RegExp(`Environment=MOS_TERMINAL_CLIENT=${CLIENT}`, 'u'));
  assert.match(dropIn, /Environment=MOS_TERMINAL_EXPIRES_AT=2026-12-23T13:00:00\.000Z/u);
  assert.match(dropIn, /RuntimeMaxSec=3600/u);
  assert.deepEqual(h.commands, ['daemon-reload', 'restart mos-terminal-agent.service']);
  assert.deepEqual(await h.access.status(), answer);
});

test('a grant that has run out, or whose agent is not running, is no grant', async () => {
  const stopped = harness({ active: false });
  await stopped.access.start({ clientId: CLIENT, expiresAt: '2026-12-23T13:00:00.000Z' });
  assert.deepEqual(await stopped.access.status(), { grant: null });

  const expired = harness();
  fs.mkdirSync(path.dirname(expired.dropIn), { recursive: true });
  fs.writeFileSync(expired.dropIn, `[Service]\nEnvironment=MOS_TERMINAL_CLIENT=${CLIENT}\nEnvironment=MOS_TERMINAL_EXPIRES_AT=2026-12-23T11:00:00.000Z\n`);
  assert.deepEqual(await expired.access.status(), { grant: null });
});

test('start refuses other fields, an id that is not an assistant id, and an end in the past or beyond seven days', async () => {
  const h = harness();
  for (const body of [
    { clientId: CLIENT },
    { clientId: CLIENT, expiresAt: '2026-12-23T13:00:00.000Z', command: 'id' },
    { clientId: '../../etc', expiresAt: '2026-12-23T13:00:00.000Z' },
    { clientId: CLIENT, expiresAt: '2026-12-23T11:00:00.000Z' },
    { clientId: CLIENT, expiresAt: '2027-01-01T12:00:00.000Z' },
  ]) {
    await assert.rejects(h.access.start(body), { code: 'TERMINAL_ACCESS_REQUEST_INVALID' });
  }
  assert.equal(fs.existsSync(h.dropIn), false);
  assert.deepEqual(h.commands, []);
});

test('stop takes the agent down and the grant away, even when systemctl fails', async () => {
  const h = harness();
  await h.access.start({ clientId: CLIENT, expiresAt: '2026-12-23T13:00:00.000Z' });
  h.access.execute = async (file, args) => { h.commands.push(args.join(' ')); throw new Error('systemctl failed'); };
  assert.deepEqual(await h.access.stop(), { grant: null });
  assert.equal(fs.existsSync(h.dropIn), false);
  assert.deepEqual(h.commands.slice(-2), ['stop mos-terminal-agent.service', 'daemon-reload']);
});
