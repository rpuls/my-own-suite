// The semantic half of manifest validation — everything the JSON Schema
// cannot express: cross-references between fields, the template grammar,
// package-file existence, and the provisional capability/widget/bridge areas.
//
// Structural validation (apps/manifest.schema.json via manifest-schema.cjs)
// runs first; this pass may assume shapes it declares valid, but must never
// throw on shapes it declares invalid — always accumulate readable errors.
const fs = require('node:fs');
const path = require('node:path');

const { SMTP_TEMPLATE_KEYS } = require('../../../../shared/smtp-contract.cjs');
const { AI_TEMPLATE_KEYS } = require('../ai/ai-service-values.cjs');
const { AI_TOOLS_FILENAME, TOOL_NAME_PATTERN, readAiToolsFile, validateAiTools } = require('./ai-tools-file.cjs');
const { PACKAGE_TESTS_DIR, compareSemver } = require('./package-contracts.cjs');
const { commandShaped } = require('../../../../shared/app-account-contract.cjs');
const { KINDS: RETIRED_KINDS, volumeNamesOf } = require('./retired-items.cjs');

const APP_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const FIELD_ID_PATTERN = /^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)*$/u;
const ENV_KEY_PATTERN = /^[A-Z_][A-Z0-9_]*$/u;

// The template grammar. A reference is ${namespace.path} where namespace is a
// lowercase camelCase word. Anything not shaped like that — ${UPPER_CASE},
// ${no-dot}, $plain — is literal text and passes through untouched, so shell
// and app-native ${VAR} syntax in env values keeps working.
const TEMPLATE_REFERENCE = /\$\{([a-z][a-zA-Z0-9]*)\.([^}]*)\}/gu;
const KNOWN_NAMESPACES = new Set(['ai', 'app', 'config', 'export', 'import', 'mcp', 'oidc', 'owner', 'secret', 'smtp']);
const APP_KEYS = new Set(['host', 'publicUrl', 'scheme']);
const OWNER_KEYS = new Set(['email', 'name']);
// The owner's shared outbound email relay, projected into a service's runtime
// environment for apps that send mail. Added in MOS 0.19.0; a package that
// references it must raise minimumMosVersion to 0.19.0. ${smtp.password} is
// secret-grade and resolves like ${secret.*}: real only at materialize time.
const SMTP_KEYS = new Set(SMTP_TEMPLATE_KEYS);
// The AI service the owner chose for this app. Added in MOS 0.24.0; a package
// that references it must raise minimumMosVersion to 0.24.0. ${ai.apiKey} is
// secret-grade, like ${smtp.password}.
const AI_KEYS = new Set(AI_TEMPLATE_KEYS);
// MOS's sign-in for this app, present only while the owner allows it and only in
// a package that declares `oidc`. ${oidc.clientSecret} is secret-grade.
const OIDC_KEYS = new Set(['authorizationEndpoint', 'clientId', 'clientSecret', 'discoveryUrl', 'issuer', 'subject', 'tokenEndpoint', 'userinfoEndpoint']);
// The suite's AI tools for an app that declares `assistant`. Added in MOS 0.25.0;
// a package that uses them must raise minimumMosVersion to 0.25.0. ${mcp.token} is secret-grade.
const MCP_KEYS = new Set(['enabled', 'token', 'url']);
const ASSISTANT_MINIMUM_MOS_VERSION = '0.25.0';

const SUPPORTED_SECRET_SCOPES = new Set(['consumer-instance', 'generated-client', 'provider-instance', 'relationship']);
const SUPPORTED_INTEGRATION_APPLY_KINDS = new Set(['service-env']);
const ROUTE_KEY_DENYLIST = /caddy|directive|snippet/iu;
const SAFE_INTERNAL_PATH_PATTERN = /^\/__[A-Za-z0-9/_${}.-]{8,220}$/u;
const SAFE_TARGET_PATH_PATTERN = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/?${}.-]{1,220}$/u;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => hasText(item));
}

function normalizedRelativePath(value) {
  if (!hasText(value) || value.includes('\\')) return null;
  const normalized = path.posix.normalize(value);
  if (normalized !== value || normalized === '..' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    return null;
  }
  return normalized;
}

function checkPackagePath(value, label, packageDir, errors) {
  const normalized = normalizedRelativePath(value);
  if (normalized === null) {
    errors.push(`${label} must be a canonical forward-slash path inside the app package folder.`);
    return;
  }
  if (packageDir && !fs.existsSync(path.join(packageDir, normalized))) {
    errors.push(`${label} points to a missing package file.`);
  }
}

function setupFieldsOf(manifest) {
  return Array.isArray(manifest.setup?.fields) ? manifest.setup.fields.filter(isRecord) : [];
}

function serviceIdsOf(manifest) {
  return new Set(Object.keys(isRecord(manifest.resources?.services) ? manifest.resources.services : {}));
}

function validatePackageFiles(manifest, packageDir, errors) {
  if (!isStringArray(manifest.packageFiles)) return;
  for (const [index, packageFile] of manifest.packageFiles.entries()) {
    if (packageFile === PACKAGE_TESTS_DIR || String(packageFile).startsWith(`${PACKAGE_TESTS_DIR}/`)) {
      errors.push(`packageFiles[${index}] is inside ${PACKAGE_TESTS_DIR}/, which holds the package's tests and never ships with it.`);
      continue;
    }
    checkPackagePath(packageFile, `packageFiles[${index}]`, packageDir, errors);
  }
}

