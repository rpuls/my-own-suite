const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { OfficialCatalogError } = require('../src/apps/official-catalog-service.cjs');
const { withRoutes } = require('./support/route-harness.cjs');

const URLS = { appHost: 'notes.home.test', baseHost: 'home.test', publicUrl: 'http://notes.home.test/', scheme: 'http' };
const resolver = () => URLS;
const appUrls = { hostFor: (id) => (id === 'notes' ? 'notes' : null), publicUrlOf: () => URLS, publicUrls: () => resolver };
const homepageConfig = { homepage: true };

// Every app package method the routes call, recording what it was handed.
function recordingPackages(calls) {
  return new Proxy({ appNames: () => new Map(), pausedDriveReason: async () => null }, {
    get: (target, name) => target[name] ?? ((...args) => { calls.push([name, ...args]); return { called: name }; }),
  });
}

test('the app list carries each app its public URL and jobs, and checks sources only after answering', async () => {
  const order = [];
  const services = {
    appPackages: {
      runtimeStates: async () => (id) => (id === 'notes' ? 'down' : 'starting'),
      hostFacts: async () => ({ architecture: 'amd64' }),
      startIsUnclaimed: () => true,
      listPackages: () => [{ id: 'notes', instance: { status: 'installed' } }, { id: 'vaultwarden' }],
      startsInProgress: async () => ({ notes: { phase: 'health' }, vaultwarden: { phase: 'build' } }),
    },
    appUrls,
    catalogService: { status: () => ({ state: 'fresh' }) },
    externalSourceService: { listSources: () => [{ id: 'src-1' }], sweep: () => order.push('sweep') },
    installJobs: { view: (id, { start }) => (id === 'notes' ? { start, status: 'running' } : null) },
    updateJobs: { get: () => null },
  };

  await withRoutes(services, async (call) => {
    const listed = await call('GET', '/apps/packages');
    order.push('answered');

    assert.deepEqual(listed.json(), {
      catalog: { state: 'fresh' },
      packages: [
        { containersDown: true, id: 'notes', installJob: { start: { phase: 'health' }, status: 'running' }, instance: { status: 'installed' }, publicUrl: URLS.publicUrl, starting: false, updateJob: null },
        { containersDown: false, id: 'vaultwarden', installJob: null, publicUrl: '', starting: false, updateJob: null },
      ],
      sources: [{ id: 'src-1' }],
    });
  });

  assert.deepEqual(order, ['sweep', 'answered']);
});

test('an app that signs in with the suite says whether its button is live or waits for HTTPS', async () => {
  const listWith = async (secureOrigin) => {
    const services = {
      appPackages: {
        runtimeStates: async () => () => 'running',
        hostFacts: async () => ({}),
        listPackages: () => [{ id: 'photos', signsInWithSuite: true }, { id: 'notes', signsInWithSuite: false }],
        startsInProgress: async () => ({}),
      },
      appUrls,
      catalogService: { status: () => ({ state: 'fresh' }) },
      externalSourceService: { listSources: () => [], sweep: () => {} },
      installJobs: { view: () => null },
      oidcClients: { secureOrigin: () => secureOrigin },
      updateJobs: { get: () => null },
    };
    let packages;
    await withRoutes(services, async (call) => { packages = (await call('GET', '/apps/packages')).json().packages; });
    return packages.map(({ id, suiteSignIn, signsInWithSuite }) => ({ id, signsInWithSuite, suiteSignIn }));
  };
  assert.deepEqual(await listWith('https://home.example.test'), [{ id: 'photos', signsInWithSuite: undefined, suiteSignIn: 'on' }, { id: 'notes', signsInWithSuite: undefined, suiteSignIn: undefined }]);
  assert.deepEqual((await listWith(null))[0], { id: 'photos', signsInWithSuite: undefined, suiteSignIn: 'needs-https' });
});

test('an installed app waiting only for its certificate is starting and says what it waits on', async () => {
  const services = {
    appPackages: {
      runtimeStates: async () => (id) => (id === 'notes' ? 'certificate' : 'starting'),
      hostFacts: async () => ({}),
      listPackages: () => [{ id: 'notes', instance: { status: 'installed' } }, { id: 'memos', instance: { status: 'installed' } }],
      startsInProgress: async () => ({}),
    },
    appUrls,
    catalogService: { status: () => ({ state: 'fresh' }) },
    externalSourceService: { listSources: () => [], sweep: () => {} },
    installJobs: { view: () => null },
    updateJobs: { get: () => null },
  };

  await withRoutes(services, async (call) => {
    const [notes, memos] = (await call('GET', '/apps/packages')).json().packages;
    assert.deepEqual([notes.starting, notes.awaiting], [true, 'certificate']);
    assert.deepEqual([memos.starting, memos.awaiting], [true, undefined]);
  });
});

