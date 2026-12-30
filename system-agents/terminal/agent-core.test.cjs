const assert = require('node:assert/strict');
const test = require('node:test');

const { CommandFailure } = require('../lib/command-output.cjs');
const { TerminalAgentCore } = require('./agent-core.cjs');

const CLIENT = '3f2b8c1e-4a5d-4e6f-8a9b-0c1d2e3f4a5b';
const NOW = Date.parse('2026-12-23T12:00:00.000Z');

function harness({ expiresAt = '2026-12-23T13:00:00.000Z', run } = {}) {
  const logged = [];
  const calls = [];
  const core = new TerminalAgentCore({
    clientId: CLIENT,
    expiresAt,
    log: (line) => logged.push(line),
    now: () => NOW,
    run: run || (async (file, args, options) => { calls.push({ args, file, options }); return { exitCode: 0, output: 'printed-by-the-command\n' }; }),
  });
  return { calls, core, logged };
}

test('a command runs in bash as given, as root\'s own group with the usual umask, and the journal records the command but not its output', async () => {
  const h = harness();
  const answer = await h.core.runCommand({ command: 'echo hello', timeoutSeconds: 5 });
  assert.deepEqual(answer, { exitCode: 0, output: 'printed-by-the-command\n', signal: null, timedOut: false });
  assert.equal(h.calls[0].file, '/bin/bash');
  assert.deepEqual(h.calls[0].args, ['-c', 'umask 022\necho hello']);
  assert.equal(h.calls[0].options.gid, 0, 'never the unit\'s mos-agent group, which Suite Manager\'s user is in');
  assert.equal(h.calls[0].options.timeoutMs, 5_000);
  assert.equal(h.calls[0].options.fullOutput, true);
  assert.equal(h.logged.length, 1);
  assert.match(h.logged[0], /echo hello/u);
  assert.doesNotMatch(h.logged[0], /printed-by-the-command/u);
});

test('a failing or overrunning command is an answer with its output, not an error', async () => {
  const failing = harness({ run: async () => { throw new CommandFailure('COMMAND_FAILED', { exitCode: 2, output: 'no such file' }); } });
  assert.deepEqual(await failing.core.runCommand({ command: 'ls /nope' }), { exitCode: 2, output: 'no such file', signal: null, timedOut: false });
  const slow = harness({ run: async () => { throw new CommandFailure('COMMAND_TIMEOUT', { output: 'partial', signal: 'SIGTERM', timeoutMs: 60_000 }); } });
  assert.equal((await slow.core.runCommand({ command: 'sleep 999' })).timedOut, true);
});

test('once the grant has run out nothing runs, whatever systemd allowed', async () => {
  const h = harness({ expiresAt: '2026-12-23T11:59:59.000Z' });
  assert.equal(h.core.status().open, false);
  await assert.rejects(h.core.runCommand({ command: 'id' }), { code: 'TERMINAL_ACCESS_ENDED' });
  assert.equal(h.calls.length, 0);
  assert.equal(h.logged.length, 0);
});

test('a request with other fields, no command, or a time limit out of range is refused', async () => {
  const h = harness();
  for (const body of [{}, { command: '  ' }, { command: 'id', cwd: '/' }, { command: 'id', timeoutSeconds: 0 }, { command: 'id', timeoutSeconds: 301 }, { command: 'x'.repeat(16 * 1024 + 1) }]) {
    await assert.rejects(h.core.runCommand(body), { code: 'TERMINAL_REQUEST_INVALID' });
  }
  assert.equal(h.calls.length, 0);
});
