const crypto = require('node:crypto');
const fs = require('node:fs');

const { CodedError } = require('../../../../shared/coded-error.cjs');
const { baseHostOf } = require('../../../../shared/suite-address.cjs');
const { readSecretValue, secretFilePath, writeSecretFile } = require('../apps/app-package-internals.cjs');
const { parseNamespacedPackageId } = require('../apps/package-contracts.cjs');

const OIDC_PATH = '/oidc';
const CLIENT_SECRET_KEY = 'oidc-client-secret';
const TOKEN_AUTH_METHODS = new Set(['client_secret_basic', 'client_secret_post']);
// The provider's own routes, for apps that speak plain OAuth 2 and cannot read discovery.
const ENDPOINT_PATHS = { authorizationEndpoint: '/auth', tokenEndpoint: '/token', userinfoEndpoint: '/me' };

function issuerOf(address) {
  return `${address.scheme === 'https' ? 'https' : 'http'}://${address.host}${OIDC_PATH}`;
}

// Every name the app answers on: its route hosts under the recorded base and,
// while there is one, the Easy Door base the agent serves them on as well.
function appOrigins({ address, easyDoorBase, routeHosts }) {
  const scheme = address.scheme === 'https' ? 'https' : 'http';
  const bases = [...new Set([baseHostOf(address), easyDoorBase].filter(Boolean))];
  return routeHosts.flatMap((host) => bases.map((base) => `${scheme}://${host}.${base}`));
}

function clientMetadata({ clientId, clientName, clientSecret, oidc, origins }) {
  const paths = Array.isArray(oidc.redirectPaths) ? oidc.redirectPaths : [];
  return {
    client_id: clientId,
    client_name: clientName,
    client_secret: clientSecret,
    client_uri: origins[0] ? `${origins[0]}/` : undefined,
    grant_types: ['authorization_code'],
    post_logout_redirect_uris: origins.map((origin) => `${origin}/`),
    redirect_uris: origins.flatMap((origin) => paths.map((path) => `${origin}${path}`)),
    response_types: ['code'],
    token_endpoint_auth_method: TOKEN_AUTH_METHODS.has(oidc.tokenEndpointAuthMethod) ? oidc.tokenEndpointAuthMethod : 'client_secret_basic',
  };
}

// One sign-in client per installed app whose package declares `oidc`, derived on
// every lookup so an install, a toggle or a move of the address needs no restart.
class OidcClients {
  constructor({ appPackages, easyDoorBase = () => null, forgetClient = () => {}, secretDir, store, subject, suiteAddress }) {
    this.appPackages = appPackages;
    this.easyDoorBase = easyDoorBase;
    this.forgetClient = forgetClient;
    this.secretDir = secretDir;
    this.store = store;
    this.subject = subject;
    this.suiteAddress = suiteAddress;
    this.manifests = new Map();
  }

  issuer() {
    return issuerOf(this.suiteAddress.read());
  }

  manifestOf(instance) {
    const cacheKey = `${instance.id}:${instance.packageDigest}`;
    if (!this.manifests.has(cacheKey)) this.manifests.set(cacheKey, this.appPackages.installedPackageFor(instance).manifest);
    return this.manifests.get(cacheKey);
  }

  declaredOidc(instance, manifest = null) {
    try {
      const { oidc } = manifest || this.manifestOf(instance);
      return oidc && typeof oidc === 'object' ? oidc : null;
    } catch {
      return null;
    }
  }

  // External packages never gain the owner's identity by declaring it: the owner turns it on.
  // A stopped app keeps the choice, so starting it renders its sign-in again; find() refuses it meanwhile.
  enabled(instance, manifest = null) {
    if (!instance || !this.declaredOidc(instance, manifest)) return false;
    const chosen = this.store.getAppSignIn(instance.id);
    return chosen === null ? !parseNamespacedPackageId(instance.packageId).namespaced : chosen;
  }

  clientSecretOf(instance) {
    const target = secretFilePath(this.secretDir, instance.id, CLIENT_SECRET_KEY);
    if (!fs.existsSync(target)) writeSecretFile(this.secretDir, instance.id, CLIENT_SECRET_KEY, crypto.randomBytes(32).toString('base64url'));
    return readSecretValue(this.secretDir, target);
  }

  // An app whose sign-in is off, or that is stopped or gone, keeps no way back in:
  // no live grant or token, and a new secret next time. A reinstall reuses the client id.
  revoke(packageId) {
    this.forgetClient(packageId);
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (instance) fs.rmSync(secretFilePath(this.secretDir, instance.id, CLIENT_SECRET_KEY), { force: true });
  }

  requiresPkce(clientId) {
    return this.declaredOidc(this.store.getAppInstanceByPackageId(clientId))?.pkce !== false;
  }

  find(clientId) {
    const instance = this.store.getAppInstanceByPackageId(clientId);
    if (instance?.status === 'disabled' || !this.enabled(instance)) return null;
    return clientMetadata({
      clientId: instance.packageId,
      clientName: this.manifestOf(instance).name || instance.packageId,
      clientSecret: this.clientSecretOf(instance),
      oidc: this.declaredOidc(instance),
      origins: appOrigins({ address: this.suiteAddress.read(), easyDoorBase: this.easyDoorBase(), routeHosts: this.appPackages.projectedRouteHostsOf(instance) }),
    });
  }

  // The ${oidc.*} values for one app's runtime: all of them, or none. An update names
  // the manifest it moves to, since the instance still points at the installed one.
  templateValues(packageId, { manifest = null } = {}) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!this.enabled(instance, manifest)) return new Map();
    const issuer = this.issuer();
    return new Map([
      ...Object.entries(ENDPOINT_PATHS).map(([key, endpoint]) => [key, `${issuer}${endpoint}`]),
      ['clientId', instance.packageId],
      ['clientSecret', this.clientSecretOf(instance)],
      ['discoveryUrl', `${issuer}/.well-known/openid-configuration`],
      ['issuer', issuer],
      ['subject', this.subject],
    ]);
  }

  statusOf(packageId) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance || !this.declaredOidc(instance)) return { available: false, enabled: false, external: false };
    return { available: true, enabled: this.enabled(instance), external: parseNamespacedPackageId(instance.packageId).namespaced };
  }

  choose(packageId, enabled, at = new Date().toISOString()) {
    const instance = this.store.getAppInstanceByPackageId(packageId);
    if (!instance || !this.declaredOidc(instance)) {
      throw new CodedError('APP_SIGN_IN_UNSUPPORTED', 'This app cannot sign you in with My Own Suite.', { statusCode: 409 });
    }
    this.store.setAppSignIn({ at, enabled, instanceId: instance.id });
    return this.statusOf(packageId);
  }
}

module.exports = { CLIENT_SECRET_KEY, ENDPOINT_PATHS, OIDC_PATH, OidcClients, appOrigins, clientMetadata, issuerOf };
