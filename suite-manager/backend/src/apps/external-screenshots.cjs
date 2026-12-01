const fs = require('node:fs');
const path = require('node:path');

// The screenshots an external package ships, copied out of the archive MOS already
// downloaded, so the browser loads them from Suite Manager and never from the git host.
// Kept per package digest: one digest's files never change, and a preview and a cached
// card of the same package share them.
const SCREENSHOT_TYPES = new Set(['.jpeg', '.jpg', '.png', '.webp']);
const MAX_SCREENSHOTS = 8;
const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;
// A preview of a source the owner has not added belongs to no cached card, so its
// screenshots outlive the next prune by this long rather than vanishing while open.
const UNREFERENCED_GRACE_MS = 24 * 60 * 60 * 1_000;
const DIGEST_HEX = /^[a-f0-9]{64}$/u;

function digestHex(packageDigest) {
  const hex = String(packageDigest || '').replace(/^sha256:/u, '');
  return DIGEST_HEX.test(hex) ? hex : null;
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

// A declared screenshot as a regular file inside the package, or null.
function packageFile(packageDir, src) {
  if (!packageDir || typeof src !== 'string' || /^[a-z][a-z0-9+.-]*:/iu.test(src)) return null;
  const relative = path.posix.normalize(src.replace(/\\/gu, '/'));
  if (relative.startsWith('../') || relative === '..' || path.posix.isAbsolute(relative)) return null;
  if (!SCREENSHOT_TYPES.has(path.posix.extname(relative).toLowerCase())) return null;
  const file = path.join(packageDir, ...relative.split('/'));
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && stat.size <= MAX_SCREENSHOT_BYTES ? file : null;
  } catch {
    return null;
  }
}

class ExternalScreenshots {
  constructor({ now = () => new Date(), stateDir }) {
    this.now = now;
    this.root = path.join(stateDir, 'external-package-screenshots');
  }

  // Copies what `entry` declares and returns its catalog screenshots, each addressed at its copy.
  keep({ manifest, packageDigest, packageDir }) {
    const hex = digestHex(packageDigest);
    const declared = Array.isArray(manifest?.catalog?.screenshots) ? manifest.catalog.screenshots : [];
    if (!hex) return [];
    const dir = path.join(this.root, hex);
    const kept = [];
    for (const screenshot of declared) {
      const file = kept.length < MAX_SCREENSHOTS ? packageFile(packageDir, screenshot?.src) : null;
      if (!file) continue;
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(file, path.join(dir, `${kept.length}${path.extname(file).toLowerCase()}`));
      kept.push({ alt: text(screenshot.alt), caption: text(screenshot.caption), src: `/suite-manager/api/apps/sources/screenshots/${hex}/${kept.length}` });
    }
    if (kept.length) fs.utimesSync(dir, this.now(), this.now());
    return kept;
  }

  file(hex, index) {
    if (!DIGEST_HEX.test(String(hex)) || !Number.isInteger(index) || index < 0 || index >= MAX_SCREENSHOTS) return null;
    const dir = path.join(this.root, hex);
    try {
      const name = fs.readdirSync(dir).find((entry) => path.parse(entry).name === String(index));
      return name ? path.join(dir, name) : null;
    } catch {
      return null;
    }
  }

  // Deletes the copies of every digest no cached card refers to, once past the grace period.
  prune(referencedDigests) {
    const keep = new Set([...referencedDigests].map(digestHex).filter(Boolean));
    let dirs;
    try { dirs = fs.readdirSync(this.root); } catch { return; }
    const cutoff = this.now().getTime() - UNREFERENCED_GRACE_MS;
    for (const hex of dirs) {
      if (keep.has(hex)) continue;
      const dir = path.join(this.root, hex);
      try {
        if (fs.statSync(dir).mtimeMs < cutoff) fs.rmSync(dir, { force: true, recursive: true });
      } catch {}
    }
  }
}

module.exports = { ExternalScreenshots };
