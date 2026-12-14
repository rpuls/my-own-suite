'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');

const { readSecretValue, secretFilePath, writeSecretFile } = require('../apps/app-package-internals.cjs');
const { APP_ROUTE, hashToken, newClientToken } = require('./ai-connections-service.cjs');

const ASSISTANT_TOKEN_KEY = 'assistant-token';

// One assistant per installed app whose package declares `assistant`. The token's
// one home is the app's secret file; the client row holds only its hash, and goes
// with the instance when the app is uninstalled.
class AppAssistants {
  constructor({ aiStore, appPackages, mcpUrl, now = () => new Date(), secretDir, store }) {
    this.aiStore = aiStore;
    this.appPackages = appPackages;
    this.mcpUrl = mcpUrl;
    this.now = now;
    this.secretDir = secretDir;
    this.store = store;
    this.manifests = new Map();
  }

  manifestOf(instance) {
    const cacheKey = `${instance.id}:${instance.packageDigest}`;
    if (!this.manifests.has(cacheKey)) this.manifests.set(cacheKey, this.appPackages.installedPackageFor(instance).manifest);
    return this.manifests.get(cacheKey);
  }

  declared(instance, manifest = null) {
    try {
      const { assistant } = manifest || this.manifestOf(instance);
      return assistant && typeof assistant === 'object' && !Array.isArray(assistant) ? assistant : null;
    } catch {
      return null;
    }
  }

  tokenOf(instance) {
    const target = secretFilePath(this.secretDir, instance.id, ASSISTANT_TOKEN_KEY);
    if (!fs.existsSync(target)) writeSecretFile(this.secretDir, instance.id, ASSISTANT_TOKEN_KEY, newClientToken());
    return readSecretValue(this.secretDir, target);
  }

  // A restored backup can carry a secret file and a row that moved apart; the file wins.
  ensureClient(instance, manifest = null) {
    const tokenHash = hashToken(this.tokenOf(instance));
    const existing = this.aiStore.clientByInstanceId(instance.id);
    if (existing) {
      if (this.aiStore.tokenHashOf(existing.id) !== tokenHash) this.aiStore.replaceClientToken({ id: existing.id, issuedUrl: this.mcpUrl(), tokenHash });
      return existing;
    }
    const { name } = manifest || this.manifestOf(instance);
    const id = crypto.randomUUID();
    this.aiStore.createClient({
      at: this.now().toISOString(),
      id,
      instanceId: instance.id,
      issuedUrl: this.mcpUrl(),
      name: instance.displayNameSnapshot || name || instance.packageId,
      preset: APP_ROUTE,
      route: APP_ROUTE,
      tokenHash,
    });
    return this.aiStore.clientById(id);
  }

  // The ${mcp.*} values for one app's runtime: all of them, or none. An update names
  // the manifest it moves to, since the instance still points at the installed one.
  templateValues(packageId, { manifest = null } = {}) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance || !this.declared(instance, manifest)) return new Map();
    const url = this.mcpUrl();
    if (!url) return new Map();
    if (!this.ensureClient(instance, manifest).enabled) return new Map();
    return new Map([
      ['enabled', 'true'],
      ['token', this.tokenOf(instance)],
      ['url', url],
    ]);
  }

  // The caller restarts the app, which is what hands it the new token.
  rotate(packageId) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance || !this.declared(instance)) return false;
    const token = newClientToken();
    writeSecretFile(this.secretDir, instance.id, ASSISTANT_TOKEN_KEY, token);
    this.ensureClient(instance);
    return true;
  }

  // Rows for every installed app that declares `assistant`, and none for one whose
  // update dropped it. An app whose package cannot be read is left as it is.
  reconcile() {
    for (const instance of this.store.getAppInstances()) {
      let manifest;
      try { manifest = this.manifestOf(instance); } catch { continue; }
      if (this.declared(instance, manifest)) {
        this.ensureClient(instance, manifest);
        continue;
      }
      const stale = this.aiStore.clientByInstanceId(instance.id);
      if (stale) {
        this.aiStore.deleteClient(stale.id);
        fs.rmSync(secretFilePath(this.secretDir, instance.id, ASSISTANT_TOKEN_KEY), { force: true });
      }
    }
  }
}

module.exports = { ASSISTANT_TOKEN_KEY, AppAssistants };
