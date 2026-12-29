const { unavailableHandler } = require('../../infrastructure/control-plane-runtime.cjs');
const { ACCOUNT_VALUE_MAX_LENGTH } = require('../../shared/app-account-contract.cjs');
const { APP_AGENT_CONTRACT_VERSION, HOST_ALIAS_PATTERN, MAX_APP_ROUTES, MAX_APP_SERVICES } = require('../../shared/app-agent-contract.cjs');
const { detectServerAddress, easyDoorBaseDomain, easyDoorId } = require('../../shared/easy-door.cjs');
const { SuiteAddressFile } = require('../../shared/suite-address.cjs');

// The Easy Door base app routes are aliased on, or null. Apps are
// single-addressed on a domain, so the alias stops the moment the suite's
// recorded address is one; until then it follows the machine's live address,
// which is what the door itself does. Decided from the recorded address rather
// than from the live Caddyfile because every LAN Caddyfile carries the door now.
function aliasedEasyDoorBase({ address = new SuiteAddressFile().readOrNull(), id = easyDoorId, serverAddress = detectServerAddress() } = {}) {
  if (address?.kind === 'domain') return null;
  return easyDoorBaseDomain(serverAddress, id);
}

class AppRuntimeError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

function exactKeys(value, expected) {
  const keys = Object.keys(value && typeof value === 'object' && !Array.isArray(value) ? value : {}).sort();
  return keys.join(',') === [...expected].sort().join(',');
}

// `exactKeys` for requests where some documented fields are optional: every key
// present must be one the request allows, and the required ones must all be
// there. Spelling the combinations out instead takes 2^n key lists.
function allowedKeys(value, { optional = [], required = [] }) {
  const keys = Object.keys(value && typeof value === 'object' && !Array.isArray(value) ? value : {});
  const allowed = new Set([...required, ...optional]);
  return keys.every((key) => allowed.has(key)) && required.every((key) => keys.includes(key));
}

function assertString(value, label, pattern = /^.+$/u) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', `${label} is invalid.`);
  }
}

const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const ENV_KEY_PATTERN = /^[A-Z_][A-Z0-9_]*$/u;
// This agent is the process that runs `docker build`, so it is the only thing
// that knows what this host is; Suite Manager may well be a container built for
// something else. A host outside this map reports null rather than a guess: not
// knowing is what an older agent already reports, and both mean the same thing
// to the caller, so neither can block a package.
const HOST_ARCHITECTURES = Object.freeze({ arm64: 'arm64', x64: 'amd64' });
const PACKAGE_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const SEMVERISH_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/u;
const SAFE_DOCKERFILE_PATTERN = /^(?:Dockerfile|Dockerfile\.[a-z0-9][a-z0-9-]*)$/u;
const SAFE_INTERNAL_PATH_PATTERN = /^\/__[A-Za-z0-9/_-]{8,220}$/u;
const SAFE_TARGET_PATH_PATTERN = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/?-]{1,220}$/u;
const PACKAGE_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const SOURCE_REVISION_PATTERN = /^(?:sha256:[a-f0-9]{64}|[a-f0-9]{40,64})$/u;
const MAX_HOST_ALIASES = 32;
const HEALTH_HOST_PATTERN =/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::\d{1,5})?$/u;

function dockerIdentityFragment(value) {
  return String(value).replace(/^sha256:/u, '').slice(0, 12);
}

// The one place an app service image is named. Reclaiming a superseded image
// means naming it again from a different direction, and a tag this function did
// not build is a tag `docker image rm` would silently miss.
function packageImageTag({ packageDigest, packageId, packageVersion, serviceId, sourceRevision }) {
  // SemVer build metadata uses `+`, which Docker repository tags reject.
  // Keep the label value exact, but encode the tag's build separator.
  const dockerVersion = String(packageVersion).replace('+', '-build-');
  return `mos-app-${packageId}-${serviceId}:${dockerVersion}-pkg-${dockerIdentityFragment(packageDigest)}-src-${dockerIdentityFragment(sourceRevision)}`;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

const FOLDER_NAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9 _-]{0,62}[A-Za-z0-9])?$/u;
const FOLDER_DRIVE_PATTERN = /^[A-Za-z0-9-]{4,64}$/u;
const STORAGE_ID_PATTERN = /^(?:[A-Za-z0-9-]{4,64}|object:[0-9a-f]{12})$/u;
const CONTAINER_PATH_PATTERN = /^\/[^:,\u0000]+$/u;

const SHARE_FIELDS = ['address', 'folder', 'password', 'username'];

// The share form as typed; what each field may hold is the share module's to say.
function shareConnectionOf(input) {
  if (!allowedKeys(input, { optional: ['id', 'label'], required: SHARE_FIELDS }) || Object.values(input).some((value) => typeof value !== 'string')
    || (input.id !== undefined && !/^share-[0-9a-f]{12}$/u.test(input.id))) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'A shared folder is given by its address, folder, username and password.');
  }
  return input;
}

