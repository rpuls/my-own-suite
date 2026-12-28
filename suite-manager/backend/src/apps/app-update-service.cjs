const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { appAgentContractVersionOf } = require('../../../../shared/app-agent-contract.cjs');
const {
  AppPackageServiceError,
  assertAppAgentContract,
  createConfigRows,
  digestFor,
  healthHostFor,
  isRecord,
  materializeRuntimeCaddy,
  materializeRuntimeCompose,
  readSecretValue,
  renderInstanceProjections,
  requestContextForPackage,
  runtimeHealthFor,
  setupFields,
} = require('./app-package-internals.cjs');
const { declaredFolders, placeFolders } = require('./app-storage.cjs');
const { compareAppPackages } = require('./app-update-comparison.cjs');
const { digestAppPackage, parseNamespacedPackageId, validatePrivacyBinding } = require('./package-contracts.cjs');
const { instanceSourceId, sourceInstallable } = require('./external-source-registry.cjs');
const { readAppPackageManifest } = require('./package-manifest.cjs');
const { buildOperationDiagnostics } = require('../diagnostics/operation-diagnostics.cjs');

// What an interrupted update saga left behind, decided from the last stage it
// durably recorded. Every stage from `candidate-built` onward is past the point
// of no return: the runtime swap happens between the `candidate-built` and
// `candidate-healthy` writes, so a crash anywhere in that window may have left
// the candidate serving with the old containers gone. Restoring the recorded
// runtime is safe either way — re-applying a runtime that is already running
// changes nothing — while calling it retry-safe was a lie half the time. Only
// `snapshot-promoted` proves the swap finished, and that is a commit, not a
// rollback.
const ROLLBACK_REQUIRED_STAGES = Object.freeze(['candidate-built', 'candidate-healthy']);

function updateRecoveryStateForStage(stage) {
  if (stage === 'snapshot-promoted') return 'commit-required';
  return ROLLBACK_REQUIRED_STAGES.includes(stage) ? 'rollback-required' : 'retry-safe';
}

// What the activate has just put on the host: the runtime kinds always, and the
// Homepage tile only for an app that already had one.
function appliedAfterUpdate(projections, homepageHadTile) {
  const kinds = homepageHadTile ? ['compose', 'caddy', 'health', 'homepage'] : ['compose', 'caddy', 'health'];
  return projections.filter((projection) => kinds.includes(projection.kind)).map(({ digest, kind }) => ({ digest, kind }));
}

function updateRuntimeRequest({ config, env = [], expectedInstalledDigest, healthHost, instance, manifest, packageDigest, projections, requestContext, runtimeValues = {}, sourceRevision }) {
  const compose = projections.find((item) => item.kind === 'compose');
  const caddy = projections.find((item) => item.kind === 'caddy');
  const health = projections.find((item) => item.kind === 'health');
  if (!compose || !caddy || !health) throw new AppPackageServiceError('APP_RUNTIME_PROJECTION_MISSING', 'The app update is missing runtime projections.', 409);
  return {
    appHost: requestContext.appHost,
    caddy: materializeRuntimeCaddy(caddy.content, config),
    compose: materializeRuntimeCompose(compose.content, config, env, runtimeValues),
    ...(expectedInstalledDigest ? { expectedInstalledDigest } : {}),
    ...(instance.awaitingAccountSince ? { awaitingAccount: true } : {}),
    health: { ...health.content, host: healthHost },
    instanceId: instance.id,
    packageDigest,
    packageId: instance.packageId,
    packageVersion: manifest.version,
    publicUrl: requestContext.publicUrl,
    sourceRevision,
  };
}

// The app update saga: prepare, stage, build, activate, promote or roll back,
// commit — and the recovery of every window in between, whether an owner asks
// for it or a restart finds it.
//
// It is deliberately its own service. An update is the one operation that must
// reason about two packages at once and can leave a host mid-transaction, and
// mixing that state machine into the install/lifecycle orchestrator is what let
// it grow to the point where nobody could see the sequencing whole.
//
// Sequencing lives HERE, never behind the agent boundary: the agent performs
// individually verifiable steps, and this decides their order, what proves each
// one, and what happens when one fails.
//
// It owns no collaborators of its own. Install, lifecycle, runtime apply,
// integrations and Homepage stay in AppPackageService, and this calls back into
// that instance (`apps`) for them, so neither module imports the other.
class AppUpdateService {
  constructor({ apps }) {
    this.apps = apps;
  }

  // Collaborators are read through `apps` rather than captured at construction.
  // An update service that held its own copies would be a second place they
  // could be configured, and the two would silently disagree the moment either
  // was pointed somewhere else — the update saga is the last code that should
  // be talking to a different agent or store than the rest of the app service.
  get agent() { return this.apps.agent; }

  get catalogService() { return this.apps.catalogService; }

  get externalClient() { return this.apps.externalClient; }

  get limiter() { return this.apps.limiter; }

  get now() { return this.apps.now; }

  get platformVersion() { return this.apps.platformVersion; }

  get secretDir() { return this.apps.secretDir; }

  get store() { return this.apps.store; }