function validateSetupSemantics(manifest, errors) {
  const seen = new Set();
  for (const [index, field] of setupFieldsOf(manifest).entries()) {
    const prefix = `setup.fields[${index}]`;
    if (typeof field.id === 'string' && FIELD_ID_PATTERN.test(field.id)) {
      if (seen.has(field.id)) errors.push(`${prefix}.id duplicates another setup field.`);
      seen.add(field.id);
    }
    if (field.secret === true && field.default !== undefined) {
      errors.push(`${prefix} is secret and must not declare a default value.`);
    }
    if (field.type === 'boolean' && field.default !== undefined && !['false', 'true'].includes(field.default)) {
      errors.push(`${prefix}.default must be "true" or "false" for a boolean field.`);
    }
    if (field.ownerKey !== undefined && typeof field.ownerKey !== 'boolean') {
      errors.push(`${prefix}.ownerKey must be true or false.`);
    }
    if (field.ownerKey === true && (field.secret !== true || !isRecord(field.generated))) {
      errors.push(`${prefix}.ownerKey needs a generated secret field.`);
    }
  }
}

function validRegExp(source) {
  try {
    new RegExp(source, 'u');
    return true;
  } catch {
    return false;
  }
}

function validateAccountSemantics(manifest, errors) {
  const account = manifest.account;
  if (account === undefined) return;
  if (!isRecord(account)) {
    errors.push('account must be an object when present.');
    return;
  }
  if (!serviceIdsOf(manifest).has(account.service)) errors.push('account.service must name a service the package declares.');
  const command = account.command;
  if (!isStringArray(command) || !command.length || !path.posix.isAbsolute(command[0]) || command[0].split('/').includes('..')) {
    errors.push('account.command must be a list of strings whose first is an absolute path.');
  } else if (command.some((part) => part.includes('${'))) {
    errors.push('account.command must not contain ${...} templates.');
  }
  if (account.username !== undefined) {
    if (!isRecord(account.username)) {
      errors.push('account.username must be an object when present.');
    } else {
      const { field: fieldId, pattern } = account.username;
      const field = fieldId === undefined ? null : setupFieldsOf(manifest).find((candidate) => candidate.id === fieldId);
      if (fieldId !== undefined && (!field || field.secret === true)) errors.push('account.username.field must name a non-secret setup field.');
      if (pattern !== undefined && (typeof pattern !== 'string' || !validRegExp(pattern))) errors.push('account.username.pattern must be a regular expression.');
    }
  }
  if (account.password !== undefined) {
    const limits = isRecord(account.password) ? account.password : null;
    const positive = (value) => value === undefined || (Number.isInteger(value) && value > 0);
    if (!limits || !positive(limits.minLength) || !positive(limits.maxBytes)) errors.push('account.password limits must be positive whole numbers.');
  }
  if (account.reset !== undefined && typeof account.reset !== 'boolean') errors.push('account.reset must be true or false.');
}

function validateResourceSemantics(manifest, packageDir, errors) {
  const services = isRecord(manifest.resources?.services) ? manifest.resources.services : {};
  const volumeNames = new Map();
  for (const [serviceId, service] of Object.entries(services)) {
    if (!isRecord(service)) continue;
    const prefix = `resources.services.${serviceId}`;
    if (hasText(service.dockerfile)) {
      checkPackagePath(service.dockerfile, `${prefix}.dockerfile`, packageDir, errors);
    }
    if (Array.isArray(service.volumes)) {
      for (const [index, volume] of service.volumes.entries()) {
        if (typeof volume !== 'string' || !volume.includes(':')) continue;
        const name = volume.slice(0, volume.indexOf(':'));
        const owner = volumeNames.get(name);
        if (owner && owner !== serviceId) {
          errors.push(`${prefix}.volumes[${index}] reuses volume name "${name}" already declared by service ${owner}. Volumes are service-owned; shared volumes are not supported.`);
        }
        volumeNames.set(name, serviceId);
      }
    }
    // A peak below the resting figure would make capacity advice contradict
    // itself, and reads as a transposed pair rather than a deliberate claim.
    if (isRecord(service.requires)) {
      for (const [peakKey, restKey] of [['cpuPeakCores', 'cpuCores'], ['memoryPeakMb', 'memoryMb']]) {
        const peak = service.requires[peakKey];
        const rest = service.requires[restKey];
        if (typeof peak === 'number' && typeof rest === 'number' && peak < rest) {
          errors.push(`${prefix}.requires.${peakKey} must be at least ${restKey} (${rest}), got ${peak}.`);
        }
      }
    }
  }
}

// MOS before 0.25.0 ran at most eight services and eight routes per package.
const LARGE_PACKAGE_COUNT = 8;
const LARGE_PACKAGE_MINIMUM_MOS_VERSION = '0.25.0';

