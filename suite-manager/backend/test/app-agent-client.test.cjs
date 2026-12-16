const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { AppAgentClient } = require('../src/apps/app-agent-client.cjs');

function socketPathFor(name) {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\mos-app-agent-client-${process.pid}-${name}`
    : path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mos-app-agent-client-')), `${name}.sock`);
}

// An agent that takes longer than the client's read limit to answer anything.
async function slowAgent(t, name, delayMs) {
  const socketPath = socketPathFor(name);
  const server = http.createServer((request, response) => {
    request.resume();
    setTimeout(() => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ status: 'done' }));
    }, delayMs);
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(() => server.close());
  return new AppAgentClient({ socketPath, timeoutMs: 100 });
}

test('a change waits for the agent however long it works, so it is never cut off half done', async (t) => {
  const client = await slowAgent(t, 'change', 400);
  assert.deepEqual(await client.apply({}), { status: 'done' });
  assert.deepEqual(await client.buildPackageUpdate({}), { status: 'done' });
  assert.deepEqual(await client.remove({}), { status: 'done' });
});

test('a read the screens wait on gives up on an agent that does not answer', async (t) => {
  const client = await slowAgent(t, 'read', 400);
  await assert.rejects(client.status(), (error) => error.code === 'APP_AGENT_TIMEOUT' && error.statusCode === 503);
  await assert.rejects(client.containerStates(), (error) => error.code === 'APP_AGENT_TIMEOUT');
});