  // Where an update candidate comes from is decided by the source the instance
  // was installed from, never by the caller. Official instances take the reviewed
  // catalog; an external instance re-downloads from its own recorded source,
  // through the same constrained gate its install passed. Everything after this
  // point is the one update transaction.
  //
  // The revision is re-resolved on every call and nothing is persisted here, so a
  // preview stays side-effect-free and an apply always acts on the source as it
  // is right now rather than on a revision cached at preview time.
  async downloadUpdateCandidate(instance) {
    if (instance.sourceKind !== 'external-git') {
      // The checkout first, and only when it is strictly newer than both the
      // installed package and anything the published catalog offers (see
      // checkoutCandidateSummaryFor). It answers with bytes that are already on
      // this box, so the newest package a box carries is installable even with
      // no route to GitHub at all.
      const checkout = this.apps.checkoutUpdateCandidate(instance);
      if (checkout) return checkout;
      if (!this.catalogService?.downloadCandidate) {
        throw new AppPackageServiceError('APP_CANDIDATE_UNAVAILABLE', 'The verified app catalog cannot prepare this update.', 503);
      }
      return this.catalogService.downloadCandidate(instance.packageId);
    }
    if (!this.externalClient?.downloadCandidate) {
      throw new AppPackageServiceError('APP_CANDIDATE_UNAVAILABLE', 'External package sources are unavailable.', 503);
    }
    const source = this.store.getAppSource(instanceSourceId(instance));
    if (!source) {
      throw new AppPackageServiceError('APP_SOURCE_UNAVAILABLE', 'The package source for this app is no longer registered, so it cannot be updated. The installed version keeps running.', 409);
    }
    if (!sourceInstallable(source)) {
      throw new AppPackageServiceError('APP_SOURCE_NOT_INSTALLABLE', 'This app package source is not active, so updates from it are blocked. The installed version keeps running.', 409);
    }
    const resolved = await this.externalClient.resolveRevision(source);
    // The source must still publish *this* package. Naming it is what makes a
    // multi-package source updatable at all: the other packages in the same
    // repository are not candidates for this app, however the repository has been
    // rearranged since. A source that no longer publishes it — dropped, renamed,
    // or taken over — fails here rather than reaching an update operation, and the
    // installed version keeps running either way.
    let candidate;
    try {
      candidate = await this.externalClient.downloadCandidate(resolved, { packageId: instance.packageId });
    } catch (error) {
      if (error?.code !== 'SOURCE_PACKAGE_NOT_FOUND') throw error;
      throw new AppPackageServiceError('APP_SOURCE_PACKAGE_CHANGED', 'This repository no longer publishes the app package that was installed from it, so it cannot be updated. The installed version keeps running.', 409);
    }
    // Belt and braces around the selection above: the app agent would refuse a
    // mismatched identity anyway, and this keeps the refusal on this side of the
    // privileged boundary.
    if (candidate.namespacedPackageId !== instance.packageId) {
      candidate.cleanup?.();
      throw new AppPackageServiceError('APP_SOURCE_PACKAGE_CHANGED', 'This repository no longer publishes the app package that was installed from it, so it cannot be updated. The installed version keeps running.', 409);
    }
    return candidate;
  }

  async recoverInterruptedUpdates(requestContext = {}) {
    const at = this.now().toISOString();
    const results = this.store.interruptedAppUpdates().map((operation) => {
      const recoveryState = updateRecoveryStateForStage(operation.stage);
      this.store.failAppUpdate({
        at,
        errorCode: 'APP_UPDATE_INTERRUPTED',
        instanceId: operation.instanceId,
        operationId: operation.id,
        recoveryState,
        stage: `${operation.stage}-interrupted`,
      });
      return { ...operation, recoveryState, status: 'recovery-required' };
    });
    // Finish every pending commit before anything can list or touch the wedged
    // instance. The disk decides: an installed snapshot that carries the
    // candidate's digest proves the promotion happened, whatever stage the
    // crashed process managed to write — including a crash between the agent's
    // promote returning and the `snapshot-promoted` write, which the
    // stage-based labeling above can only call rollback-required.
    for (const instance of this.store.getAppInstances()) {
      if (!['commit-required', 'rollback-required'].includes(instance.updateRecoveryState)) continue;
      const operation = this.store.latestAppUpdateOperation(instance.id);
      if (!operation || operation.status !== 'failed') continue;
      let promoted = false;
      try { promoted = digestAppPackage(instance.snapshotPath) === operation.candidateDigest; } catch {}
      if (!promoted) {
        // rollback-required with the old snapshot still installed is labeled
        // truthfully; restoring the runtime restarts containers, so it stays an
        // owner action instead of something a reboot does on its own.
        if (instance.updateRecoveryState === 'rollback-required') continue;
        results.push({ errorCode: 'APP_PACKAGE_SNAPSHOT_INVALID', instanceId: instance.id, recoveryState: 'commit-required', status: 'commit-blocked' });
        continue;
      }
      try {
        this.commitPromotedPackageUpdate(instance, operation);
        // A commit only writes bookkeeping, so a promoted update whose provider
        // an app is integrated with would otherwise stay recorded against the
        // superseded package: the consumer keeps running the runtime the old
        // provider produced, and nothing re-applies it. The owner-clicked
        // recovery and the ordinary update path both reconcile here, so a
        // recovery that a restart performs instead must too, or whether an
        // integration survives an update comes down to who noticed it first.
        // Best-effort like those paths: the commit is already durable, and a
        // provider that cannot be reconciled is recorded as degraded rather
        // than undoing it.
        let integrations = [];
        try { integrations = await this.apps.reconcilePackageIntegrations(instance.packageId, requestContext); } catch {}
        results.push({ instanceId: instance.id, integrations, recoveryState: 'none', status: 'committed' });
      } catch (error) {
        results.push({ errorCode: error.code || 'APP_UPDATE_COMMIT_FAILED', instanceId: instance.id, recoveryState: instance.updateRecoveryState, status: 'commit-blocked' });
      }
    }
    return results;
  }