test('a catalog that cannot refresh answers 502 with the catalog state, and anything else is internal', async () => {
  let failure = null;
  const catalogService = {
    refresh: async () => { if (failure) throw failure; return { catalog: { revision: 'abc' } }; },
    status: () => ({ state: 'stale' }),
  };

  await withRoutes({ catalogService }, async (call) => {
    assert.deepEqual((await call('POST', '/apps/catalog/refresh')).json(), { catalog: { revision: 'abc' } });

    failure = new OfficialCatalogError('CATALOG_FETCH_FAILED', 'The official catalog could not be fetched.');
    const unreachable = await call('POST', '/apps/catalog/refresh');
    assert.equal(unreachable.status, 502);
    assert.deepEqual(unreachable.json(), { code: 'CATALOG_FETCH_FAILED', error: 'The official catalog could not be fetched.', status: { state: 'stale' } });

    failure = new Error('disk full');
    const broken = await call('POST', '/apps/catalog/refresh');
    assert.equal(broken.status, 500);
    assert.equal(broken.json().error, 'Internal server error.');
  });
});

test('App package icon and screenshot APIs serve the files the package service names', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-app-icon-'));
  fs.writeFileSync(path.join(dir, 'icon.png'), 'png bytes');
  fs.writeFileSync(path.join(dir, 'screenshot-2.webp'), 'webp bytes');
  const asked = [];
  const appPackages = {
    iconPath: (id) => { asked.push(['icon', id]); return path.join(dir, 'icon.png'); },
    screenshotPath: (id, index) => { asked.push(['screenshot', id, index]); return path.join(dir, 'screenshot-2.webp'); },
  };

  await withRoutes({ appPackages }, async (call) => {
    const icon = await call('GET', '/apps/packages/stirling-pdf/icon');
    assert.equal(icon.status, 200);
    assert.equal(icon.headers['content-type'], 'image/png');
    assert.equal(icon.body, 'png bytes');
    assert.match(icon.headers['content-security-policy'], /sandbox/u, 'a package\'s art never runs as a page on Suite Manager\'s origin');
    assert.equal(icon.headers['x-content-type-options'], 'nosniff');

    const screenshot = await call('GET', '/apps/packages/stirling-pdf/screenshots/2');
    assert.equal(screenshot.status, 200);
    assert.equal(screenshot.body, 'webp bytes');
    assert.match(screenshot.headers['content-security-policy'], /sandbox/u);
    assert.equal((await call('GET', '/apps/packages/stirling-pdf/screenshots/1000')).status, 404);
  });

  assert.deepEqual(asked, [['icon', 'stirling-pdf'], ['screenshot', 'stirling-pdf', 2]]);
});

test('each package action reaches the package service with the app URLs it needs', async () => {
  const calls = [];
  const appPackages = recordingPackages(calls);
  const forgotten = [];
  const installJobs = { forget: (id) => forgotten.push(['install', id]) };
  const updateJobs = { forget: (id) => forgotten.push(['update', id]) };
  const aiConnections = { housekeeping: () => forgotten.push(['ai']) };
  const oidcClients = { revoke: (id) => forgotten.push(['sign-in', id]) };

  await withRoutes({ aiConnections, appPackages, appUrls, homepageConfig, installJobs, oidcClients, updateJobs }, async (call) => {
    for (const action of ['prepare-update', 'recover-update', 'add-to-homepage', 'apply-runtime', 'stop', 'enable', 'restart', 'uninstall', 'refresh-runtime-status']) {
      assert.equal((await call('POST', `/apps/packages/notes/${action}`)).status, 200, action);
    }
    assert.equal((await call('POST', '/apps/packages/notes/install', { body: { config: { title: 'Notes' } } })).status, 200);
    assert.equal((await call('POST', '/apps/packages/notes/env', { body: { variables: [] } })).status, 200);
  });

  const runtime = { ...URLS, publicUrlFor: resolver };
  assert.deepEqual(calls, [
    ['preparePackageUpdate', 'notes'],
    ['recoverPackageUpdate', 'notes', { ...URLS, homepageService: homepageConfig, publicUrlFor: resolver }],
    ['addPackageToHomepage', 'notes', homepageConfig, URLS],
    ['startPackageRuntime', 'notes', runtime],
    ['disablePackage', 'notes'],
    ['enablePackage', 'notes', runtime],
    ['restartPackageRuntime', 'notes', runtime],
    ['uninstallPackage', 'notes', homepageConfig, { publicUrlFor: resolver }],
    ['refreshPackageRuntimeStatus', 'notes'],
    ['installPackage', 'notes', { config: { title: 'Notes' } }],
    ['savePackageEnvironment', 'notes', { variables: [] }, runtime],
  ]);
  assert.deepEqual(forgotten, [['sign-in', 'notes'], ['sign-in', 'notes'], ['install', 'notes'], ['update', 'notes'], ['ai']], 'a stop and an uninstall forget what the app holds from MOS sign-in; an uninstall also drops the jobs that described the app and what assistants could do in it');
});