function validatePackageSizeSemantics(manifest, errors) {
  const serviceCount = serviceIdsOf(manifest).size;
  const routeCount = Array.isArray(manifest.routes) ? manifest.routes.length : 0;
  if (serviceCount <= LARGE_PACKAGE_COUNT && routeCount <= LARGE_PACKAGE_COUNT) return;
  if (typeof manifest.minimumMosVersion === 'string' && compareSemver(manifest.minimumMosVersion, LARGE_PACKAGE_MINIMUM_MOS_VERSION) < 0) {
    errors.push(`more than ${LARGE_PACKAGE_COUNT} services or routes requires minimumMosVersion ${LARGE_PACKAGE_MINIMUM_MOS_VERSION} or later.`);
  }
}

function validateRetiredSemantics(manifest, errors) {
  if (!Array.isArray(manifest.update?.retired)) return;
  const declared = { setup: new Set(setupFieldsOf(manifest).map((field) => field.id)), volume: volumeNamesOf(manifest) };
  const seen = new Set();
  for (const [index, entry] of manifest.update.retired.entries()) {
    if (!isRecord(entry)) continue;
    const prefix = `update.retired[${index}]`;
    const kinds = RETIRED_KINDS.filter((kind) => typeof entry[kind] === 'string');
    if (kinds.length !== 1) {
      errors.push(`${prefix} must name exactly one of: ${RETIRED_KINDS.join(', ')}.`);
      continue;
    }
    const [kind] = kinds;
    if (declared[kind].has(entry[kind])) errors.push(`${prefix} retires the ${kind} "${entry[kind]}", which this version still declares.`);
    if (seen.has(`${kind}:${entry[kind]}`)) errors.push(`${prefix} retires the ${kind} "${entry[kind]}" twice.`);
    seen.add(`${kind}:${entry[kind]}`);
  }
}

// An older MOS ignores the field and would run the app without its folders,
// so unlike other additions the minimum version is enforced, not just advised.
const STORAGE_MINIMUM_MOS_VERSION = '0.23.0';
// Likewise, an older MOS would mount a written folder read-only and the app would
// fail, and would leave out a folder's additional mounts.
const WRITTEN_FOLDER_MINIMUM_MOS_VERSION = '0.25.0';

// Every mount of a folder: into its own service, then each additional one.
function folderMounts(folder, prefix) {
  const own = { access: folder.access, path: folder.path, prefix, service: folder.service };
  const more = Array.isArray(folder.additionalMounts) ? folder.additionalMounts : [];
  return [own, ...more.map((mount, index) => (isRecord(mount) ? { access: mount.access, path: mount.path, prefix: `${prefix}.additionalMounts[${index}]`, service: mount.service } : null)).filter(Boolean)];
}

function validateStorageSemantics(manifest, errors) {
  if (!isRecord(manifest.storage) || !Array.isArray(manifest.storage.folders)) return;
  if (typeof manifest.minimumMosVersion === 'string' && compareSemver(manifest.minimumMosVersion, STORAGE_MINIMUM_MOS_VERSION) < 0) {
    errors.push(`storage requires minimumMosVersion ${STORAGE_MINIMUM_MOS_VERSION} or later.`);
  }
  const folders = manifest.storage.folders.filter(isRecord);
  const needsNewer = folders.some((folder) => folder.additionalMounts !== undefined || folderMounts(folder, '').some((mount) => mount.access === 'write'));
  if (needsNewer && typeof manifest.minimumMosVersion === 'string' && compareSemver(manifest.minimumMosVersion, WRITTEN_FOLDER_MINIMUM_MOS_VERSION) < 0) {
    errors.push(`a storage folder with access "write" or additionalMounts requires minimumMosVersion ${WRITTEN_FOLDER_MINIMUM_MOS_VERSION} or later.`);
  }
  const services = isRecord(manifest.resources?.services) ? manifest.resources.services : {};
  const names = new Set();
  const paths = new Set();
  for (const [index, folder] of manifest.storage.folders.entries()) {
    if (!isRecord(folder)) continue;
    const prefix = `storage.folders[${index}]`;
    if (typeof folder.name === 'string') {
      const key = folder.name.toLowerCase();
      if (names.has(key)) errors.push(`${prefix}.name duplicates another folder; names are compared ignoring case because most drives do.`);
      names.add(key);
    }
    const servicesOfFolder = new Set();
    for (const mount of folderMounts(folder, prefix)) {
      const service = services[mount.service];
      if (typeof mount.service === 'string' && !isRecord(service)) {
        errors.push(`${mount.prefix}.service must name a service in resources.services.`);
      }
      if (servicesOfFolder.has(mount.service)) errors.push(`${mount.prefix}.service already has this folder; a service gets each folder once.`);
      servicesOfFolder.add(mount.service);
      if (typeof mount.path !== 'string') continue;
      if (path.posix.normalize(mount.path) !== mount.path || mount.path.endsWith('/')) {
        errors.push(`${mount.prefix}.path must be a canonical absolute path.`);
      }
      const mountKey = `${mount.service}:${mount.path}`;
      if (paths.has(mountKey)) errors.push(`${mount.prefix}.path is already used by another folder in the same service.`);
      paths.add(mountKey);
      const volumePaths = Array.isArray(service?.volumes)
        ? service.volumes.filter((volume) => typeof volume === 'string').map((volume) => volume.slice(volume.indexOf(':') + 1))
        : [];
      if (volumePaths.includes(mount.path)) errors.push(`${mount.prefix}.path is already a volume of service ${mount.service}.`);
    }
  }
}

