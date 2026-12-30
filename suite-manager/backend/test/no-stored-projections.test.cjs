const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const SRC = path.join(__dirname, '..', 'src');
const STORE = path.join(SRC, 'state', 'suite-manager-store.cjs');
const FORBIDDEN = ['app_instance_projections', 'content_json', 'getAppProjections', 'replaceAppProjections'];

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.cjs') ? [full] : [];
  });
}

// Migrations are the one place that may name the old table: they are what moved it.
function withoutMigrations(file, text) {
  if (file !== STORE) return text;
  const start = text.indexOf('const MIGRATIONS = [');
  const end = text.indexOf('\n];', start);
  return text.slice(0, start) + text.slice(end);
}

test('no Suite Manager code stores or reads back rendered projections', () => {
  const offences = sourceFiles(SRC).flatMap((file) => {
    const text = withoutMigrations(file, fs.readFileSync(file, 'utf8'));
    return FORBIDDEN.filter((name) => text.includes(name)).map((name) => `${path.relative(SRC, file)} mentions ${name}`);
  });
  assert.deepEqual(offences, []);
});
