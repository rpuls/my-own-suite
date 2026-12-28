'use strict';

// An app whose MCP server MOS ships itself, as Paperless-ngx does: MOS reaches
// it with a key it generated at install. Paperless also needs the owner's own
// token, which the package's own command issues, so the owner types nothing.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { AiConnectionsService } = require('../src/ai/ai-connections-service.cjs');
const { AiStore } = require('../src/ai/ai-store.cjs');
const { AiToolCatalog, mcpExportOf } = require('../src/ai/ai-tool-catalog.cjs');
const { preferredLoopbackPorts, renderDryRunProjections, secretFilePath, writeSecretFile } = require('../src/apps/app-package-internals.cjs');
const { validateManifestSemantics } = require('../src/apps/manifest-semantics.cjs');
const { SuiteManagerStore } = require('../src/state/suite-manager-store.cjs');

const appsDir = path.resolve(__dirname, '..', '..', '..', 'apps');
const paperlessDir = path.join(appsDir, 'paperless-ngx');
const paperless = require(path.join(paperlessDir, 'manifest.json'));
const paperlessTools = require(path.join(paperlessDir, 'ai-tools.json'));

function withAuth(auth) {
  return { ...paperless, exports: { ...paperless.exports, mcp: { ...paperless.exports.mcp, auth } } };
}

function exportErrors(manifest) {
  return validateManifestSemantics(manifest, { packageDir: paperlessDir }).filter((error) => error.startsWith('exports'));
}

test('Paperless offers its own MCP service, reached with a key MOS generates', () => {
  assert.deepEqual(exportErrors(paperless), []);
  const mcp = mcpExportOf(paperless, paperlessTools);
  assert.equal(mcp.service, 'mcp');
  assert.equal(mcp.packageSecret, 'aiKey');
  assert.equal(mcp.tools.get('update_document').kind, 'change');
});

test('a package secret must be one MOS generates, never one the owner typed', () => {
  assert.match(exportErrors(withAuth({ kind: 'package-secret', secret: 'adminPassword' })).join('\n'), /auth.secret must name a generated secret setup field/u);
  assert.match(exportErrors(withAuth({ kind: 'package-secret', secret: 'ocrLanguage' })).join('\n'), /auth.secret must name a generated secret setup field/u);
  assert.match(exportErrors(withAuth({ kind: 'package-secret' })).join('\n'), /auth.secret must name a generated secret setup field/u);
});

test('only services the host reaches get a loopback port: routes, the health check and an MCP server', () => {
  const ports = (manifest) => Object.fromEntries(renderDryRunProjections(manifest).find((projection) => projection.kind === 'compose').content.services.map((service) => [service.id, service.loopbackPort !== undefined]));
  assert.deepEqual(ports(paperless), { broker: false, mcp: true, paperless: true });
});

test('two reached services that hash to one loopback port still each get their own', () => {
  const services = Object.fromEntries(Array.from({ length: 32 }, (_, index) => [`web-${index}`, { dockerfile: 'Dockerfile', internalPort: 8080 }]));
  const manifest = { ...paperless, exports: {}, resources: { services }, routes: Object.keys(services).map((service) => ({ host: service, service })) };
  for (let seed = 0; seed < 50; seed += 1) {
    const ports = [...preferredLoopbackPorts(manifest, `crowded-${seed}`).values()];
    assert.equal(new Set(ports).size, 32);
  }
});

// The package's MCP service as the tests need it: a call with a revoked token is refused.
// The token commands stand in for the agent running mos-ai-token in the container.
async function harness(manifest = paperless) {
  const stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mos-ai-secret-'));
  const secretDir = path.join(stateDir, 'app-secrets');
  const instance = { displayNameSnapshot: 'Paperless-ngx', enabled: true, id: 'inst-paperless', packageId: 'paperless-ngx', status: 'installed' };
  writeSecretFile(secretDir, instance.id, 'aiKey', 'generated-ai-key');
  const presented = [];
  const app = { issued: 0, revoked: [], token: null };
  const appTokens = {
    async issue(packageId) {
      assert.equal(packageId, 'paperless-ngx');
      app.issued += 1;
      app.token = `app-token-${app.issued}`;
      return { token: app.token };
    },
    async revoke(packageId, token) {
      app.revoked.push(token);
      if (app.token === token) app.token = null;
      return { result: 'revoked' };
    },
  };
  const fetchImpl = async (url, init) => {
    presented.push({ appToken: init.headers['X-MOS-App-Token'] ?? null, key: init.headers.Authorization });
    const message = JSON.parse(init.body);
    const refused = (init.headers['X-MOS-App-Token'] ?? null) !== app.token;
    const result = message.method === 'tools/list'
      ? { tools: [{ description: 'Find documents.', inputSchema: { type: 'object' }, name: 'search_documents' }] }
      : refused
        ? { _meta: { 'myownsuite.org/sign-in': 'refused' }, content: [{ text: 'Paperless no longer accepts the sign-in.', type: 'text' }], isError: true }
        : { content: [{ text: '#1 "car-insurance"', type: 'text' }] };
    return new Response(JSON.stringify({ id: message.id, jsonrpc: '2.0', result }), { headers: { 'content-type': 'application/json' } });
  };
  const appStore = { getAppInstances: () => [instance] };
  const catalog = new AiToolCatalog({ appPackages: { installedPackageFor: () => ({ aiTools: paperlessTools, manifest }), servicePortsFor: (instance, held) => preferredLoopbackPorts(held, instance.packageId) }, fetchImpl, secretDir, store: appStore });
  const connections = new AiConnectionsService({ aiStore: new AiStore(new SuiteManagerStore(stateDir)), appTokens, catalog, fetchImpl, secretDir });
  const { client } = connections.createClient({ name: 'LM Studio' });
  connections.setLevel(client.id, 'paperless-ngx', 'see');
  const search = () => connections.callTool(connections.aiStore.clientById(client.id), 'paperless_ngx_search_documents', { query: 'insurance' });
  const paperlessSource = async () => (await connections.status()).sources.find((candidate) => candidate.id === 'paperless-ngx');
  return { app, connections, instance, paperlessSource, presented, search, secretDir };
}

