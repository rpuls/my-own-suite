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

function terminalServices(calls, { developerMode }) {
  return {
    ...services(calls),
    aiConnections: { ...services(calls).aiConnections, updateClient: async (clientId, input) => { calls.push(['update', clientId, input.enabled]); } },
    setup: { preferences: () => ({ technicalControls: developerMode }), verifyOwnerPassword: async (password) => password === PASSWORD },
    terminalAccess: {
      clientGone: async (clientId) => { calls.push(['gone', clientId]); },
      grant: async (clientId, duration) => { calls.push(['grant', clientId, duration]); },
      status: () => null,
    },
  };
}

test('terminal access is given only with Developer mode on and the Suite Manager password', async () => {
  const calls = [];
  await withRoutes(terminalServices(calls, { developerMode: false }), async (call) => {
    const off = await call('POST', '/settings/ai/clients/cc/terminal', { body: { duration: '1h', ownerPassword: PASSWORD } });
    assert.deepEqual([off.status, off.json().code], [409, 'TERMINAL_NEEDS_DEVELOPER_MODE']);
  });
  await withRoutes(terminalServices(calls, { developerMode: true }), async (call) => {
    const wrong = await call('POST', '/settings/ai/clients/cc/terminal', { body: { duration: '1h', ownerPassword: 'guess' } });
    assert.equal(wrong.status, 400);
    assert.equal((await call('POST', '/settings/ai/clients/cc/terminal', { body: { duration: '1h', ownerPassword: PASSWORD } })).status, 200);
  });
  assert.deepEqual(calls, [['grant', 'cc', '1h']]);
});

test('turning an assistant off ends its terminal access, and turning it on does not give it back', async () => {
  const calls = [];
  await withRoutes(terminalServices(calls, { developerMode: true }), async (call) => {
    await call('PUT', '/settings/ai/clients/cc', { body: { enabled: false } });
    await call('PUT', '/settings/ai/clients/cc', { body: { enabled: true } });
  });
  assert.deepEqual(calls, [['update', 'cc', false], ['gone', 'cc'], ['update', 'cc', true]]);
});
