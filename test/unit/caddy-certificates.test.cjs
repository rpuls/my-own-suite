const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { storedCertificateNames } = require('../../shared/caddy-certificates.cjs');

function storage(certificates) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-caddy-certs-'));
  for (const [issuer, folder] of certificates) {
    fs.mkdirSync(path.join(dir, issuer, folder), { recursive: true });
    fs.writeFileSync(path.join(dir, issuer, folder, `${folder}.crt`), folder);
  }
  return dir;
}

test('stored certificates are named across issuers, a wildcard folder as its wildcard, an expired one left out', () => {
  const dir = storage([
    ['acme-v02.api.letsencrypt.org-directory', 'home.example.com'],
    ['acme-v02.api.letsencrypt.org-directory', 'wildcard_.example.com'],
    ['acme.zerossl.com-v2-dv90', 'memos.example.com'],
    ['acme-v02.api.letsencrypt.org-directory', 'old.example.com'],
  ]);
  const expiryOf = (file) => (path.basename(file) === 'old.example.com.crt' ? 1_000 : 9_000);

  assert.deepEqual(storedCertificateNames({ dir, expiryOf, now: 5_000 }), ['*.example.com', 'home.example.com', 'memos.example.com']);
});

test('a folder without a readable certificate, or no storage at all, names nothing', () => {
  const dir = storage([['acme-v02.api.letsencrypt.org-directory', 'home.example.com']]);
  assert.deepEqual(storedCertificateNames({ dir, now: 0 }), []);
  assert.deepEqual(storedCertificateNames({ dir: path.join(dir, 'missing') }), []);
});
