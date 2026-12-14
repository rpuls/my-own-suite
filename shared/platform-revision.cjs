const { execFileSync } = require('node:child_process');
const path = require('node:path');

const PLATFORM_REPO_ROOT = path.resolve(__dirname, '..');

// The commit of the checkout this process runs from; null when git cannot say.
// The checkout belongs to root and Suite Manager runs as the runtime user, hence safe.directory.
function readPlatformRevision(repoRoot = PLATFORM_REPO_ROOT) {
  try {
    const revision = execFileSync('git', ['-c', `safe.directory=${repoRoot}`, '-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return /^[0-9a-f]{40}$/u.test(revision) ? revision : null;
  } catch {
    return null;
  }
}

module.exports = { readPlatformRevision };