function validateRouteSemantics(manifest, errors) {
  const routes = Array.isArray(manifest.routes) ? manifest.routes : [];
  const serviceIds = serviceIdsOf(manifest);
  const hosts = new Set();
  for (const [index, route] of routes.entries()) {
    if (!isRecord(route)) continue;
    const prefix = `routes[${index}]`;
    if (hasText(route.host)) {
      if (hosts.has(route.host)) errors.push(`${prefix}.host duplicates another route.`);
      hosts.add(route.host);
    }
    if (route.service !== undefined && !serviceIds.has(route.service)) {
      errors.push(`${prefix}.service must reference a declared service.`);
    }
    for (const key of Object.keys(route)) {
      if (ROUTE_KEY_DENYLIST.test(key)) {
        errors.push(`${prefix}.${key} is not allowed; routes are structured fields, never raw proxy configuration.`);
      }
    }
    if (index === 0 && route.kind === 'api' && manifest.homepage !== undefined) {
      errors.push('homepage must be omitted when the first route is an api route; there is no page for a tile to open.');
    }
    if (isRecord(route.internalIcalBridge)) {
      const bridge = route.internalIcalBridge;
      if (!SAFE_INTERNAL_PATH_PATTERN.test(String(bridge.path || ''))) {
        errors.push(`${prefix}.internalIcalBridge.path must be a safe internal path starting with /__.`);
      }
      if (!SAFE_TARGET_PATH_PATTERN.test(String(bridge.targetPath || ''))) {
        errors.push(`${prefix}.internalIcalBridge.targetPath must be a safe target path.`);
      }
    }
  }
}

const HEALTH_PAGE_MINIMUM_MOS_VERSION = '0.25.0';

function validateHealthSemantics(manifest, errors) {
  const url = manifest.health?.url;
  if (!hasText(url)) return;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    errors.push('health.url must be an absolute URL.');
    return;
  }
  if (!serviceIdsOf(manifest).has(parsed.hostname)) {
    errors.push(`health.url hostname must be a declared service id, got "${parsed.hostname}".`);
  }
  if (manifest.health.page === undefined) return;
  const firstRoute = Array.isArray(manifest.routes) ? manifest.routes[0] : null;
  if (!isRecord(firstRoute) || firstRoute.kind === 'api') {
    errors.push('health.page needs a first route that is a web route; an app with no web page keeps just health.url.');
  }
  if (typeof manifest.minimumMosVersion === 'string' && compareSemver(manifest.minimumMosVersion, HEALTH_PAGE_MINIMUM_MOS_VERSION) < 0) {
    errors.push(`health.page requires minimumMosVersion ${HEALTH_PAGE_MINIMUM_MOS_VERSION} or later.`);
  }
}

function validateCatalogSemantics(manifest, packageDir, errors) {
  const catalog = isRecord(manifest.catalog) ? manifest.catalog : {};
  if (!Array.isArray(catalog.screenshots)) return;
  const declaredFiles = isStringArray(manifest.packageFiles) ? manifest.packageFiles : [];
  for (const [index, screenshot] of catalog.screenshots.entries()) {
    if (!isRecord(screenshot) || !hasText(screenshot.src)) continue;
    const prefix = `catalog.screenshots[${index}]`;
    checkPackagePath(screenshot.src, `${prefix}.src`, packageDir, errors);
    // Only declared files survive the package digest, so an undeclared one
    // would fail every install with an opaque digest error instead of this one.
    if (!declaredFiles.includes(screenshot.src)) {
      errors.push(`${prefix}.src must be listed in packageFiles so it ships with the package.`);
    }
  }
}

function validateIconSemantics(manifest, packageDir, errors) {
  if (manifest.icon !== undefined && hasText(manifest.icon)) {
    checkPackagePath(manifest.icon, 'icon', packageDir, errors);
  }
}

// ---------------------------------------------------------------------------
// Template grammar (the other half of the contract).
//
// Each manifest location allows a specific set of namespaces; a reference to
// an undeclared field or unknown namespace is an error rather than shipping
// verbatim into a container as literal text.
// ---------------------------------------------------------------------------

function templateRulesFor(manifest) {
  const fields = setupFieldsOf(manifest);
  const configIds = new Set(fields.filter((field) => field.secret !== true).map((field) => String(field.id)));
  const secretIds = new Set(fields.filter((field) => field.secret === true).map((field) => String(field.id)));
  const exportIds = new Set(Object.keys(isRecord(manifest.exports) ? manifest.exports : {}));
  return { configIds, declaresAssistant: isRecord(manifest.assistant), declaresOidc: isRecord(manifest.oidc), exportIds, secretIds };
}