function driveOf(input) {
  if (!exactKeys(input, ['drive']) || !FOLDER_DRIVE_PATTERN.test(String(input.drive))) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'A drive request names one drive by its id.');
  }
  return input.drive;
}

// Folders are the one host path a service can reach, and only one MOS builds
// itself from a drive id and a folder name, so both are held to what the
// manifest allows before they get near a mount.
function assertServiceFolders(folders) {
  if (folders === undefined) return;
  if (!Array.isArray(folders) || folders.length < 1 || folders.length > 16) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Service folders must be a list of one to sixteen folders.');
  }
  for (const folder of folders) {
    if (!exactKeys(folder, ['access', 'drive', 'name', 'path'])
        || !['read', 'write'].includes(folder.access)
        || !FOLDER_DRIVE_PATTERN.test(String(folder.drive))
        || !FOLDER_NAME_PATTERN.test(String(folder.name))
        || !CONTAINER_PATH_PATTERN.test(String(folder.path))) {
      throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'A service folder is invalid.');
    }
  }
}

// Names the agent points at the host itself; the address is never the request's to choose.
function assertHostAliases(aliases) {
  if (aliases === undefined) return;
  if (!Array.isArray(aliases) || aliases.length > MAX_HOST_ALIASES || !aliases.every((alias) => typeof alias === 'string' && HOST_ALIAS_PATTERN.test(alias))) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Service host aliases must be a list of host names.');
  }
}

function assertRuntimeRequest(input, { allowExpectedInstalledDigest = false } = {}) {
  const runtimeKeys = ['appHost', 'caddy', 'compose', 'health', 'instanceId', 'packageDigest', 'packageId', 'packageVersion', 'publicUrl', 'sourceRevision'];
  const required = allowExpectedInstalledDigest ? [...runtimeKeys, 'expectedInstalledDigest'] : runtimeKeys;
  if (!allowedKeys(input, { optional: ['awaitingAccount'], required })) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Only the documented app runtime fields are accepted.');
  }
  if (input.awaitingAccount !== undefined && typeof input.awaitingAccount !== 'boolean') {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'awaitingAccount must be true or false.');
  }
  assertString(input.instanceId, 'instanceId', /^[0-9a-f-]{36}$/u);
  assertString(input.packageDigest, 'packageDigest', PACKAGE_DIGEST_PATTERN);
  assertString(input.packageId, 'packageId', PACKAGE_ID_PATTERN);
  assertString(input.packageVersion, 'packageVersion', SEMVERISH_PATTERN);
  assertString(input.sourceRevision, 'sourceRevision', SOURCE_REVISION_PATTERN);
  if (allowExpectedInstalledDigest) assertString(input.expectedInstalledDigest, 'expectedInstalledDigest', PACKAGE_DIGEST_PATTERN);

  const services = input.compose?.services;
  const routes = input.caddy?.routes;
  if (!Array.isArray(services) || services.length < 1 || services.length > MAX_APP_SERVICES || !Array.isArray(routes) || routes.length < 1 || routes.length > MAX_APP_ROUTES) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', `The app runtime request must declare one to ${MAX_APP_SERVICES} services and one to ${MAX_APP_ROUTES} routes.`);
  }

  const servicesById = new Map();
  const loopbackPorts = new Set();
  for (const service of services) {
    if (!DNS_LABEL_PATTERN.test(String(service?.id || ''))) {
      throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Service ids must be DNS-safe labels.');
    }
    if (servicesById.has(service.id)) {
      throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Service ids must be unique.');
    }
    if (service?.build?.context !== `apps/${input.packageId}` || !SAFE_DOCKERFILE_PATTERN.test(String(service?.build?.dockerfile || ''))) {
      throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Each service build must use the installed app package folder.');
    }
    if (!Number.isInteger(service?.internalPort) || service.internalPort < 1 || service.internalPort > 65535) {
      throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'A service internal port is invalid.');
    }
    if (service.loopbackPort !== undefined) {
      if (!Number.isInteger(service.loopbackPort) || service.loopbackPort < 1024 || service.loopbackPort > 65535 || loopbackPorts.has(service.loopbackPort)) {
        throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'A service loopback port is invalid.');
      }
      loopbackPorts.add(service.loopbackPort);
    }
    assertServiceFolders(service.folders);
    assertHostAliases(service.hostAliases);
    servicesById.set(service.id, service);
  }

  const normalizedRoutes = [];
  for (const route of routes) {
    if (!DNS_LABEL_PATTERN.test(String(route?.host || ''))) {
      throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Route hosts must be DNS-safe labels.');
    }
    if (!DNS_LABEL_PATTERN.test(String(route?.service || '')) || !servicesById.has(route.service)) {
      throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Each route must reference a declared service.');
    }
    const service = servicesById.get(route.service);
    if (service.loopbackPort === undefined || route?.reverseProxy !== `127.0.0.1:${service.loopbackPort}`) {
      throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Each route must target its assigned loopback port.');
    }
    if (route.internalIcalBridge !== undefined) {
      const bridge = route.internalIcalBridge;
      if (!exactKeys(bridge, ['basicAuth', 'path', 'targetPath']) || !SAFE_INTERNAL_PATH_PATTERN.test(String(bridge.path || '')) || !SAFE_TARGET_PATH_PATTERN.test(String(bridge.targetPath || ''))) {
        throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'The internal iCal bridge projection is invalid.');
      }
      if (!exactKeys(bridge.basicAuth, ['password', 'username']) || typeof bridge.basicAuth.username !== 'string' || typeof bridge.basicAuth.password !== 'string' || /[\r\n:]/u.test(bridge.basicAuth.username) || /[\r\n]/u.test(bridge.basicAuth.password) || !bridge.basicAuth.username || !bridge.basicAuth.password) {
        throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'The internal iCal bridge auth projection is invalid.');
      }
    }
    normalizedRoutes.push(route);
  }
  const route = normalizedRoutes[0];
  assertString(input.appHost, 'appHost', new RegExp(`^${escapeRegExp(route.host)}\\.[a-z0-9.-]+$`, 'u'));
  assertString(input.publicUrl, 'publicUrl', new RegExp(`^https?://${escapeRegExp(input.appHost)}/$`, 'u'));
  if (input.health?.type !== 'http' || typeof input.health?.target !== 'string') {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'The app health projection is invalid.');
  }
  let healthUrl;
  try {
    healthUrl = new URL(input.health.target);
  } catch {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'The app health URL is invalid.');
  }
  const healthService = services.find((candidate) => candidate.loopbackPort !== undefined && String(candidate.loopbackPort) === healthUrl.port);
  if (healthUrl.protocol !== 'http:' || healthUrl.hostname !== '127.0.0.1' || !healthService) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'The health check must target the assigned loopback port.');
  }
  assertString(input.health.host, 'health.host', HEALTH_HOST_PATTERN);

  return { routes: normalizedRoutes, services };
}

