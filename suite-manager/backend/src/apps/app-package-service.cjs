const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');


const {
  APP_LOOPBACK_PORT_BASE,
  APP_LOOPBACK_PORT_SPAN,
  AppPackageServiceError,
  appPublicIdentity,
  appRouteForHomepage,
  assertAppAgentContract,
  bareTileIcon,
  capabilityMatches,
  createConfigRows,
  digestFor,
  exportEntries,
  fingerprintFor,
  healthTargetFor,
  homepageEntryForHomepage,
  homepageProjectionApplied,
  tileIcon,
  hostArchitectureOf,
  integrationSlots,
  integrationValueKey,
  isRecord,
  preferredLoopbackPorts,
  managedEnvNames,
  materializeRuntimeCaddy,
  materializeRuntimeCompose,
  networkConnectRequest,
  OWNER_ENV_NAME_PATTERN,
  ownerEnvSecretKey,
  ownerKeyValid,
  primaryProjectedRoute,
  privacyReviewPresentation,
  publicInstance,
  readSecretValue,
  redactionSecretsFor,
  renderDryRunProjections,
  renderInstanceProjections,
  requestContextForPackage,
  resolveCapabilityValue,
  resolveConfigTemplate,
  resolveTemplatesDeep,
  runtimeApplied,
  runtimeConnectionState,
  runtimeHealthFor,
  runtimeRouteApplied,
  secretFilePath,
  setupFields,
  withAppliedIdentity,
  writeSecretFile,
} = require('./app-package-internals.cjs');
const { AppOperationLimiter } = require('./app-operation-limits.cjs');
const { AppPlatformReapply } = require('./app-platform-reapply.cjs');
const { AppReadiness } = require('./app-readiness.cjs');
const { declaredFolders, placeFolders, storageRequired } = require('./app-storage.cjs');
const { AppUpdateService } = require('./app-update-service.cjs');
const {
  compareSemver,
  digestAppPackage,
  effectiveRouteHost,
  parseNamespacedPackageId,
  stableJson,
  validatePrivacyBinding,
} = require('./package-contracts.cjs');
const { createCandidateDir, releaseCandidateDir } = require('./candidate-storage.cjs');
const { addressTaken, declaredHostRequirements, unmetHostRequirements, withUnmetRequirements } = require('./host-requirements.cjs');
const {
  inspectAppPackages,
  publicPackageSummary,
  readAppPackageManifest,
} = require('./package-manifest.cjs');
const { accountInputProblem, accountOf } = require('../../../../shared/app-account-contract.cjs');
const { HOST_ALIAS_PATTERN } = require('../../../../shared/app-agent-contract.cjs');
const { baseHostOf } = require('../../../../shared/suite-address.cjs');
const { appPublicUrlFor } = require('../address/app-public-urls.cjs');
const { buildOperationDiagnostics } = require('../diagnostics/operation-diagnostics.cjs');
const { readStoredRelay, smtpTemplateValues } = require('../settings/smtp-relay.cjs');
const { AiServiceStore } = require('../ai/ai-service-store.cjs');
const { aiValuesForApp } = require('../ai/ai-service-values.cjs');

// How long MOS waits for an app to come back healthy after an owner environment
// change before treating the change as the reason it did not. 90 s is
// HEALTH_TIMEOUT_MS in system-agents/apps/system-adapter.cjs — the only figure
// in this codebase that states how long an app may take to become healthy — so
// the verification can never be stricter than the apply it verifies.
const OWNER_ENV_HEALTH_TIMEOUT_MS = 90_000;
const OWNER_ENV_HEALTH_BACKOFF_MS = [2_000, 4_000, 8_000, 10_000];
const DRIVE_FACTS_TTL_MS = 15_000;

const DRIVE_NOT_CONNECTED = 'The drive this app keeps its files on is not connected to this server. Plug it in, then start the app again.';

class AppPackageService {
  constructor({
    agent = null,
    appsDir,
    // The backup agent's lock (app-work.cjs); absent where no backup can run.
    appWork = { claim: async () => async () => {} },
    catalogService = null,
    // The packages the owner's added sources publish, read from their cache. A
    // thunk because the source service installs through this one, so the two are
    // wired to each other rather than one owning the other.
    externalCatalog = () => [],
    easyDoorBase = () => null,
    externalClient = null,
    // The Homepage links holding an address under the suite, subdomain to link name.
    homeLinks = async () => new Map(),
    limiter = new AppOperationLimiter(),
    now = () => new Date(),
    officialRepository = 'https://github.com/rpuls/my-own-suite',
    mcpValues = () => new Map(),
    oidcValues = () => new Map(),
    platformReapply = {},
    secretDir = null,
    store,
    suiteAddress = null,
  }) {
    this.agent = agent;
    this.appsDir = appsDir;
    this.appWork = appWork;
    this.catalogService = catalogService;
    this.externalCatalog = externalCatalog;
    this.externalClient = externalClient;
    this.homeLinks = homeLinks;
    this.limiter = limiter;
    // Apps this Suite Manager is applying now, so the Apps screen never takes one for an install lost in a restart.
    this.applying = new Set();
    this.now = now;
    this.officialRepository = officialRepository;
    this.oidcValues = oidcValues;
    this.mcpValues = mcpValues;
    this.easyDoorBase = easyDoorBase;
    this.secretDir = secretDir || path.join(store.stateDir, 'app-secrets');
    this.store = store;
    this.suiteAddress = suiteAddress;
    // The update saga is its own service (see app-update-service.cjs). It needs
    // this instance for install-side work it must not own — runtime apply,
    // integrations, lifecycle — so it is built here with `this` rather than at
    // the composition root: only one of the two can exist first, and an update
    // service is useless without the packages it updates. The dependency runs
    // one way, so neither module imports the other.
    this.updates = new AppUpdateService({ apps: this });
    this.platformReapply = new AppPlatformReapply({ ...platformReapply, apps: this });
    this.readiness = new AppReadiness({ check: (packageId) => this.probeHealth(packageId) });
  }

  reapplyPlatformRuntimes(requestContext = {}, options = {}) { return this.platformReapply.run(requestContext, options); }

  platformReapplyProgress() { return this.platformReapply.progress(); }

  get lastPlatformReapply() { return this.platformReapply.lastResult; }

  // The update saga, delegated verbatim. AppUpdateService owns the sequencing;
  // these keep the one entry point every route, agent and test already calls.
  downloadUpdateCandidate(instance) { return this.updates.downloadUpdateCandidate(instance); }

  recoverInterruptedUpdates(requestContext = {}) { return this.updates.recoverInterruptedUpdates(requestContext); }

  commitPromotedPackageUpdate(instance, operation) { return this.updates.commitPromotedPackageUpdate(instance, operation); }

  recoverPackageUpdate(packageId, requestContext = {}) { return this.updates.recoverPackageUpdate(packageId, requestContext); }

  preparePackageUpdate(packageId) { return this.updates.preparePackageUpdate(packageId); }

  stagePackageUpdate(packageId, input = {}, requestContext = {}, onStage = undefined) { return this.updates.stagePackageUpdate(packageId, input, requestContext, onStage); }

  // What this server is, for judging what a package needs from it. The
  // architecture cannot change while Suite Manager runs, so it is asked once.
  async hostFacts(agentStatus = null) {
    this.hostArchitecture ??= hostArchitectureOf(agentStatus || await Promise.resolve(this.agent?.status?.()).catch(() => null));
    const address = this.suiteAddress?.readOrNull();
    // Every poll of the Apps page lands here, and a drive count only changes when
    // a drive is plugged in, so an answer this fresh is good enough.
    const drives = this.lastDrives && this.now().getTime() - this.lastDrives.at < DRIVE_FACTS_TTL_MS ? this.lastDrives.drives : await this.storageDrives();
    // Every catalog refresh asks too; this covers a server whose first refresh could not reach the update agent.
    if (this.catalogService && !this.catalogService.trackRef) await this.catalogService.resolveTrack?.();
    // On the Easy Door over HTTP the certificate is on its way and the switch is automatic.
    return {
      architecture: this.hostArchitecture,
      baseHost: address ? baseHostOf(address) : null,
      homeLinks: await this.homeLinks().catch(() => null),
      https: address ? address.scheme === 'https' : null,
      httpsPending: address?.kind === 'easy-door' && address.scheme === 'http',
      meetsMinimumMos: this.catalogService ? (minimum) => this.meetsMinimumMos(minimum) : null,
      // A drive that needs a check still opens the install, where the picker says why it waits.
      storageDrives: drives ? drives.filter((drive) => drive.connected && drive.holdsAppFoldersFormat).length : null,
    };
  }

  // Each installed app's runtime as it is now: 'down' unless all its containers are
  // up, 'starting' until it has answered its health check since they last started
  // ('certificate' while only its certificate keeps its page from loading), then
  // 'running'. Null when the agent cannot say.
  async runtimeStates() {
    const answer = await Promise.resolve(this.agent?.containerStates?.()).catch(() => null);
    const states = answer?.packages && typeof answer.packages === 'object' ? answer.packages : null;
    if (!states) return null;
    const down = (packageId) => !(states[packageId]?.length && states[packageId].every((state) => state === 'running'));
    const startedAt = Object.fromEntries(Object.entries(answer.startedAt || {}).filter(([packageId]) => !down(packageId) && this.store.getAppInstanceByPackageId(packageId)?.status === 'installed'));
    const starting = await this.readiness.startingOf(startedAt);
    const startingState = (packageId) => (this.readiness.awaitsCertificate(packageId) ? 'certificate' : 'starting');
    return (packageId) => (down(packageId) ? 'down' : starting(packageId) ? startingState(packageId) : 'running');
  }

  // What the app agent is starting now, by package id, and how far each start is; empty when it cannot say.
  async startsInProgress() {
    const answer = await Promise.resolve(this.agent?.startsInProgress?.()).catch(() => null);
    return answer?.starting && typeof answer.starting === 'object' ? answer.starting : {};
  }