  // Durably commit an update whose snapshot promotion already happened. Pure
  // bookkeeping by design — the candidate is installed on disk and its
  // containers are serving; nothing here touches the runtime, which is what
  // makes it safe to run unattended at startup. Every input is re-proved
  // against the disk before anything is written.
  commitPromotedPackageUpdate(instance, operation = this.store.latestAppUpdateOperation(instance.id)) {
    if (!operation || operation.status !== 'failed' || !operation.candidateDigest) {
      throw new AppPackageServiceError('APP_UPDATE_COMMIT_UNAVAILABLE', 'No interrupted app update is waiting to be committed for this app.', 409);
    }
    const recovery = operation.request?.recovery;
    if (!recovery?.manifestDigest || !recovery.candidateSource || !recovery.privacy) {
      throw new AppPackageServiceError('APP_UPDATE_COMMIT_UNAVAILABLE', 'The interrupted app update did not record what a commit needs, so it cannot be finished.', 409);
    }
    let manifest;
    let diskDigest;
    try {
      ({ manifest } = readAppPackageManifest(instance.snapshotPath));
      diskDigest = digestAppPackage(instance.snapshotPath);
    } catch {
      throw new AppPackageServiceError('APP_PACKAGE_SNAPSHOT_INVALID', 'The installed app package snapshot cannot be read, so the interrupted update cannot be committed.', 409);
    }
    if (diskDigest !== operation.candidateDigest
        || manifest.id !== parseNamespacedPackageId(instance.packageId).packageId
        || digestFor(manifest) !== recovery.manifestDigest) {
      throw new AppPackageServiceError('APP_PACKAGE_SNAPSHOT_INVALID', 'The installed snapshot is not the promoted update candidate, so the interrupted update cannot be committed.', 409);
    }
    const heldKeys = new Set(this.store.getAppConfig(instance.id).map((row) => row.key));
    const addedConfig = (recovery.addedConfig || [])
      .filter((row) => !heldKeys.has(row.key))
      .map((row) => ({
        ...row,
        secret: Boolean(row.secretRef),
        value: row.valueJson === null || row.valueJson === undefined ? undefined : JSON.parse(row.valueJson),
      }));
    const heldFolders = new Set(this.store.getAppInstanceFolders(instance.id).map((folder) => folder.name));
    const addedFolders = (recovery.addedFolders || []).filter((folder) => !heldFolders.has(folder.name));
    const projections = renderInstanceProjections(manifest, [...this.store.getAppConfig(instance.id), ...addedConfig], {
      folders: [...this.store.getAppInstanceFolders(instance.id), ...addedFolders],
      instanceId: instance.id,
      integrations: this.store.getAppIntegrations(),
      ownerEnv: this.store.getAppEnv(instance.id),
      packageId: instance.packageId,
      ports: this.apps.servicePortsFor(instance, manifest),
    });
    const committed = this.store.completeAppUpdate({
      applied: appliedAfterUpdate(projections, this.apps.hasHomepageTile(instance)),
      at: this.now().toISOString(),
      config: addedConfig,
      folders: addedFolders,
      fromRecovery: true,
      instance: {
        categorySnapshot: recovery.categorySnapshot,
        displayNameSnapshot: recovery.displayNameSnapshot,
        manifestDigest: recovery.manifestDigest,
        packageDigest: diskDigest,
        packageVersion: manifest.version,
        privacy: recovery.privacy,
        source: recovery.candidateSource,
      },
      instanceId: instance.id,
      operationId: operation.id,
      snapshotPath: instance.snapshotPath,
    });
    this.apps.dropRetiredConfig(instance, recovery.retiredConfig ?? []);
    return committed;
  }

  // The owner-facing recovery action behind the "needs attention" notice. It
  // resolves whichever state the failed update actually left: a promoted
  // snapshot gets its commit finished, an un-promoted one gets the recorded
  // runtime restored through the agent's rollback. Held under the app's
  // operation key like every other mutation of the instance.
  async recoverPackageUpdate(packageId, requestContext = {}) {
    return this.limiter.runExclusive(packageId, () => this.performRecoverPackageUpdate(packageId, requestContext));
  }