function checkTemplateString(value, location, rules, errors) {
  if (typeof value !== 'string') return;
  for (const match of value.matchAll(TEMPLATE_REFERENCE)) {
    const [reference, namespace, rest] = match;
    if (!KNOWN_NAMESPACES.has(namespace)) {
      errors.push(`${location.label} references unknown template namespace "${namespace}" in ${reference}. Known namespaces: ${[...KNOWN_NAMESPACES].sort().join(', ')}.`);
      continue;
    }
    if (!location.allowed.has(namespace)) {
      errors.push(`${location.label} must not reference \${${namespace}.*}${namespace === 'secret' ? ' — secrets never appear here' : ''}.`);
      continue;
    }
    if (namespace === 'config' && !rules.configIds.has(rest)) {
      errors.push(`${location.label} references \${config.${rest}}, which is not a declared non-secret setup field.`);
    } else if (namespace === 'secret' && !rules.secretIds.has(rest)) {
      errors.push(`${location.label} references \${secret.${rest}}, which is not a declared secret setup field.`);
    } else if (namespace === 'app' && !APP_KEYS.has(rest)) {
      errors.push(`${location.label} references \${app.${rest}}; supported app keys are ${[...APP_KEYS].sort().join(', ')}.`);
    } else if (namespace === 'owner' && !OWNER_KEYS.has(rest)) {
      errors.push(`${location.label} references \${owner.${rest}}; supported owner keys are ${[...OWNER_KEYS].sort().join(', ')}.`);
    } else if (namespace === 'smtp' && !SMTP_KEYS.has(rest)) {
      errors.push(`${location.label} references \${smtp.${rest}}; supported smtp keys are ${[...SMTP_KEYS].sort().join(', ')}.`);
    } else if (namespace === 'oidc' && !rules.declaresOidc) {
      errors.push(`${location.label} references \${oidc.${rest}} but the manifest does not declare oidc.`);
    } else if (namespace === 'oidc' && !OIDC_KEYS.has(rest)) {
      errors.push(`${location.label} references \${oidc.${rest}}; supported oidc keys are ${[...OIDC_KEYS].sort().join(', ')}.`);
    } else if (namespace === 'mcp' && !rules.declaresAssistant) {
      errors.push(`${location.label} references \${mcp.${rest}} but the manifest does not declare assistant.`);
    } else if (namespace === 'mcp' && !MCP_KEYS.has(rest)) {
      errors.push(`${location.label} references \${mcp.${rest}}; supported mcp keys are ${[...MCP_KEYS].sort().join(', ')}.`);
    } else if (namespace === 'ai' && !AI_KEYS.has(rest)) {
      errors.push(`${location.label} references \${ai.${rest}}; supported ai keys are ${[...AI_KEYS].sort().join(', ')}.`);
    } else if (namespace === 'export' && !rules.exportIds.has(rest.split('.')[0])) {
      errors.push(`${location.label} references \${export.${rest}}, which is not a declared export.`);
    } else if (namespace === 'import' && location.importSlot && rest.split('.')[0] !== location.importSlot) {
      errors.push(`${location.label} references \${import.${rest}} but sits in integration slot "${location.importSlot}".`);
    }
  }
}

function forbidTemplates(value, label, errors) {
  checkTemplateString(value, { allowed: new Set(), label }, { configIds: new Set(), exportIds: new Set(), secretIds: new Set() }, errors);
}

function walkStrings(value, trail, visit) {
  if (typeof value === 'string') {
    visit(value, trail);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkStrings(item, `${trail}[${index}]`, visit));
    return;
  }
  if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) walkStrings(child, `${trail}.${key}`, visit);
  }
}

function validateTemplates(manifest, errors) {
  const rules = templateRulesFor(manifest);
  const runtime = new Set(['app', 'config', 'secret']);
  // ${smtp.*} and ${ai.*} resolve only where a service's environment is
  // materialized, so they are allowed there and nowhere else — validating one in
  // a location that never resolves it (a bridge, a widget, an export) would ship
  // a broken reference.
  const serviceEnv = new Set([...runtime, 'ai', 'mcp', 'oidc', 'smtp']);

  for (const [index, field] of setupFieldsOf(manifest).entries()) {
    if (typeof field.default === 'string') {
      checkTemplateString(field.default, { allowed: new Set(['owner']), label: `setup.fields[${index}].default` }, rules, errors);
    }
    for (const key of ['label', 'redactedLabel']) {
      if (typeof field[key] === 'string') forbidTemplates(field[key], `setup.fields[${index}].${key}`, errors);
    }
  }

  const services = isRecord(manifest.resources?.services) ? manifest.resources.services : {};
  for (const [serviceId, service] of Object.entries(services)) {
    if (!isRecord(service) || !isRecord(service.env)) continue;
    for (const [key, value] of Object.entries(service.env)) {
      checkTemplateString(value, { allowed: serviceEnv, label: `resources.services.${serviceId}.env.${key}` }, rules, errors);
    }
  }

  const routes = Array.isArray(manifest.routes) ? manifest.routes : [];
  for (const [index, route] of routes.entries()) {
    if (!isRecord(route) || !isRecord(route.internalIcalBridge)) continue;
    walkStrings(route.internalIcalBridge, `routes[${index}].internalIcalBridge`, (value, trail) => {
      checkTemplateString(value, { allowed: runtime, label: trail }, rules, errors);
    });
  }

  if (isRecord(manifest.homepage?.widget)) {
    walkStrings(manifest.homepage.widget, 'homepage.widget', (value, trail) => {
      checkTemplateString(value, { allowed: runtime, label: trail }, rules, errors);
    });
  }

  if (isRecord(manifest.onboarding)) {
    walkStrings(manifest.onboarding, 'onboarding', (value, trail) => {
      if (/\.values\[\d+\]\.value$/u.test(trail)) {
        checkTemplateString(value, { allowed: new Set(['app', 'config']), label: trail }, rules, errors);
      } else {
        forbidTemplates(value, trail, errors);
      }
    });
  }

  if (isRecord(manifest.exports)) {
    walkStrings(manifest.exports, 'exports', (value, trail) => {
      checkTemplateString(value, { allowed: runtime, label: trail }, rules, errors);
    });
  }

  if (isRecord(manifest.integrations)) {
    for (const [slotId, integration] of Object.entries(manifest.integrations)) {
      if (!isRecord(integration)) continue;
      walkStrings(integration, `integrations.${slotId}`, (value, trail) => {
        checkTemplateString(value, {
          allowed: new Set(['app', 'config', 'export', 'import', 'secret']),
          importSlot: slotId,
          label: trail,
        }, rules, errors);
      });
    }
  }

  for (const area of ['catalog', 'summary', 'name', 'category', 'health']) {
    if (manifest[area] === undefined) continue;
    walkStrings(manifest[area], area, (value, trail) => forbidTemplates(value, trail, errors));
  }
}