const PUBLIC_URL_PATTERN = /^https?:\/\/[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?\/$/u;
const PAGE_URL_PATTERN = /^https?:\/\/[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?\/[A-Za-z0-9._~!$&'()*+,;=:@%/?-]{0,220}$/u;

function assertHealthCheckRequest(input) {
  if (!allowedKeys(input, { optional: ['page'], required: ['health', 'packageId'] })) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Only the documented app health fields are accepted.');
  }
  assertString(input.packageId, 'packageId', PACKAGE_ID_PATTERN);
  if (input.health?.type !== 'http' || typeof input.health?.target !== 'string') {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'The app health projection is invalid.');
  }
  let healthUrl;
  try {
    healthUrl = new URL(input.health.target);
  } catch {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'The app health URL is invalid.');
  }
  if (healthUrl.protocol !== 'http:' || healthUrl.hostname !== '127.0.0.1' || !healthUrl.port) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'The health check must target a loopback app port.');
  }
  assertString(input.health.host, 'health.host', HEALTH_HOST_PATTERN);
  if (input.page !== undefined) assertString(input.page, 'page', PAGE_URL_PATTERN);
  return { ...input.health, page: input.page ?? null };
}

// Only ever probed through Caddy on this machine, so a URL picks a site, not a destination.
function assertAddressRequest(input) {
  if (!allowedKeys(input, { optional: ['page'], required: ['publicUrl'] })) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Only the documented app address fields are accepted.');
  }
  assertString(input.publicUrl, 'publicUrl', PUBLIC_URL_PATTERN);
  if (input.page !== undefined) {
    assertString(input.page, 'page', PAGE_URL_PATTERN);
    if (new URL(input.page).origin !== new URL(input.publicUrl).origin) {
      throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'The page must be on the app\'s own address.');
    }
  }
  return { page: input.page ?? null, publicUrl: input.publicUrl };
}

// `allowInstance` is what separates an uninstall from a stop: only an uninstall
// may name the instance whose snapshot and images are to be discarded, so a stop
// cannot reach either.
function assertRuntimeRemoveRequest(input, { allowInstance = false } = {}) {
  const required = ['packageId', ...(allowInstance ? ['installedSourceRevision', 'instanceId'] : [])];
  if (!exactKeys(input, required)) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Only the documented app runtime removal fields are accepted.');
  }
  assertString(input.packageId, 'packageId', PACKAGE_ID_PATTERN);
  if (allowInstance) {
    assertString(input.instanceId, 'instanceId', /^[0-9a-f-]{36}$/u);
    assertString(input.installedSourceRevision, 'installedSourceRevision', SOURCE_REVISION_PATTERN);
  }
  return { installedSourceRevision: input.installedSourceRevision, instanceId: input.instanceId, packageId: input.packageId };
}