  async performRecoverPackageUpdate(packageId, requestContext = {}) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    const appUrl = requestContextForPackage(packageId, requestContext);
    if (!instance) {
      throw new AppPackageServiceError('APP_NOT_INSTALLED', 'Install this app before recovering it.', 409);
    }
    if (!['commit-required', 'rollback-required'].includes(instance.updateRecoveryState)) {
      throw new AppPackageServiceError('APP_UPDATE_RECOVERY_NOT_REQUIRED', 'This app has no update recovery to perform. If its last update stopped before changing anything, simply run the update again.', 409);
    }
    const operation = this.store.latestAppUpdateOperation(instance.id);
    if (!operation || operation.status !== 'failed') {
      throw new AppPackageServiceError('APP_UPDATE_RECOVERY_UNAVAILABLE', 'The interrupted app update could not be found, so it cannot be recovered.', 409);
    }
    let promoted = false;
    try { promoted = digestAppPackage(instance.snapshotPath) === operation.candidateDigest; } catch {}

    if (promoted) {
      const committed = this.commitPromotedPackageUpdate(instance, operation);
      let integrations = [];
      try { integrations = await this.apps.reconcilePackageIntegrations(packageId, requestContext); } catch {}
      const homepage = await this.apps.refreshHomepageWidget(packageId, requestContext.homepageService, requestContext);
      return {
        action: 'committed',
        homepage,
        instance: this.apps.publicView(this.apps.withGuideState(this.store.getAppInstanceByPackageId(packageId))),
        integrations,
        operation: committed,
      };
    }

    // The snapshot on disk is still the recorded one, so recovery means putting
    // the recorded runtime back in charge. The candidate runtime the agent must
    // tear down is rendered from the candidate the agent staged, plus the
    // collected config rows the update recorded.
    const recovery = operation.request?.recovery;
    if (!recovery) {
      throw new AppPackageServiceError('APP_UPDATE_RECOVERY_UNAVAILABLE', 'The interrupted app update did not record what a runtime restore needs.', 409);
    }
    const candidatePackage = this.readStagedCandidate(instance, operation.candidateDigest);
    const installedPackage = this.apps.installedPackageFor(instance);
    const configRows = this.apps.configWithSecrets(instance.id);
    const heldKeys = new Set(configRows.map((row) => row.key));
    // A missing collected secret is tolerated: the rollback only needs the
    // candidate's service identities to tear it down, never its secret values.
    const addedConfig = (recovery.addedConfig || []).filter((row) => !heldKeys.has(row.key)).map((row) => {
      const base = {
        ...row,
        secret: Boolean(row.secretRef),
        value: row.valueJson === null || row.valueJson === undefined ? undefined : JSON.parse(row.valueJson),
      };
      if (!row.secretRef) return base;
      try { return { ...base, rawValue: readSecretValue(this.secretDir, row.secretRef) }; } catch { return base; }
    });
    const installedProjections = this.apps.renderedProjections(instance, installedPackage);
    const candidateProjections = renderInstanceProjections(candidatePackage.manifest, [...this.store.getAppConfig(instance.id), ...addedConfig], {
      folders: [...this.store.getAppInstanceFolders(instance.id), ...(recovery.addedFolders || [])],
      instanceId: instance.id,
      integrations: this.store.getAppIntegrations(),
      ownerEnv: this.store.getAppEnv(instance.id),
      packageId: instance.packageId,
      ports: this.apps.servicePortsFor(instance, candidatePackage.manifest),
    });
    // A missing owner env secret is tolerated for the same reason a missing
    // collected one is: the rollback needs the candidate's service identities to
    // tear it down.
    const recoveryEnvRows = this.apps.ownerEnvWithSecrets(instance.id, { tolerateMissing: true });
    const installedRuntime = updateRuntimeRequest({
      config: configRows,
      env: recoveryEnvRows,
      healthHost: healthHostFor(installedPackage.manifest),
      instance,
      manifest: installedPackage.manifest,
      packageDigest: instance.packageDigest,
      projections: installedProjections,
      requestContext,
      runtimeValues: this.apps.runtimeValues(instance.packageId, null, appUrl),
      sourceRevision: instance.sourceRevision,
    });
    const candidateRuntime = updateRuntimeRequest({
      config: [...configRows, ...addedConfig],
      env: recoveryEnvRows,
      expectedInstalledDigest: instance.packageDigest,
      healthHost: healthHostFor(candidatePackage.manifest),
      instance,
      manifest: candidatePackage.manifest,
      packageDigest: operation.candidateDigest,
      projections: candidateProjections,
      requestContext,
      runtimeValues: this.apps.runtimeValues(instance.packageId, candidatePackage.manifest, appUrl),
      sourceRevision: recovery.candidateSource?.revision,
    });
    await this.agent.rollbackPackageUpdate({ candidate: candidateRuntime, installed: installedRuntime });
    this.apps.discardCollectedSecrets(instance.id, addedConfig);

