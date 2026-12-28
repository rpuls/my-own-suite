const { requestAgent } = require('../agent-request.cjs');

// How long a read the screens wait on may take before the agent counts as stuck.
const APP_AGENT_TIMEOUT_MS = 180_000;
// A change waits for as long as the agent works on it. Every step the agent takes has
// a limit of its own, so it always answers; a limit here could only hang up on work
// still under way and leave the app half changed.
const UNTIL_ANSWERED = { timeoutMs: 0 };

class AppAgentClient {
  constructor({ socketPath = process.env.MOS_APP_AGENT_SOCKET || '/run/mos-app-agent/agent.sock', timeoutMs = APP_AGENT_TIMEOUT_MS } = {}) {
    this.socketPath = socketPath;
    this.timeoutMs = timeoutMs;
  }

  async request(method, requestPath, body, { timeoutMs = this.timeoutMs } = {}) {
    const answer = await requestAgent({ body, method, path: requestPath, socketPath: this.socketPath, timeoutMs }).catch((error) => {
      throw Object.assign(new Error(error.timedOut ? 'The app runtime system agent did not answer in time.' : 'App runtime system agent is unavailable.', { cause: error }), {
        code: error.timedOut ? 'APP_AGENT_TIMEOUT' : 'APP_AGENT_UNAVAILABLE',
        statusCode: 503,
      });
    });
    if (answer.ok) return answer.body;
    throw Object.assign(new Error(answer.body.error || 'App runtime agent rejected the operation.'), {
      code: answer.body.code || 'APP_AGENT_REJECTED',
      details: answer.body.details || [],
      ...(Number.isInteger(answer.body.port) ? { port: answer.body.port } : {}),
      statusCode: answer.statusCode,
    });
  }

  status() { return this.request('GET', '/v1/status'); }
  storageInventory() { return this.request('GET', '/v1/storage/inventory'); }
  storageUsage() { return this.request('GET', '/v1/storage/usage'); }
  containerStates() { return this.request('GET', '/v1/apps/containers'); }
  ejectDrive(input) { return this.request('POST', '/v1/storage/eject', input, UNTIL_ANSWERED); }
  useDrive(input) { return this.request('POST', '/v1/storage/use', input, UNTIL_ANSWERED); }
  forgetDrive(input) { return this.request('POST', '/v1/storage/forget', input, UNTIL_ANSWERED); }
  openDrive(input) { return this.request('POST', '/v1/storage/open', input, UNTIL_ANSWERED); }
  renameStorage(input) { return this.request('POST', '/v1/storage/rename', input, UNTIL_ANSWERED); }
  testShare(input) { return this.request('POST', '/v1/storage/shares/test', input); }
  saveShare(input) { return this.request('POST', '/v1/storage/shares', input, UNTIL_ANSWERED); }
  formatInstallerStick(input) { return this.request('POST', '/v1/storage/format-installer', input, UNTIL_ANSWERED); }
  filesCreateFolder(input) { return this.request('POST', '/v1/files/folder', input, UNTIL_ANSWERED); }
  filesRename(input) { return this.request('POST', '/v1/files/rename', input, UNTIL_ANSWERED); }
  filesMove(input) { return this.request('POST', '/v1/files/move', input, UNTIL_ANSWERED); }
  filesDelete(input) { return this.request('POST', '/v1/files/delete', input, UNTIL_ANSWERED); }
  filesUploadOffset(input) { return this.request('POST', '/v1/files/upload/offset', input, UNTIL_ANSWERED); }
  filesUploadAppend(input) { return this.request('POST', '/v1/files/upload/append', input, UNTIL_ANSWERED); }
  filesUploadFinish(input) { return this.request('POST', '/v1/files/upload/finish', input, UNTIL_ANSWERED); }
  filesUploadCancel(input) { return this.request('POST', '/v1/files/upload/cancel', input, UNTIL_ANSWERED); }
  apply(input) { return this.request('POST', '/v1/apps/apply', input, UNTIL_ANSWERED); }
  startsInProgress() { return this.request('GET', '/v1/apps/starting'); }
  cancelStart(input) { return this.request('POST', '/v1/apps/start/cancel', input, UNTIL_ANSWERED); }
  waitForAddress(input) { return this.request('POST', '/v1/apps/address', input, UNTIL_ANSWERED); }
  checkHealth(input) { return this.request('POST', '/v1/apps/check-health', input); }
  claim(input) { return this.request('POST', '/v1/apps/claim', input, UNTIL_ANSWERED); }
  aiToken(input) { return this.request('POST', '/v1/apps/ai-token', input, UNTIL_ANSWERED); }
  connectNetwork(input) { return this.request('POST', '/v1/apps/connect-network', input, UNTIL_ANSWERED); }
  snapshotPackage(input) { return this.request('POST', '/v1/apps/snapshot', input, UNTIL_ANSWERED); }
  snapshotExternalPackage(input) { return this.request('POST', '/v1/apps/snapshot-external', input, UNTIL_ANSWERED); }
  stagePackageUpdate(input) { return this.request('POST', '/v1/apps/update/stage', input, UNTIL_ANSWERED); }
  buildPackageUpdate(input) { return this.request('POST', '/v1/apps/update/build', input, UNTIL_ANSWERED); }
  activatePackageUpdate(input) { return this.request('POST', '/v1/apps/update/activate', input, UNTIL_ANSWERED); }
  rollbackPackageUpdate(input) { return this.request('POST', '/v1/apps/update/rollback', input, UNTIL_ANSWERED); }
  promotePackageUpdate(input) { return this.request('POST', '/v1/apps/update/promote', input, UNTIL_ANSWERED); }
  stop(input) { return this.request('POST', '/v1/apps/stop', input, UNTIL_ANSWERED); }
  remove(input) { return this.request('POST', '/v1/apps/remove', input, UNTIL_ANSWERED); }
  reclaimOrphanedRuntime(input) { return this.request('POST', '/v1/apps/reclaim-orphaned', input, UNTIL_ANSWERED); }
}

module.exports = { APP_AGENT_TIMEOUT_MS, AppAgentClient };
