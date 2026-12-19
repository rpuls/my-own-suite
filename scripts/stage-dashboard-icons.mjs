#!/usr/bin/env node
// Installs the Dashboard Icons pictures on this machine, at the commit the
// committed index pins, so Suite Manager serves every icon from its own disk.
// Install and every platform update run it through `npm run build:client`; an
// unchanged pin is skipped. A failed download never fails the build: the
// picker says the pictures are missing, and the next update tries again.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { commit, icons, repository } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'suite-manager', 'backend', 'src', 'homepage', 'dashboard-icons.json'), 'utf8'));
const root = path.join(repoRoot, '.cache', 'dashboard-icons');
const checkout = path.join(root, commit);
const marker = path.join(checkout, '.staged');
const FETCH_TIMEOUT_MS = 15 * 60 * 1000;
const patterns = ['/LICENSE', ...Object.values(icons).map(([file]) => `/${file}`)];
const stamp = createHash('sha256').update(patterns.join('\n')).digest('hex');

function git(...args) {
  execFileSync('git', ['-c', `core.hooksPath=${path.join(checkout, '.no-hooks')}`, ...args], { cwd: checkout, stdio: ['ignore', 'ignore', 'inherit'], timeout: FETCH_TIMEOUT_MS });
}

function stage() {
  fs.rmSync(checkout, { force: true, recursive: true });
  fs.mkdirSync(checkout, { recursive: true });
  // Blob-filtered and sparse: only the one file each icon is served as is downloaded.
  git('init', '--quiet');
  git('remote', 'add', 'origin', `https://github.com/${repository}.git`);
  git('fetch', '--quiet', '--depth', '1', '--filter=blob:none', 'origin', commit);
  fs.writeFileSync(path.join(checkout, '.git', 'info', 'sparse-checkout'), `${patterns.join('\n')}\n`);
  git('config', 'core.sparseCheckout', 'true');
  git('-c', 'advice.detachedHead=false', 'checkout', '--quiet', commit);
  fs.rmSync(path.join(checkout, '.git'), { force: true, recursive: true });
  fs.writeFileSync(marker, stamp);
}

if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === stamp) {
  console.log(`Dashboard icons: already installed at ${commit.slice(0, 12)}.`);
} else {
  try {
    stage();
    for (const entry of fs.readdirSync(root)) if (entry !== commit) fs.rmSync(path.join(root, entry), { force: true, recursive: true });
    console.log(`Dashboard icons: installed ${Object.keys(icons).length} icons at ${commit.slice(0, 12)}.`);
  } catch (error) {
    fs.rmSync(checkout, { force: true, recursive: true });
    console.warn(`Dashboard icons: could not be installed (${error.message.split('\n')[0]}). The icon picker shows names without pictures until the next update.`);
  }
}