// ---------------------------------------------------------------------------
// Provisional areas: capability system, widget, bridge. Validated for today's
// official packages, but explicitly outside the locked generation-1 baseline.
// ---------------------------------------------------------------------------

const MCP_EXPORT_TYPE = 'mcp-server';
const MCP_AUTH_KINDS = new Set(['owner-token', 'package-secret']);
const MCP_PATH_PATTERN = /^\/[A-Za-z0-9._~/-]{0,200}$/u;

// A package secret MOS presents to the app's MCP server must be one MOS made
// itself, so no owner ever has to type it and no AI ever sees it.
function validatePackageSecretAuth(manifest, auth, prefix, errors) {
  const field = setupFieldsOf(manifest).find((candidate) => candidate?.id === auth.secret);
  if (!field || field.secret !== true || !isRecord(field.generated)) {
    errors.push(`${prefix}.auth.secret must name a generated secret setup field.`);
  }
}

// An app's MCP server is reached by service and path on its own loopback port,
// never by URL. The tools it may offer are listed in ai-tools.json; a tools field
// here is ignored like any unknown field, so packages installed before the move still read.
function validateMcpExport(manifest, capability, prefix, errors) {
  if (!serviceIdsOf(manifest).has(capability.service)) errors.push(`${prefix}.service must name a service the package declares.`);
  if (typeof capability.path !== 'string' || !MCP_PATH_PATTERN.test(capability.path) || capability.path.split('/').includes('..')) {
    errors.push(`${prefix}.path must be an absolute path such as /mcp.`);
  }
  if (capability.url !== undefined) errors.push(`${prefix} must not declare a url; MOS reaches the service itself.`);
  if (capability.auth === undefined) return;
  if (!isRecord(capability.auth) || !MCP_AUTH_KINDS.has(capability.auth.kind)) {
    errors.push(`${prefix}.auth.kind must be one of: ${[...MCP_AUTH_KINDS].join(', ')}.`);
    return;
  }
  if (capability.auth.token !== undefined) {
    const token = capability.auth.token;
    if (!isRecord(token) || !serviceIdsOf(manifest).has(token.service) || !commandShaped(token.issue) || !commandShaped(token.revoke)) {
      errors.push(`${prefix}.auth.token must name a declared service and give issue and revoke commands, each a list of strings whose first is an absolute path, with no templates.`);
    }
  }
  if (capability.auth.kind === 'package-secret') {
    validatePackageSecretAuth(manifest, capability.auth, prefix, errors);
    return;
  }
  if (capability.auth.hint !== undefined && (!hasText(capability.auth.hint) || capability.auth.hint.length > 200)) {
    errors.push(`${prefix}.auth.hint must be a short sentence when present.`);
  }
  if (capability.auth.verifyTool !== undefined && !TOOL_NAME_PATTERN.test(String(capability.auth.verifyTool))) {
    errors.push(`${prefix}.auth.verifyTool must be a tool name when present.`);
  }
  if (capability.auth.tokenPage !== undefined && !/^\/[^\s]{0,199}$/u.test(String(capability.auth.tokenPage))) {
    errors.push(`${prefix}.auth.tokenPage must be a path in the app, starting with /, when present.`);
  }
}

// Read only when the package folder is at hand. An export without the file offers no
// tools rather than failing, because an installed snapshot must always stay readable.
function validateAiToolsFile(manifest, packageDir, errors) {
  if (!packageDir) return;
  const exportsMcp = isRecord(manifest.exports) && Object.values(manifest.exports).some((capability) => capability?.type === MCP_EXPORT_TYPE);
  const { document, error } = readAiToolsFile(packageDir);
  if (!exportsMcp) {
    if (document || error) errors.push(`${AI_TOOLS_FILENAME} needs an exports entry of type ${MCP_EXPORT_TYPE}.`);
    return;
  }
  if (error) errors.push(error);
  else if (document) errors.push(...validateAiTools(document));
}

