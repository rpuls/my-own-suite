'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { APP_AGENT_CONTRACT_VERSION } = require('../../../shared/app-agent-contract.cjs');
const { AppPackageService } = require('../src/apps/app-package-service.cjs');
const { SuiteManagerStore } = require('../src/state/suite-manager-store.cjs');

const appsDir = path.resolve(__dirname, '..', '..', '..', 'apps');
const ADDRESS = { host: 'home.example.test', scheme: 'https' };

function publicUrlFor(packageId) {
  return { appHost: `${packageId}.example.test`, baseHost: 'example.test', publicUrl: `https://${packageId}.example.test/`, scheme: 'https' };
}

function recordingAgent() {
  const applies = [];
  return {
    applies,
    async apply(input) { applies.push(input); return { status: 'applied', steps: [] }; },
    async checkHealth() { return { status: 'healthy' }; },
    async connectNetwork() { return { status: 'connected' }; },
    async snapshotPackage(input) { return { snapshotPath: path.join(appsDir, input.packageId) }; },
    async status() { return { contractVersion: APP_AGENT_CONTRACT_VERSION }; },
  };
}

test('every container resolves the suite, its Easy Door name and the apps it is connected to, and none of that is stored', async (t) => {
  const stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mos-host-aliases-'));
  const store = new SuiteManagerStore(stateDir);
  t.after(() => store.close());
  const agent = recordingAgent();
  const service = new AppPackageService({
    agent,
    appsDir,
    easyDoorBase: () => 'abc123.easydoor.test',
    store,
    suiteAddress: { read: () => ADDRESS, readOrNull: () => ADDRESS },
  });
  await service.installPackage('seafile', { adminEmail: 'owner@example.test', adminPassword: 'not-a-real-secret' });
  await service.installPackage('onlyoffice');
  await service.applyPackageRuntime('onlyoffice', publicUrlFor('onlyoffice'));
  await service.applyPackageRuntime('seafile', publicUrlFor('seafile'));
  const suiteNames = ['home.abc123.easydoor.test', 'home.example.test'];
  const lastApplyOf = (packageId) => agent.applies.filter((input) => input.packageId === packageId).at(-1);
  assert.deepEqual(lastApplyOf('seafile').compose.services.map((item) => item.hostAliases), lastApplyOf('seafile').compose.services.map(() => suiteNames));

  await service.connectPackages({ consumerPackageId: 'seafile', providerCapabilityId: 'documentEditor', providerPackageId: 'onlyoffice', requestContext: { publicUrlFor }, slotId: 'documentEditor' });
  await service.applyPackageRuntime('seafile', publicUrlFor('seafile'));
  const officeHosts = service.projectedRouteHostsOf(store.getAppInstanceByPackageId('onlyoffice'));
  const expected = [...suiteNames, ...officeHosts.flatMap((host) => [`${host}.abc123.easydoor.test`, `${host}.example.test`])].sort();
  assert.deepEqual(lastApplyOf('seafile').compose.services[0].hostAliases, expected);
  assert.deepEqual(lastApplyOf('onlyoffice').compose.services[0].hostAliases, suiteNames);

  const stored = service.renderedProjections(store.getAppInstanceByPackageId('seafile')).find((projection) => projection.kind === 'compose');
  assert.equal(stored.content.services.some((item) => 'hostAliases' in item), false);
});
