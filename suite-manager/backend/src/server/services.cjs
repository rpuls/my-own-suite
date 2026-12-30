const fs = require('node:fs');
const path = require('node:path');

const { PUBLIC_CLOUD_FRONT_DOORS, hostingTrack } = require('../../../../infrastructure/control-plane-runtime.cjs');
const { AiConnectionsService, mcpUrlOf } = require('../ai/ai-connections-service.cjs');
const { ChatGptTunnel } = require('../ai/chatgpt-tunnel.cjs');
const { AiGateway } = require('../ai/ai-gateway.cjs');
const { ToolListStreams } = require('../ai/tool-list-streams.cjs');
const { AiServiceStore } = require('../ai/ai-service-store.cjs');
const { AiServices } = require('../ai/ai-services.cjs');
const { AiStore } = require('../ai/ai-store.cjs');
const { AppAssistants } = require('../ai/app-assistants.cjs');
const { AiToolCatalog } = require('../ai/ai-tool-catalog.cjs');
const { createMosTools } = require('../ai/mos-tools.cjs');
const { TerminalAccess } = require('../ai/terminal-access.cjs');
const { AttentionService } = require('../attention/attention-service.cjs');
const { createDiagnostics } = require('../diagnostics/support-bundle.cjs');
const { SuiteAddressFile, suiteAddressDir } = require('../../../../shared/suite-address.cjs');
const { readPlatformRevision } = require('../../../../shared/platform-revision.cjs');
const { createAppPublicUrls } = require('../address/app-public-urls.cjs');
const { SuiteAddressService } = require('../address/suite-address-service.cjs');
const { AppAgentClient } = require('../apps/app-agent-client.cjs');
const { AppInstallJobs } = require('../apps/app-install-jobs.cjs');
const { createAppWork } = require('../apps/app-work.cjs');
const { DriveJobs, stickDevicePath } = require('../apps/drive-jobs.cjs');
const { FilesService } = require('../storage/files-service.cjs');
const { StorageService } = require('../storage/storage-service.cjs');
const { AppOperationLimiter } = require('../apps/app-operation-limits.cjs');
const { AppPackageService } = require('../apps/app-package-service.cjs');
const { AppUpdateJobs } = require('../apps/app-update-jobs.cjs');
const { sweepCandidateRoot } = require('../apps/candidate-storage.cjs');
const { ExternalSourceClient } = require('../apps/external-source-client.cjs');
const { ExternalSourceService } = require('../apps/external-source-service.cjs');
const { OfficialCatalogService } = require('../apps/official-catalog-service.cjs');
const { inspectAppPackages } = require('../apps/package-manifest.cjs');
const { LoginThrottle, loadThrottleKey } = require('../auth/login-throttle.cjs');
const { SignInAlerts } = require('../auth/sign-in-alerts.cjs');
const { SignInService } = require('../auth/sign-in-service.cjs');
const { BackupAgentClient } = require('../backups/backup-agent-client.cjs');
const { BackupInventoryService } = require('../backups/backup-inventory-service.cjs');
const { DiagnosticsAgentClient } = require('../diagnostics/diagnostics-agent-client.cjs');
const { DashboardIconFiles } = require('../homepage/dashboard-icons.cjs');
const { HomepageAgentClient } = require('../homepage/homepage-agent-client.cjs');
const { HomepageService, appIdsWithTiles } = require('../homepage/homepage-service.cjs');
const { LabResetAgentClient } = require('../lab/lab-reset-agent-client.cjs');
const { OidcClients } = require('../oidc/oidc-clients.cjs');
const { OidcProviderService } = require('../oidc/oidc-provider-service.cjs');
const { loadOidcState } = require('../oidc/oidc-state.cjs');
const { ConsoleLoginService } = require('../settings/console-login-service.cjs');
const { HttpsAgentClient } = require('../settings/https-agent-client.cjs');
const { SmtpSettingsService } = require('../settings/smtp-settings-service.cjs');
const { VaultAgentClient } = require('../settings/vault-agent-client.cjs');
const { VaultService } = require('../settings/vault-service.cjs');
const { HandoverService } = require('../setup/handover-service.cjs');
const { SetupService } = require('../setup/setup-service.cjs');
const { UpdateAgentClient } = require('../updates/update-agent-client.cjs');
const { UpdateService } = require('../updates/update-service.cjs');
const { createHomepageProxy } = require('./homepage-proxy.cjs');
const { createLogger } = require('./logger.cjs');

