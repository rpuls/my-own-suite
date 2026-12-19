'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { CodedError } = require('../../../../shared/coded-error.cjs');
const INDEX = require('./dashboard-icons.json');

// A picked icon is this path on the suite's own address: Homepage draws a path
// as an image as it is, so the owner's browser asks Suite Manager and never a CDN.
const ICON_PATH_PREFIX = '/suite-manager/api/customize/icons/';
const RESULT_LIMIT = 48;
const MAX_ICON_BYTES = 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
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

const ICONS = Object.entries(INDEX.icons).map(([id, [format, aliases, categories]]) => {
  const name = displayName(id);
  const lowerAliases = aliases.map((alias) => alias.toLowerCase());
  return {
    aliases: lowerAliases,
    format,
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

// An icon name the set knows becomes the suite's own copy of it; anything else,
// an image path or address included, is drawn by Homepage as it was given.
function tileIconFor(value) {
  const icon = BY_ID.get(String(value || '').trim().toLowerCase());
  return icon ? `${ICON_PATH_PREFIX}${icon.id}` : value;
}

function looksLike(format, bytes) {
  if (format === 'png') return bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  return /<svg[\s>]/iu.test(bytes.toString('utf8'));
}

// Each icon is fetched once from the pinned upstream commit and kept until the pin
// moves, so the tile keeps the art the owner picked and a reload asks nobody.
class DashboardIconFiles {
  constructor({ cacheRoot, fetchImpl = fetch, index = INDEX }) {
    this.commit = index.commit;
    this.directory = path.join(cacheRoot, index.commit);
    this.fetch = fetchImpl;
    this.inFlight = new Map();
    this.repository = index.repository;
    this.pruned = false;
  }

  async file(id) {
    const icon = BY_ID.get(id);
    if (!icon) throw new DashboardIconError('DASHBOARD_ICON_NOT_FOUND', 'There is no icon by that name.', 404);
    const target = path.join(this.directory, `${icon.id}.${icon.format}`);
    if (fs.existsSync(target)) return target;
    if (!this.inFlight.has(target)) {
      this.inFlight.set(target, this.download(icon, target).finally(() => this.inFlight.delete(target)));
    }
    await this.inFlight.get(target);
    return target;
  }

  async download(icon, target) {
    const url = `https://raw.githubusercontent.com/${this.repository}/${this.commit}/${icon.format}/${icon.id}.${icon.format}`;
    let bytes;
    try {
      const response = await this.fetch(url, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`answered ${response.status}`);
      bytes = Buffer.from(await response.arrayBuffer());
    } catch {
      throw new DashboardIconError('DASHBOARD_ICON_UNAVAILABLE', 'MOS could not fetch this icon. Check that the server can reach the internet.', 502);
    }
    if (bytes.length > MAX_ICON_BYTES || !looksLike(icon.format, bytes)) {
      throw new DashboardIconError('DASHBOARD_ICON_UNAVAILABLE', 'The icon MOS fetched is not an image it can use.', 502);
    }
    await this.pruneOtherCommits();
    await fsp.mkdir(this.directory, { recursive: true });
    const temporary = `${target}.tmp-${process.pid}`;
    await fsp.writeFile(temporary, bytes);
    await fsp.rename(temporary, target);
  }

  async pruneOtherCommits() {
    if (this.pruned) return;
    this.pruned = true;
    const root = path.dirname(this.directory);
    const entries = await fsp.readdir(root).catch(() => []);
    await Promise.all(entries.filter((entry) => entry !== this.commit).map((entry) => fsp.rm(path.join(root, entry), { force: true, recursive: true })));
  }
}

module.exports = { DashboardIconFiles, ICON_PATH_PREFIX, searchIcons, tileIconFor };