const MAX_INSTALLED_INSTANCES = 1000;

// Every installed instance, so whatever is not named here counts as left behind.
function assertOrphanReclaimRequest(input) {
  if (!exactKeys(input, ['installed']) || !Array.isArray(input.installed) || input.installed.length > MAX_INSTALLED_INSTANCES) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Only the documented runtime reclaim fields are accepted.');
  }
  return input.installed.map((instance) => assertRuntimeRemoveRequest(instance, { allowInstance: true }));
}

// The holder owns the network the two packages meet on and the joiner is attached
// to it. Which side is which is the caller's decision, taken from what the two
// manifests say about each other, so the agent carries no policy about it.
function assertNetworkConnectRequest(input) {
  if (!exactKeys(input, ['holderPackageId', 'holderServiceCount', 'holderServices', 'joinerPackageId', 'joinerServiceCount', 'joinerServices'])) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Only the documented app network fields are accepted.');
  }
  assertString(input.holderPackageId, 'holderPackageId', PACKAGE_ID_PATTERN);
  assertString(input.joinerPackageId, 'joinerPackageId', PACKAGE_ID_PATTERN);
  for (const side of ['holder', 'joiner']) {
    const label = side === 'holder' ? 'Holder' : 'Joiner';
    const count = input[`${side}ServiceCount`];
    const services = input[`${side}Services`];
    if (!Number.isInteger(count) || count < 1 || count > MAX_APP_SERVICES) {
      throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', `The ${side} service count is invalid.`);
    }
    if (!Array.isArray(services) || services.length < 1 || services.length > MAX_APP_SERVICES) {
      throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', `The ${side} service list is invalid.`);
    }
    for (const serviceId of services) {
      if (!DNS_LABEL_PATTERN.test(String(serviceId))) {
        throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', `${label} service ids must be DNS-safe labels.`);
      }
    }
  }
  return {
    holderPackageId: input.holderPackageId,
    holderServiceCount: input.holderServiceCount,
    holderServices: input.holderServices,
    joinerPackageId: input.joinerPackageId,
    joinerServiceCount: input.joinerServiceCount,
    joinerServices: input.joinerServices,
  };
}

function assertPackageUpdatePromoteRequest(input) {
  if (!exactKeys(input, ['candidateDigest', 'expectedInstalledDigest', 'installedSourceRevision', 'instanceId', 'packageId', 'rollbackSafe'])) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Only the documented app update promotion fields are accepted.');
  }
  assertString(input.instanceId, 'instanceId', /^[0-9a-f-]{36}$/u);
  assertString(input.packageId, 'packageId', PACKAGE_ID_PATTERN);
  assertString(input.candidateDigest, 'candidateDigest', PACKAGE_DIGEST_PATTERN);
  assertString(input.expectedInstalledDigest, 'expectedInstalledDigest', PACKAGE_DIGEST_PATTERN);
  assertString(input.installedSourceRevision, 'installedSourceRevision', SOURCE_REVISION_PATTERN);
  if (typeof input.rollbackSafe !== 'boolean') throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'rollbackSafe must be a boolean.');
  return input;
}

// The sign-in is checked for shape only: what the app accepts is the package's command to say.
function assertClaimRequest(input) {
  if (!exactKeys(input, ['account', 'instanceId', 'packageDigest', 'packageId'])) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Only the documented app account fields are accepted.');
  }
  assertString(input.instanceId, 'instanceId', /^[0-9a-f-]{36}$/u);
  assertString(input.packageId, 'packageId', PACKAGE_ID_PATTERN);
  assertString(input.packageDigest, 'packageDigest', PACKAGE_DIGEST_PATTERN);
  const { account } = input;
  if (!exactKeys(account, ['email', 'password', 'username']) || Object.values(account).some((value) => typeof value !== 'string' || value.length > ACCOUNT_VALUE_MAX_LENGTH)
      || !account.password) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'An account is a username, an email and a password.');
  }
  return { account: { email: account.email, password: account.password, username: account.username }, instanceId: input.instanceId, packageDigest: input.packageDigest, packageId: input.packageId };
}