const DEFAULT_FRONTEND_DIST_DIR = path.resolve(__dirname, '..', '..', '..', 'frontend', 'dist');
const DEFAULT_APPS_DIR = path.resolve(__dirname, '..', '..', '..', '..', 'apps');

// Suite Manager's state is one directory inside the machine's state root.
function easyDoorBaseOf(addressService) {
  return addressService?.easyDoorHost()?.replace(/^home\./u, '') || null;
}

function stateRootOf(stateDir) {
  if (process.env.MOS_STATE_ROOT) return process.env.MOS_STATE_ROOT;
  return path.dirname(path.resolve(stateDir));
}

function createOfficialCatalog({ limiter, logger, recordSecurityEvent, stateDir, updateAgent }) {
  // Per process, so a fresh start pushes the host holds once even when the feed has not moved.
  let pushedAdvisoryRevision = null;
  const catalogService = new OfficialCatalogService({
    limiter,
    logger,
    // Suite Manager only carries the signed advisories; the update agent verifies them before it writes.
    onRefreshed: async ({ advisoriesRevision }) => {
      if (advisoriesRevision === pushedAdvisoryRevision) return;
      const signed = catalogService.signedAdvisories();
      if (!signed) return;
      try {
        await updateAgent.applyHostHolds({ advisoriesSignature: signed.signature, advisoriesText: signed.text });
        pushedAdvisoryRevision = advisoriesRevision;
      } catch (error) {
        logger?.warn('host-package-holds-push-failed', { reason: error instanceof Error ? error.message : 'unknown' });
      }
    },
    recordSecurityEvent,
    repository: process.env.MOS_APP_CATALOG_REPOSITORY || 'https://github.com/rpuls/my-own-suite',
    // A branch track reads its own branch's catalog; a release reads `main`.
    resolveCatalogRef: async () => {
      if (process.env.MOS_APP_CATALOG_BRANCH) return process.env.MOS_APP_CATALOG_BRANCH;
      const { track } = await updateAgent.summary();
      if (track?.type === 'branch') return track.ref || null;
      return track?.type === 'stable' ? 'main' : null;
    },
    // From the installed release, never from whoever served the catalog.
    signingPublicKey: fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', 'trust', 'official-catalog.pub'), 'utf8'),
    stateDir,
    platformVersion: fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', 'VERSION'), 'utf8').trim(),
  });
  return catalogService;
}

// Installs and updates that build for minutes run as jobs the page reads back.
function createAppJobs({ appAgent, appPackages, appUrls, appWork, homepageConfig, logger, storage }) {
  const claimApp = (packageId) => appWork.claim(appPackages.appNames().get(packageId)?.name || packageId);
  const installJobs = new AppInstallJobs({
    addToHomepage: (packageId) => appPackages.addPackageToHomepage(packageId, homepageConfig, appUrls.publicUrlOf(packageId)),
    cancelStart: (packageId) => appAgent.cancelStart({ packageId }),
    claimAccount: (packageId, account) => appPackages.claimPackageAccount(packageId, account),
    claimWork: claimApp,
    logger,
    prepare: (packageId, input) => appPackages.installPackage(packageId, input),
    progressOf: (packageId) => appPackages.installProgressOf(packageId),
    start: (packageId) => appPackages.startPackageRuntime(packageId, { ...appUrls.publicUrlOf(packageId), publicUrlFor: appUrls.publicUrls() }),
    waitForAddress: (packageId) => appAgent.waitForAddress(appPackages.readinessAddressOf(packageId, appUrls.publicUrlOf(packageId).publicUrl)),
  });
  const updateJobs = new AppUpdateJobs({
    claimWork: claimApp,
    logger,
    stage: (packageId, input, onStage) => appPackages.stagePackageUpdate(packageId, input, {
      ...appUrls.publicUrlOf(packageId),
      homepageService: homepageConfig,
      publicUrlFor: appUrls.publicUrls(),
    }, onStage),
  });
  // Formatting the install stick touches nothing a backup copies.
  const claimDrive = async (jobId) => (stickDevicePath(jobId)
    ? async () => {}
    : appWork.claim('a drive', { refused: 'A backup or restore is running. Use or eject drives once it has finished.' }));
  const driveJobs = new DriveJobs({ claimWork: claimDrive, logger, perform: (driveId, action) => storage.driveAction(driveId, action).finally(() => appPackages.forgetDriveFacts()) });
  storage.driveJobs = driveJobs;
  return { driveJobs, installJobs, updateJobs };
}