test('a package MOS reaches with its own key alone asks the owner for nothing, and never lets a token replace that key', async () => {
  const h = await harness(withAuth({ kind: 'package-secret', secret: 'aiKey' }));
  const source = await h.paperlessSource();
  assert.equal(source.token, null);
  assert.deepEqual(source.tools.map((tool) => tool.name), ['paperless_ngx_search_documents']);

  h.app.token = null;
  assert.equal((await h.search()).isError, false);
  assert.ok(h.presented.every((call) => call.key === 'Bearer generated-ai-key' && call.appToken === null));

  await assert.rejects(h.connections.setSourceToken('paperless-ngx', 'pasted-token'), { code: 'AI_TOKEN_NOT_NEEDED' });
  await assert.rejects(h.connections.removeSourceToken('paperless-ngx'), { code: 'AI_TOKEN_NOT_NEEDED' });
  await assert.rejects(h.connections.connectSource('paperless-ngx'), { code: 'AI_TOKEN_NOT_NEEDED' });
  assert.equal(fs.readFileSync(secretFilePath(h.secretDir, h.instance.id, 'aiKey'), 'utf8'), 'generated-ai-key');
});

test('switching Paperless on issues its token by command, with nothing for the owner to type', async () => {
  const h = await harness();
  assert.deepEqual((await h.paperlessSource()).token, { configured: false, hint: null, issued: true, tokenPageUrl: null, verifiedAt: null });
  assert.equal((await h.search()).isError, true);

  await assert.rejects(h.connections.setSourceToken('paperless-ngx', 'pasted-token'), { code: 'AI_TOKEN_ISSUED' });
  await h.connections.connectSource('paperless-ngx');
  assert.equal((await h.paperlessSource()).token.configured, true);
  assert.equal((await h.search()).isError, false);
  assert.deepEqual(h.presented.at(-1), { appToken: 'app-token-1', key: 'Bearer generated-ai-key' });
});

test('switching Paperless off revokes the token in Paperless before MOS forgets its copy', async () => {
  const h = await harness();
  await h.connections.connectSource('paperless-ngx');
  await h.connections.removeSourceToken('paperless-ngx');
  assert.deepEqual(h.app.revoked, ['app-token-1']);
  assert.equal((await h.paperlessSource()).token.configured, false);
  assert.equal((await h.search()).isError, true);
});

test('a token the app no longer accepts is dropped, and switching on again issues a new one', async () => {
  const h = await harness();
  await h.connections.connectSource('paperless-ngx');
  h.app.token = 'revoked-in-the-app';

  const refused = await h.search();
  assert.equal(refused.isError, true);
  assert.equal((await h.paperlessSource()).token.configured, false);

  await h.connections.connectSource('paperless-ngx');
  assert.equal((await h.search()).isError, false);
});

test('token commands must run in a declared service, from an absolute path, with no templates', () => {
  const token = (change) => withAuth({ kind: 'package-secret', secret: 'aiKey', token: { issue: ['/usr/local/bin/mos-ai-token', 'issue'], revoke: ['/usr/local/bin/mos-ai-token', 'revoke'], service: 'paperless', ...change } });
  assert.deepEqual(exportErrors(token({})), []);
  assert.match(exportErrors(token({ service: 'nowhere' })).join('\n'), /auth.token must name a declared service/u);
  assert.match(exportErrors(token({ issue: ['mos-ai-token'] })).join('\n'), /auth.token must name a declared service/u);
  assert.match(exportErrors(token({ revoke: ['/usr/local/bin/mos-ai-token', '${secret.aiKey}'] })).join('\n'), /auth.token must name a declared service/u);
});