function assertAiTokenRequest(input) {
  if (!exactKeys(input, ['input', 'instanceId', 'packageDigest', 'packageId', 'verb'])) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Only the documented AI token fields are accepted.');
  }
  assertString(input.instanceId, 'instanceId', /^[0-9a-f-]{36}$/u);
  assertString(input.packageId, 'packageId', PACKAGE_ID_PATTERN);
  assertString(input.packageDigest, 'packageDigest', PACKAGE_DIGEST_PATTERN);
  const fields = input.verb === 'issue' ? ['username'] : input.verb === 'revoke' ? ['token', 'username'] : null;
  if (!fields || !exactKeys(input.input, fields) || Object.values(input.input).some((value) => typeof value !== 'string' || value.length > 4096)) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'An AI token request issues one for a username, or revokes one.');
  }
  return { input: { ...input.input }, instanceId: input.instanceId, packageDigest: input.packageDigest, packageId: input.packageId, verb: input.verb };
}

function assertPackageSnapshotRequest(input) {
  if (!exactKeys(input, ['instanceId', 'packageDigest', 'packageId'])) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Only the documented app package snapshot fields are accepted.');
  }
  assertString(input.instanceId, 'instanceId', /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  assertString(input.packageId, 'packageId', PACKAGE_ID_PATTERN);
  assertString(input.packageDigest, 'packageDigest', PACKAGE_DIGEST_PATTERN);
  return input;
}

function assertPackageSnapshotExternalRequest(input) {
  if (!exactKeys(input, ['candidateDigest', 'candidatePath', 'instanceId', 'packageId'])) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Only the documented external app package snapshot fields are accepted.');
  }
  assertString(input.instanceId, 'instanceId', /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  assertString(input.packageId, 'packageId', PACKAGE_ID_PATTERN);
  assertString(input.candidateDigest, 'candidateDigest', PACKAGE_DIGEST_PATTERN);
  assertString(input.candidatePath, 'candidatePath');
  return input;
}

function assertPackageUpdateStageRequest(input) {
  if (!exactKeys(input, ['candidateDigest', 'candidatePath', 'expectedInstalledDigest', 'instanceId', 'packageId'])) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Only the documented app package update staging fields are accepted.');
  }
  assertString(input.instanceId, 'instanceId', /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  assertString(input.packageId, 'packageId', PACKAGE_ID_PATTERN);
  assertString(input.candidateDigest, 'candidateDigest', PACKAGE_DIGEST_PATTERN);
  assertString(input.expectedInstalledDigest, 'expectedInstalledDigest', PACKAGE_DIGEST_PATTERN);
  assertString(input.candidatePath, 'candidatePath');
  return input;
}

function runtimeServices(input) {
  return input.compose.services.map((service) => ({
    dockerfile: service.build.dockerfile,
    environment: resolveEnvironment(service.environment, { publicUrl: input.publicUrl }),
    hostAliases: [...new Set(service.hostAliases || [])].sort(),
    id: service.id,
    imageTag: packageImageTag({
      packageDigest: input.packageDigest,
      packageId: input.packageId,
      packageVersion: input.packageVersion,
      serviceId: service.id,
      sourceRevision: input.sourceRevision,
    }),
    internalPort: service.internalPort,
    // Suite Manager gives a port only to a service the host reaches: Caddy, the health probe, or itself.
    ...(service.loopbackPort === undefined ? { public: false } : { loopbackPort: service.loopbackPort, public: true }),
    volumes: service.volumes,
    ...(service.folders ? { folders: service.folders } : {}),
  }));
}

// An app still waiting for its first administrator gets the held page; the open
// routes travel beside it so a successful claim can put them in place.
function routeRendering(input, routes, easyDoorBase, appName) {
  const options = { appHost: input.appHost, easyDoorBase, routes, scheme: new URL(input.publicUrl).protocol.replace(/:$/u, '') };
  const open = renderAppRoutes(options);
  if (!input.awaitingAccount) return { caddyRoutes: open, openRoutes: null };
  return { caddyRoutes: renderAppRoutes({ ...options, held: { appName: appName || input.packageId } }), openRoutes: open };
}

function runtimeAdapterInput(input, routes, easyDoorBase = null, appName = null) {
  return {
    ...routeRendering(input, routes, easyDoorBase, appName),
    healthHost: input.health.host,
    healthTarget: input.health.target,
    instanceId: input.instanceId,
    packageDigest: input.packageDigest,
    packageId: input.packageId,
    packageVersion: input.packageVersion,
    services: runtimeServices(input),
    sourceRevision: input.sourceRevision,
  };
}

function assertPackageUpdateActivateRequest(input) {
  if (!exactKeys(input, ['candidate', 'installed'])) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'Only installed and candidate update runtimes are accepted.');
  }
  const candidate = assertRuntimeRequest(input.candidate, { allowExpectedInstalledDigest: true });
  const installed = assertRuntimeRequest(input.installed);
  if (input.candidate.instanceId !== input.installed.instanceId
      || input.candidate.packageId !== input.installed.packageId
      || input.candidate.expectedInstalledDigest !== input.installed.packageDigest) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'The update runtimes do not describe one identity-bound app instance.');
  }
  return { candidate, installed };
}