function createServices({
  appAgent = new AppAgentClient(),
  backupAgent = new BackupAgentClient(),
  diagnosticsAgent = new DiagnosticsAgentClient(),
  appsDir = DEFAULT_APPS_DIR,
  homepageAgent = new HomepageAgentClient(),
  httpsAgent = new HttpsAgentClient(),
  labResetAgent = new LabResetAgentClient(),
  updateAgent = new UpdateAgentClient(),
  vaultAgent = new VaultAgentClient(),
  frontendDistDir = DEFAULT_FRONTEND_DIST_DIR,
  frontDoor = process.env.MOS_FRONT_DOOR || 'ssh-bootstrap',
  homeHost = process.env.MOS_HOME_HOST || 'home.localhost',
  homepageUpstream = process.env.MOS_HOMEPAGE_UPSTREAM || 'http://127.0.0.1:3200',
  disposableLab = process.env.MOS_DISPOSABLE_LAB === '1',
  loginThrottle = null,
  signInAlerts = null,
  logger = createLogger(),
  securityLogger = (event) => logger.warn('security-event', event),
  securityEventRecorder = null,
  ownerClaimToken = process.env.MOS_OWNER_CLAIM_TOKEN || '',
  stateDir = path.join(process.cwd(), '.state'),
  suiteAddress = new SuiteAddressFile({ dir: suiteAddressDir(stateRootOf(stateDir)) }),
  detectAddress = undefined,
  readEasyDoorId = undefined,
  probeEasyDoorCertificate = undefined,
  officialCatalog = null,
  externalSources = null,
} = {}) {
  const setup = new SetupService({ stateDir });
  // Not a parameter default: the durable backoff needs the store setup creates.
  const throttle = loginThrottle || new LoginThrottle({ key: loadThrottleKey(stateDir), store: setup.store });
  const recordSecurityEvent = securityEventRecorder || ((event) => setup.store.recordSecurityEvent(event));
  const consoleLogin = new ConsoleLoginService({ stateDir });
  const handover = new HandoverService({ consoleLogin, logger, vaultAgent });
  const vault = new VaultService({ agent: vaultAgent, logger, verifyOwnerPassword: (password) => setup.verifyOwnerPassword(password) });

  const homepage = createHomepageProxy({ upstream: homepageUpstream, upstreamHost: homeHost });
  const dashboardIcons = new DashboardIconFiles();
  const homepageConfig = new HomepageService({
    agent: homepageAgent,
    appHosts: () => appPackages.appRouteHosts(),
    appTileIcons: () => appPackages.appTileIconMoves(),
    installedAppIds: () => appIdsWithTiles(setup.store.getAppInstances()),
    store: setup.store,
    suiteAddress,
  });
  // One limiter for the host: the bounds only mean something when shared.
  const appOperationLimiter = new AppOperationLimiter();
  const catalogService = officialCatalog || createOfficialCatalog({ limiter: appOperationLimiter, logger, recordSecurityEvent, stateDir, updateAgent });
  const officialPackageIds = inspectAppPackages(appsDir).map((pkg) => pkg.id);
  const externalSourceClient = new ExternalSourceClient({
    limiter: appOperationLimiter,
    officialPackageIds,
    recordSecurityEvent,
    stateDir: setup.store.stateDir,
  });
  // The package and source services need each other, so this one is assigned after.
  let externalSourceService = null;
  // These need the package service, which reads them only when an app's runtime is applied.
  let oidcClients = null;
  let appAssistants = null;
  let addressService = null;
  const appWork = createAppWork({ backupAgent });
  const appPackages = new AppPackageService({
    agent: appAgent,
    appWork,
    appsDir,
    catalogService,
    externalCatalog: () => externalSourceService?.catalogPackages() || [],
    externalClient: externalSourceClient,
    homeLinks: () => homepageConfig.homeServiceHosts(),
    limiter: appOperationLimiter,
    easyDoorBase: () => easyDoorBaseOf(addressService),
    mcpValues: (packageId, manifest) => appAssistants?.templateValues(packageId, { manifest }) || new Map(),
    oidcValues: (packageId, manifest) => oidcClients?.templateValues(packageId, { manifest }) || new Map(),
    platformReapply: { platformRevision: readPlatformRevision(), updateState: () => updateAgent.summary() },
    store: setup.store,
    suiteAddress,
  });
  // The same secret directory app runtimes read ${smtp.*} from.
  const smtpSettings = new SmtpSettingsService({
    secretDir: appPackages.secretDir,
    store: setup.store,
  });
  // appUrls is built further down; it is read only once a request arrives.
  const restartApp = (packageId) => appPackages.restartPackageRuntime(packageId, { ...appUrls.publicUrlOf(packageId), publicUrlFor: appUrls.publicUrls() });
  const aiServices = new AiServices({
    appPackages,
    hostingTrack: hostingTrack(frontDoor),
    restartApp,
    secretDir: appPackages.secretDir,
    serviceStore: new AiServiceStore(setup.store),
    store: setup.store,
  });
  const aiStore = new AiStore(setup.store);
  appAssistants = new AppAssistants({
    aiStore,
    appPackages,
    mcpUrl: () => mcpUrlOf(suiteAddress),
    secretDir: appPackages.secretDir,
    store: setup.store,
  });
  const toolListStreams = new ToolListStreams();
  const terminalAccess = new TerminalAccess({ aiStore, appAgent, onChanged: (clientId) => toolListStreams.announce(clientId) });
  const aiConnections = new AiConnectionsService({
    appAssistants,
    appTokens: { issue: (packageId) => appPackages.issueAiToken(packageId), revoke: (packageId, token) => appPackages.revokeAiToken(packageId, token) },
    aiStore,
    appUrlOf: (packageId) => appUrls.publicUrlOf(packageId).publicUrl,
    catalog: new AiToolCatalog({
      appPackages,
      // Read through closures: both are built further down, and called only once a request arrives.
      builtin: createMosTools({
        ai: { activity: (query) => aiConnections.activity(query), clients: () => aiConnections.aiStore.listClients(), levelFor: (client, source) => aiConnections.aiStore.levelFor(client, source) },
        appPackages,
        attention: { overview: () => services.attention.overview() },
        diagnostics: { read: (topic, options) => createDiagnostics(services).read(topic, options) },
        homepage: homepageConfig,
        runtimeUrls: (packageId) => ({ ...appUrls.publicUrlOf(packageId), publicUrlFor: appUrls.publicUrls() }),
        store: setup.store,
        terminal: terminalAccess,
      }),
      secretDir: appPackages.secretDir,
      store: setup.store,
    }),
    onToolsChanged: (clientId) => toolListStreams.announce(clientId),
    restartApp,
    secretDir: appPackages.secretDir,
    store: setup.store,
    suiteAddress,
    terminalAccess,
  });
  const aiGateway = new AiGateway({ connections: aiConnections, streams: toolListStreams });
  const chatGptTunnel = new ChatGptTunnel({
    aiConnections,
    appAgent,
    secretDir: appPackages.secretDir,
    suiteManagerPort: Number(process.env.PORT || process.env.MOS_SUITE_MANAGER_PORT || '3100'),
  });
  const alerts = signInAlerts || new SignInAlerts({ homeHost, logger, smtpSettings, store: setup.store });
  const signIn = new SignInService({ alerts, recordSecurityEvent, securityLogger, setup, throttle, vault });
  const appUrls = createAppPublicUrls({ appPackages, homepageConfig, suiteAddress });
  // Built after the app and Homepage services because moving the address re-bakes both.
  addressService = new SuiteAddressService({
    agent: httpsAgent,
    bootstrapHost: homeHost,
    bootstrapScheme: PUBLIC_CLOUD_FRONT_DOORS.includes(frontDoor) ? 'https' : 'http',
    detectAddress,
    easyDoorId: readEasyDoorId,
    frontDoor,
    installedApps: () => setup.store.getAppInstances().filter((instance) => instance.status === 'installed').map((instance) => instance.displayNameSnapshot || instance.packageId),
    probeCertificate: probeEasyDoorCertificate,
    logger,
    rebake: appUrls.rebake,
    store: setup.store,
    suiteAddress,
  });
  addressService.start();
  const oidcState = loadOidcState(stateDir);
  let oidc = null;
  oidcClients = new OidcClients({
    appPackages,
    forgetClient: (clientId) => oidc.forgetClient(clientId),
    easyDoorBase: () => easyDoorBaseOf(addressService),
    secretDir: appPackages.secretDir,
    store: setup.store,
    subject: oidcState.subject,
    suiteAddress,
  });
  oidc = new OidcProviderService({ clients: oidcClients, logger, owner: () => setup.store.getOwner(), setup, state: oidcState });
  const storage = new StorageService({ appAgent, backupAgent, names: () => appPackages.appNames(), onChanged: () => appPackages.forgetDriveFacts() });
  const files = new FilesService({ appAgent, stateDir: setup.store.stateDir, storage });
  const { driveJobs, installJobs, updateJobs } = createAppJobs({ appAgent, appPackages, appUrls, appWork, homepageConfig, logger, storage });
  externalSourceService = externalSources || new ExternalSourceService({
    allowLocalSources: process.env.MOS_ALLOW_LOCAL_APP_SOURCES === '1',
    appPackages,
    client: externalSourceClient,
    officialPackageIds,
    store: setup.store,
  });
  const backupInventory = new BackupInventoryService({
    appsDir,
    stateDir,
    store: setup.store,
  });
  const busyApps = () => {
    const names = appPackages.appNames();
    const apps = [...new Set([...installJobs.running(), ...updateJobs.running()])].map((id) => names.get(id)?.name || id);
    return driveJobs.running().length ? [...apps, 'a drive'] : apps;
  };
  const updates = new UpdateService({ agent: updateAgent, appPackages, backupAgent, busyApps, diagnosticsAgent });
  const attention = new AttentionService({ aiConnections, appPackages, backupAgent, chatGptTunnel, installJobs, storage, store: setup.store, updateJobs, updates });

  const services = {
    addressService,
    attention,
    aiConnections,
    aiGateway,
    aiServices,
    appAgent,
    chatGptTunnel,
    appPackages,
    appUrls,
    appWork,
    backupAgent,
    backupInventory,
    catalogService,
    consoleLogin,
    dashboardIcons,
    diagnosticsAgent,
    disposableLab,
    driveJobs,
    externalSourceService,
    files,
    frontDoor,
    frontendDistDir,
    handover,
    homeHost,
    homepage,
    homepageConfig,
    installJobs,
    labResetAgent,
    logger,
    oidc,
    oidcClients,
    ownerClaimToken,
    setup,
    signIn,
    smtpSettings,
    storage,
    suiteAddress,
    terminalAccess,
    updateJobs,
    updates,
    vault,
    vaultAgent,
  };
  return { ...services, start: () => startServices(services), stop: () => stopServices(services) };
}

