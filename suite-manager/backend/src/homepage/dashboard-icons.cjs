'use strict';

const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');

const { CodedError } = require('../../../../shared/coded-error.cjs');
const INDEX = require('./dashboard-icons.json');

// A picked icon is this path on the suite's own address: Homepage draws a path
// as an image as it is, so the owner's browser asks Suite Manager and never a CDN.
const ICON_PATH_PREFIX = '/suite-manager/api/customize/icons/';
const RESULT_LIMIT = 48;
const INSTALL_ROOT = path.resolve(__dirname, '..', '..', '..', '..', '.cache', 'dashboard-icons');
const FEATURED = [
  'home-assistant', 'jellyfin', 'plex', 'nextcloud', 'bitwarden', 'paperless-ngx',
  'proxmox', 'truenas', 'synology', 'unraid', 'pi-hole', 'adguard-home', 'portainer', 'grafana',
  'firefox', 'google-chrome', 'github', 'gitlab', 'youtube', 'netflix', 'spotify', 'google-drive',
];
const FEATURED_RANK = new Map(FEATURED.map((id, rank) => [id, rank]));
const ACRONYMS = { ai: 'AI', api: 'API', aws: 'AWS', dns: 'DNS', nas: 'NAS', tv: 'TV', ui: 'UI', vpn: 'VPN' };

function displayName(id) {
  return id.split(/[-_]/u).map((part) => ACRONYMS[part] ?? `${part.charAt(0).toUpperCase()}${part.slice(1)}`).join(' ');
}

const ICONS = Object.entries(INDEX.icons).map(([id, [file, aliases, categories]]) => {
  const name = displayName(id);
  const lowerAliases = aliases.map((alias) => alias.toLowerCase());
  return {
    aliases: lowerAliases,
    file,
    id,
    name,
    named: `${id} ${name.toLowerCase()}`,
    searchText: [id, name, ...lowerAliases, ...categories].join(' ').toLowerCase(),
  };
});
const BY_ID = new Map(ICONS.map((icon) => [icon.id, icon]));

class DashboardIconError extends CodedError {
  constructor(code, message, statusCode) { super(code, message, { statusCode }); }
}

// Lower is better: the exact name, then a name that starts with the query, then
// every term in the name, then in an alias, then a category alone.
function rankOf(icon, terms) {
  const phrase = terms.join(' ');
  const slug = terms.join('-');
  if (icon.id === slug || icon.name.toLowerCase() === phrase || icon.aliases.includes(phrase)) return 0;
  if (icon.id.startsWith(slug) || icon.name.toLowerCase().startsWith(phrase)) return 1;
  if (terms.every((term) => icon.named.includes(term))) return 2;
  if (terms.every((term) => icon.named.includes(term) || icon.aliases.some((alias) => alias.includes(term)))) return 3;
  return 4;
}

function byCommonness(left, right) {
  return (FEATURED_RANK.get(left.id) ?? Infinity) - (FEATURED_RANK.get(right.id) ?? Infinity)
    || left.id.length - right.id.length
    || left.id.localeCompare(right.id);
}

// Every space-separated term must appear somewhere in the id, name, aliases or categories.
function searchIcons(query, { limit = RESULT_LIMIT } = {}) {
  const terms = String(query || '').toLowerCase().split(/\s+/u).filter(Boolean);
  const found = terms.length
    ? ICONS.filter((icon) => terms.every((term) => icon.searchText.includes(term)))
      .map((icon) => ({ icon, rank: rankOf(icon, terms) }))
      .sort((left, right) => left.rank - right.rank || byCommonness(left.icon, right.icon))
      .map(({ icon }) => icon)
    : [...ICONS].sort(byCommonness);
  return found.slice(0, limit).map(({ id, name }) => ({ id, name, src: `${ICON_PATH_PREFIX}${id}` }));
}

// Homepage fetches these sets from jsDelivr, and none of them is installed with MOS.
const UNINSTALLED_SET_PREFIX = /^(?:mdi|si|sh)-/u;

// What Homepage can draw without the owner's browser asking a CDN: a path or
// address as given, the suite's own copy of a set icon by name, and for a name
// the set does not hold, null, meaning no icon at all.
function suiteIcon(value) {
  const text = String(value ?? '').trim();
  if (/^(?:https?:\/\/|\/)/iu.test(text) || UNINSTALLED_SET_PREFIX.test(text)) return text;
  const icon = BY_ID.get(text.toLowerCase().replace(/\.(?:png|svg|webp)$/u, ''));
  return icon ? `${ICON_PATH_PREFIX}${icon.id}` : null;
}

// Every `icon` in a Homepage file, whoever wrote it, through suiteIcon. Content
// that is not YAML is returned as it is, for the agent to refuse in its own words.
function withSuiteIcons(content) {
  const document = YAML.parseDocument(String(content ?? ''));
  if (document.errors.length) return content;
  let changed = false;
  YAML.visit(document, {
    Pair(_, pair) {
      if (pair.key?.value !== 'icon' || !YAML.isScalar(pair.value) || typeof pair.value.value !== 'string') return undefined;
      const icon = suiteIcon(pair.value.value);
      if (icon === pair.value.value) return undefined;
      changed = true;
      if (icon === null) return YAML.visit.REMOVE;
      pair.value.value = icon;
      return undefined;
    },
  });
  return changed ? String(document) : content;
}

// The pictures scripts/stage-dashboard-icons.mjs installed with MOS, at the commit
// the index pins. Nothing is fetched here: a missing picture is a 404.
class DashboardIconFiles {
  constructor({ installRoot = INSTALL_ROOT, index = INDEX } = {}) {
    this.directory = path.join(installRoot, index.commit);
  }

  file(id) {
    const icon = BY_ID.get(id);
    if (!icon) throw new DashboardIconError('DASHBOARD_ICON_NOT_FOUND', 'There is no icon by that name.', 404);
    const target = path.join(this.directory, icon.file);
    if (!fs.existsSync(path.join(this.directory, '.staged')) || !fs.existsSync(target)) {
      throw new DashboardIconError('DASHBOARD_ICON_NOT_INSTALLED', 'This icon\'s picture is not installed on this server. The next platform update installs it.', 404);
    }
    return target;
  }
}

module.exports = { DashboardIconFiles, ICON_PATH_PREFIX, searchIcons, suiteIcon, withSuiteIcons };