function validateExportsSemantics(manifest, errors) {
  if (manifest.exports === undefined) return;
  if (!isRecord(manifest.exports)) {
    errors.push('exports must be an object when present.');
    return;
  }
  const mcpExports = Object.values(manifest.exports).filter((capability) => capability?.type === MCP_EXPORT_TYPE);
  if (mcpExports.length > 1) errors.push(`exports may declare at most one ${MCP_EXPORT_TYPE}.`);
  for (const [id, capability] of Object.entries(manifest.exports)) {
    const prefix = `exports.${id}`;
    if (!isRecord(capability)) {
      errors.push(`${prefix} must be an object.`);
      continue;
    }
    if (!hasText(capability.type)) errors.push(`${prefix}.type is required.`);
    if (capability.type === MCP_EXPORT_TYPE) validateMcpExport(manifest, capability, prefix, errors);
    if (capability.interfaceVersion !== undefined && !Number.isInteger(capability.interfaceVersion)) {
      errors.push(`${prefix}.interfaceVersion must be a whole number when present.`);
    }
    if (capability.protocol !== undefined && !hasText(capability.protocol)) {
      errors.push(`${prefix}.protocol must be a non-empty string when present.`);
    }
    if (capability.secrets === undefined) continue;
    if (!isRecord(capability.secrets)) {
      errors.push(`${prefix}.secrets must be an object when present.`);
      continue;
    }
    for (const [secretId, secret] of Object.entries(capability.secrets)) {
      const secretPrefix = `${prefix}.secrets.${secretId}`;
      if (!FIELD_ID_PATTERN.test(secretId)) errors.push(`${secretPrefix} must use a camelCase secret id.`);
      if (!isRecord(secret)) {
        errors.push(`${secretPrefix} must be an object.`);
        continue;
      }
      if (!SUPPORTED_SECRET_SCOPES.has(secret.scope)) {
        errors.push(`${secretPrefix}.scope must be one of: ${[...SUPPORTED_SECRET_SCOPES].join(', ')}.`);
      }
      if (!hasText(secret.ref) || !/^\$\{secret\.[a-z][A-Za-z0-9]*\}$/u.test(secret.ref)) {
        errors.push(`${secretPrefix}.ref must reference a declared setup secret.`);
      }
    }
  }
}

function validateConfigTargetsSemantics(manifest, errors) {
  if (manifest.configTargets === undefined) return;
  if (!isRecord(manifest.configTargets)) {
    errors.push('configTargets must be an object when present.');
    return;
  }
  const serviceIds = serviceIdsOf(manifest);
  for (const [id, target] of Object.entries(manifest.configTargets)) {
    const prefix = `configTargets.${id}`;
    if (!isRecord(target)) {
      errors.push(`${prefix} must be an object.`);
      continue;
    }
    if (target.kind !== 'service-env') errors.push(`${prefix}.kind must be service-env.`);
    if (!serviceIds.has(target.service)) errors.push(`${prefix}.service must reference a declared service.`);
    if (!isStringArray(target.allowedKeys) || target.allowedKeys.some((key) => !ENV_KEY_PATTERN.test(key))) {
      errors.push(`${prefix}.allowedKeys must contain uppercase environment keys.`);
    }
  }
}

function validateIntegrationsSemantics(manifest, errors) {
  if (manifest.integrations === undefined) return;
  if (!isRecord(manifest.integrations)) {
    errors.push('integrations must be an object when present.');
    return;
  }
  const configTargets = isRecord(manifest.configTargets) ? manifest.configTargets : {};
  for (const [id, integration] of Object.entries(manifest.integrations)) {
    const prefix = `integrations.${id}`;
    if (!isRecord(integration)) {
      errors.push(`${prefix} must be an object.`);
      continue;
    }
    if (!Array.isArray(integration.accepts) || integration.accepts.length < 1) {
      errors.push(`${prefix}.accepts must contain at least one capability matcher.`);
    } else {
      for (const [index, matcher] of integration.accepts.entries()) {
        const matcherPrefix = `${prefix}.accepts[${index}]`;
        if (!isRecord(matcher)) {
          errors.push(`${matcherPrefix} must be an object.`);
          continue;
        }
        if (!hasText(matcher.type)) errors.push(`${matcherPrefix}.type is required.`);
        if (matcher.protocol !== undefined && !hasText(matcher.protocol)) errors.push(`${matcherPrefix}.protocol must be a non-empty string when present.`);
        if (matcher.interfaceVersion !== undefined && !Number.isInteger(matcher.interfaceVersion)) errors.push(`${matcherPrefix}.interfaceVersion must be a whole number when present.`);
      }
    }
    if (!isRecord(integration.apply)) {
      errors.push(`${prefix}.apply must be an object.`);
      continue;
    }
    const apply = integration.apply;
    if (!SUPPORTED_INTEGRATION_APPLY_KINDS.has(apply.kind)) errors.push(`${prefix}.apply.kind must be one of: ${[...SUPPORTED_INTEGRATION_APPLY_KINDS].join(', ')}.`);
    if (!hasText(apply.target) || !configTargets[apply.target]) {
      errors.push(`${prefix}.apply.target must reference a declared config target.`);
    }
    if (!isRecord(apply.values)) {
      errors.push(`${prefix}.apply.values must be an object.`);
      continue;
    }
    const allowed = new Set(isStringArray(configTargets[apply.target]?.allowedKeys) ? configTargets[apply.target].allowedKeys : []);
    for (const [key, value] of Object.entries(apply.values)) {
      if (!ENV_KEY_PATTERN.test(key)) errors.push(`${prefix}.apply.values.${key} must use an uppercase environment key.`);
      if (allowed.size && !allowed.has(key)) errors.push(`${prefix}.apply.values.${key} is not allowed by the config target.`);
      if (typeof value !== 'string') errors.push(`${prefix}.apply.values.${key} must be a string template.`);
    }
  }
}