async function startCatalogRefresh(catalogService) {
  try { await catalogService.refresh(); } catch {}
  catalogService.schedule();
}

// Candidates left by a Suite Manager killed mid-download belong to nobody once it restarts.
async function startServices({ addressService, appPackages, appUrls, appWork, attention, catalogService, files, homepageConfig, logger, setup, terminalAccess }) {
  const recoveries = await appPackages.recoverInterruptedUpdates({ publicUrlFor: appUrls.publicUrls() });
  await homepageConfig.serveIconsFromSuite({ appTileIcons: appPackages.appTileIconMoves() }).catch((error) => logger?.warn('homepage-icons-not-served', { error: error.message }));
  // Not awaited: the Updates screen polls this while the apps come back, so HTTP must be up.
  const reapplied = appWork.whenFree('your apps', () => appPackages.reapplyPlatformRuntimes({ homepageService: homepageConfig, publicUrlFor: appUrls.publicUrls() }))
    .then((result) => logger?.info('apps-reapplied', { platformRevision: result.platformRevision ?? null, status: result.status }));
  // Before the watch starts, which would otherwise render the web server from the new address alone.
  void addressService.resumeInterruptedMove(reapplied);
  const sweptCandidates = sweepCandidateRoot(setup.store.stateDir);
  await files.sweep().catch(() => {});
  void startCatalogRefresh(catalogService);
  addressService.watchEasyDoor();
  attention.watch();
  void terminalAccess.refresh();
  return { recoveries, sweptCandidates };
}

function stopServices({ addressService, attention, catalogService, setup }) {
  catalogService.stop();
  attention.stop();
  addressService.stopWatchingEasyDoor();
  setup.close();
}

module.exports = { createServices, startServices };
