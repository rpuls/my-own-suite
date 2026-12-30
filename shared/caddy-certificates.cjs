const fs = require('node:fs');
const path = require('node:path');
const { X509Certificate } = require('node:crypto');

const CADDY_CERTIFICATES_DIR = process.env.MOS_CADDY_CERTIFICATES_DIR || '/var/lib/caddy/.local/share/caddy/certificates';

function readDirectoryNames(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

function certificateExpiry(file) {
  return Date.parse(new X509Certificate(fs.readFileSync(file)).validTo);
}

// Every name Caddy holds an unexpired certificate for, under any issuer, with a
// wildcard's `wildcard_.<base>` folder read back as `*.<base>`.
function storedCertificateNames({ dir = CADDY_CERTIFICATES_DIR, expiryOf = certificateExpiry, now = Date.now() } = {}) {
  const names = new Set();
  for (const issuer of readDirectoryNames(dir)) {
    for (const folder of readDirectoryNames(path.join(dir, issuer))) {
      try {
        if (expiryOf(path.join(dir, issuer, folder, `${folder}.crt`)) > now) names.add(folder.replace(/^wildcard_\./u, '*.'));
      } catch {}
    }
  }
  return [...names].sort();
}

module.exports = { storedCertificateNames };
