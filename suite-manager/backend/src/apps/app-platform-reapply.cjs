const { appAgentPlatformRevisionOf } = require('../../../../shared/app-agent-contract.cjs');
const { requestContextForPackage } = require('./app-package-internals.cjs');

const RUNTIME_KINDS = ['compose', 'caddy', 'health'];
// An update restarts Suite Manager and the agents one after another, so the agent may still be the old one.
const AGENT_WAIT = { attempts: 300, intervalMs: 2000 };

// The agent's platform revision is the commit it runs from, so an app whose
// containers were last applied by another one carries wiring the running
// platform did not derive. This re-applies those, one app at a time, at start,
// once the agent runs the same commit as this Suite Manager.
class AppPlatformReapply {
  constructor({ apps, platformRevision = null, agentWait = AGENT_WAIT, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), updateState = null }) {
    this.apps = apps;
    this.platformRevision = platformRevision;
    this.updateState = updateState;
    this.agentWait = agentWait;
    this.sleep = sleep;
    this.current = null;
  }

  // What the Updates screen polls while the apps come back; null until a start has asked.
  progress() {
    return this.current && { queue: this.current.queue, state: this.current.state };
  }

  get lastResult() {
    return this.current?.result ?? null;
  }

  // Never throws: the Updates screen holds while this is running, so any ending must be a result.
  async run(requestContext = {}, options = {}) {
    const startedAt = this.apps.now().toISOString();
    const current = { queue: [], result: null, state: 'running' };
    this.current = current;
    try {
      return await this.reapplyStale(current, requestContext, startedAt, options);
    } catch (error) {
      return this.finish(current, { apps: [], reason: error.message, startedAt, status: 'partial' });
    }
  }

  async reapplyStale(current, requestContext, startedAt, { onApp = () => {} }) {
    const report = (queue) => { current.queue = queue; onApp(queue); };
    const revision = this.platformRevision;
    if (!revision) return this.finish(current, { apps: [], reason: 'MOS could not read which version it runs, so it cannot tell whether the app agent runs the same one. Your apps keep running as they were, and MOS tries again when it next starts.', startedAt, status: 'skipped' });
    const stale = this.apps.store.getAppInstances().filter((instance) => instance.status === 'installed' && this.appliedByAnotherPlatform(instance, revision));
    if (!stale.length) return this.finish(current, { apps: [], platformRevision: revision, startedAt, status: 'nothing' });
    if (await this.updateCutOff()) return this.finish(current, { apps: [], reason: 'The last MOS update did not finish. Once it does, by itself or with Finish update, your apps are brought onto this version.', startedAt, status: 'skipped' });
    if (!await this.agentOnThisPlatform()) return this.finish(current, { apps: [], reason: 'The app agent did not come back on this version of MOS. Your apps keep running as they were, and MOS tries again when it next starts.', startedAt, status: 'skipped' });

    const outcomes = await this.apps.applyRuntimesInTurn(stale, {
      apply: (instance) => this.reapply(instance, requestContext),
      onApp: report,
    });
    const reapplied = outcomes.filter(({ error, skipped }) => !error && !skipped).map(({ instance }) => instance.id);
    // Each its own failure, so one broken link never hides how every app came back.
    const followUps = [];
    for (const relationship of this.apps.store.getAppIntegrations()) {
      if (relationship.status === 'removed') continue;
      if (reapplied.includes(relationship.consumerInstanceId) || reapplied.includes(relationship.providerInstanceId)) {
        const consumerApplied = reapplied.includes(relationship.consumerInstanceId);
        const result = await this.apps.reapplyIntegrationRelationship(relationship, requestContext, { consumerApplied }).catch(() => ({ status: 'failed' }));
        if (result.status === 'failed') followUps.push(`${this.connectionName(relationship)} could not be connected again.`);
      }
    }
    if (reapplied.length) await this.apps.reconcileHomepageUrls(requestContext.homepageService, requestContext).catch((error) => followUps.push(`Homepage: ${error.message}`));

    const apps = outcomes.map(({ error, instance, skipped }) => ({
      name: instance.displayNameSnapshot || instance.packageId,
      packageId: instance.packageId,
      state: error ? 'failed' : skipped ? 'skipped' : 'done',
      ...(error ? { error: error.code || error.message } : {}),
      ...(skipped ? { reason: skipped } : {}),
    }));
    const failed = apps.some((app) => app.state === 'failed') || followUps.length > 0;
    return this.finish(current, { apps, platformRevision: revision, startedAt, status: failed ? 'partial' : 'applied', ...(followUps.length ? { reason: followUps.join(' ') } : {}) });
  }

  // A running update restarts Suite Manager before it has finished, so its end is
  // awaited. One a reboot cut off is left to Finish update, whose restart re-applies
  // the apps once the host is reconciled. An update agent that cannot say counts as finished.
  async updateCutOff() {
    if (!this.updateState) return false;
    for (let attempt = 1; ; attempt += 1) {
      const state = await Promise.resolve(this.updateState()).catch(() => null);
      const running = ['queued', 'running'].includes(state?.currentJob?.status);
      if (!running) return state?.unfinished === true;
      if (attempt >= this.agentWait.attempts) return false;
      await this.sleep(this.agentWait.intervalMs);
    }
  }

  // An agent that names no revision predates this one, so it is still waiting for its restart.
  async agentOnThisPlatform() {
    for (let attempt = 1; ; attempt += 1) {
      const status = await Promise.resolve(this.apps.agent.status?.()).catch(() => null);
      if (appAgentPlatformRevisionOf(status) === this.platformRevision) return true;
      if (attempt >= this.agentWait.attempts) return false;
      await this.sleep(this.agentWait.intervalMs);
    }
  }

  // An app applied by a platform that cannot be named is applied again; one never
  // applied has no containers to bring over, and starts when the owner starts it.
  appliedByAnotherPlatform(instance, revision) {
    const applied = new Map(this.apps.store.getAppAppliedRuntime(instance.id).map((row) => [row.kind, row]));
    if (!applied.has('compose')) return false;
    return RUNTIME_KINDS.some((kind) => applied.get(kind)?.platformRevision !== revision);
  }

  // The queue is taken once and runs for minutes, so the owner may have uninstalled or restarted an app before its turn.
  async reapply(instance, requestContext) {
    const now = this.apps.store.getAppInstances().find((item) => item.id === instance.id);
    if (now?.status !== 'installed') return { skipped: 'It was uninstalled or turned off before its turn.' };
    if (!this.appliedByAnotherPlatform(now, this.platformRevision)) return { status: 'applied' };
    const paused = await this.apps.pausedDriveReason(instance.packageId);
    if (paused) return { skipped: paused };
    try {
      return await this.apps.limiter.runExclusive(instance.packageId, () => this.apps.applyPackageRuntime(instance.packageId, requestContextForPackage(instance.packageId, requestContext)));
    } catch (error) {
      if (error?.code === 'APP_OPERATION_IN_PROGRESS') return { skipped: 'You were changing it at the same time, which brings it onto this version.' };
      throw error;
    }
  }

  connectionName(relationship) {
    const nameOf = (id) => {
      const instance = this.apps.store.getAppInstances().find((item) => item.id === id);
      return instance?.displayNameSnapshot || instance?.packageId || 'an app';
    };
    return `${nameOf(relationship.consumerInstanceId)} and ${nameOf(relationship.providerInstanceId)}`;
  }

  finish(current, result) {
    current.result = { ...result, finishedAt: this.apps.now().toISOString() };
    current.state = result.status === 'partial' ? 'partial' : 'done';
    return current.result;
  }
}

module.exports = { AppPlatformReapply };