const assertPackageUpdateRollbackRequest = assertPackageUpdateActivateRequest;

function resolveEnvironment(environment, context) {
  const source = environment === undefined ? {} : environment;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'The service environment projection is invalid.');
  }
  const resolved = {};
  for (const [key, value] of Object.entries(source)) {
    if (!ENV_KEY_PATTERN.test(key) || typeof value !== 'string') {
      throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'The service environment projection is invalid.');
    }
    const publicUrl = new URL(context.publicUrl);
    resolved[key] = value
      .replace(/\$\{app\.publicUrl\}/gu, context.publicUrl)
      .replace(/\$\{app\.host\}/gu, publicUrl.host)
      .replace(/\$\{app\.scheme\}/gu, publicUrl.protocol.replace(/:$/u, ''));
  }
  return resolved;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"'{}]/gu, (character) => `&#${character.charCodeAt(0)};`);
}

// Served in place of the app while its first administrator does not exist yet,
// so nobody else can claim it. No braces anywhere: Caddy would read them as placeholders.
function heldPage(appName) {
  const name = escapeHtml(appName);
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta http-equiv="refresh" content="10">',
    `<title>${name} is being set up</title>`,
    '</head>',
    '<body style="margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;box-sizing:border-box;background:#061526;color:#eef4ff;font:16px/1.6 system-ui,sans-serif">',
    '<main style="max-width:460px">',
    `<h1 style="margin:0 0 8px;font-size:28px;line-height:1.2">${name} is being set up</h1>`,
    `<p style="margin:0;color:#b8c9de">My Own Suite is creating your sign-in. ${name} opens here as soon as it is ready; this page checks again every 10 seconds.</p>`,
    '</main>',
    '</body>',
    '</html>',
  ].join('\n');
}

function renderHeldSite({ appHost, appName, scheme }) {
  const body = heldPage(appName).split('\n').map((line) => `    ${line}`).join('\n');
  return `${scheme}://${appHost} {
  header Cache-Control "no-store"
  header Content-Type "text/html; charset=utf-8"
  respond <<MOSHELD
${body}
    MOSHELD 503
}
`;
}

function renderAppRouteSite({ appHost, held = null, internalIcalBridge = null, reverseProxy, scheme = 'http' }) {
  if (held) return renderHeldSite({ appHost, appName: held.appName, scheme });
  const bridge = internalIcalBridge ? `  handle ${internalIcalBridge.path} {
    rewrite * ${internalIcalBridge.targetPath}
    reverse_proxy http://${reverseProxy} {
      header_up Authorization "Basic ${Buffer.from(`${internalIcalBridge.basicAuth.username}:${internalIcalBridge.basicAuth.password}`).toString('base64')}"
    }
  }

  handle {
    reverse_proxy http://${reverseProxy}
  }` : `  reverse_proxy http://${reverseProxy}`;
  // Its own copy of the outage handler: on an owned domain no other site covers
  // this host, so an app MOS paused could not say so at its address otherwise.
  return `${scheme}://${appHost} {
${bridge}
${unavailableHandler()}
}
`;
}

// `easyDoorBase` gives every route a second site on the Easy Door name, so an app
// is reachable from the same door the owner reached Suite Manager through. Unlike
// Suite Manager's own block, which Caddy matches by pattern, an app route names
// one exact host and so has to be re-derived here on every apply — which is also
// what stops it: the base is null once the suite is published on a domain.
function renderAppRoutes({ appHost, easyDoorBase = null, held = null, internalIcalBridge = null, reverseProxy, routes = null, scheme = 'http' }) {
  if (Array.isArray(routes)) {
    const baseDomain = appHost.split('.').slice(1).join('.');
    const baseDomains = easyDoorBase && easyDoorBase !== baseDomain ? [baseDomain, easyDoorBase] : [baseDomain];
    return routes.flatMap((route) => baseDomains.map((base) => renderAppRouteSite({
      appHost: `${route.host}.${base}`,
      held,
      internalIcalBridge: route.internalIcalBridge || null,
      reverseProxy: route.reverseProxy,
      scheme,
    }))).join('\n');
  }
  return renderAppRouteSite({ appHost, held, internalIcalBridge, reverseProxy, scheme });
}

class AppAgentCore {
  constructor(adapter, { easyDoorBase = aliasedEasyDoorBase } = {}) {
    this.adapter = adapter;
    this.easyDoorBase = easyDoorBase;
  }

  async status() {
    return {
      contractVersion: APP_AGENT_CONTRACT_VERSION,
      hostArchitecture: HOST_ARCHITECTURES[process.arch] || null,
      platformRevision: this.adapter.platformRevision ?? null,
      service: 'mos-app-agent',
    };
  }

