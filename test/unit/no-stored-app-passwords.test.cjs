'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const appsDir = path.resolve(__dirname, '..', '..', 'apps');

// Secrets an owner types for a service outside the app, which MOS must keep to pass on.
// An entry here names the package and field, and why MOS keeps it.
const OUTSIDE_SERVICE_SECRETS = new Map();

function manifests() {
  return fs.readdirSync(appsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(appsDir, entry.name, 'manifest.json')))
    .map((entry) => JSON.parse(fs.readFileSync(path.join(appsDir, entry.name, 'manifest.json'), 'utf8')));
}

test('no package asks the owner for an app password MOS would then keep', () => {
  for (const manifest of manifests()) {
    for (const field of manifest.setup?.fields || []) {
      if (field.generated || !(field.type === 'password' || (field.secret === true && /password/iu.test(field.id)))) continue;
      assert.ok(
        OUTSIDE_SERVICE_SECRETS.has(`${manifest.id}/${field.id}`),
        `apps/${manifest.id} asks for "${field.id}" as a stored password; an owner's app password belongs in the package's account command, never in setup`,
      );
    }
  }
});
