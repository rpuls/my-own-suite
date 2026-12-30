#!/usr/bin/env node

const path = require('node:path');

const { routeTable, serveOnSocket } = require('../lib/agent-server.cjs');
const { AppAgentCore, AppRuntimeError } = require('./agent-core.cjs');
const { AppApplyError, SystemAppAdapter } = require('./system-adapter.cjs');
const { CodedError } = require('../../shared/coded-error.cjs');
const { AiTunnel, aiTunnelRoutes } = require('./ai-tunnel.cjs');
const { DriveFiles, filesRoutes } = require('./files.cjs');
const { StorageError } = require('./storage.cjs');
const { TerminalAccess, terminalAccessRoutes } = require('./terminal-access.cjs');

const socketPath = process.env.MOS_APP_AGENT_SOCKET || '/run/mos-app-agent/agent.sock';
const STORAGE_WATCH_INTERVAL_MS = 60_000;
const SIGN_IN_WATCH_INTERVAL_MS = 10_000;
const adapter = new SystemAppAdapter({ runtimeDir: path.dirname(socketPath) });
const core = new AppAgentCore(adapter);
const files = new DriveFiles({ execute: adapter.execute, executeCapture: adapter.executeCapture, registry: adapter.storage.registry });

const server = routeTable({
  'GET /v1/status': () => core.status(),
  'GET /v1/storage/inventory': () => core.storageInventory(),
  'GET /v1/storage/usage': () => core.storageUsage(),
  'GET /v1/apps/containers': () => core.containerStates(),
  'POST /v1/storage/eject': (body) => core.ejectDrive(body),
  'POST /v1/storage/use': (body) => core.useDrive(body),
  'POST /v1/storage/open': (body) => core.openDrive(body),
  'POST /v1/storage/forget': (body) => core.forgetDrive(body),
  'POST /v1/storage/rename': (body) => core.renameStorage(body),
  'POST /v1/storage/format-installer': (body) => core.formatInstallerStick(body),
  'POST /v1/storage/shares/test': (body) => core.testShare(body),
  'POST /v1/storage/shares': (body) => core.saveShare(body),
  ...filesRoutes(files),
  ...aiTunnelRoutes(new AiTunnel({ execute: adapter.execute })),
  ...terminalAccessRoutes(new TerminalAccess({ execute: adapter.execute })),
  'POST /v1/apps/apply': (body) => core.apply(body),
  'GET /v1/apps/starting': () => core.startsInProgress(),
  'POST /v1/apps/start/cancel': (body) => core.cancelStart(body),
  'POST /v1/apps/address': (body) => core.waitForAddress(body),
  'POST /v1/apps/check-health': (body) => core.checkHealth(body),
  'POST /v1/apps/claim': (body) => core.claim(body),
  'POST /v1/apps/ai-token': (body) => core.aiToken(body),
  'POST /v1/apps/connect-network': (body) => core.connectNetwork(body),
  'POST /v1/apps/snapshot': (body) => core.snapshotPackage(body),
  'POST /v1/apps/snapshot-external': (body) => core.snapshotExternalPackage(body),
  'POST /v1/apps/update/stage': (body) => core.stagePackageUpdate(body),
  'POST /v1/apps/update/build': (body) => core.buildPackageUpdate(body),
  'POST /v1/apps/update/activate': (body) => core.activatePackageUpdate(body),
  'POST /v1/apps/update/rollback': (body) => core.rollbackPackageUpdate(body),
  'POST /v1/apps/update/promote': (body) => core.promotePackageUpdate(body),
  'POST /v1/apps/stop': (body) => core.stop(body),
  'POST /v1/apps/remove': (body) => core.remove(body),
  'POST /v1/apps/reclaim-orphaned': (body) => core.reclaimOrphanedRuntime(body),
}, {
  bodyLimit: 64 * 1024,
  failure(error, { body }) {
    const known = error instanceof AppRuntimeError || error instanceof AppApplyError || error instanceof StorageError || (error instanceof CodedError && Number.isInteger(error.statusCode));
    // The details can quote a container's command line, so only the app, code, sentence and port reach
    // the journal. A health check is a wait its caller repeats, so its misses are left out.
    if (error instanceof AppApplyError && error.code !== 'APP_HEALTH_FAILED') {
      const app = /^[a-z0-9][a-z0-9-]{0,63}$/u.test(String(body?.packageId)) ? ` ${body.packageId}` : '';
      process.stdout.write(`[mos-app-agent] apply failed${app}: ${error.code}${Number.isInteger(error.port) ? ` port ${error.port}` : ''}: ${error.message}\n`);
    }
    return {
      payload: {
        code: known ? error.code : 'APP_RUNTIME_APPLY_FAILED',
        details: Array.isArray(error.details) ? error.details : [],
        error: known ? error.message : 'The app runtime operation failed.',
        ...(known && Number.isInteger(error.port) ? { port: error.port } : {}),
      },
      statusCode: known ? error.statusCode : 502,
    };
  },
});

// Repair any promotion a crash interrupted before accepting requests, so no
// operation can ever observe an instance with its installed snapshot missing.
adapter.sweepInterruptedPromotions()
  .then((repaired) => { if (repaired) process.stdout.write(`[mos-app-agent] repaired ${repaired} interrupted snapshot promotion(s)\n`); })
  .catch(() => {})
  .then(() => adapter.syncPausedPages())
  .then(() => void files.sweepAll())
  .then(() => serveOnSocket(server, { name: 'mos-app-agent', socketPath }))
  .then(() => {
    // After serving, so a managed update's health wait never waits on apps restarting.
    adapter.reopenOutdatedMounts().catch(() => {});
    // A record this MOS cannot read refuses requests by name; it must not end the agent.
    const reportFailure = (error) => process.stderr.write(`[mos-app-agent] ${error.message}\n`);
    const watchStorage = () => {
      void adapter.reconnectShares().catch(reportFailure);
      void adapter.holdReadOnlyWriters().catch(reportFailure);
    };
    watchStorage();
    setInterval(watchStorage, STORAGE_WATCH_INTERVAL_MS);
    setInterval(() => void adapter.closeSharesRefusingSignIn().catch(reportFailure), SIGN_IN_WATCH_INTERVAL_MS);
  });