test('while a backup holds the lock, stop and uninstall still work and an install is refused by name', async () => {
  const calls = [];
  const refusal = () => Object.assign(new Error('A backup or restore is running. Install or update apps once it has finished.'), { code: 'BACKUP_IN_PROGRESS', statusCode: 409 });
  const appWork = { claim: async () => { throw refusal(); }, during: async () => { throw refusal(); } };
  const services = { aiConnections: { housekeeping() {} }, appPackages: recordingPackages(calls), appUrls, appWork, homepageConfig, installJobs: { forget() {} }, oidcClients: { revoke() {} }, updateJobs: { forget() {} } };

  await withRoutes(services, async (call) => {
    for (const action of ['stop', 'uninstall']) assert.equal((await call('POST', `/apps/packages/notes/${action}`)).status, 200, action);
    for (const action of ['install', 'recover-update']) {
      const refused = await call('POST', `/apps/packages/notes/${action}`, { body: {} });
      assert.equal(refused.status, 409, action);
      assert.equal(refused.json().error, 'A backup or restore is running. Install or update apps once it has finished.');
    }
  });
  assert.deepEqual(calls.map(([name]) => name), ['disablePackage', 'uninstallPackage']);
});

test('an app its paused drive holds is not offered an update, so the update cannot strand it', async () => {
  const begun = [];
  const appPackages = { pausedDriveReason: async () => 'This app is paused while LABDRIVE is unplugged.', preparePackageUpdate: () => begun.push('prepare') };
  const updateJobs = { begin: () => begun.push('update') };

  await withRoutes({ appPackages, updateJobs }, async (call) => {
    for (const action of ['prepare-update', 'update-job']) {
      const refused = await call('POST', `/apps/packages/notes/${action}`, { body: {} });
      assert.equal(refused.status, 409, action);
      assert.equal(refused.json().code, 'APP_DRIVE_PAUSED');
      assert.match(refused.json().error, /^Update this app once its drive is back\. This app is paused while LABDRIVE/u);
    }
  });
  assert.deepEqual(begun, []);
});

test('install and update jobs answer at once with what they were handed', async () => {
  const begun = [];
  const installJobs = { begin: (id, input) => { begun.push(['install', id, input]); return { status: 'running' }; } };
  const updateJobs = { begin: (id, input) => { begun.push(['update', id, input]); return { status: 'running' }; } };
  const appPackages = { checkInstallAccount: (id) => (id === 'immich' ? { username: 'owner' } : null), pausedDriveReason: async () => null };

  await withRoutes({ appPackages, installJobs, updateJobs }, async (call) => {
    const install = await call('POST', '/apps/packages/notes/install-job', { body: { config: { title: 'Notes' }, drive: '1A2B-3C4D', showOnHomepage: 'yes' } });
    assert.equal(install.status, 202);
    assert.deepEqual(install.json(), { installJob: { status: 'running' } });
    assert.equal((await call('POST', '/apps/packages/notes/install-job', { body: {} })).status, 202);
    assert.equal((await call('POST', '/apps/packages/immich/install-job', { body: { account: { password: 'typed once' } } })).status, 202);
    const update = await call('POST', '/apps/packages/notes/update-job', { body: { confirmationToken: 'token' } });
    assert.equal(update.status, 202);
    assert.deepEqual(update.json(), { updateJob: { status: 'running' } });
  });

  assert.deepEqual(begun, [
    ['install', 'notes', { account: null, config: { title: 'Notes' }, drive: '1A2B-3C4D', showOnHomepage: false }],
    ['install', 'notes', { account: null, config: {}, drive: null, showOnHomepage: false }],
    ['install', 'immich', { account: { password: 'typed once' }, config: {}, drive: null, showOnHomepage: false }],
    ['update', 'notes', { confirmationToken: 'token' }],
  ]);
});

