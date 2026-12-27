const { jsonResponse } = require('../responses.cjs');

const SIGN_IN = 'Sign in to manage your AI.';
const ACTIVITY_SIGN_IN = 'Sign in to see what your AI did.';
const CLIENT = '\\/settings\\/ai\\/clients\\/([^/]+)';

// Widening access (a new assistant, a new token, the tunnel) asks for the Suite Manager password; narrowing never does.
async function ownerConfirmed(setup, input, response) {
  if (typeof input?.ownerPassword === 'string' && await setup.verifyOwnerPassword(input.ownerPassword)) return true;
  jsonResponse(response, 400, { code: 'INVALID_PASSWORD', error: 'Your Suite Manager password is incorrect.' });
  return false;
}

function aiRoutes({ aiConnections, chatGptTunnel, setup, terminalAccess }) {
  const fullStatus = async () => ({ ...await aiConnections.status(), tunnel: await chatGptTunnel.status() });
  const answerStatus = async (response) => jsonResponse(response, 200, await fullStatus());
  return [
    {
      method: 'GET',
      path: '/settings/ai',
      signIn: SIGN_IN,
      handler: async ({ response }) => answerStatus(response),
    },
    {
      method: 'POST',
      path: '/settings/ai/clients',
      signIn: SIGN_IN,
      bodyLimit: 4 * 1024,
      handler: async ({ body, response }) => {
        const input = await body();
        if (!await ownerConfirmed(setup, input, response)) return;
        const { client, token } = aiConnections.createClient(input);
        jsonResponse(response, 200, { client, status: await fullStatus(), token });
      },
    },
    {
      method: 'POST',
      path: '/settings/ai/tunnel',
      signIn: SIGN_IN,
      bodyLimit: 8 * 1024,
      handler: async ({ body, response }) => {
        const input = await body();
        if (!await ownerConfirmed(setup, input, response)) return;
        const client = await chatGptTunnel.connect(input);
        jsonResponse(response, 200, { client, status: await fullStatus() });
      },
    },
    {
      method: 'POST',
      path: '/settings/ai/tunnel/start',
      signIn: SIGN_IN,
      handler: async ({ response }) => {
        await chatGptTunnel.start();
        await answerStatus(response);
      },
    },
    {
      method: 'PUT',
      pattern: new RegExp(`^${CLIENT}$`, 'u'),
      signIn: SIGN_IN,
      bodyLimit: 4 * 1024,
      handler: async ({ body, params: [clientId], response }) => {
        const input = await body();
        await aiConnections.updateClient(clientId, input);
        // An assistant turned off loses terminal access, so turning it on again never restores root without the password.
        if (input?.enabled === false) await terminalAccess.clientGone(clientId);
        await answerStatus(response);
      },
    },
    {
      method: 'DELETE',
      pattern: new RegExp(`^${CLIENT}$`, 'u'),
      signIn: SIGN_IN,
      handler: async ({ params: [clientId], response }) => {
        aiConnections.deleteClient(clientId);
        await chatGptTunnel.clientRemoved(clientId);
        await terminalAccess.clientGone(clientId);
        await answerStatus(response);
      },
    },
    {
      method: 'POST',
      pattern: new RegExp(`^${CLIENT}\\/token$`, 'u'),
      signIn: SIGN_IN,
      bodyLimit: 4 * 1024,
      handler: async ({ body, params: [clientId], response }) => {
        if (!await ownerConfirmed(setup, await body(), response)) return;
        const { token } = await aiConnections.rotateClientToken(clientId);
        jsonResponse(response, 200, { status: await fullStatus(), token });
      },
    },
    {
      method: 'POST',
      pattern: new RegExp(`^${CLIENT}\\/terminal$`, 'u'),
      signIn: SIGN_IN,
      bodyLimit: 4 * 1024,
      handler: async ({ body, params: [clientId], response }) => {
        const input = await body();
        if (!setup.preferences().technicalControls) {
          jsonResponse(response, 409, { code: 'TERMINAL_NEEDS_DEVELOPER_MODE', error: 'Turn on Developer mode in Settings to give an assistant terminal access.' });
          return;
        }
        if (!await ownerConfirmed(setup, input, response)) return;
        await terminalAccess.grant(clientId, input?.duration);
        await answerStatus(response);
      },
    },
    {
      method: 'DELETE',
      path: '/settings/ai/terminal',
      signIn: SIGN_IN,
      handler: async ({ response }) => {
        await terminalAccess.end();
        await answerStatus(response);
      },
    },
    {
      method: 'PUT',
      pattern: new RegExp(`^${CLIENT}\\/levels\\/([^/]+)$`, 'u'),
      signIn: SIGN_IN,
      bodyLimit: 1024,
      handler: async ({ body, params: [clientId, sourceId], response }) => {
        aiConnections.setLevel(clientId, sourceId, (await body())?.level);
        await answerStatus(response);
      },
    },
    {
      method: 'DELETE',
      pattern: new RegExp(`^${CLIENT}\\/levels\\/([^/]+)\\/exceptions$`, 'u'),
      signIn: SIGN_IN,
      handler: async ({ params: [clientId, sourceId], response }) => {
        aiConnections.resetExceptions(clientId, sourceId);
        await answerStatus(response);
      },
    },
    {
      method: 'PUT',
      pattern: new RegExp(`^${CLIENT}\\/exceptions\\/([^/]+)$`, 'u'),
      signIn: SIGN_IN,
      bodyLimit: 1024,
      handler: async ({ body, params: [clientId, toolName], response }) => {
        await aiConnections.setException(clientId, toolName, (await body())?.exception ?? null);
        await answerStatus(response);
      },
    },
    {
      method: 'PUT',
      pattern: /^\/settings\/ai\/sources\/([^/]+)\/token$/u,
      signIn: SIGN_IN,
      bodyLimit: 8 * 1024,
      handler: async ({ body, params: [sourceId], response }) => {
        await aiConnections.setSourceToken(sourceId, (await body())?.token);
        await answerStatus(response);
      },
    },
    {
      method: 'POST',
      pattern: /^\/settings\/ai\/sources\/([^/]+)\/connect$/u,
      signIn: SIGN_IN,
      handler: async ({ params: [sourceId], response }) => {
        await aiConnections.connectSource(sourceId);
        await answerStatus(response);
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/settings\/ai\/sources\/([^/]+)\/token$/u,
      signIn: SIGN_IN,
      handler: async ({ params: [sourceId], response }) => {
        await aiConnections.removeSourceToken(sourceId);
        await answerStatus(response);
      },
    },
    {
      method: 'POST',
      pattern: /^\/settings\/ai\/tools\/([^/]+)\/accept$/u,
      signIn: SIGN_IN,
      handler: async ({ params: [toolName], response }) => {
        await aiConnections.acceptTool(toolName);
        await answerStatus(response);
      },
    },
    {
      method: 'GET',
      path: '/ai/summary',
      signIn: ACTIVITY_SIGN_IN,
      handler: async ({ response }) => jsonResponse(response, 200, aiConnections.summary()),
    },
    {
      method: 'GET',
      path: '/ai/activity',
      signIn: ACTIVITY_SIGN_IN,
      handler: async ({ response, url }) => {
        jsonResponse(response, 200, aiConnections.activity({
          before: url.searchParams.get('before'),
          clientId: url.searchParams.get('client'),
          limit: url.searchParams.get('limit'),
        }));
      },
    },
  ];
}

module.exports = { aiRoutes };