  // One look at whether the app is ready, recording nothing: the Apps screen asks this
  // of every app its containers restarted, and only the owner's refresh is an operation.
  async probeHealth(packageId) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    await this.agent.checkHealth(this.readinessCheck(instance, this.installedPackageFor(instance)));
  }

  // Ready is the health URL answering and, when the package names one, the page an owner lands on loading.
  readinessCheck(instance, installedPackage, healthProjection = this.healthProjectionOf(instance, installedPackage)) {
    const page = this.landingPageOf(instance.packageId, installedPackage.manifest);
    return { health: runtimeHealthFor(installedPackage.manifest, healthProjection), packageId: instance.packageId, ...(page ? { page } : {}) };
  }

  healthProjectionOf(instance, installedPackage) {
    return this.renderedProjections(instance, installedPackage).find((projection) => projection.kind === 'health');
  }

  // The full URL of `health.page` on the app's own address, or null when the package names none.
  landingPageOf(packageId, manifest, publicUrl = null) {
    if (!manifest.health?.page) return null;
    const base = publicUrl || appPublicUrlFor(this.suiteAddress.read(), packageId, (id) => this.publicRouteHostFor(id)).publicUrl;
    return new URL(manifest.health.page, base).href;
  }

  // What an install's last step waits on: the address answering, or the page loading there.
  readinessAddressOf(packageId, publicUrl) {
    const { manifest } = this.installedPackageFor(this.store.getAppInstanceByPackageId(packageId));
    const page = this.landingPageOf(packageId, manifest, publicUrl);
    return { publicUrl, ...(page ? { page } : {}) };
  }

  // The drives the storage module knows, or null when the agent cannot say.
  async storageDrives() {
    const answer = await Promise.resolve(this.agent?.storageInventory?.()).catch(() => null);
    const drives = Array.isArray(answer?.drives) ? answer.drives : null;
    this.lastDrives = { at: this.now().getTime(), drives };
    return drives;
  }

  forgetDriveFacts() {
    this.lastDrives = null;
  }

  // Each package's name and whether it is installed, for naming folders on a drive,
  // including the folders of apps no longer installed.
  appNames() {
    const installed = new Set(this.store.getAppInstances().map((instance) => instance.packageId));
    return new Map(this.listPackages().map((app) => [app.id, { installed: installed.has(app.id), name: app.name }]));
  }

  // Every app's subdomains are asked about, so one app whose snapshot cannot be
  // read is skipped here rather than failing the question for all the others.
  projectedRouteHostsOf(instance) {
    let appPackage;
    try { appPackage = this.installedPackageFor(instance); } catch { return []; }
    const caddy = this.renderedProjections(instance, appPackage).find((projection) => projection.kind === 'caddy')?.content;
    return Array.isArray(caddy?.routes) ? caddy.routes.map((route) => route.host) : [];
  }

  // Each installed app's subdomains, to its name, for keeping Homepage links off them.
  appRouteHosts() {
    const hosts = new Map();
    for (const instance of this.store.getAppInstances()) {
      for (const host of this.projectedRouteHostsOf(instance)) hosts.set(host, instance.displayNameSnapshot || instance.packageId);
    }
    return hosts;
  }

  async assertAddressFree(packageId, routes) {
    const address = this.suiteAddress?.readOrNull();
    const taken = addressTaken(packageId, routes, { baseHost: address ? baseHostOf(address) : null, homeLinks: await this.homeLinks().catch(() => null) });
    if (taken) throw new AppPackageServiceError('APP_ROUTE_HOST_TAKEN', taken, 409);
  }

  // Refusing up front turns a build that cannot pull its images, or an app that
  // cannot work here, into an answer the owner can act on.
  async assertHostRequirementsMet(manifest, agentStatus = null, { external = false } = {}) {
    const unmet = unmetHostRequirements(declaredHostRequirements(manifest, { external }), await this.hostFacts(agentStatus));
    if (unmet.length) {
      throw new AppPackageServiceError('APP_HOST_REQUIREMENT_UNMET', `This app cannot be installed on this server. ${unmet.map((item) => item.reason).join(' ')}`, 409);
    }
  }

  // The MOS version an update candidate is checked against. Both candidate
  // sources carry it, so an update can still be compatibility-checked when only
  // one of them is configured; without either, nothing passes.
  get platformVersion() {
    return this.catalogService?.platformVersion || this.externalClient?.platformVersion || '0.0.0';
  }

  installedPackageFor(instance) {
    const appPackage = readAppPackageManifest(instance.snapshotPath);
    // An instance is managed under its installed id, which is the manifest id
    // for official packages and `x-<namespace>-<manifest id>` for external ones.
    // Compare against the manifest id the installed id resolves to, so the check
    // stays exact for both without letting a snapshot claim a different package.
    if (appPackage.manifest.id !== parseNamespacedPackageId(instance.packageId).packageId
        || digestAppPackage(instance.snapshotPath) !== instance.packageDigest) {
      throw new AppPackageServiceError('APP_PACKAGE_SNAPSHOT_INVALID', 'The installed app package snapshot no longer matches its recorded identity.', 409);
    }
    return appPackage;
  }

  // An instance's projections as the running code renders them from its own
  // records now, each with what the host was last told about it. Nothing the
  // render returns was ever stored.
  renderedProjections(instance, appPackage = this.installedPackageFor(instance)) {
    const applied = new Map(this.store.getAppAppliedRuntime(instance.id).map((row) => [row.kind, row]));
    return renderInstanceProjections(appPackage.manifest, this.store.getAppConfig(instance.id), {
      folders: this.store.getAppInstanceFolders(instance.id),
      instanceId: instance.id,
      integrations: this.store.getAppIntegrations(),
      ownerEnv: this.store.getAppEnv(instance.id),
      packageId: instance.packageId,
      ports: this.servicePortsFor(instance, appPackage.manifest),
    }).map((projection) => withAppliedIdentity(projection, applied.get(projection.kind), instance.updatedAt, this.platformRevision));
  }

  // The loopback ports this instance's services hold on the host for this manifest.
  servicePortsFor(instance, manifest) {
    return this.store.appServicePorts(instance.id, preferredLoopbackPorts(manifest, instance.packageId), { base: APP_LOOPBACK_PORT_BASE, span: APP_LOOPBACK_PORT_SPAN });
  }

  // The failure stays the owner's to see; the move only makes their retry work.
  moveTakenPort(instance, error) {
    if (error?.code !== 'APP_PORT_TAKEN' || !Number.isInteger(error.port)) return;
    try {
      this.store.moveAppServicePort(instance.id, error.port, { base: APP_LOOPBACK_PORT_BASE, span: APP_LOOPBACK_PORT_SPAN });
    } catch { /* the next retry fails the same way and says so */ }
  }

  // The commit this Suite Manager runs from, which derives every app's wiring; null when it cannot say.
  get platformRevision() {
    return this.platformReapply.platformRevision;
  }

  // Whether a tile for this app was ever put on Homepage and is still there to
  // remove, whatever its entry looks like now.
  hasHomepageTile(instance) {
    return this.store.getAppAppliedRuntime(instance.id).some((row) => row.kind === 'homepage' && row.status === 'applied');
  }

  // The host label an installed app answers on, for callers that hold only a
  // package id and need to build its public URL. Null when the package is not
  // installed or has no projected route: there is no address to report, and
  // inventing one from the id is what this whole derivation exists to prevent.
  publicRouteHostFor(packageId) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance) return null;
    return primaryProjectedRoute(this.renderedProjections(instance))?.host || null;
  }

  // The package a dashboard tile belongs to, for the tile redirect, which holds
  // only the entry id the tile was written with. Null for anything that is not a
  // live installed instance, so an id from a stale, hand-edited or invented tile
  // resolves to no address rather than to a guess.
  installedPackageIdForInstance(instanceId) {
    const id = String(instanceId || '');
    const instance = this.store.getAppInstances().find((candidate) => candidate.id === id);
    return instance && instance.status === 'installed' ? instance.packageId : null;
  }

  // Config and owner env rows with their secret values read from disk, in the
  // shape materializeRuntimeCompose expects.
  configWithSecrets(instanceId) {
    return this.store.getAppConfig(instanceId).map((row) => (
      row.secretRef ? { ...row, rawValue: readSecretValue(this.secretDir, row.secretRef) } : row
    ));
  }

  // `tolerateMissing` is for the update rollback, which needs the candidate's
  // service identities to tear it down and not its values; everywhere else a
  // secret that cannot be read is a hard failure, exactly as it is for config.
  ownerEnvWithSecrets(instanceId, { tolerateMissing = false } = {}) {
    return this.store.getAppEnv(instanceId).map((row) => {
      if (!row.secretRef) return row;
      if (!tolerateMissing) return { ...row, rawValue: readSecretValue(this.secretDir, row.secretRef) };
      try {
        return { ...row, rawValue: readSecretValue(this.secretDir, row.secretRef) };
      } catch {
        return row;
      }
    });
  }

  // The ${smtp.*} values for a runtime materialize, or null when no relay is
  // configured. Read at materialize time from the single stored relay, so every
  // app that references it gets the current relay and an app that does not is
  // unaffected — the map is applied to a compose with no ${smtp.*} tokens and
  // changes nothing. The password is read the same way an app secret is; a
  // relay whose secret cannot be read fails the apply rather than silently
  // sending mail with a blank password.
  smtpRuntimeValues() {
    const { relay } = readStoredRelay(this.store, (ref) => readSecretValue(this.secretDir, ref));
    return smtpTemplateValues(relay);
  }

  // The ${ai.*} values for one app's runtime materialize: the AI service the
  // owner chose for it, or all empty.
  aiRuntimeValues(packageId) {
    return aiValuesForApp(this.store, packageId, (ref) => readSecretValue(this.secretDir, ref));
  }

  // The ${oidc.*} values for one app: MOS's sign-in for it, or none. An update passes
  // the manifest it moves to, which may declare sign-in where the installed one did not.
  oidcRuntimeValues(packageId, manifest = null) {
    return this.oidcValues(packageId, manifest);
  }

  // The ${mcp.*} values for one app: the suite's tools, if its package declares `assistant`.
  mcpRuntimeValues(packageId, manifest = null) {
    return this.mcpValues(packageId, manifest);
  }

  // The suite's names an app's containers resolve to the host: the suite itself,
  // its Easy Door name, and the addresses of every app this one is connected to.
  hostAliasesFor(packageId) {
    const address = this.suiteAddress?.readOrNull?.();
    if (!address) return [];
    const easyDoorBase = this.easyDoorBase();
    const bases = [...new Set([baseHostOf(address), easyDoorBase].filter(Boolean))];
    const instances = this.store.getAppInstances();
    const consumer = instances.find((instance) => instance.packageId === packageId);
    const providerIds = new Set(this.store.getAppIntegrations()
      .filter((relationship) => relationship.consumerInstanceId === consumer?.id && relationship.status !== 'removed')
      .map((relationship) => relationship.providerInstanceId));
    const providerHosts = instances.filter((instance) => providerIds.has(instance.id)).flatMap((instance) => this.projectedRouteHostsOf(instance));
    const names = [address.host, easyDoorBase && `home.${easyDoorBase}`, ...providerHosts.flatMap((host) => bases.map((base) => `${host}.${base}`))];
    return [...new Set(names.filter((name) => name && HOST_ALIAS_PATTERN.test(name)))].sort();
  }

  // The ${integration.*} values an app's connections hand it, each read from its
  // provider as it is now, with the secrets among them for redaction. `appUrl` is
  // the app's own address, whose base and scheme its providers share.
  integrationRuntimeValues(packageId, manifest, appUrl) {
    const instances = this.store.getAppInstances();
    const consumer = instances.find((instance) => instance.packageId === packageId);
    const handed = { secrets: [], values: new Map() };
    if (!consumer) return handed;
    const consumerManifest = manifest || this.installedPackageFor(consumer).manifest;
    for (const relationship of this.store.getAppIntegrations()) {
      if (relationship.consumerInstanceId !== consumer.id || relationship.status === 'removed') continue;
      const provider = instances.find((instance) => instance.id === relationship.providerInstanceId);
      if (!provider) continue;
      const providerUrl = appPublicIdentity(this.renderedProjections(provider), appUrl);
      try {
        const { secrets, values } = this.connectionValues({
          consumerManifest,
          provider,
          providerCapabilityId: relationship.providerCapabilityId,
          providerUrl,
          slotId: relationship.consumerIntegrationSlot,
        });
        handed.secrets.push(...secrets);
        for (const [key, value] of values) handed.values.set(key, value);
      } catch {
        // Left out like a missing ${ai.*} value: the app runs without this connection,
        // and reconciling the connection is what reports it as failed.
      }
    }
    return handed;
  }

  // Everything a materialized runtime reads beside the app's own setup values. An
  // update passes the manifest it moves to, which may declare what the installed one did not.
  runtimeValues(packageId, manifest, appUrl) {
    return {
      ai: this.aiRuntimeValues(packageId),
      hostAliases: this.hostAliasesFor(packageId),
      integration: this.integrationRuntimeValues(packageId, manifest, appUrl).values,
      mcp: this.mcpRuntimeValues(packageId, manifest),
      oidc: this.oidcRuntimeValues(packageId, manifest),
      smtp: this.smtpRuntimeValues(),
    };
  }

  // Every secret an app's runtime receives, so failure diagnostics can blank them.
  redactionSecrets(packageId, configRows, envRows, appUrl) {
    return [...redactionSecretsFor(configRows, envRows), ...this.integrationRuntimeValues(packageId, null, appUrl).secrets, this.smtpRuntimeValues()?.get('password'), this.aiRuntimeValues(packageId).get('apiKey'), this.oidcRuntimeValues(packageId).get('clientSecret'), this.mcpRuntimeValues(packageId).get('token')].filter(Boolean);
  }

  installProgressOf(packageId) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    const projections = instance ? this.renderedProjections(instance) : [];
    return {
      homepageApplied: homepageProjectionApplied(projections),
      installed: instance?.status === 'installed',
      runtimeApplied: Boolean(instance) && runtimeApplied(projections),
    };
  }

  // A start the agent reports that no request of this Suite Manager made: an install it lost in a restart.
  startIsUnclaimed(packageId) {
    return !this.applying.has(packageId) && !this.installProgressOf(packageId).runtimeApplied;
  }

  // The install flow's apply runs for minutes, so a second tab or a reload can
  // ask again mid-build. Its own key refuses that without gating stop or uninstall.
  async startPackageRuntime(packageId, requestContext = {}) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (instance) await this.assertAddressFree(packageId, this.installedPackageFor(instance).manifest.routes);
    return this.startingApp(packageId, () => this.limiter.runExclusive(`start:${packageId}`, () => this.applyPackageRuntime(packageId, requestContext)));
  }

  // A backup copies apps while they are stopped, so nothing starts one again until it has finished.
  async startingApp(packageId, work) {
    const release = await this.appWork.claim(this.appNames().get(packageId)?.name || packageId, { refused: 'A backup or restore is running. Start or restart apps once it has finished.' });
    try {
      return await work();
    } finally {
      await release();
    }
  }

  async applyPackageRuntime(packageId, requestContext = {}, options = {}) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance || (instance.status === 'disabled' && !options.allowDisabled)) {
      throw new AppPackageServiceError('APP_NOT_INSTALLED', 'Install this app before applying its runtime.', 409);
    }

    const installedPackage = this.installedPackageFor(instance);
    const { manifest } = installedPackage;
    if (storageRequired(manifest) && !this.store.getAppInstanceFolders(instance.id).length) {
      await this.placeFolders(manifest, null);
    }
    const projections = this.renderedProjections(instance, installedPackage);
    const configRows = this.configWithSecrets(instance.id);
    const envRows = this.ownerEnvWithSecrets(instance.id);
    const composeProjection = projections.find((projection) => projection.kind === 'compose');
    const caddyProjection = projections.find((projection) => projection.kind === 'caddy');
    const healthProjection = projections.find((projection) => projection.kind === 'health');
    const { platformRevision } = this;

    // Derived here rather than taken from the caller. The caller only knows the
    // package id, and an app's web address comes from its projected route host;
    // deriving from the projection is what keeps appHost in agreement with the
    // sites the agent renders, for every caller (request, boot reconcile, HTTPS
    // re-apply, restore) at once.
    const appUrl = requestContextForPackage(packageId, requestContext);
    const { appHost, publicUrl } = appPublicIdentity(projections, appUrl);
    let result;
    this.applying.add(packageId);
    try {
      result = await this.agent.apply({
        appHost,
        ...(instance.awaitingAccountSince ? { awaitingAccount: true } : {}),
        caddy: materializeRuntimeCaddy(caddyProjection.content, configRows),
        compose: materializeRuntimeCompose(composeProjection.content, configRows, envRows, this.runtimeValues(packageId, null, appUrl)),
        health: runtimeHealthFor(manifest, healthProjection),
        instanceId: instance.id,
        packageDigest: instance.packageDigest,
        packageId: instance.packageId,
        packageVersion: instance.packageVersion,
        publicUrl,
        sourceRevision: instance.sourceRevision,
      });
    } catch (error) {
      // The failure is recorded and then rethrown unchanged: the caller's
      // contract does not move, but the reason now survives the response that
      // carried it. Secrets are passed by value so the redaction is exact —
      // Suite Manager holds the plaintext of everything it could leak here.
      //
      // Recording is best-effort on purpose. The row is bound to the instance by
      // a foreign key, so an apply racing an uninstall can fail to write it, and
      // a recorder that threw would replace the real failure with its own — the
      // one outcome worse than not recording at all.
      try {
        this.store.recordFailedAppOperation({
          at: this.now().toISOString(),
          instanceId: instance.id,
          kind: 'apply',
          operationId: crypto.randomUUID(),
          request: { packageId: manifest.id, target: 'runtime' },
          ...buildOperationDiagnostics(error, { fallbackCode: 'APP_RUNTIME_APPLY_FAILED', secrets: this.redactionSecrets(packageId, configRows, envRows, appUrl) }),
        });
      } catch { /* the original failure is the one that matters */ }
      this.moveTakenPort(instance, error);
      throw error;
    } finally {
      this.applying.delete(packageId);
    }

    const at = this.now().toISOString();
    const operationId = crypto.randomUUID();
    this.store.applyAppProjections({
      applied: [caddyProjection, composeProjection, healthProjection].map(({ digest, kind }) => ({ digest, kind })),
      at,
      instanceId: instance.id,
      operationId,
      platformRevision,
      request: {
        packageId: manifest.id,
        projectionDigests: {
          caddy: caddyProjection.digest,
          compose: composeProjection.digest,
          health: healthProjection.digest,
        },
        target: 'runtime',
      },
    });

    return {
      agent: result,
      instance: this.publicView(this.store.getAppInstanceByPackageId(packageId)),
    };
  }

  // A setup field the new package no longer declares has nothing left to read it.
  retiredConfigKeys({ from, to }) {
    const declared = new Set(setupFields(to).map((field) => field.id));
    return setupFields(from).map((field) => field.id).filter((id) => !declared.has(id));
  }

  // After a committed update, so a failure here leaves a stale row, never an uncommitted update.
  dropRetiredConfig(instance, retiredKeys) {
    try {
      const keys = this.store.getAppConfig(instance.id).map((row) => row.key).filter((key) => retiredKeys.includes(key));
      if (keys.length) this.store.deleteAppConfigRows({ instanceId: instance.id, keys });
      for (const key of retiredKeys) fs.rmSync(secretFilePath(this.secretDir, instance.id, key), { force: true });
    } catch {}
  }


  // The sign-in an install will hand to the package's account command, checked
  // before anything is built. The name is the setup field the package points at.
  accountRequestFor(manifest, { config = {}, password } = {}) {
    const declared = accountOf(manifest);
    if (!declared) return null;
    const username = declared.usernameField ? String(config[declared.usernameField] ?? '') : '';
    // Refused rather than trimmed: the name is stored as typed, and the app's other settings are built from it.
    if (username !== username.trim()) throw new AppPackageServiceError('APP_ACCOUNT_INPUT_INVALID', 'Type the sign-in name without spaces before or after it.', 422);
    const problem = accountInputProblem(declared, { password, username });
    if (problem) throw new AppPackageServiceError('APP_ACCOUNT_INPUT_INVALID', problem.message, 422);
    return { email: this.store.getOwner()?.email || '', password, username };
  }

  // Null for a package MOS does not make an account for; otherwise the sign-in is
  // checked here, so a refused password never costs a build.
  checkInstallAccount(packageId, { config = {}, password } = {}) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (instance) {
      if (!instance.awaitingAccountSince) return null;
      const stored = Object.fromEntries(this.store.getAppConfig(instance.id).filter((row) => !row.secret).map((row) => [row.key, row.value]));
      return this.accountRequestFor(this.installedPackageFor(instance).manifest, { config: stored, password });
    }
    const packageDir = path.join(this.appsDir, packageId);
    if (!fs.existsSync(path.join(packageDir, 'manifest.json'))) return null;
    return this.accountRequestFor(readAppPackageManifest(packageDir).manifest, { config, password });
  }

  // The AI gateway's token for an app, made and revoked by the package's own commands for
  // the owner's sign-in name (the owner's email for an app without one).
  async aiTokenCommand(packageId, verb, extra = {}) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance) throw new AppPackageServiceError('APP_NOT_INSTALLED', 'Install this app first.', 409);
    const { manifest } = this.installedPackageFor(instance);
    const field = accountOf(manifest)?.usernameField;
    const username = String((field && this.store.getAppConfig(instance.id).find((row) => row.key === field)?.value) || this.store.getOwner()?.email || '');
    return this.agent.aiToken({ input: { username, ...extra }, instanceId: instance.id, packageDigest: instance.packageDigest, packageId: instance.packageId, verb });
  }

  issueAiToken(packageId) {
    return this.aiTokenCommand(packageId, 'issue');
  }

  revokeAiToken(packageId, token) {
    return this.aiTokenCommand(packageId, 'revoke', { token });
  }

  // "Set a new password": the same command as the first sign-in, for an app that has one.
  async resetPackageAccount(packageId, { password } = {}) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance || instance.awaitingAccountSince) throw new AppPackageServiceError('APP_ACCOUNT_NOT_CLAIMED', 'Choose the app\'s sign-in first.', 409);
    const declared = accountOf(this.installedPackageFor(instance).manifest);
    if (!declared?.reset) throw new AppPackageServiceError('APP_ACCOUNT_RESET_UNSUPPORTED', 'MOS cannot set a new password for this app.', 409);
    return this.claimPackageAccount(packageId, { password });
  }

  async claimPackageAccount(packageId, { password } = {}) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance) throw new AppPackageServiceError('APP_NOT_INSTALLED', 'Install this app first.', 409);
    const { manifest } = this.installedPackageFor(instance);
    const config = Object.fromEntries(this.store.getAppConfig(instance.id).filter((row) => !row.secret).map((row) => [row.key, row.value]));
    const account = this.accountRequestFor(manifest, { config, password });
    if (!account) throw new AppPackageServiceError('APP_ACCOUNT_NOT_DECLARED', `MOS cannot create the account for ${manifest.name}.`, 409);
    const result = await this.limiter.runExclusive(packageId, () => this.agent.claim({ account, instanceId: instance.id, packageDigest: instance.packageDigest, packageId: instance.packageId }));
    this.store.markAppAccountClaimed({ at: this.now().toISOString(), instanceId: instance.id });
    return { result: result.result, instance: this.publicView(this.store.getAppInstanceByPackageId(packageId)) };
  }

  async connectPackages({ consumerPackageId, providerCapabilityId, providerPackageId, requestContext = {}, slotId }) {
    const consumer = this.store.getAppInstanceByPackageId(consumerPackageId);
    const provider = this.store.getAppInstanceByPackageId(providerPackageId);
    if (!consumer || consumer.status !== 'installed' || !provider || provider.status !== 'installed') {
      throw new AppPackageServiceError('APP_INTEGRATION_APPS_NOT_READY', 'Install both apps before connecting them.', 409);
    }
    if (!runtimeApplied(this.renderedProjections(consumer)) || !runtimeApplied(this.renderedProjections(provider))) {
      throw new AppPackageServiceError('APP_INTEGRATION_RUNTIME_NOT_READY', 'Both app runtimes must be running before this integration can be applied.', 409);
    }

    const consumerPackage = this.installedPackageFor(consumer);
    const providerUrl = requestContextForPackage(providerPackageId, requestContext);
    // Resolved once here only to refuse a connection the two packages cannot make;
    // every apply resolves it again from the provider as it is then.
    const { capabilityId, providerCapability, providerPackage } = this.connectionValues({
      consumerManifest: consumerPackage.manifest,
      provider,
      providerCapabilityId,
      providerUrl,
      slotId,
    });

    // Rendered as the apply below will render it, with the relationship row that
    // is written after this, to record the digest it expects.
    const nextProjections = renderInstanceProjections(consumerPackage.manifest, this.store.getAppConfig(consumer.id), {
      folders: this.store.getAppInstanceFolders(consumer.id),
      instanceId: consumer.id,
      integrations: [
        ...this.store.getAppIntegrations(),
        { consumerInstanceId: consumer.id, consumerIntegrationSlot: slotId, status: 'applying' },
      ],
      ownerEnv: this.store.getAppEnv(consumer.id),
      packageId: consumer.packageId,
      ports: this.servicePortsFor(consumer, consumerPackage.manifest),
    });
    const composeDigest = nextProjections.find((projection) => projection.kind === 'compose')?.digest || null;
    this.store.beginAppIntegration({
      at: this.now().toISOString(),
      consumerInstanceId: consumer.id,
      consumerIntegrationSlot: slotId,
      consumedExportDigest: digestFor({ capabilityId, providerCapability, publicUrl: providerUrl.publicUrl }),
      desiredProjectionDigest: composeDigest,
      id: crypto.randomUUID(),
      providerCapabilityId: capabilityId,
      providerInstanceId: provider.id,
    });

    try {
      const applied = await this.applyPackageRuntime(consumerPackageId, requestContextForPackage(consumerPackageId, requestContext));
      const network = await this.agent.connectNetwork(networkConnectRequest(
        { manifest: consumerPackage.manifest, packageId: consumerPackageId },
        { manifest: providerPackage.manifest, packageId: providerPackageId },
      ));
      this.store.completeAppIntegration({
        at: this.now().toISOString(),
        consumerInstanceId: consumer.id,
        consumerIntegrationSlot: slotId,
        lastAppliedProjectionDigest: composeDigest,
        providerCapabilityId: capabilityId,
        providerInstanceId: provider.id,
      });
      return {
        integration: this.store.getAppIntegrations().find((item) => (
          item.consumerInstanceId === consumer.id
          && item.providerInstanceId === provider.id
          && item.providerCapabilityId === capabilityId
          && item.consumerIntegrationSlot === slotId
        )),
        instance: applied.instance,
        network,
      };
    } catch (error) {
      this.store.failAppIntegration({
        at: this.now().toISOString(),
        consumerInstanceId: consumer.id,
        consumerIntegrationSlot: slotId,
        errorCode: error.code || 'APP_INTEGRATION_APPLY_FAILED',
        providerCapabilityId: capabilityId,
        providerInstanceId: provider.id,
      });
      throw error;
    }
  }

  // What a connection hands the consumer's service-env target, resolved against
  // the provider as it is right now. Nothing of it is stored with the consumer, so
  // a provider that moves, rotates a secret or is removed changes what the next
  // apply hands over, and can never leave the consumer holding a value it cannot read.
  connectionValues({ consumerManifest, provider, providerCapabilityId, providerUrl, slotId }) {
    const providerPackage = this.installedPackageFor(provider);
    const [, slot] = integrationSlots(consumerManifest).find(([id]) => id === slotId) || [];
    const [capabilityId, providerCapability] = exportEntries(providerPackage.manifest).find(([id]) => id === providerCapabilityId) || [];
    if (!slot || !providerCapability || !slot.accepts.some((matcher) => capabilityMatches(providerCapability, matcher))) {
      throw new AppPackageServiceError('APP_INTEGRATION_NOT_COMPATIBLE', 'These app packages do not declare a compatible integration.', 409);
    }
    if (slot.apply?.kind !== 'service-env') {
      throw new AppPackageServiceError('APP_INTEGRATION_APPLY_UNSUPPORTED', 'This integration apply type is not supported yet.', 409);
    }
    const target = consumerManifest.configTargets?.[slot.apply.target];
    if (!target || target.kind !== 'service-env') {
      throw new AppPackageServiceError('APP_INTEGRATION_TARGET_INVALID', 'This integration target is not declared by the app package.', 409);
    }

    const providerConfig = this.store.getAppConfig(provider.id);
    const consumerExportEntry = exportEntries(consumerManifest)[0];
    const consumerExport = consumerExportEntry ? { id: consumerExportEntry[0], capability: consumerExportEntry[1] } : null;
    const values = new Map();
    const secrets = [];
    for (const [envKey, template] of Object.entries(slot.apply.values || {})) {
      if (!target.allowedKeys.includes(envKey)) {
        throw new AppPackageServiceError('APP_INTEGRATION_TARGET_INVALID', 'The app package did not allow this integration setting.', 409);
      }
      const resolved = resolveCapabilityValue(template, { consumerExport, providerCapability, providerConfig, providerPublicUrl: providerUrl });
      const secretRef = typeof resolved === 'string' && resolved.startsWith('__secret_ref__:') ? resolved.slice('__secret_ref__:'.length) : null;
      const value = secretRef ? readSecretValue(this.secretDir, secretRef) : resolved;
      if (secretRef) secrets.push(value);
      values.set(integrationValueKey(slotId, envKey), value);
    }
    return { capabilityId, providerCapability, providerPackage, secrets, values };
  }

  // `consumerApplied`: the consumer was just applied on this platform, so only its network join is left.
  async reapplyIntegrationRelationship(relationship, requestContext = {}, { consumerApplied = false } = {}) {
    const provider = this.store.getAppInstances().find((item) => item.id === relationship.providerInstanceId);
    const consumer = this.store.getAppInstances().find((item) => item.id === relationship.consumerInstanceId);
    if (!provider || !consumer) {
      this.store.markAppIntegrationStatus({
        at: this.now().toISOString(),
        errorCode: 'APP_INTEGRATION_APP_UNINSTALLED',
        id: relationship.id,
        status: 'removed',
      });
      return { relationshipId: relationship.id, status: 'removed' };
    }
    if (provider.status === 'disabled') {
      this.store.markAppIntegrationStatus({
        at: this.now().toISOString(),
        errorCode: 'APP_INTEGRATION_PROVIDER_DISABLED',
        id: relationship.id,
        status: 'degraded',
      });
      return { relationshipId: relationship.id, status: 'degraded' };
    }
    if (consumer.status === 'disabled') {
      this.store.markAppIntegrationStatus({
        at: this.now().toISOString(),
        errorCode: 'APP_INTEGRATION_CONSUMER_DISABLED',
        id: relationship.id,
        status: 'degraded',
      });
      return { relationshipId: relationship.id, status: 'degraded' };
    }
    if (!runtimeApplied(this.renderedProjections(provider)) || !runtimeApplied(this.renderedProjections(consumer))) {
      this.store.markAppIntegrationStatus({
        at: this.now().toISOString(),
        errorCode: 'APP_INTEGRATION_RUNTIME_NOT_READY',
        id: relationship.id,
        status: 'degraded',
      });
      return { relationshipId: relationship.id, status: 'degraded' };
    }

    try {
      // Resolved first so a connection the provider can no longer serve is
      // reported as failed, rather than quietly left out of the consumer's runtime.
      this.connectionValues({
        consumerManifest: this.installedPackageFor(consumer).manifest,
        provider,
        providerCapabilityId: relationship.providerCapabilityId,
        providerUrl: requestContextForPackage(provider.packageId, requestContext),
        slotId: relationship.consumerIntegrationSlot,
      });
      if (!consumerApplied) await this.applyPackageRuntime(consumer.packageId, requestContextForPackage(consumer.packageId, requestContext));
      const network = await this.agent.connectNetwork(networkConnectRequest(
        { manifest: this.installedPackageFor(consumer).manifest, packageId: consumer.packageId },
        { manifest: this.installedPackageFor(provider).manifest, packageId: provider.packageId },
      ));
      this.store.completeAppIntegration({
        at: this.now().toISOString(),
        consumerInstanceId: consumer.id,
        consumerIntegrationSlot: relationship.consumerIntegrationSlot,
        lastAppliedProjectionDigest: this.renderedProjections(consumer).find((projection) => projection.kind === 'compose')?.digest || relationship.desiredProjectionDigest,
        providerCapabilityId: relationship.providerCapabilityId,
        providerInstanceId: provider.id,
      });
      return { network, relationshipId: relationship.id, status: 'active' };
    } catch (error) {
      this.store.markAppIntegrationStatus({
        at: this.now().toISOString(),
        errorCode: error.code || 'APP_INTEGRATION_REAPPLY_FAILED',
        id: relationship.id,
        status: 'failed',
      });
      return { relationshipId: relationship.id, status: 'failed' };
    }
  }

  async reconcilePackageIntegrations(packageId, requestContext = {}) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance) return [];
    const relationships = this.store.getAppIntegrations()
      .filter((item) => item.status !== 'removed' && (item.providerInstanceId === instance.id || item.consumerInstanceId === instance.id));
    const results = [];
    for (const relationship of relationships) {
      results.push(await this.reapplyIntegrationRelationship(relationship, requestContext));
    }
    return results;
  }

  async refreshPackageRuntimeStatus(packageId) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance || instance.status !== 'installed') {
      throw new AppPackageServiceError('APP_NOT_INSTALLED', 'Install this app before checking its runtime.', 409);
    }

    const installedPackage = this.installedPackageFor(instance);
    const healthProjection = this.healthProjectionOf(instance, installedPackage);
    const { platformRevision } = this;
    const at = this.now().toISOString();
    const operationId = crypto.randomUUID();
    const request = {
      packageId: instance.packageId,
      projectionDigest: healthProjection.digest,
      target: 'health',
    };

    try {
      const result = await this.agent.checkHealth(this.readinessCheck(instance, installedPackage, healthProjection));
      this.store.recordAppHealthCheck({
        at,
        digest: healthProjection.digest,
        healthy: true,
        instanceId: instance.id,
        operationId,
        platformRevision,
        request,
      });
      return {
        agent: result,
        instance: this.publicView(this.store.getAppInstanceByPackageId(packageId)),
      };
    } catch (error) {
      this.store.recordAppHealthCheck({
        at,
        digest: healthProjection.digest,
        errorCode: error.code || 'APP_HEALTH_CHECK_FAILED',
        healthy: false,
        instanceId: instance.id,
        operationId,
        platformRevision,
        request,
      });
      throw new AppPackageServiceError(
        'APP_HEALTH_FAILED',
        'The app runtime health check failed.',
        502,
      );
    }
  }

  // Lifecycle operations hold the same per-app key as the update transaction.
  // A restart that lands in an update's activate→commit window re-applies the
  // old runtime over the candidate one, and an uninstall deletes
  // the instance row out from under the transaction — the key makes those
  // orderings impossible instead of merely unlikely.
  async restartPackageRuntime(packageId, requestContext = {}) {
    return this.startingApp(packageId, () => this.limiter.runExclusive(packageId, () => this.performRestartPackageRuntime(packageId, requestContext)));
  }

  // Why the app cannot run now, when the drive its folders are on is unplugged or ejected.
  async pausedDriveReason(packageId) {
    const known = await this.storageDrives();
    const drives = known || [];
    if (drives.some((drive) => drive.state === 'read-only' && (drive.writers || []).includes(packageId))) {
      return 'This app saves files to its drive, which can only be read right now, so it stays stopped. It starts by itself once the drive can be written again.';
    }
    const pausedOn = drives.find((drive) => (drive.apps || []).includes(packageId) && ['away', 'ejected'].includes(drive.state));
    if (!pausedOn) return known && this.foldersOnUnknownDrive(packageId, drives) ? DRIVE_NOT_CONNECTED : null;
    const drive = pausedOn.name || pausedOn.label || 'its drive';
    return `This app is paused while ${drive} is ${pausedOn.state === 'away' ? 'unplugged' : 'ejected'}. Plug it in and choose Use it again in Settings → Storage.`;
  }

  // A server restored from a backup may never have seen the drive the app's folders are on.
  foldersOnUnknownDrive(packageId, drives) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    const folders = instance ? this.store.getAppInstanceFolders(instance.id) : [];
    return folders.some((folder) => !drives.some((drive) => drive.id === folder.driveId));
  }

  async performRestartPackageRuntime(packageId, requestContext = {}) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance || instance.status !== 'installed') {
      throw new AppPackageServiceError('APP_NOT_INSTALLED', 'Start this app before restarting it.', 409);
    }
    if (!runtimeRouteApplied(this.renderedProjections(instance))) {
      throw new AppPackageServiceError('APP_RUNTIME_NOT_APPLIED', 'Start this app before restarting it.', 409);
    }
    // Refused before anything runs: a restart that failed for want of the drive
    // would stay on the app as its last failure after Use it again brought it back.
    const paused = await this.pausedDriveReason(packageId);
    if (paused) throw new AppPackageServiceError('APP_DRIVE_PAUSED', paused, 409);

    const applied = await this.applyPackageRuntime(packageId, requestContext);
    return {
      ...applied,
      integrations: await this.reconcilePackageIntegrations(packageId, requestContext),
    };
  }

  // The service an owner variable lands on when the request does not name one:
  // the service the app is reached at, which is the one an owner means by "this
  // app" for every package MOS ships.
  ownerEnvDefaultService(manifest) {
    return manifest.routes?.[0]?.service || Object.keys(manifest.resources?.services || {})[0] || null;
  }

  // Validation is collected rather than thrown on the first problem, so the
  // dialog can render every rejected name against its own row instead of
  // showing one error at a time.
  validateOwnerEnvSubmission({ entries, instance, integrations, manifest, previousRows }) {
    const details = [];
    const defaultService = this.ownerEnvDefaultService(manifest);
    const seen = new Set();
    const managed = new Map();
    const validated = [];
    for (const [index, entry] of entries.entries()) {
      const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
      const service = typeof entry?.service === 'string' && entry.service ? entry.service : defaultService;
      const reject = (message) => details.push({ index, message, name, service });
      if (!name) {
        reject('Give this variable a name, or remove the row.');
        continue;
      }
      if (!OWNER_ENV_NAME_PATTERN.test(name)) {
        reject(`${name} is not a valid environment variable name. Use letters, digits and underscores, starting with a letter or underscore.`);
        continue;
      }
      if (!manifest.resources?.services?.[service]) {
        reject(`${name} names a service this app does not have.`);
        continue;
      }
      if (seen.has(`${service}\u0000${name}`)) {
        reject(`${name} is listed more than once.`);
        continue;
      }
      seen.add(`${service}\u0000${name}`);
      if (!managed.has(service)) managed.set(service, managedEnvNames(manifest, integrations, instance.id, service));
      if (managed.get(service).has(name)) {
        reject(`${name} is set by MOS and cannot be overridden here.`);
        continue;
      }
      const secret = entry?.secret === true;
      const held = previousRows.find((row) => row.service === service && row.name === name);
      const hasValue = typeof entry?.value === 'string';
      // A hidden value submitted without one means "keep the stored one" —
      // opening this dialog and pressing Save must never destroy a secret the
      // owner cannot retype. There has to be a stored one to keep.
      if (secret && !hasValue) {
        if (!held?.secretRef) {
          reject(`${name} is hidden, so it needs a value the first time it is saved.`);
          continue;
        }
        validated.push({ held, name, secret: true, service, value: undefined });
        continue;
      }
      if (!hasValue) {
        reject(`${name} needs a value.`);
        continue;
      }
      if (entry.value.includes('\u0000')) {
        reject(`${name} contains a character apps cannot receive.`);
        continue;
      }
      validated.push({ held, name, secret, service, value: entry.value });
    }
    if (details.length) {
      const error = new AppPackageServiceError('APP_ENV_INVALID', 'Some of these variables cannot be saved.', 400);
      error.details = details;
      throw error;
    }
    return validated;
  }

  // What an owner changes in an installed app's settings: environment variables
  // the package never asked for, where the submitted set replaces the stored one,
  // and a drive for an app that can keep files on one but was installed without.
  //
  // Holds the same per-app operation key as restart, enable, disable and
  // uninstall: an env save landing inside an update's activate-to-commit window
  // would apply a runtime that update is in the middle of replacing.
  async savePackageEnvironment(packageId, input = {}, requestContext = {}) {
    return this.startingApp(packageId, () => this.limiter.runExclusive(packageId, () => this.performSavePackageEnvironment(packageId, input, requestContext)));
  }

  async performSavePackageEnvironment(packageId, input = {}, requestContext = {}) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance || instance.status !== 'installed') {
      throw new AppPackageServiceError('APP_NOT_INSTALLED', 'Start this app before changing its environment variables.', 409);
    }
    const installedPackage = this.installedPackageFor(instance);
    if (!runtimeRouteApplied(this.renderedProjections(instance, installedPackage))) {
      throw new AppPackageServiceError('APP_RUNTIME_NOT_APPLIED', 'Start this app before changing its environment variables.', 409);
    }

    const { manifest } = installedPackage;
    const integrations = this.store.getAppIntegrations();
    const previousRows = this.store.getAppEnv(instance.id);
    const entries = Array.isArray(input.entries) ? input.entries : [];
    const validated = this.validateOwnerEnvSubmission({ entries, instance, integrations, manifest, previousRows });
    const heldFolders = this.store.getAppInstanceFolders(instance.id);
    const addedFolders = await this.foldersForDrive(manifest, heldFolders, typeof input.drive === 'string' ? input.drive : '');
    const heldKeys = this.heldOwnerKeys(instance, manifest, input.keys);

    // Every stored secret is read into memory before any of them is overwritten.
    // A secret file is keyed by its name, so saving a new value for a name that
    // already had one destroys the old file — and a rollback that cannot put the
    // previous value back is not a rollback.
    const heldSecrets = new Map();
    for (const row of previousRows) {
      if (!row.secretRef) continue;
      try { heldSecrets.set(ownerEnvSecretKey(row.service, row.name), readSecretValue(this.secretDir, row.secretRef)); } catch {}
    }

    const rows = validated.map((entry) => {
      const key = ownerEnvSecretKey(entry.service, entry.name);
      if (entry.secret && entry.value === undefined) {
        return { fingerprint: entry.held.fingerprint, name: entry.name, secret: true, secretRef: entry.held.secretRef, service: entry.service };
      }
      if (entry.secret) {
        return {
          fingerprint: fingerprintFor(entry.value),
          name: entry.name,
          secret: true,
          secretRef: writeSecretFile(this.secretDir, instance.id, key, entry.value),
          service: entry.service,
        };
      }
      return { name: entry.name, secret: false, service: entry.service, value: entry.value };
    });

    const at = this.now().toISOString();
    const madeKeys = new Map([...heldKeys].filter(([, held]) => held.next !== null)
      .map(([id, held]) => [id, writeSecretFile(this.secretDir, instance.id, id, held.next)]));
    this.store.transaction(() => {
      this.store.replaceAppEnvRows({ at, instanceId: instance.id, rows });
      this.store.insertAppInstanceFolders(instance.id, addedFolders, at);
      for (const [id, held] of heldKeys) {
        if (held.next === null) this.store.deleteAppConfigRows({ instanceId: instance.id, keys: [id] });
        else this.store.putAppConfigSecret({ at, fingerprint: fingerprintFor(held.next), instanceId: instance.id, key: id, redactedLabel: held.label, secretRef: madeKeys.get(id), source: 'generated' });
      }
    });

    try {
      await this.applyPackageRuntime(packageId, requestContext);
      await this.waitForPackageHealth(packageId);
    } catch (error) {
      const rollback = await this.rollbackPackageEnvironment({
        addedFolders,
        heldKeys,
        heldSecrets,
        instance,
        packageId,
        previousRows,
        requestContext,
        rows,
      });
      if (!rollback.restored) {
        // Naming both attempts is the point: an owner has to be able to tell a
        // change that was refused from an app that is now in neither state.
        throw new AppPackageServiceError(
          'APP_ENV_ROLLBACK_FAILED',
          `Your changes stopped ${manifest.name} from starting (${error.code || 'APP_ENV_APPLY_FAILED'}), and MOS could not put the previous settings back either (${rollback.errorCode}). The previous settings are recorded again; restart the app, and restore a backup if it does not come back.`,
          500,
        );
      }
      return {
        errorCode: error.code || 'APP_ENV_APPLY_FAILED',
        instance: this.publicView(this.store.getAppInstanceByPackageId(packageId)),
        reason: `Your changes stopped ${manifest.name} from starting, so MOS put the previous settings back.`,
        status: 'rolled-back',
      };
    }

    // Only once the app is known good: a secret file removed before that is a
    // secret the rollback could not have restored.
    const keptKeys = new Set(rows.filter((row) => row.secret).map((row) => ownerEnvSecretKey(row.service, row.name)));
    for (const key of heldSecrets.keys()) {
      if (!keptKeys.has(key)) fs.rmSync(secretFilePath(this.secretDir, instance.id, key), { force: true });
    }
    for (const [id, held] of heldKeys) {
      if (held.next === null) fs.rmSync(secretFilePath(this.secretDir, instance.id, id), { force: true });
    }

    return {
      instance: this.publicView(this.store.getAppInstanceByPackageId(packageId)),
      // Integrations are reconciled for the same reason a restart reconciles
      // them: applying recreates this app's containers, so a connected peer's
      // network attachment has to be re-made. It reports per relationship and
      // never throws, so it cannot turn a successful save into a failure.
      integrations: await this.reconcilePackageIntegrations(packageId, requestContext),
      status: 'applied',
    };
  }

  // Puts the instance back the way it was: the previous env rows, their previous
  // secret values, then the runtime rendered from them. Reports rather than throws, because the caller has to be able to tell
  // "your change was refused" from "and the app is in neither state".
  async rollbackPackageEnvironment({ addedFolders, heldKeys, heldSecrets, instance, packageId, previousRows, requestContext, rows }) {
    try {
      for (const [id, held] of heldKeys) {
        if (held.row) writeSecretFile(this.secretDir, instance.id, id, held.value);
        else fs.rmSync(secretFilePath(this.secretDir, instance.id, id), { force: true });
      }
      for (const row of rows) {
        if (!row.secret) continue;
        const key = ownerEnvSecretKey(row.service, row.name);
        if (heldSecrets.has(key)) writeSecretFile(this.secretDir, instance.id, key, heldSecrets.get(key));
        else fs.rmSync(secretFilePath(this.secretDir, instance.id, key), { force: true });
      }
      const at = this.now().toISOString();
      this.store.transaction(() => {
        this.store.replaceAppEnvRows({ at, instanceId: instance.id, rows: previousRows });
        this.store.removeAppInstanceFolders(instance.id, addedFolders.map((folder) => folder.name));
        for (const [id, held] of heldKeys) {
          if (held.row) this.store.putAppConfigSecret({ ...held.row, at, instanceId: instance.id });
          else this.store.deleteAppConfigRows({ instanceId: instance.id, keys: [id] });
        }
      });
      await this.applyPackageRuntime(packageId, requestContext);
      await this.waitForPackageHealth(packageId);
      return { restored: true };
    } catch (error) {
      return { errorCode: error.code || 'APP_ENV_ROLLBACK_FAILED', restored: false };
    }
  }

  // Each owner key the save makes, replaces or removes (`null`), with the row it
  // had read before anything is written, so a rollback can put it back or take it away.
  // Only a field the installed package marks ownerKey qualifies, and only a key of its declared strength.
  heldOwnerKeys(instance, manifest, keys) {
    const held = new Map();
    if (keys === undefined || keys === null) return held;
    if (!isRecord(keys)) throw new AppPackageServiceError('APP_KEY_INVALID', 'New keys must be sent as an object.', 400);
    const stored = this.store.getAppConfig(instance.id);
    for (const [id, next] of Object.entries(keys)) {
      const field = setupFields(manifest).find((candidate) => candidate.id === id);
      if (!field || field.ownerKey !== true) {
        throw new AppPackageServiceError('APP_KEY_INVALID', `${manifest.name} has no key named ${id}.`, 400);
      }
      if (next !== null && !ownerKeyValid(field, next)) {
        throw new AppPackageServiceError('APP_KEY_INVALID', `${field.label || id} is not a key MOS made.`, 400);
      }
      const row = stored.find((candidate) => candidate.key === id && candidate.secretRef) || null;
      held.set(id, {
        label: field.redactedLabel || field.label || id,
        next,
        row: row && { fingerprint: row.fingerprint, key: id, redactedLabel: row.redactedLabel, secretRef: row.secretRef, source: row.source },
        value: row ? readSecretValue(this.secretDir, row.secretRef) : null,
      });
    }
    return held;
  }

  // Confirms the app is still answering after a change was applied. The agent's
  // own apply already gates on the health target, so this catches the app that
  // answered once and then died — a real outcome for a wrong environment value,
  // because the container is restarted rather than left down.
  async waitForPackageHealth(packageId) {
    const deadline = this.now().getTime() + OWNER_ENV_HEALTH_TIMEOUT_MS;
    let attempt = 0;
    for (;;) {
      try {
        return await this.refreshPackageRuntimeStatus(packageId);
      } catch (error) {
        const wait = OWNER_ENV_HEALTH_BACKOFF_MS[Math.min(attempt, OWNER_ENV_HEALTH_BACKOFF_MS.length - 1)];
        attempt += 1;
        if (this.now().getTime() + wait >= deadline) throw error;
        await new Promise((resolve) => { setTimeout(resolve, wait); });
      }
    }
  }

  packagePrivacyFor(instance, packageId, candidateVersion) {
    // Presentation for the Apps UI: installed apps read the review stored in
    // their installed snapshot; not-yet-installed apps read the current repo
    // candidate. Full privacy binding validation still gates install/update.
    if (!instance) {
      return (candidateVersion && privacyReviewPresentation(path.join(this.appsDir, packageId), { id: packageId, version: candidateVersion }))
        || { dimensions: null, posture: null, reviewedAt: null, status: 'review-required' };
    }
    // Only a MOS-reviewed source may present a package-shipped review as a
    // review, so an external package's own file is not read at all. Derived from
    // the source rather than the row: being outside MOS's scope is a property of
    // where the package came from, true of every such row however it was written.
    if (instance.sourceTrust !== 'mos-reviewed') {
      return { dimensions: null, posture: null, reviewedAt: null, status: 'not-assessed' };
    }
    const stored = {
      dimensions: null,
      posture: instance.privacyPosture || null,
      reviewedAt: instance.privacyReviewedAt || null,
      status: instance.privacyStatus || 'review-required',
    };
    return privacyReviewPresentation(instance.snapshotPath, { id: instance.packageId, version: instance.packageVersion }) || stored;
  }

  // Current official advisories for the version an owner actually runs (or the
  // catalog candidate for not-yet-installed apps). Kept separate from the
  // installed assessment so a corrected advisory changes what the owner sees
  // without pretending the installed runtime or its stored review changed.
  packageAdvisoriesFor(instance, packageId, candidateVersion) {
    const version = instance?.packageVersion || candidateVersion;
    if (!version) return [];
    return this.catalogService?.advisoriesFor(packageId, version) || [];
  }

  // How an installed package compares to what its source offers.
  packageUpdateStatusFor(instance, packageId, checkoutSummary = null, externalCards = null) {
    if (instance?.sourceKind === 'external-git') {
      return this.externalUpdateStatusFor(instance, externalCards || this.externalCatalog());
    }
    const catalogStatus = this.catalogService?.updateFor(packageId, instance) || null;
    const checkout = this.checkoutCandidateSummaryFor(packageId, instance, {
      catalogVersion: catalogStatus?.available?.packageVersion || null,
      summary: checkoutSummary,
    });
    if (!checkout) return catalogStatus;
    let available;
    // A package the checkout cannot digest is no better than one that does not
    // validate, and it must not take the catalog's answer down with it.
    try {
      available = this.checkoutAvailableFor(packageId, checkout);
    } catch {
      return catalogStatus;
    }
    return {
      available,
      installed: instance ? { packageDigest: instance.packageDigest, packageVersion: instance.packageVersion } : null,
      status: instance ? 'update-available' : 'installable',
    };
  }

  // An official app is installed from `apps/<id>` in this box's own checkout,
  // never from the catalog (see installPackage), so the checkout is already the
  // trust root for what gets installed. Update discovery used to read only the
  // published catalog on `main`, which left a box tracking any other branch
  // unable to update to the packages it is itself carrying - the very packages a
  // staging box exists to test - and left a box that has never reached GitHub
  // with no update path at all, because the catalog cache starts empty.
  //
  // Two channels answer two different questions: the catalog says what has been
  // released since this MOS version, and the checkout says what shipped with it.
  // The newer wins, and ties go to the catalog, so a box whose checkout matches
  // the published catalog keeps taking the download path exactly as before. This
  // widens where an update may come from without moving the ordinary case.
  //
  // Nothing here names a branch: the answer is whatever `apps/` on this box
  // holds, so every track behaves the same way for the same reason.
  checkoutCandidateSummaryFor(packageId, instance, { catalogVersion = null, summary = null } = {}) {
    const candidate = summary || inspectAppPackages(this.appsDir).find((entry) => entry.id === packageId) || null;
    // A package whose manifest does not validate is a candidate for nothing. The
    // app list already reports it as broken; offering it as an update would
    // propose replacing a working app with one MOS has said it cannot read.
    if (!candidate?.validation?.valid || !candidate.version) return null;
    if (instance && compareSemver(candidate.version, instance.packageVersion) <= 0) return null;
    if (catalogVersion && compareSemver(candidate.version, catalogVersion) <= 0) return null;
    return candidate;
  }

  // Whatever wrote the package: on a branch track the code is ahead of VERSION.
  meetsMinimumMos(minimum) {
    return this.catalogService?.meetsMinimumMos?.(minimum) ?? compareSemver(this.platformVersion, minimum || '0.0.0') >= 0;
  }

  checkoutAvailableFor(packageId, summary) {
    const packageDir = path.join(this.appsDir, packageId);
    return {
      appVersion: summary.appVersion,
      // Written for the very code this server runs, whatever VERSION says until the release.
      compatibility: 'compatible',
      minimumMosVersion: summary.minimumMosVersion || '',
      packageDigest: digestAppPackage(packageDir),
      packageVersion: summary.version,
      path: `apps/${packageId}`,
      privacy: privacyReviewPresentation(packageDir, { id: packageId, version: summary.version })
        || { dimensions: null, posture: null, reviewedAt: null, status: 'review-required' },
      // Which channel is offering this, so the owner is never left guessing why
      // an update appeared that the published catalog does not list.
      sourceChannel: 'checkout',
      sourceRevision: null,
    };
  }

  // Read from the source sweep's cached listing, so no network call and no new
  // polling. That listing is only as new as the last fetch, hence `sourceCheckedAt`:
  // a weaker promise than the reviewed catalog, and reviewing re-downloads anyway.
  externalUpdateStatusFor(instance, cards) {
    const installed = { packageDigest: instance.packageDigest, packageVersion: instance.packageVersion };
    const card = cards.find((entry) => entry.id === instance.packageId && entry.installStatus === 'external-available');
    if (!card?.version || compareSemver(card.version, instance.packageVersion) <= 0) {
      return { available: null, installed, sourceCheckedAt: card?.source?.checkedAt || null, status: 'external-source' };
    }
    return {
      available: {
        appVersion: card.appVersion,
        compatibility: this.meetsMinimumMos(card.minimumMosVersion) ? 'compatible' : 'requires-platform-update',
        minimumMosVersion: card.minimumMosVersion || '',
        packageDigest: card.packageDigest,
        packageVersion: card.version,
        // Its own privacy file is never read as a review (see packagePrivacyFor).
        privacy: { dimensions: null, posture: null, reviewedAt: null, status: 'not-assessed' },
        sourceChannel: 'added-source',
        sourceRevision: card.source?.revision || null,
      },
      installed,
      sourceCheckedAt: card.source?.checkedAt || null,
      status: 'update-available',
    };
  }

  // Candidate bytes from this box's own checkout, in the shape every update
  // transaction already consumes. Copied into a candidate directory rather than
  // handed to the agent in place: a platform update landing mid-transaction would
  // otherwise move the bytes under a digest this operation has already recorded.
  checkoutUpdateCandidate(instance) {
    const catalogVersion = this.catalogService?.updateFor?.(instance.packageId, instance)?.available?.packageVersion || null;
    const summary = this.checkoutCandidateSummaryFor(instance.packageId, instance, { catalogVersion });
    if (!summary) return null;
    const packageDir = path.join(this.appsDir, instance.packageId);
    const candidateDir = createCandidateDir(this.store.stateDir, `${instance.packageId}-checkout-`);
    try {
      fs.cpSync(packageDir, candidateDir, { recursive: true });
      const packageDigest = digestAppPackage(candidateDir);
      const appPackage = readAppPackageManifest(candidateDir);
      if (appPackage.manifest.id !== instance.packageId || appPackage.manifest.version !== summary.version) {
        throw new AppPackageServiceError('APP_CANDIDATE_IDENTITY_MISMATCH', 'The app package in this MOS version does not match what it declares.', 409);
      }
      return {
        ...appPackage,
        channel: 'checkout',
        cleanup: () => releaseCandidateDir(candidateDir),
        packageDigest,
        // `revision` stands in as the package digest exactly as it does on the
        // install path, which reads the same directory: neither has a resolved
        // git revision of its own, and inventing one here would make two
        // identical sources look different.
        source: {
          kind: 'official-git',
          path: `apps/${instance.packageId}`,
          repository: this.officialRepository,
          revision: packageDigest,
          trust: 'mos-reviewed',
        },
      };
    } catch (error) {
      releaseCandidateDir(candidateDir);
      throw error;
    }
  }

  listPackages(host = {}) {
    const instancesByPackage = new Map(this.store.getAppInstances().map((instance) => [instance.packageId, instance]));
    const integrations = this.store.getAppIntegrations();
    const externalCards = this.externalCatalog();
    const candidatesByPackage = new Map(inspectAppPackages(this.appsDir).map((summary) => [summary.id, summary]));
    const packageIds = new Set([...candidatesByPackage.keys(), ...instancesByPackage.keys()]);
    const packages = [...packageIds].sort().map((packageId) => {
      const instance = instancesByPackage.get(packageId);
      // One instance whose snapshot no longer matches its record (a pending
      // update commit, a corrupted snapshot) must degrade to its own recovery
      // card, never take the whole app list down with it.
      // Summarised under the id the app is installed as, not the id its manifest
      // claims. For an external package those differ, and the summary's own icon
      // and screenshot URLs are built from the id it is given: addressed by the
      // manifest id they resolve to no installed app and 404.
      let installedSummary = null;
      if (instance) {
        try { installedSummary = publicPackageSummary({ ...this.installedPackageFor(instance).manifest, id: packageId }); } catch {}
      }
      const summary = installedSummary
        || (instance
          ? publicPackageSummary({
            category: instance.categorySnapshot,
            id: instance.packageId,
            name: instance.displayNameSnapshot,
            summary: 'Installed package metadata requires recovery before this app can be managed.',
            version: instance.packageVersion,
          }, ['The installed package snapshot is unavailable.'])
          : candidatesByPackage.get(packageId));
      return {
        ...summary,
        advisories: this.packageAdvisoriesFor(instance, packageId, candidatesByPackage.get(packageId)?.version),
        catalogUpdate: this.packageUpdateStatusFor(instance, packageId, candidatesByPackage.get(packageId), externalCards),
        external: instance?.sourceKind === 'external-git',
        // The installed identity wins over the id the manifest claims: an
        // external package is managed under its source-namespaced id, and every
        // API path the UI calls back on must address it by that id.
        id: packageId,
        installStatus: instance?.status || 'not-installed',
        instance: instance
          ? this.publicView({ ...instance, guideState: this.store.getAppGuideState(instance.id), lastFailure: this.store.latestFailedAppOperation(instance.id) })
          : null,
        // Trust comes from the recorded source, never from package metadata, so
        // an installed external app keeps visible unverified status.
        mosReviewed: (instance?.sourceTrust || 'mos-reviewed') === 'mos-reviewed',
        privacy: this.packagePrivacyFor(instance, packageId, candidatesByPackage.get(packageId)?.version),
        // With no MOS assessment to read, the repository is what the owner judges
        // instead, so it must not disappear the moment they install the app.
        ...(instance?.sourceKind === 'external-git' && instance.sourceRepository
          ? { source: { repository: instance.sourceRepository } }
          : {}),
        trust: instance?.sourceTrust || 'mos-reviewed',
      };
    });
    // Packages the owner's added sources publish but has not installed. They join
    // the list *before* compatibility is worked out, which is what lets an external
    // package take part in "works with" at all — a package that declares it consumes
    // a capability an installed app exports has to be matched against it while it is
    // still only an offer. An installed external app already has a row above, so it
    // is never listed twice.
    const listed = new Set(packages.map((app) => app.id));
    const external = externalCards.filter((card) => card.id && !listed.has(card.id));
    return withUnmetRequirements(this.withCompatibility([...packages, ...external], integrations), host);
  }

  withCompatibility(packages, integrations = []) {
    return packages.map((app) => {
      const connections = [];
      for (const slot of app.capabilities.integrations || []) {
        for (const provider of packages) {
          if (provider.id === app.id) continue;
          for (const exported of provider.capabilities.exports || []) {
            if (!slot.accepts.some((matcher) => capabilityMatches(exported, matcher))) continue;
            const relationship = integrations.find((item) => (
              item.consumerInstanceId === app.instance?.id
              && item.providerInstanceId === provider.instance?.id
              && item.consumerIntegrationSlot === slot.id
              && item.providerCapabilityId === exported.id
            ));
            connections.push({
              actionLabel: relationship?.status === 'active' ? 'Reconnect' : `Connect ${provider.name}`,
              capabilityId: exported.id,
              consumerPackageId: app.id,
              provider: {
                id: provider.id,
                installStatus: provider.installStatus,
                name: provider.name,
                runtimeState: runtimeConnectionState(provider),
              },
              ready: app.instance?.status === 'installed' && runtimeConnectionState(app) === 'running' && runtimeConnectionState(provider) === 'running',
              relationship: relationship ? {
                id: relationship.id,
                lastErrorCode: relationship.lastErrorCode,
                status: relationship.status,
                updatedAt: relationship.updatedAt,
              } : null,
              slotId: slot.id,
              title: slot.title,
            });
          }
        }
      }
      const missingUsefulPeers = (app.capabilities.usefulness.requiresOneOf || [])
        .filter((type) => !packages.some((candidate) => candidate.id !== app.id && (candidate.capabilities.exports || []).some((capability) => capability.type === type)))
        .map((type) => ({ type, message: app.capabilities.usefulness.emptyState || `Install a compatible ${type} app to use this package well.` }));
      // What is connected to this app, for the app that was connected to rather
      // than the one that did the connecting. Only the connecting side declares
      // the slot, so without this an owner opening the app a plugin was attached
      // to has nowhere to see that it was.
      const connectedBy = app.instance
        ? integrations
          .filter((item) => item.status !== 'removed' && item.providerInstanceId === app.instance.id)
          .map((item) => {
            const other = packages.find((candidate) => candidate.instance?.id === item.consumerInstanceId);
            return other ? { id: other.id, name: other.name, status: item.status } : null;
          })
          .filter(Boolean)
        : [];
      return { ...app, compatibility: { connectedBy, connections, missingUsefulPeers } };
    });
  }

  // `providedTypes` is what installed versions export — what an app can talk to the
  // moment its update finishes. `providersByType` is what would provide a missing one.
  capabilityPeersFor(packageId) {
    const providedTypes = new Set();
    const providersByType = new Map();
    const instances = this.store.getAppInstances();
    for (const instance of instances) {
      if (instance.packageId === packageId) continue;
      let manifest;
      try { ({ manifest } = this.installedPackageFor(instance)); } catch { continue; }
      for (const exported of Object.values(manifest.exports || {})) {
        if (exported?.type) providedTypes.add(exported.type);
      }
    }
    const instancesByPackage = new Map(instances.map((instance) => [instance.packageId, instance]));
    const offers = [...inspectAppPackages(this.appsDir), ...this.externalCatalog()];
    for (const offer of offers) {
      if (!offer.id || offer.id === packageId || offer.validation?.valid === false) continue;
      const instance = instancesByPackage.get(offer.id);
      if (instance && (!offer.version || compareSemver(offer.version, instance.packageVersion) <= 0)) continue;
      for (const exported of offer.capabilities?.exports || []) {
        if (providedTypes.has(exported.type)) continue;
        const providers = providersByType.get(exported.type) || [];
        if (providers.some((item) => item.id === offer.id)) continue;
        providers.push({
          action: instance ? 'update' : 'install',
          id: offer.id,
          name: offer.name,
          version: offer.appVersion || offer.version || '',
        });
        providersByType.set(exported.type, providers);
      }
    }
    return { providedTypes: [...providedTypes], providersByType: Object.fromEntries(providersByType) };
  }

  iconPath(packageId) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    const packageDir = instance ? this.installedPackageFor(instance).packageDir : path.join(this.appsDir, packageId);
    if (!fs.existsSync(path.join(packageDir, 'manifest.json'))) {
      throw new AppPackageServiceError('APP_PACKAGE_NOT_FOUND', 'That app package is not available.', 404);
    }
    const { manifest } = readAppPackageManifest(packageDir);
    if (!manifest.icon) {
      throw new AppPackageServiceError('APP_ICON_NOT_FOUND', 'That app package does not declare an icon.', 404);
    }
    const normalized = path.posix.normalize(String(manifest.icon).replace(/\\/gu, '/'));
    if (normalized.startsWith('../') || normalized === '..' || path.posix.isAbsolute(normalized)) {
      throw new AppPackageServiceError('APP_ICON_NOT_FOUND', 'That app package icon is not available.', 404);
    }
    const iconPath = path.resolve(packageDir, normalized);
    const relative = path.relative(path.resolve(packageDir), iconPath);
    if (relative.startsWith('..') || path.isAbsolute(relative) || !fs.existsSync(iconPath) || !fs.statSync(iconPath).isFile()) {
      throw new AppPackageServiceError('APP_ICON_NOT_FOUND', 'That app package icon is not available.', 404);
    }
    return iconPath;
  }

  // Resolves one catalog screenshot to its file inside the package the owner is
  // actually looking at (the installed snapshot when the app is installed, the
  // shipped catalog package otherwise). The index addresses the same filtered
  // screenshot list publicCatalog() projects, so the URLs the summary hands out
  // always land on the file the manifest declared at that position.
  screenshotPath(packageId, index) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    const packageDir = instance ? this.installedPackageFor(instance).packageDir : path.join(this.appsDir, packageId);
    if (!fs.existsSync(path.join(packageDir, 'manifest.json'))) {
      throw new AppPackageServiceError('APP_PACKAGE_NOT_FOUND', 'That app package is not available.', 404);
    }
    const { manifest } = readAppPackageManifest(packageDir);
    const screenshots = (Array.isArray(manifest.catalog?.screenshots) ? manifest.catalog.screenshots : [])
      .filter((screenshot) => screenshot && typeof screenshot === 'object' && typeof screenshot.src === 'string' && screenshot.src.trim());
    const src = screenshots[index]?.src;
    if (!src || /^https?:\/\//iu.test(src)) {
      throw new AppPackageServiceError('APP_SCREENSHOT_NOT_FOUND', 'That app package screenshot is not available.', 404);
    }
    const normalized = path.posix.normalize(String(src).replace(/\\/gu, '/'));
    if (normalized.startsWith('../') || normalized === '..' || path.posix.isAbsolute(normalized)) {
      throw new AppPackageServiceError('APP_SCREENSHOT_NOT_FOUND', 'That app package screenshot is not available.', 404);
    }
    const screenshotPath = path.resolve(packageDir, normalized);
    const relative = path.relative(path.resolve(packageDir), screenshotPath);
    if (relative.startsWith('..') || path.isAbsolute(relative) || !fs.existsSync(screenshotPath) || !fs.statSync(screenshotPath).isFile()) {
      throw new AppPackageServiceError('APP_SCREENSHOT_NOT_FOUND', 'That app package screenshot is not available.', 404);
    }
    return screenshotPath;
  }

  async installPackage(packageId, input = {}) {
    const current = this.store.getAppInstanceByPackageId(packageId);
    if (current) {
      if (input.drive) {
        await this.limiter.runExclusive(packageId, async () => {
          const { manifest } = this.installedPackageFor(current);
          const held = this.store.getAppInstanceFolders(current.id);
          const added = await this.foldersForDrive(manifest, held, input.drive);
          if (added.length) {
            const at = this.now().toISOString();
            this.store.transaction(() => this.store.insertAppInstanceFolders(current.id, added, at));
          }
        });
      }
      return this.publicView(this.withGuideState(current));
    }

    const packageDir = path.join(this.appsDir, packageId);
    if (!fs.existsSync(path.join(packageDir, 'manifest.json'))) {
      throw new AppPackageServiceError('APP_PACKAGE_NOT_FOUND', 'That app package is not available.', 404);
    }
    const { manifest } = readAppPackageManifest(packageDir);
    const agentStatus = await Promise.resolve(this.agent.status?.()).catch(() => null);
    assertAppAgentContract(agentStatus);
    await this.assertHostRequirementsMet(manifest, agentStatus);
    await this.assertAddressFree(packageId, manifest.routes);
    const folders = await this.placeFolders(manifest, input.drive);
    const at = this.now().toISOString();
    const manifestDigest = digestFor(manifest);
    // Digesting parses privacy-review.json and validates package contents, so
    // a malformed file must surface as a classified conflict, not an
    // unclassified 500 from a raw parse error.
    let packageDigest;
    try {
      packageDigest = digestAppPackage(packageDir);
    } catch (error) {
      throw new AppPackageServiceError('APP_PACKAGE_INVALID', `The app package contents are not valid: ${error.message}`, 409);
    }
    const source = {
      kind: 'official-git',
      path: `apps/${manifest.id}`,
      repository: this.officialRepository,
      revision: packageDigest,
      trust: 'mos-reviewed',
    };
    let privacy = { posture: null, reviewedAt: null, status: 'review-required' };
    const privacyReviewPath = path.join(packageDir, 'privacy-review.json');
    if (fs.existsSync(privacyReviewPath)) {
      let review;
      try {
        review = JSON.parse(fs.readFileSync(privacyReviewPath, 'utf8'));
      } catch {
        throw new AppPackageServiceError('APP_PRIVACY_REVIEW_INVALID', 'The app privacy review is not valid JSON.', 409);
      }
      // The direct repo install path has no resolved git revision of its own
      // (packageDigest above is a stand-in). A review's declared revision is
      // part of the hashed package contents, so it can never equal the
      // package digest; adopt the commit the review was authored against,
      // matching scripts/app-privacy-check.cjs. Every other binding field is
      // still validated below.
      if (typeof review?.scope?.source?.revision === 'string' && review.scope.source.revision.trim()) {
        source.revision = review.scope.source.revision;
      }
      const errors = validatePrivacyBinding(review, { manifest, packageDigest, source });
      if (errors.length) {
        throw new AppPackageServiceError('APP_PRIVACY_REVIEW_INVALID', `The app privacy review is not valid: ${errors.join(' ')}`, 409);
      }
      privacy = { posture: review.posture, reviewedAt: review.reviewedAt, status: 'reviewed' };
    }
    const instance = {
      categorySnapshot: manifest.category,
      displayNameSnapshot: manifest.name,
      id: crypto.randomUUID(),
      manifestDigest,
      packageDigest,
      packageId: manifest.id,
      packageVersion: manifest.version,
      privacy,
      source,
    };
    const snapshot = await this.agent.snapshotPackage({
      instanceId: instance.id,
      packageDigest,
      packageId: manifest.id,
    });
    if (!snapshot?.snapshotPath) {
      throw new AppPackageServiceError('APP_PACKAGE_SNAPSHOT_INVALID', 'The app package snapshot agent did not return an installed snapshot path.', 502);
    }
    instance.snapshotPath = snapshot.snapshotPath;
    return this.completeInstall({
      at,
      // No instance row references this successfully created snapshot yet, so
      // ask the owning root agent to discard it before surfacing the failure.
      discardSnapshot: typeof this.agent.remove === 'function'
        ? () => this.agent.remove({
          installedSourceRevision: source.revision,
          instanceId: instance.id,
          packageId: manifest.id,
          services: [],
          volumes: [],
        })
        : null,
      folders,
      input,
      instance,
      manifestId: manifest.id,
      packageId,
    });
  }

  async placeFolders(manifest, driveId) {
    if (!declaredFolders(manifest).length) return [];
    return placeFolders(manifest, driveId || null, driveId ? await this.storageDrives() : []);
  }

  // A drive picked in an installed app's settings. An app keeps the drive it was
  // given, so another one is refused rather than moving its folders; naming the
  // drive it already has again changes nothing.
  async foldersForDrive(manifest, heldFolders, driveId) {
    if (!driveId) return [];
    if (!declaredFolders(manifest).length) throw new AppPackageServiceError('APP_STORAGE_NOT_DECLARED', `${manifest.name} does not keep files on a drive.`, 409);
    if (heldFolders.length && heldFolders.every((folder) => folder.driveId === driveId)) return [];
    if (heldFolders.length) throw new AppPackageServiceError('APP_STORAGE_ALREADY_PLACED', `${manifest.name} already keeps its files on a drive.`, 409);
    return this.placeFolders(manifest, driveId);
  }

  // The tail every install shares once its snapshot exists on disk. Official and
  // external packages reach this point by different routes — different agent
  // calls, different identities, different trust — but from the snapshot onward
  // they are one pipeline: prove the snapshot is the package that was validated,
  // turn owner input into config rows, prove they render, record the instance.
  // Kept in one place because a divergence here is a package installed against
  // an identity nothing checked, and the two callers would drift silently.
  //
  // `discardSnapshot` is the caller's way to disown a snapshot the store never
  // came to reference: nothing points at it, so the agent that created it is
  // asked to drop it before the failure surfaces.
  async completeInstall({ at, discardSnapshot = null, folders = [], input, instance, manifestId, packageId, requestSource = null }) {
    try {
      const { manifest: installedManifest } = readAppPackageManifest(instance.snapshotPath);
      if (installedManifest.id !== manifestId || digestAppPackage(instance.snapshotPath) !== instance.packageDigest) {
        throw new AppPackageServiceError('APP_PACKAGE_SNAPSHOT_INVALID', 'The installed app package snapshot does not match the validated source package.', 502);
      }
      const config = createConfigRows({ input, instanceId: instance.id, manifest: installedManifest, secretDir: this.secretDir });
      renderInstanceProjections(installedManifest, config, { folders, instanceId: instance.id, packageId });
      this.store.installAppInstance({
        at,
        config,
        folders,
        instance: { ...instance, awaitingAccount: Boolean(accountOf(installedManifest)) },
        operationId: crypto.randomUUID(),
        request: {
          config: config.map((item) => ({ generated: item.source === 'generated', key: item.key, secret: item.secret === true, source: item.source })),
          dryRunOnly: true,
          packageId,
          packageVersion: instance.packageVersion,
          ...(requestSource ? { source: requestSource } : {}),
        },
      });
    } catch (error) {
      fs.rmSync(path.join(this.secretDir, instance.id), { recursive: true, force: true });
      await discardSnapshot?.().catch(() => {});
      throw error;
    }
    return this.publicView(this.withGuideState(this.store.getAppInstanceByPackageId(packageId)));
  }

  // Secret files for values an update collected are written before the update can
  // commit them. When it does not commit, nothing references them, so they are
  // removed instead of being left on disk.
  discardCollectedSecrets(instanceId, configRows = []) {
    for (const row of configRows) {
      if (row.secretRef) fs.rmSync(secretFilePath(this.secretDir, instanceId, row.key), { force: true });
    }
  }

  // Route hosts are global to the MOS installation: two installed apps cannot
  // both serve `notes.<host>`. Refuse up front rather than let a package take a
  // web address another installed app already answers on.
  assertRouteHostsAvailable(manifest, packageId) {
    // Compared as effective hosts, which is what the projections hold and
    // what Caddy serves. Comparing the manifest's raw host against a projected
    // one would compare `notes` to `ext-notes` and find no clash, so two
    // external packages claiming the same address would both install and only
    // collide later, in the proxy.
    const requested = new Set((manifest.routes || []).map((route) => effectiveRouteHost(route.host, packageId)));
    for (const other of this.store.getAppInstances()) {
      if (other.packageId === packageId) continue;
      for (const host of this.projectedRouteHostsOf(other)) {
        if (requested.has(host)) {
          throw new AppPackageServiceError('APP_ROUTE_HOST_TAKEN', `Another installed app already serves the web address "${host}".`, 409);
        }
      }
    }
  }

  // Install a downloaded external package that already passed the constrained
  // external-candidate gate. Deliberately separate from installPackage: the
  // package has no repository folder, so it is snapshotted from the confined
  // candidate root; its identity is the source-namespaced id rather than the id
  // it claims; and its trust and privacy status come from the recorded source,
  // never from package metadata. Everything from the snapshot onward is the same
  // pipeline official packages use.
  async installExternalPackage({ candidate, input = {} }) {
    const packageId = candidate?.namespacedPackageId;
    const manifest = candidate?.manifest;
    if (!packageId || !manifest || !candidate.packageDir || !candidate.packageDigest || candidate.source?.trust === 'mos-reviewed') {
      throw new AppPackageServiceError('APP_EXTERNAL_CANDIDATE_INVALID', 'This external app package cannot be installed.', 409);
    }
    const current = this.store.getAppInstanceByPackageId(packageId);
    if (current) {
      return this.publicView(this.withGuideState(current));
    }
    const agentStatus = await this.agent.status().catch(() => null);
    assertAppAgentContract(agentStatus);
    await this.assertHostRequirementsMet(manifest, agentStatus, { external: true });
    this.assertRouteHostsAvailable(manifest, packageId);

    const at = this.now().toISOString();
    const instance = {
      categorySnapshot: manifest.category,
      displayNameSnapshot: manifest.name,
      id: crypto.randomUUID(),
      manifestDigest: digestFor(manifest),
      packageDigest: candidate.packageDigest,
      packageId,
      packageVersion: manifest.version,
      // MOS has not reviewed this package. A `privacy-review.json` the package
      // ships is not a MOS review, so the instance records review-required and
      // the Apps UI keeps showing it as unverified.
      privacy: { posture: null, reviewedAt: null, status: 'review-required' },
      source: candidate.source,
    };
    const snapshot = await this.agent.snapshotExternalPackage({
      candidateDigest: candidate.packageDigest,
      candidatePath: candidate.packageDir,
      instanceId: instance.id,
      packageId,
    });
    if (!snapshot?.snapshotPath) {
      throw new AppPackageServiceError('APP_PACKAGE_SNAPSHOT_INVALID', 'The app package snapshot agent did not return an installed snapshot path.', 502);
    }
    instance.snapshotPath = snapshot.snapshotPath;
    return this.completeInstall({
      at,
      input,
      instance,
      manifestId: manifest.id,
      packageId,
      requestSource: { kind: instance.source.kind, repository: instance.source.repository, revision: instance.source.revision, trust: instance.source.trust },
    });
  }

  withGuideState(instance) {
    if (!instance) return null;
    return { ...instance, guideState: this.store.getAppGuideState(instance.id) };
  }

  // An app whose snapshot cannot be read still has to be listed, as one that is
  // not running, so the owner can see it and contain it.
  projectionsForView(instance) {
    try {
      return this.renderedProjections(instance);
    } catch {
      return [];
    }
  }

  publicView(instance) {
    return {
      ...publicInstance(instance, this.projectionsForView(instance), this.store.getAppConfig(instance.id), this.store.getAppEnv(instance.id)),
      folders: this.store.getAppInstanceFolders(instance.id),
    };
  }

  setPackageGuideStatus(packageId, status) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance) {
      throw new AppPackageServiceError('APP_NOT_INSTALLED', 'Install this app before updating its setup guide.', 409);
    }
    const guideState = this.store.setAppGuideStatus({
      at: this.now().toISOString(),
      instanceId: instance.id,
      status,
    });
    return {
      guideState,
      instance: this.publicView({ ...this.store.getAppInstanceByPackageId(packageId), guideState }),
    };
  }

  async addPackageToHomepage(packageId, homepageService, requestContext = {}) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance || instance.status !== 'installed') {
      throw new AppPackageServiceError('APP_NOT_INSTALLED', 'Install this app before adding it to Homepage.', 409);
    }

    const projections = this.renderedProjections(instance);
    const homepageProjection = projections.find((projection) => projection.kind === 'homepage');
    if (!homepageProjection) {
      throw new AppPackageServiceError('APP_HOMEPAGE_PROJECTION_MISSING', 'This app does not expose a Homepage projection.', 409);
    }
    if (!runtimeApplied(projections)) {
      throw new AppPackageServiceError('APP_RUNTIME_NOT_APPLIED', 'Apply this app runtime before adding it to Homepage.', 409);
    }

    const current = await homepageService.read({ file: 'services.template.yaml' });
    const configRows = this.configWithSecrets(instance.id);
    const result = await homepageService.addManagedApp({
      entry: homepageEntryForHomepage(instance, projections, this.installedPackageFor(instance).manifest, configRows, requestContext),
      expectedRevision: current.revision,
      requestId: instance.id,
    });

    const at = this.now().toISOString();
    this.store.applyAppProjections({
      applied: [{ digest: homepageProjection.digest, kind: 'homepage' }],
      at,
      instanceId: instance.id,
      operationId: crypto.randomUUID(),
      request: {
        packageId: instance.packageId,
        projectionDigest: homepageProjection.digest,
        target: 'homepage',
      },
    });

    return {
      homepage: result,
      instance: this.publicView(this.store.getAppInstanceByPackageId(packageId)),
    };
  }

  // Applies each app's runtime in turn, reporting the whole queue every time an
  // app starts or ends, because one at a time is slow enough to need showing. An
  // outcome is the apply's result, its error, or the reason it was skipped.
  async applyRuntimesInTurn(instances, { apply, onApp = () => {} }) {
    const queue = instances.map((instance) => ({ name: instance.displayNameSnapshot || instance.packageId, startedAt: null, state: 'waiting' }));
    const report = () => onApp(queue.map((entry) => ({ ...entry })));
    const outcomes = [];
    for (const [index, instance] of instances.entries()) {
      Object.assign(queue[index], { startedAt: this.now().toISOString(), state: 'rebuilding' });
      report();
      const outcome = { instance };
      try {
        const result = await apply(instance);
        if (result?.skipped) outcome.skipped = result.skipped;
        else outcome.result = result;
      } catch (error) {
        outcome.error = error;
      }
      Object.assign(queue[index], outcome.error ? { state: 'failed' } : outcome.skipped ? { reason: outcome.skipped, state: 'skipped' } : { state: 'done' });
      outcomes.push(outcome);
    }
    report();
    return outcomes;
  }

  // Everything that baked the suite's address in, rebuilt on the current one:
  // Homepage's managed entries and routes first, then every installed app's
  // runtime. Per-app failures are reported, never thrown, because the address
  // has already changed and each app is one retry away. `onApp` hears the whole
  // queue each time an app starts or ends, because one at a time is slow enough to need showing.
  async reconcilePublicUrls(homepageService, requestContext = {}, { onApp = () => {} } = {}) {
    const { homepage, homepageEntryFailures } = await this.reconcileHomepageUrls(homepageService, requestContext);
    const installed = this.store.getAppInstances().filter((instance) => instance.status === 'installed');
    const outcomes = await this.applyRuntimesInTurn(installed, {
      apply: (instance) => this.applyPackageRuntime(instance.packageId, requestContextForPackage(instance.packageId, requestContext)),
      onApp,
    });
    const runtime = outcomes.map(({ error, instance, result }) => {
      const packageContext = requestContextForPackage(instance.packageId, requestContext);
      if (error) {
        return {
          appHost: packageContext.appHost,
          errorCode: error.code || 'APP_RUNTIME_PUBLIC_URL_REAPPLY_FAILED',
          packageId: instance.packageId,
          publicUrl: packageContext.publicUrl,
          status: 'failed',
        };
      }
      return {
        appHost: result.appHost || packageContext.appHost,
        packageId: instance.packageId,
        publicUrl: result.publicUrl || packageContext.publicUrl,
        status: result.status || 'applied',
      };
    });

    // Applying recreated every container, so each connected pair is joined
    // again, the way a restart joins it, with the consumer's imports re-resolved.
    const integrations = [];
    for (const relationship of this.store.getAppIntegrations()) {
      if (relationship.status === 'removed') continue;
      integrations.push(await this.reapplyIntegrationRelationship(relationship, requestContext));
    }

    const homepageFailed = homepage?.status === 'failed' || homepageEntryFailures.length > 0;
    const runtimeFailed = runtime.some((item) => item.status === 'failed');
    const integrationFailed = integrations.some((item) => item.status === 'failed');
    return {
      homepage,
      homepageEntryFailures,
      integrations,
      runtime,
      status: homepageFailed || runtimeFailed || integrationFailed ? 'partial' : 'applied',
    };
  }

  // Each installed app's tile icon as an earlier version set it, and the package's
  // own icon it becomes. It depends on the snapshot alone, never on the re-apply.
  appTileIconMoves() {
    const moves = [];
    for (const instance of this.store.getAppInstances()) {
      if (instance.status !== 'installed') continue;
      try {
        const homepage = this.renderedProjections(instance).find((projection) => projection.kind === 'homepage')?.content;
        if (!homepage) continue;
        const to = tileIcon(instance, this.installedPackageFor(instance).manifest, homepage);
        const from = bareTileIcon(instance, homepage);
        if (to !== from) moves.push({ from, id: instance.id, to });
      } catch { /* an app that cannot render keeps its tile as it is */ }
    }
    return moves;
  }

  // The Homepage half alone: the restore calls it after it has rebuilt each app
  // runtime itself, so the dashboard and its home-service routes come back from
  // the restored config rather than from whatever the receiving machine had.
  async reconcileHomepageUrls(homepageService, requestContext = {}) {
    const homepageEntries = [];
    const homepageEntryFailures = [];
    for (const instance of this.store.getAppInstances()) {
      if (instance.status !== 'installed') continue;
      try {
        const projections = this.renderedProjections(instance);
        if (!homepageProjectionApplied(projections)) continue;
        const configRows = this.configWithSecrets(instance.id);
        // The tile's own href is derived from its id and needs nothing from
        // here. This still resolves the entry because a widget's endpoints are
        // absolute and have to be re-derived against the new address.
        const entry = homepageEntryForHomepage(instance, projections, this.installedPackageFor(instance).manifest, configRows, requestContextForPackage(instance.packageId, requestContext));
        homepageEntries.push({
          id: instance.id,
          ...(entry.widget === undefined ? {} : { widget: entry.widget }),
        });
      } catch (error) {
        homepageEntryFailures.push({
          errorCode: error.code || 'APP_HOMEPAGE_ENTRY_RECONCILE_FAILED',
          id: instance.id,
          packageId: instance.packageId,
          status: 'failed',
        });
      }
    }

    let homepage;
    try {
      homepage = await homepageService.reconcileUrls({ entries: homepageEntries });
    } catch (error) {
      homepage = {
        errorCode: error.code || 'HOMEPAGE_PUBLIC_URL_RECONCILE_FAILED',
        status: 'failed',
      };
    }
    return { homepage, homepageEntryFailures };
  }

  // Runs after an update has committed, so a failure is reported, never thrown. Only the
  // widget follows the new package; renaming or re-iconing a known tile is an open owner decision.
  async refreshHomepageWidget(packageId, homepageService, requestContext = {}) {
    try {
      const instance = this.store.getAppInstanceByPackageId(packageId);
      const projections = this.renderedProjections(instance);
      if (!homepageProjectionApplied(projections)) return { status: 'skipped' };
      const { widget } = homepageEntryForHomepage(instance, projections, this.installedPackageFor(instance).manifest, this.configWithSecrets(instance.id), requestContextForPackage(packageId, requestContext));
      if (widget === undefined) return { status: 'skipped' };
      await homepageService.reconcileUrls({ entries: [{ id: instance.id, widget }] });
      return { status: 'applied' };
    } catch (error) {
      return { errorCode: error.code || 'APP_HOMEPAGE_WIDGET_REFRESH_FAILED', status: 'failed' };
    }
  }

  async removePackageFromHomepage(instance, homepageService) {
    if (!this.hasHomepageTile(instance)) {
      return { skipped: true };
    }
    const current = await homepageService.read({ file: 'services.template.yaml' });
    return homepageService.removeLink({
      expectedRevision: current.revision,
      id: instance.id,
    });
  }

  // Serialized against updates under the same per-app key (see
  // restartPackageRuntime).
  async disablePackage(packageId) {
    return this.limiter.runExclusive(packageId, () => this.performDisablePackage(packageId));
  }

  async performDisablePackage(packageId) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance) {
      throw new AppPackageServiceError('APP_NOT_INSTALLED', 'Install this app before disabling it.', 409);
    }
    if (instance.status === 'disabled') {
      return {
        agent: { status: 'skipped', steps: [] },
        homepage: { skipped: true },
        instance: this.publicView(instance),
      };
    }

    const agent = await this.agent.stop({ packageId: instance.packageId });
    const at = this.now().toISOString();
    this.store.markAppDisabled({
      at,
      instanceId: instance.id,
      operationId: crypto.randomUUID(),
      request: { packageId: instance.packageId, preserveData: true, target: 'runtime' },
    });
    this.store.markAppIntegrationsForInstance({
      at,
      errorCode: 'APP_INTEGRATION_APP_DISABLED',
      instanceId: instance.id,
      status: 'degraded',
    });
    return {
      agent,
      homepage: { skipped: true },
      instance: this.publicView(this.store.getAppInstanceByPackageId(packageId)),
    };
  }

  // Serialized against updates under the same per-app key (see
  // restartPackageRuntime).
  async enablePackage(packageId, requestContext = {}) {
    return this.startingApp(packageId, () => this.limiter.runExclusive(packageId, () => this.performEnablePackage(packageId, requestContext)));
  }

  async performEnablePackage(packageId, requestContext = {}) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance) {
      throw new AppPackageServiceError('APP_NOT_INSTALLED', 'Install this app before enabling it.', 409);
    }
    if (instance.status === 'installed') {
      const applied = await this.applyPackageRuntime(packageId, requestContext);
      return {
        ...applied,
        integrations: await this.reconcilePackageIntegrations(packageId, requestContext),
      };
    }
    const applied = await this.applyPackageRuntime(packageId, requestContext, { allowDisabled: true });
    this.store.markAppEnabled({
      at: this.now().toISOString(),
      instanceId: instance.id,
      operationId: crypto.randomUUID(),
      request: { packageId: instance.packageId, target: 'runtime' },
    });
    return {
      ...applied,
      integrations: await this.reconcilePackageIntegrations(packageId, requestContext),
      instance: this.publicView(this.store.getAppInstanceByPackageId(packageId)),
    };
  }

  // Serialized against updates under the same per-app key (see
  // restartPackageRuntime).
  async uninstallPackage(packageId, homepageService, requestContext = {}) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    const consumerIds = new Set(this.store.getAppIntegrations()
      .filter((relationship) => relationship.providerInstanceId === instance?.id && relationship.status !== 'removed')
      .map((relationship) => relationship.consumerInstanceId));
    const consumers = this.store.getAppInstances().filter((candidate) => consumerIds.has(candidate.id));
    const uninstalled = await this.limiter.runExclusive(packageId, () => this.performUninstallPackage(packageId, homepageService));
    return { ...uninstalled, consumers: await this.reapplyFormerConsumers(consumers, requestContext) };
  }

  // An app that used the one just removed is applied again without it straight
  // away, rather than running on against an address and a secret that are gone.
  // It never fails the uninstall: the provider is already gone either way.
  async reapplyFormerConsumers(consumers, requestContext) {
    const results = [];
    for (const consumer of consumers) {
      if (consumer.status !== 'installed') continue;
      try {
        await this.limiter.runExclusive(consumer.packageId, () => this.applyPackageRuntime(consumer.packageId, requestContextForPackage(consumer.packageId, requestContext)));
        results.push({ packageId: consumer.packageId, status: 'applied' });
      } catch (error) {
        results.push({ errorCode: error.code || 'APP_RUNTIME_APPLY_FAILED', packageId: consumer.packageId, status: 'failed' });
      }
    }
    return results;
  }

  async performUninstallPackage(packageId, homepageService) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance) {
      throw new AppPackageServiceError('APP_NOT_INSTALLED', 'Install this app before uninstalling it.', 409);
    }
    // Deliberately not gated on the app agent's contract version, unlike
    // installing or updating. Removing a broken app is how an owner recovers,
    // and a handshake that has to succeed first would take that away in exactly
    // the state that needs it.
    const homepage = await this.removePackageFromHomepage(instance, homepageService);
    // Deleting the instance row below drops the last reference to this app's
    // snapshot directory and to the revision naming its images, so the agent is
    // told both before that happens, or they are unreachable for good.
    const agent = await this.agent.remove({
      installedSourceRevision: instance.sourceRevision,
      instanceId: instance.id,
      packageId: instance.packageId,
    });
    fs.rmSync(path.join(this.secretDir, instance.id), { recursive: true, force: true });
    this.store.markAppIntegrationsForInstance({
      at: this.now().toISOString(),
      errorCode: 'APP_INTEGRATION_APP_UNINSTALLED',
      instanceId: instance.id,
      status: 'removed',
    });
    this.store.deleteAppInstance({ instanceId: instance.id });
    // Installed again later, the app starts with its AI off, as any app does.
    new AiServiceStore(this.store).setAppService(packageId, null);
    return {
      agent,
      homepage,
      instance: null,
    };
  }
}

module.exports = {
  APP_LOOPBACK_PORT_BASE,
  APP_LOOPBACK_PORT_SPAN,
  AppPackageServiceError,
  AppPackageService,
  appRouteForHomepage,
  digestFor,
  healthTargetFor,
  homepageEntryForHomepage,
  preferredLoopbackPorts,
  materializeRuntimeCaddy,
  materializeRuntimeCompose,
  renderDryRunProjections,
  resolveConfigTemplate,
  resolveTemplatesDeep,
  homepageProjectionApplied,
  runtimeApplied,
  stableJson,
};
