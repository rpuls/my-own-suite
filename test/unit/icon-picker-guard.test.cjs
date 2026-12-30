const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const repoRoot = path.resolve(__dirname, '..', '..');
const frontendRoot = path.join(repoRoot, 'suite-manager', 'frontend', 'src');
const PICKER = 'suite-manager/frontend/src/components/IconPicker.tsx';

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(fullPath);
    return /\.tsx?$/u.test(entry.name) ? [path.relative(repoRoot, fullPath).split(path.sep).join('/')] : [];
  });
}

const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8');

test('the icon picker is built in one place, and every icon field uses it', () => {
  const builders = sourceFiles(frontendRoot).filter((file) => file !== PICKER && /role="combobox"|mos-icon-picker/u.test(read(file)));
  assert.deepEqual(builders, [], `Use <IconPicker> from ${PICKER} instead of building an icon field.`);
  const typedIcons = sourceFiles(frontendRoot).filter((file) => /<TextInput\b[^>]*label="Icon"/u.test(read(file)));
  assert.deepEqual(typedIcons, [], 'An icon field is an <IconPicker>, not a text box the owner fills in from memory.');
});
