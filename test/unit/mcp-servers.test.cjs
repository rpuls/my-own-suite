'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

const SUITE_DIR = path.join(__dirname, 'mcp-servers');

// Windows ships a python3 that only opens the Store, so a name counts once --version answers.
function python() {
  return ['python3', 'python'].find((name) => spawnSync(name, ['--version'], { encoding: 'utf8' }).status === 0) || null;
}

test('the Python tests of the apps\' MCP servers pass', () => {
  const interpreter = python();
  assert.ok(interpreter, 'These tests need Python 3: neither python3 nor python runs on this machine.');
  const run = spawnSync(interpreter, ['-B', '-m', 'unittest', 'discover', '-s', SUITE_DIR, '-p', 'test_*.py'], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
});