  // A drive pulled while nobody acted is told on its apps' addresses as soon as
  // anything looks; reads that find the same drive states write nothing. Writers held
  // off a read-only drive start first, so their address never lands between the two.
  async storageInventory() {
    const inventory = await this.adapter.storage.inventory();
    const driveStates = JSON.stringify((inventory.drives || []).map((drive) => [drive.id, drive.state]).sort());
    if (driveStates !== this.syncedDriveStates) {
      this.syncedDriveStates = driveStates;
      await this.adapter.holdReadOnlyWriters?.().catch(() => {});
      await this.adapter.syncPausedPages?.(inventory.drives);
    }
    return inventory;
  }

  async containerStates() {
    const { startedAt, states } = await this.adapter.containerStates();
    return { packages: states, startedAt };
  }

  async storageUsage() {
    return this.adapter.storage.usage();
  }

  async useDrive(input) {
    return { ...await this.adapter.useDrive(driveOf(input)), status: 'attached' };
  }

  async openDrive(input) {
    return { ...await this.adapter.storage.open(driveOf(input)), status: 'opened' };
  }

  async forgetDrive(input) {
    await this.adapter.storage.forget(driveOf(input));
    return { status: 'forgotten' };
  }

  async renameStorage(input) {
    if (!exactKeys(input, ['id', 'name']) || !STORAGE_ID_PATTERN.test(String(input.id)) || typeof input.name !== 'string') {
      throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'A rename names one drive or bucket and its new name.');
    }
    return this.adapter.storage.rename(input.id, input.name);
  }

  async testShare(input) {
    return { result: await this.adapter.storage.testShare(shareConnectionOf(input)) };
  }

  async saveShare(input) {
    return { ...await this.adapter.saveShare(shareConnectionOf(input)), status: 'connected' };
  }

  async formatInstallerStick(input) {
    if (!exactKeys(input, ['devicePath']) || !/^\/dev\/[a-z0-9]+$/u.test(String(input.devicePath))) {
      throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'A format request names the install stick by its device.');
    }
    await this.adapter.formatInstallerStick(input.devicePath);
    return { status: 'formatted' };
  }

  async ejectDrive(input) {
    return { ...await this.adapter.ejectDrive(driveOf(input)), status: 'ejected' };
  }

  async snapshotPackage(input) {
    const request = assertPackageSnapshotRequest(input);
    const result = await this.adapter.snapshotAppPackage(request);
    return { ...result, instanceId: request.instanceId, packageDigest: request.packageDigest, packageId: request.packageId, status: 'snapshotted' };
  }

  async snapshotExternalPackage(input) {
    const request = assertPackageSnapshotExternalRequest(input);
    const result = await this.adapter.snapshotExternalAppPackage(request);
    return { ...result, instanceId: request.instanceId, packageDigest: request.candidateDigest, packageId: request.packageId, status: 'snapshotted' };
  }

  async stagePackageUpdate(input) {
    const request = assertPackageUpdateStageRequest(input);
    const result = await this.adapter.stageAppPackageUpdate(request);
    return { ...result, candidateDigest: request.candidateDigest, instanceId: request.instanceId, packageId: request.packageId, status: 'staged' };
  }

  async buildPackageUpdate(input) {
    const { routes } = assertRuntimeRequest(input, { allowExpectedInstalledDigest: true });
    const result = await this.adapter.buildAppPackageUpdate({
      candidateDigest: input.packageDigest,
      expectedInstalledDigest: input.expectedInstalledDigest,
      instanceId: input.instanceId,
      packageId: input.packageId,
      packageVersion: input.packageVersion,
      services: runtimeServices(input),
      sourceRevision: input.sourceRevision,
    });
    return { ...result, candidateDigest: input.packageDigest, instanceId: input.instanceId, packageId: input.packageId, status: 'built' };
  }

  async activatePackageUpdate(input) {
    const { candidate, installed } = assertPackageUpdateActivateRequest(input);
    const easyDoorBase = this.easyDoorBase();
    const result = await this.adapter.activateAppPackageUpdate({
      candidate: runtimeAdapterInput(input.candidate, candidate.routes, easyDoorBase, this.appNameOf(input.candidate.packageId)),
      installed: runtimeAdapterInput(input.installed, installed.routes, easyDoorBase, this.appNameOf(input.installed.packageId)),
    });
    return { ...result, candidateDigest: input.candidate.packageDigest, instanceId: input.candidate.instanceId, packageId: input.candidate.packageId, status: 'candidate-healthy' };
  }

  async promotePackageUpdate(input) {
    const request = assertPackageUpdatePromoteRequest(input);
    const result = await this.adapter.promoteAppPackageUpdate(request);
    return { ...result, candidateDigest: request.candidateDigest, instanceId: request.instanceId, packageId: request.packageId, status: 'snapshot-promoted' };
  }

  async rollbackPackageUpdate(input) {
    const { candidate, installed } = assertPackageUpdateRollbackRequest(input);
    const easyDoorBase = this.easyDoorBase();
    const result = await this.adapter.rollbackAppPackageUpdate({
      candidate: runtimeAdapterInput(input.candidate, candidate.routes, easyDoorBase, this.appNameOf(input.candidate.packageId)),
      installed: runtimeAdapterInput(input.installed, installed.routes, easyDoorBase, this.appNameOf(input.installed.packageId)),
    });
    return { ...result, instanceId: input.installed.instanceId, packageDigest: input.installed.packageDigest, packageId: input.installed.packageId, status: 'installed-restored' };
  }

  async apply(input) {
    const { routes } = assertRuntimeRequest(input);
    const result = await this.adapter.applyAppServices({
      ...routeRendering(input, routes, this.easyDoorBase(), this.appNameOf(input.packageId)),
      healthHost: input.health.host,
      healthTarget: input.health.target,
      instanceId: input.instanceId,
      packageDigest: input.packageDigest,
      packageId: input.packageId,
      packageVersion: input.packageVersion,
      publicUrl: input.publicUrl,
      sourceRevision: input.sourceRevision,
      services: runtimeServices(input),
    });
    return {
      ...result,
      appHost: input.appHost,
      publicUrl: input.publicUrl,
      status: 'applied',
    };
  }

  startsInProgress() {
    return { starting: this.adapter.startsInProgress() };
  }

  async cancelStart(input) {
    if (!exactKeys(input, ['packageId']) || !PACKAGE_ID_PATTERN.test(String(input.packageId))) {
      throw new AppRuntimeError('INVALID_APP_RUNTIME_REQUEST', 'A cancel names one app.');
    }
    return this.adapter.cancelStart(input.packageId);
  }

  appNameOf(packageId) {
    try {
      return this.adapter.installedAppName?.(packageId) || null;
    } catch {
      return null;
    }
  }

  // The command and its service come from the verified snapshot, never from the request.
  async claim(input) {
    const request = assertClaimRequest(input);
    const result = await this.adapter.claimAppAccount(request);
    return { ...result, instanceId: request.instanceId, packageId: request.packageId, status: 'claimed' };
  }

  async aiToken(input) {
    const request = assertAiTokenRequest(input);
    return { ...await this.adapter.runAiTokenCommand(request), packageId: request.packageId };
  }

  async checkHealth(input) {
    const health = assertHealthCheckRequest(input);
    const result = await this.adapter.checkAppHealth({
      healthHost: health.host,
      healthTarget: health.target,
      packageId: input.packageId,
      ...(health.page ? { page: health.page } : {}),
    });
    return {
      ...result,
      packageId: input.packageId,
      status: 'healthy',
    };
  }

  async waitForAddress(input) {
    const { page, publicUrl } = assertAddressRequest(input);
    return { ...await this.adapter.waitForAppAddress({ ...(page ? { page } : {}), publicUrl }), publicUrl };
  }

  async remove(input) {
    const { installedSourceRevision, instanceId, packageId } = assertRuntimeRemoveRequest(input, { allowInstance: true });
    const result = await this.adapter.removeAppService({
      ...(instanceId ? { instanceId } : {}),
      ...(installedSourceRevision ? { installedSourceRevision } : {}),
      packageId,
    });
    return {
      ...result,
      packageId,
      status: 'removed',
    };
  }

  async reclaimOrphanedRuntime(input) {
    const installed = assertOrphanReclaimRequest(input);
    return { ...await this.adapter.reclaimOrphanedRuntime(installed), status: 'reclaimed' };
  }

  async stop(input) {
    const { packageId } = assertRuntimeRemoveRequest(input);
    const result = await this.adapter.stopAppService({ packageId });
    return {
      ...result,
      packageId,
      status: 'stopped',
    };
  }

  async connectNetwork(input) {
    const request = assertNetworkConnectRequest(input);
    const result = await this.adapter.connectPackageNetwork(request);
    return {
      ...result,
      status: 'connected',
    };
  }
}

module.exports = { AppAgentCore, AppRuntimeError, aliasedEasyDoorBase, assertAiTokenRequest, assertOrphanReclaimRequest, assertClaimRequest, assertHealthCheckRequest, assertNetworkConnectRequest, assertPackageSnapshotExternalRequest, assertPackageSnapshotRequest, assertPackageUpdateActivateRequest, assertRuntimeRemoveRequest, assertRuntimeRequest, exactKeys, packageImageTag, renderAppRoutes, resolveEnvironment };