test('stopping an install answers with the job once it has settled', async () => {
  const installJobs = { cancel: async (id) => ({ id, status: 'cancelled' }) };

  await withRoutes({ installJobs }, async (call) => {
    const stopped = await call('POST', '/apps/packages/notes/install-job/cancel');
    assert.equal(stopped.status, 200);
    assert.deepEqual(stopped.json(), { installJob: { id: 'notes', status: 'cancelled' } });
  });
});

test('a new app password needs the Suite Manager password first', async () => {
  const reset = [];
  const appPackages = { resetPackageAccount: async (id, input) => { reset.push([id, input]); return { result: 'updated' }; } };
  const setup = { verifyOwnerPassword: async (password) => password === 'owner secret' };
  await withRoutes({ appPackages, setup }, async (call) => {
    const refused = await call('POST', '/apps/packages/immich/account/reset', { body: { ownerPassword: 'guess', password: 'new app password' } });
    assert.equal(refused.status, 400);
    assert.equal(refused.json().code, 'INVALID_PASSWORD');
    assert.equal((await call('POST', '/apps/packages/immich/account/reset', { body: { password: 'new app password' } })).status, 400);
    assert.deepEqual((await call('POST', '/apps/packages/immich/account/reset', { body: { ownerPassword: 'owner secret', password: 'new app password' } })).json(), { result: 'updated' });
  });
  assert.deepEqual(reset, [['immich', { password: 'new app password' }]]);
});

test('a sign-in is taken again only for an app still waiting for one', async () => {
  const claimed = [];
  const appPackages = {
    checkInstallAccount: (id) => (id === 'immich' ? { username: 'owner' } : null),
    claimPackageAccount: async (id, input) => { claimed.push([id, input]); return { result: 'created' }; },
  };
  await withRoutes({ appPackages }, async (call) => {
    assert.deepEqual((await call('POST', '/apps/packages/immich/account', { body: { password: 'typed again' } })).json(), { result: 'created' });
    assert.equal((await call('POST', '/apps/packages/notes/account', { body: { password: 'typed again' } })).status, 409);
  });
  assert.deepEqual(claimed, [['immich', { password: 'typed again' }]]);
});

test('connecting two apps passes the slot field by field, and a guide takes only its three statuses', async () => {
  const calls = [];
  const appPackages = {
    connectPackages: async (input) => { calls.push(['connect', input]); return { connected: true }; },
    setPackageGuideStatus: (id, status) => { calls.push(['guide', id, status]); return { status }; },
  };

  await withRoutes({ appPackages, appUrls }, async (call) => {
    assert.equal((await call('POST', '/apps/integrations/connect', {
      body: { consumerPackageId: 'seafile', initiator: 'smuggled', providerCapabilityId: 'documents', providerPackageId: 'onlyoffice', slotId: 'editor' },
    })).status, 200);
    const refused = await call('POST', '/apps/packages/notes/guide', { body: { status: 'finished' } });
    assert.equal(refused.status, 400);
    assert.equal(refused.json().code, 'INVALID_GUIDE_STATUS');
    assert.deepEqual((await call('POST', '/apps/packages/notes/guide', { body: { status: 'completed' } })).json(), { status: 'completed' });
  });

  assert.deepEqual(calls, [
    ['connect', { consumerPackageId: 'seafile', providerCapabilityId: 'documents', providerPackageId: 'onlyoffice', requestContext: { publicUrlFor: resolver }, slotId: 'editor' }],
    ['guide', 'notes', 'completed'],
  ]);
});

test('there is no sign-in switch to read or flip', async () => {
  await withRoutes({ appPackages: {}, appUrls, oidcClients: {} }, async (request) => {
    assert.equal((await request('GET', '/apps/packages/notes/sign-in')).status, 404);
    assert.equal((await request('POST', '/apps/packages/notes/sign-in', { body: { enabled: false } })).status, 404);
  });
});
