const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const frontendSrc = path.resolve(__dirname, '..', '..', 'frontend', 'src');
const OWNER = 'features/ai-activity/AssistantAvatar.tsx';

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(fullPath) : [fullPath];
  });
}

test('every screen draws an assistant through AssistantAvatar, so no two screens picture it differently', () => {
  const offenders = sourceFiles(frontendSrc)
    .filter((file) => /\.tsx?$/u.test(file))
    .map((file) => ({ relativePath: path.relative(frontendSrc, file).split(path.sep).join('/'), source: fs.readFileSync(file, 'utf8') }))
    .filter(({ relativePath, source }) => relativePath !== OWNER && (/<Avatar\b/u.test(source) || /\bavatarOf\(/u.test(source.replace(/export function avatarOf\(/u, ''))))
    .map(({ relativePath }) => relativePath)
    .sort();

  assert.deepEqual(offenders, [], `These files draw an assistant's avatar themselves: ${offenders.join(', ')}. Use <AssistantAvatar>, which gives an installed app its own icon and anyone else a monogram.`);
});
