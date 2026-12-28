const { CodedError } = require('../../../../shared/coded-error.cjs');
const { AppJobs } = require('./app-jobs.cjs');

const START_CANCELLED = 'APP_START_CANCELLED';

// A freshly started app can be healthy a moment before it accepts its first account.
const ACCOUNT_ATTEMPTS = 12;
const ACCOUNT_RETRY_MS = 5_000;
const ACCOUNT_RETRYABLE = new Set(['APP_ACCOUNT_NOT_READY', 'APP_AGENT_TIMEOUT', 'APP_AGENT_UNAVAILABLE']);

// An install that ends with the app started but missing from Homepage is the
// failure a page-driven install used to leave behind.
class AppInstallJobs extends AppJobs {
  constructor({ addToHomepage, cancelStart, claimAccount, claimWork, logger = null, now, pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), prepare, progressOf, start, waitForAddress }) {
    super({ busyMessage: 'This app is already being installed.', cancelledCode: START_CANCELLED, claimWork, failureCode: 'APP_INSTALL_FAILED', failureEvent: 'app-install-failed', logger, now });
    this.addToHomepage = addToHomepage;
    this.cancelStart = cancelStart;
    this.claimAccount = claimAccount;
    this.pause = pause;
    this.prepare = prepare;
    this.progressOf = progressOf;
    this.start = start;
    this.waitForAddress = waitForAddress;
  }

  // `account` is the sign-in's password, held only by this job until the account step ends.
  begin(packageId, { account = null, config = {}, drive = null, showOnHomepage = false } = {}) {
    return super.begin(packageId, { account, config, drive, showOnHomepage });
  }

  // The job as the page sees it, with `start`, what the app agent reports doing for this
  // app right now. An install Suite Manager lost in a restart while the agent still runs it
  // is followed from that alone, and refuses a second install until the agent lets go.
  view(packageId, { adoptable = false, start = null }) {
    const held = this.jobs.get(packageId);
    if (held?.adopted && !start) this.jobs.delete(packageId);
    if (!this.jobs.has(packageId) && start && adoptable) {
      const startedAt = new Date(this.now() - start.seconds * 1000).toISOString();
      this.jobs.set(packageId, { adopted: true, error: null, notice: null, startedAt, status: 'running', steps: [{ id: 'runtime', startedAt, status: 'running' }] });
    }
    const job = this.get(packageId);
    const runtime = job?.steps.find((step) => step.id === 'runtime');
    if (start && runtime?.status === 'running') runtime.wait = start;
    return job;
  }

  // Only the wait for the app to answer can be stopped; the agent refuses it at any other point.
  async cancel(packageId) {
    const job = this.jobs.get(packageId);
    if (job?.status !== 'running' || job.steps.find((step) => step.id === 'runtime')?.status !== 'running') {
      throw new CodedError('APP_START_NOT_CANCELLABLE', 'This install is not waiting for the app to start.', { statusCode: 409 });
    }
    await this.cancelStart(packageId);
    if (job.adopted) this.jobs.delete(packageId);
    else await this.runs.get(packageId);
    return this.get(packageId);
  }

  stepsFor({ account, showOnHomepage }) {
    return ['prepare', 'runtime', ...(account ? ['account'] : []), 'address', ...(showOnHomepage ? ['homepage'] : []), 'ready'];
  }

  async perform(packageId, input, mark) {
    const { config, drive, showOnHomepage } = input;
    try {
      mark('prepare', 'running');
      const skipPrepare = this.progressOf(packageId).installed;
      await this.prepare(packageId, { config, drive });
      mark('prepare', skipPrepare ? 'skipped' : 'complete');

      mark('runtime', 'running');
      const skipRuntime = this.progressOf(packageId).runtimeApplied;
      if (!skipRuntime) await this.start(packageId);
      mark('runtime', skipRuntime ? 'skipped' : 'complete');

      if (input.account) {
        mark('account', 'running');
        await this.claimWithRetries(packageId, input.account);
        mark('account', 'complete');
      }
    } finally {
      input.account = null;
    }

    // A late address is not a failed install: the app runs, and Caddy keeps asking for the certificate.
    mark('address', 'running');
    const address = await this.waitForAddress(packageId);
    mark('address', 'complete');

    if (showOnHomepage) {
      mark('homepage', 'running');
      const skipHomepage = this.progressOf(packageId).homepageApplied;
      if (!skipHomepage) await this.addToHomepage(packageId);
      mark('homepage', skipHomepage ? 'skipped' : 'complete');
    }

    mark('ready', 'complete');
    if (address.status === 'ready') return {};
    return { notice: addressNotice(address), resolved: this.addressOpens(packageId) };
  }

  async claimWithRetries(packageId, account) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.claimAccount(packageId, account);
      } catch (error) {
        if (attempt >= ACCOUNT_ATTEMPTS || !ACCOUNT_RETRYABLE.has(error?.code)) throw error;
        await this.pause(ACCOUNT_RETRY_MS);
      }
    }
  }

  async addressOpens(packageId) {
    for (let round = 0; round < ADDRESS_FOLLOW_UP_ROUNDS; round += 1) {
      if ((await this.waitForAddress(packageId)).status === 'ready') return true;
    }
    return false;
  }
}

// Each round is the agent's own five-minute wait, so the notice is rechecked for half an hour.
const ADDRESS_FOLLOW_UP_ROUNDS = 6;

function addressNotice({ awaiting, lastProbe, publicUrl }) {
  const host = new URL(publicUrl).host;
  const message = awaiting === 'certificate'
    ? `${host} does not open yet because its certificate has not arrived. The app is installed and running, and the address opens as soon as the certificate does; MOS keeps asking for it.`
    : `${host} did not load within five minutes, although the app itself is installed and running. MOS keeps checking.`;
  return { detail: `Last attempt on ${host}: ${lastProbe}`, message };
}

module.exports = { AppInstallJobs };