function validateUsefulnessSemantics(manifest, errors) {
  if (manifest.usefulness === undefined) return;
  if (!isRecord(manifest.usefulness)) {
    errors.push('usefulness must be an object when present.');
    return;
  }
  if (manifest.usefulness.requiresOneOf !== undefined && !isStringArray(manifest.usefulness.requiresOneOf)) {
    errors.push('usefulness.requiresOneOf must be an array of capability types when present.');
  }
  if (manifest.usefulness.emptyState !== undefined && !hasText(manifest.usefulness.emptyState)) {
    errors.push('usefulness.emptyState must be a non-empty string when present.');
  }
}

function validateWidgetSemantics(manifest, errors) {
  const widget = manifest.homepage?.widget;
  if (widget === undefined) return;
  if (!isRecord(widget)) {
    errors.push('homepage.widget must be an object when present.');
    return;
  }
  if (widget.type !== 'calendar' || widget.view !== 'monthly' || widget.showTime !== true) {
    errors.push('homepage.widget currently supports monthly calendar widgets only.');
  }
  if (!Number.isInteger(widget.maxEvents) || widget.maxEvents < 1 || widget.maxEvents > 50) {
    errors.push('homepage.widget.maxEvents must be a whole number from 1 to 50.');
  }
  if (!Array.isArray(widget.integrations) || widget.integrations.length < 1 || widget.integrations.length > 3) {
    errors.push('homepage.widget.integrations must contain one to three iCal integrations.');
    return;
  }
  for (const [index, integration] of widget.integrations.entries()) {
    const prefix = `homepage.widget.integrations[${index}]`;
    if (!isRecord(integration)) {
      errors.push(`${prefix} must be an object.`);
      continue;
    }
    if (integration.type !== 'ical') errors.push(`${prefix}.type must be ical.`);
    for (const field of ['color', 'name', 'url']) {
      if (!hasText(integration[field])) errors.push(`${prefix}.${field} is required.`);
    }
    if (hasText(integration.url) && !/^(?:https?:\/\/|\$\{app\.publicUrl\})/u.test(integration.url)) {
      errors.push(`${prefix}.url must be an HTTP URL or app public URL template.`);
    }
  }
}

function readsMcp(manifest) {
  const services = isRecord(manifest.resources?.services) ? Object.values(manifest.resources.services) : [];
  return services.some((service) => isRecord(service?.env)
    && Object.values(service.env).some((value) => typeof value === 'string' && value.includes('${mcp.')));
}

function validateAssistantSemantics(manifest, errors) {
  if (manifest.assistant === undefined) return;
  if (!isRecord(manifest.assistant)) {
    errors.push('assistant must be an object.');
    return;
  }
  if (!readsMcp(manifest)) {
    errors.push('assistant is declared but no service reads ${mcp.*}, so the app could never reach the suite\'s tools.');
  }
  if (typeof manifest.minimumMosVersion === 'string' && compareSemver(manifest.minimumMosVersion, ASSISTANT_MINIMUM_MOS_VERSION) < 0) {
    errors.push(`assistant requires minimumMosVersion ${ASSISTANT_MINIMUM_MOS_VERSION} or later.`);
  }
}

function validateManifestSemantics(manifest, { packageDir = null } = {}) {
  const errors = [];
  if (!isRecord(manifest)) return errors;
  validatePackageFiles(manifest, packageDir, errors);
  validateIconSemantics(manifest, packageDir, errors);
  validateSetupSemantics(manifest, errors);
  validateAccountSemantics(manifest, errors);
  validateResourceSemantics(manifest, packageDir, errors);
  validatePackageSizeSemantics(manifest, errors);
  validateStorageSemantics(manifest, errors);
  validateRetiredSemantics(manifest, errors);
  validateRouteSemantics(manifest, errors);
  validateHealthSemantics(manifest, errors);
  validateCatalogSemantics(manifest, packageDir, errors);
  validateTemplates(manifest, errors);
  validateAssistantSemantics(manifest, errors);
  validateExportsSemantics(manifest, errors);
  validateAiToolsFile(manifest, packageDir, errors);
  validateConfigTargetsSemantics(manifest, errors);
  validateIntegrationsSemantics(manifest, errors);
  validateUsefulnessSemantics(manifest, errors);
  validateWidgetSemantics(manifest, errors);
  return errors;
}

module.exports = {
  APP_ID_PATTERN,
  ENV_KEY_PATTERN,
  validateManifestSemantics,
};