    this.store.clearAppUpdateRecovery({ at: this.now().toISOString(), instanceId: instance.id });
    let integrations = [];
    try { integrations = await this.apps.reconcilePackageIntegrations(packageId, requestContext); } catch {}
    return {
      action: 'rolled-back',
      instance: this.apps.publicView(this.apps.withGuideState(this.store.getAppInstanceByPackageId(packageId))),
      integrations,
    };
  }

  // The candidate the agent staged beside the installed snapshot, proved to be
  // the one this update recorded before anything is rendered from it.
  readStagedCandidate(instance, candidateDigest) {
    try {
      const candidateDir = path.join(path.dirname(instance.snapshotPath), 'candidate');
      const candidatePackage = readAppPackageManifest(candidateDir);
      if (digestAppPackage(candidateDir) === candidateDigest) return candidatePackage;
    } catch {}
    throw new AppPackageServiceError('APP_UPDATE_CANDIDATE_UNREADABLE', 'The update candidate the agent staged cannot be read back, so the interrupted update cannot be rolled back from here.', 409);
  }

  // New folders go on the drive the app already uses, or for an app with none on
  // the drive picked in the update dialog, exactly as at install.
  async foldersAddedBy(manifest, heldFolders, pickedDrive) {
    const held = new Set(heldFolders.map((folder) => folder.name));
    const driveId = heldFolders[0]?.driveId || pickedDrive || null;
    if (heldFolders.length && declaredFolders(manifest).every((folder) => held.has(folder.name))) return [];
    return placeFolders(manifest, driveId, driveId ? await this.apps.storageDrives() : [], held);
  }

  async preparePackageUpdate(packageId) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance) throw new AppPackageServiceError('APP_NOT_INSTALLED', 'Install this app before preparing an update.', 409);
    const installedPackage = this.apps.installedPackageFor(instance);
    let candidate;
    try {
      candidate = await this.downloadUpdateCandidate(instance);
      const agentStatus = await this.agent?.status().catch(() => null) || null;
      return compareAppPackages({
        agentContractVersion: appAgentContractVersionOf(agentStatus),
        candidate,
        host: await this.apps.hostFacts(agentStatus),
        installed: { ...installedPackage, folders: this.store.getAppInstanceFolders(instance.id), packageDigest: instance.packageDigest, source: {
          kind: instance.sourceKind,
          path: instance.sourcePath,
          repository: instance.sourceRepository,
          revision: instance.sourceRevision,
          trust: instance.sourceTrust,
        } },
        minimumMosMet: candidate.channel === 'checkout' || this.apps.meetsMinimumMos(candidate.manifest?.minimumMosVersion),
        peers: this.apps.capabilityPeersFor(instance.packageId),
        platformVersion: this.platformVersion,
      });
    } catch (error) {
      if (error instanceof AppPackageServiceError) throw error;
      throw new AppPackageServiceError(error.code || 'APP_CANDIDATE_INVALID', error.message || 'The app update candidate is invalid.', 409);
    } finally { candidate?.cleanup?.(); }
  }

  // An updated app whose page never loads is a failed update. A certificate still on its
  // way is not: the address is the one the previous version served on.
  async waitForLandingPage(packageId, manifest, publicUrl) {
    const page = this.apps.landingPageOf(packageId, manifest, publicUrl);
    if (!page) return;
    const address = await this.agent.waitForAddress({ page, publicUrl: `${new URL(page).origin}/` });
    if (address.status === 'ready' || address.awaiting === 'certificate') return;
    throw new AppPackageServiceError('APP_UPDATE_PAGE_NOT_READY', `The updated app did not load ${new URL(page).pathname}; the last attempt got: ${address.lastProbe}.`, 502);
  }

  // The whole update transaction is held under the app's key, not just its
  // durable part: the download, build, and runtime swap all happen before the
  // store has a record it could refuse a second update against.
  // `onStage` hears 'build', 'switch' and 'finish' as the saga reaches them.
  async stagePackageUpdate(packageId, input = {}, requestContext = {}, onStage = () => {}) {
    return this.limiter.runExclusive(packageId, () => this.performStageUpdate(packageId, input, requestContext, onStage));
  }

  async performStageUpdate(packageId, input = {}, requestContext = {}, onStage = () => {}) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    const appUrl = requestContextForPackage(packageId, requestContext);
    if (!instance) throw new AppPackageServiceError('APP_NOT_INSTALLED', 'Install this app before staging an update.', 409);
    // Activation starts the candidate's containers, so updating a disabled app
    // would end with containers running while the store says disabled.
    if (instance.status !== 'installed') {
      throw new AppPackageServiceError('APP_UPDATE_APP_DISABLED', 'Start this app before updating it. Updating a stopped app would start it.', 409);
    }
    // rollback-required and commit-required mean the runtime or snapshot no
    // longer matches what the store records, and beginning a new update would
    // start by wiping that flag and verifying against the stale record.
    // retry-safe deliberately passes: retrying the update is its recovery.
    if (['commit-required', 'rollback-required'].includes(instance.updateRecoveryState)) {
      throw new AppPackageServiceError('APP_UPDATE_RECOVERY_REQUIRED', 'This app needs recovery from its last update before a new update can start.', 409);
    }
    if (typeof input.confirmationToken !== 'string' || !/^[a-f0-9]{64}$/u.test(input.confirmationToken)) {
      throw new AppPackageServiceError('APP_UPDATE_CONFIRMATION_INVALID', 'Prepare and confirm this exact app update before staging it.', 400);
    }
    const installedPackage = this.apps.installedPackageFor(instance);
    let candidate;
    let operationId = null;
    let lastDurableStage = null;
    let activatedRuntimes = null;
    let snapshotPromoted = false;
    let addedConfig = [];
    let addedFolders = [];
    let secrets = [];
    try {
      // An update is one transaction through promote, so an agent Suite Manager
      // did not ship with is refused before anything is downloaded and before any
      // durable operation record exists, rather than abandoned part way through —
      // which used to leave the operation row running forever and every later
      // update refused until restart.
      const agentStatus = await this.agent.status();
      assertAppAgentContract(agentStatus);
      candidate = await this.downloadUpdateCandidate(instance);
      const comparison = compareAppPackages({
        agentContractVersion: appAgentContractVersionOf(agentStatus),
        candidate,
        host: await this.apps.hostFacts(agentStatus),
        installed: { ...installedPackage, folders: this.store.getAppInstanceFolders(instance.id), packageDigest: instance.packageDigest, source: {
          kind: instance.sourceKind,
          path: instance.sourcePath,
          repository: instance.sourceRepository,
          revision: instance.sourceRevision,
          trust: instance.sourceTrust,
        } },
        minimumMosMet: candidate.channel === 'checkout' || this.apps.meetsMinimumMos(candidate.manifest?.minimumMosVersion),
        peers: this.apps.capabilityPeersFor(instance.packageId),
        platformVersion: this.platformVersion,
      });
      if (comparison.confirmationToken !== input.confirmationToken) {
        throw new AppPackageServiceError('APP_UPDATE_IDENTITY_CHANGED', 'The installed app or update candidate changed after preview. Review the update again.', 409);
      }
      if (comparison.compatibility === 'unsupported') {
        throw new AppPackageServiceError('APP_UPDATE_UNSUPPORTED', 'This update is not compatible with the current MOS installation.', 409);
      }
      // Only a newer package is an ordinary update. Serving an older one is how a
      // compromised or force-pushed source walks an app back to a version whose
      // holes are already published, and because the source is re-resolved on
      // every apply, nothing but this refuses it. Recovering from a bad update is
      // a different act with a different risk, so it takes an explicit decision
      // rather than the same button that installs an update.
      if (comparison.updateStatus === 'current') {
        throw new AppPackageServiceError('APP_UPDATE_NOT_AVAILABLE', 'This app already runs the package its source offers, so there is nothing to update.', 409);
      }
      if (comparison.updateStatus === 'installed-newer' && input.allowDowngrade !== true) {
        throw new AppPackageServiceError(
          'APP_UPDATE_DOWNGRADE_BLOCKED',
          `The source offers version ${comparison.candidate.packageVersion}, which is older than the installed version ${comparison.installed.packageVersion}. Confirm an explicit downgrade to install it anyway.`,
          409,
        );
      }
      // A candidate MOS has not reviewed may not quietly widen what it reaches
      // for. Its route hosts are re-checked against every other installed app, the
      // same way its install was, so an update cannot take over a web address
      // another app already answers on.
      if (candidate.source?.trust !== 'mos-reviewed') this.apps.assertRouteHostsAvailable(candidate.manifest, instance.packageId);
      const installedConfigRows = this.apps.configWithSecrets(instance.id);
      const envRows = this.apps.ownerEnvWithSecrets(instance.id);
      // Setup values the candidate newly requires are collected in the update
      // dialog and become config rows here. Only fields the instance does not
      // already hold are created, so an update never rotates a generated secret or
      // overwrites a value the owner set.
      const heldKeys = new Set(installedConfigRows.map((row) => row.key));
      addedConfig = createConfigRows({
        input: { config: isRecord(input.config) ? input.config : {} },
        instanceId: instance.id,
        manifest: { ...candidate.manifest, setup: { ...candidate.manifest.setup, fields: setupFields(candidate.manifest).filter((field) => !heldKeys.has(field.id)) } },
        secretDir: this.secretDir,
      });
      const candidateConfig = [...installedConfigRows, ...addedConfig];
      secrets = this.apps.redactionSecrets(instance.packageId, candidateConfig, envRows, appUrl);
      // The row records whether a valid MOS review is bound to this package.
      // Whether one is pending or permanently out of scope belongs to the source
      // and is derived where the status is presented (see packagePrivacyFor).
      let candidatePrivacy = { posture: null, reviewedAt: null, status: 'review-required' };
      const candidateReviewPath = path.join(candidate.packageDir, 'privacy-review.json');
      // A package-shipped review counts as a review only from a MOS-reviewed
      // source. An external candidate can ship a `privacy-review.json` claiming
      // any posture it likes, so it stays review-required however it updates.
      if (candidate.source?.trust === 'mos-reviewed' && fs.existsSync(candidateReviewPath)) {
        // Fenced like every other read of a package-shipped review: a candidate
        // is remote content, and a malformed file must fail the update as a
        // classified conflict rather than an unclassified 500. Digesting the
        // candidate happens to parse this file first today, which would make an
        // unfenced parse here safe by accident and broken by any reordering.
        let review;
        try {
          review = JSON.parse(fs.readFileSync(candidateReviewPath, 'utf8'));
        } catch {
          throw new AppPackageServiceError('APP_PRIVACY_REVIEW_INVALID', 'The candidate privacy review is not valid JSON.', 409);
        }
        const errors = validatePrivacyBinding(review, { manifest: candidate.manifest, packageDigest: candidate.packageDigest, source: candidate.source });
        if (errors.length) throw new AppPackageServiceError('APP_PRIVACY_REVIEW_INVALID', `The candidate privacy review is invalid: ${errors.join(' ')}`, 409);
        candidatePrivacy = { posture: review.posture, reviewedAt: review.reviewedAt, status: 'reviewed' };
      }
      const heldFolders = this.store.getAppInstanceFolders(instance.id);
      addedFolders = await this.foldersAddedBy(candidate.manifest, heldFolders, input.drive);
      const candidateProjections = renderInstanceProjections(candidate.manifest, candidateConfig, {
        folders: [...heldFolders, ...addedFolders],
        instanceId: instance.id,
        integrations: this.store.getAppIntegrations(),
        // Owner env is an input to the render exactly like config and
        // relationships, so an update re-renders it into the candidate instead
        // of dropping the variables the owner set on the version being replaced.
        ownerEnv: envRows,
        packageId: instance.packageId,
        ports: this.apps.servicePortsFor(instance, candidate.manifest),
      });
      const composeProjection = candidateProjections.find((projection) => projection.kind === 'compose');
      const caddyProjection = candidateProjections.find((projection) => projection.kind === 'caddy');
      const healthProjection = candidateProjections.find((projection) => projection.kind === 'health');
      if (!composeProjection || !caddyProjection || !healthProjection) {
        throw new AppPackageServiceError('APP_RUNTIME_PROJECTION_MISSING', 'The update candidate is missing runtime projections.', 409);
      }
      const at = this.now().toISOString();
      const newOperationId = crypto.randomUUID();
      try {
        this.store.beginAppUpdate({
          at,
          candidateDigest: candidate.packageDigest,
          expectedInstalledDigest: instance.packageDigest,
          instanceId: instance.id,
          operationId: newOperationId,
          // `recovery` is everything a later process needs to finish this update
          // when this one dies after the point of no return: commit inputs the
          // candidate download no longer exists to provide, and the collected
          // config rows (values for plain fields, file references for secrets —
          // never secret material).
          request: {
            packageId,
            packageVersion: candidate.manifest.version,
            recovery: {
              addedConfig: addedConfig.map((row) => ({
                fingerprint: row.fingerprint ?? null,
                key: row.key,
                redactedLabel: row.redactedLabel ?? null,
                secretRef: row.secretRef ?? null,
                source: row.source,
                valueJson: row.valueJson ?? null,
              })),
              addedFolders,
              candidateSource: candidate.source,
              categorySnapshot: candidate.manifest.category,
              displayNameSnapshot: candidate.manifest.name,
              manifestDigest: digestFor(candidate.manifest),
              privacy: candidatePrivacy,
              retiredConfig: this.apps.retiredConfigKeys({ from: installedPackage.manifest, to: candidate.manifest }),
            },
          },
        });
      } catch (error) {
        if (error.message === 'APP_UPDATE_ALREADY_RUNNING') throw new AppPackageServiceError('APP_UPDATE_ALREADY_RUNNING', 'An update operation is already active for this app.', 409);
        throw error;
      }
      operationId = newOperationId;
      onStage('build');
      const staged = await this.agent.stagePackageUpdate({
        candidateDigest: candidate.packageDigest,
        candidatePath: candidate.packageDir,
        expectedInstalledDigest: instance.packageDigest,
        instanceId: instance.id,
        packageId,
      });
      this.store.advanceAppUpdate({ instanceId: instance.id, operationId, stage: 'candidate-staged' });
      lastDurableStage = 'candidate-staged';
      const built = await this.agent.buildPackageUpdate({
        appHost: requestContext.appHost,
        caddy: materializeRuntimeCaddy(caddyProjection.content, candidateConfig),
        compose: materializeRuntimeCompose(composeProjection.content, candidateConfig),
        expectedInstalledDigest: instance.packageDigest,
        health: runtimeHealthFor(candidate.manifest, healthProjection),
        instanceId: instance.id,
        packageDigest: candidate.packageDigest,
        packageId,
        packageVersion: candidate.manifest.version,
        publicUrl: requestContext.publicUrl,
        sourceRevision: candidate.source.revision,
      });
      let operation = this.store.advanceAppUpdate({ instanceId: instance.id, operationId, stage: 'candidate-built' });
      lastDurableStage = 'candidate-built';

      // The runtime that has to come back if this update fails is the installed
      // one, so it is rebuilt from the values it actually runs with rather than
      // from the candidate's.
      const installedConfig = installedConfigRows;
      const installedProjections = this.apps.renderedProjections(instance, installedPackage);
      const homepageWasApplied = this.apps.hasHomepageTile(instance);
      const installedRuntime = updateRuntimeRequest({
        config: installedConfig,
        // Owner env belongs to the instance rather than to either package
        // version, so both sides of the activate carry the same set and a
        // rollback restores the runtime the owner was actually running.
        env: envRows,
        healthHost: healthHostFor(installedPackage.manifest),
        instance,
        manifest: installedPackage.manifest,
        packageDigest: instance.packageDigest,
        projections: installedProjections,
        requestContext,
        runtimeValues: this.apps.runtimeValues(instance.packageId, null, appUrl),
        sourceRevision: instance.sourceRevision,
      });
      const candidateRuntime = updateRuntimeRequest({
        config: candidateConfig,
        env: envRows,
        expectedInstalledDigest: instance.packageDigest,
        healthHost: healthHostFor(candidate.manifest),
        instance,
        manifest: candidate.manifest,
        packageDigest: candidate.packageDigest,
        projections: candidateProjections,
        requestContext,
        runtimeValues: this.apps.runtimeValues(instance.packageId, candidate.manifest, appUrl),
        sourceRevision: candidate.source.revision,
      });
      onStage('switch');
      const activated = await this.agent.activatePackageUpdate({ candidate: candidateRuntime, installed: installedRuntime });
      activatedRuntimes = { candidate: candidateRuntime, installed: installedRuntime };
      await this.waitForLandingPage(packageId, candidate.manifest, appUrl.publicUrl);
      operation = this.store.advanceAppUpdate({ instanceId: instance.id, operationId, stage: 'candidate-healthy' });
      lastDurableStage = 'candidate-healthy';
      onStage('finish');

      const rollbackSafe = candidate.manifest.update?.rollback === 'safe';
      // The revision names the images the outgoing package was built into, which
      // is the only thing standing between an updated app and a copy of every
      // image it has ever run.
      const promoted = await this.agent.promotePackageUpdate({
        candidateDigest: candidate.packageDigest,
        expectedInstalledDigest: instance.packageDigest,
        installedSourceRevision: instance.sourceRevision,
        instanceId: instance.id,
        packageId,
        rollbackSafe,
      });
      snapshotPromoted = true;
      operation = this.store.advanceAppUpdate({ instanceId: instance.id, operationId, stage: 'snapshot-promoted' });
      lastDurableStage = 'snapshot-promoted';
      operation = this.store.completeAppUpdate({
        applied: appliedAfterUpdate(candidateProjections, homepageWasApplied),
        at: this.now().toISOString(),
        config: addedConfig,
        folders: addedFolders,
        instance: {
          categorySnapshot: candidate.manifest.category,
          displayNameSnapshot: candidate.manifest.name,
          manifestDigest: digestFor(candidate.manifest),
          packageDigest: candidate.packageDigest,
          packageVersion: candidate.manifest.version,
          privacy: candidatePrivacy,
          source: candidate.source,
        },
        instanceId: instance.id,
        operationId,
        platformRevision: this.apps.platformRevision,
        snapshotPath: promoted.snapshotPath,
      });
      this.apps.dropRetiredConfig(instance, this.apps.retiredConfigKeys({ from: installedPackage.manifest, to: candidate.manifest }));
      // Reconciled after the commit on purpose: reapplying a consumer renders
      // from the installed snapshot, and only after completeAppUpdate is that the
      // runtime that is actually serving. Run before the commit,
      // this call painted the outgoing compose back over the just-activated
      // candidate. A relationship that fails here is reported on its
      // integration row and in this result; it never un-happens the committed
      // update, so failures must not reach the catch below.
      let integrations = [];
      try {
        integrations = await this.apps.reconcilePackageIntegrations(packageId, requestContext);
      } catch (reconcileError) {
        integrations = [{ errorCode: reconcileError.code || 'APP_INTEGRATION_REAPPLY_FAILED', status: 'failed' }];
      }
      const homepage = await this.apps.refreshHomepageWidget(packageId, requestContext.homepageService, requestContext);
      return { activated, built, comparison, homepage, integrations, operation, promoted, staged };
    } catch (caught) {
      // A rollback that fails replaces the error but not the reason: the record
      // keeps why the update failed and then why the restore did, in that order.
      let error = caught;
      const failedBecause = (failure) => [failure.message, ...(Array.isArray(failure.details) ? failure.details : [])];
      if (activatedRuntimes && !snapshotPromoted) {
        try {
          await this.agent.rollbackPackageUpdate(activatedRuntimes);
        } catch (rollbackError) {
          error = new AppPackageServiceError(
            'APP_UPDATE_ROLLBACK_FAILED',
            'The app update failed and the previous runtime could not be restored. Recovery is required.',
            502,
          );
          error.cause = rollbackError;
          error.details = [...failedBecause(caught), 'Restoring the previous version then failed too:', ...failedBecause(rollbackError)];
        }
      }
      let recoveryState = 'none';
      if (operationId) {
        recoveryState = snapshotPromoted
          ? 'commit-required'
          : String(error.code || '').endsWith('ROLLBACK_FAILED')
            ? 'rollback-required'
            : 'none';
        this.store.failAppUpdate({
          at: this.now().toISOString(),
          instanceId: instance.id,
          operationId,
          recoveryState,
          stage: lastDurableStage ? `${lastDurableStage}-failed` : 'candidate-stage-failed',
          ...buildOperationDiagnostics(error, { fallbackCode: 'APP_UPDATE_STAGE_FAILED', secrets }),
        });
      }
      // Collected secret files are deleted only when nothing can still need
      // them: a promoted-but-uncommitted candidate runs against them right now,
      // and a pending rollback rebuilds the candidate runtime it must tear down
      // from them. Recovery discards them itself once it resolves the state.
      if (recoveryState === 'none') this.apps.discardCollectedSecrets(instance.id, addedConfig);
      if (error instanceof AppPackageServiceError) throw error;
      throw new AppPackageServiceError(error.code || 'APP_UPDATE_STAGE_FAILED', error.message || 'The app update could not be staged.', error.statusCode || 502);
    } finally { candidate?.cleanup?.(); }
  }
}

module.exports = { AppUpdateService };
