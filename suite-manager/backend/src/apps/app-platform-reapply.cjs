const { appAgentPlatformRevisionOf } = require('../../../../shared/app-agent-contract.cjs');
const { requestContextForPackage } = require('./app-package-internals.cjs');

const RUNTIME_KINDS = ['compose', 'caddy', 'health'];

// The agent's platform revision is the commit it runs from, so an app whose
// containers were last applied by another one carries wiring the running
// platform did not derive. This re-applies those, one app at a time, at start.
class AppPlatformReapply {
  constructor({ apps }) {
    this.apps = apps;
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
    const status = await Promise.resolve(this.apps.agent.status?.()).catch(() => null);
    if (!status) return this.finish(current, { apps: [], reason: 'The app agent did not answer.', startedAt, status: 'skipped' });

    const revision = appAgentPlatformRevisionOf(status);
    const stale = this.apps.store.getAppInstances().filter((instance) => instance.status === 'installed' && this.appliedByAnotherPlatform(instance, revision));
    const outcomes = await this.apps.applyRuntimesInTurn(stale, {
      apply: (instance) => this.reapply(instance, requestContext),
      onApp: report,
    });
    const reapplied = outcomes.filter(({ error, skipped }) => !error && !skipped).map(({ instance }) => instance.id);
    for (const relationship of this.apps.store.getAppIntegrations()) {
      if (relationship.status === 'removed') continue;
      if (reapplied.includes(relationship.consumerInstanceId) || reapplied.includes(relationship.providerInstanceId)) {
        await this.apps.reapplyIntegrationRelationship(relationship, requestContext);
      }
    }
    if (reapplied.length) await this.apps.reconcileHomepageUrls(requestContext.homepageService, requestContext);

    const apps = outcomes.map(({ error, instance, skipped }) => ({
      name: instance.displayNameSnapshot || instance.packageId,
      packageId: instance.packageId,
      state: error ? 'failed' : skipped ? 'skipped' : 'done',
      ...(error ? { error: error.code || error.message } : {}),
      ...(skipped ? { reason: skipped } : {}),
    }));
    const failed = apps.some((app) => app.state === 'failed');
    return this.finish(current, { apps, platformRevision: revision, startedAt, status: !apps.length ? 'nothing' : failed ? 'partial' : 'applied' });
  }

  // Unknown never matches: an app applied by a platform that cannot be named, or
  // under an agent that cannot name itself, is applied again.
  appliedByAnotherPlatform(instance, revision) {
    const applied = new Map(this.apps.store.getAppAppliedRuntime(instance.id).map((row) => [row.kind, row]));
    return revision === null || RUNTIME_KINDS.some((kind) => applied.get(kind)?.platformRevision !== revision);
  }

  async reapply(instance, requestContext) {
    const paused = await this.apps.pausedDriveReason(instance.packageId);
    if (paused) return { skipped: paused };
    return this.apps.limiter.runExclusive(instance.packageId, () => this.apps.applyPackageRuntime(instance.packageId, requestContextForPackage(instance.packageId, requestContext)));
  }

  finish(current, result) {
    current.result = { ...result, finishedAt: this.apps.now().toISOString() };
    current.state = result.status === 'partial' ? 'partial' : 'done';
    return current.result;
  }
}

module.exports = { AppPlatformReapply };
