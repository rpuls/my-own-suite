const assert = require('node:assert/strict');
const test = require('node:test');

const { withRoutes } = require('./support/route-harness.cjs');

const PASSWORD = 'right horse battery';

function services(calls) {
  return {
    aiConnections: {
      createClient: (input) => { calls.push(['create', input.name]); return { client: { id: 'cc' }, token: 'new-client-token' }; },
      rotateClientToken: (clientId) => { calls.push(['rotate', clientId]); return { token: 'rotated-token' }; },
      status: async () => ({ clients: [] }),
    },
    chatGptTunnel: { status: async () => null },
    setup: { verifyOwnerPassword: async (password) => password === PASSWORD },
  };
}

test('a new token for an assistant asks for the Suite Manager password', async () => {
  const calls = [];
  await withRoutes(services(calls), async (call) => {
    const missing = await call('POST', '/settings/ai/clients/cc/token');
    assert.deepEqual([missing.status, missing.json().code], [400, 'INVALID_PASSWORD']);
    const wrong = await call('POST', '/settings/ai/clients/cc/token', { body: { ownerPassword: 'guess' } });
    assert.deepEqual([wrong.status, wrong.json().code], [400, 'INVALID_PASSWORD']);
    const right = await call('POST', '/settings/ai/clients/cc/token', { body: { ownerPassword: PASSWORD } });
    assert.deepEqual([right.status, right.json().token], [200, 'rotated-token']);
  });
  assert.deepEqual(calls, [['rotate', 'cc']]);
});

test('adding an assistant asks for the Suite Manager password', async () => {
  const calls = [];
  await withRoutes(services(calls), async (call) => {
    const wrong = await call('POST', '/settings/ai/clients', { body: { name: 'Laptop', ownerPassword: 'guess' } });
    assert.equal(wrong.status, 400);
    const right = await call('POST', '/settings/ai/clients', { body: { name: 'Laptop', ownerPassword: PASSWORD } });
    assert.deepEqual([right.status, right.json().token], [200, 'new-client-token']);
  });
  assert.deepEqual(calls, [['create', 'Laptop']]);
});
