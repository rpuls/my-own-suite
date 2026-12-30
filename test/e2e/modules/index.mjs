import { ai } from './ai.mjs';
import { aiService } from './ai-service.mjs';
import { absent, app, connect, install, installed, lifecycle, password, routes, suiteSignIn, tiles, update, updateOffered, verify } from './apps.mjs';
import { backup, cleanup, driveAway, driveFound, eraseOtherArchive, renameStorage, restore, takeover } from './backups.mjs';
import { compare } from './compare.mjs';
import { diagnostics } from './diagnostics.mjs';
import { drive, driveCheck, driveEject, driveHibernated, drivePull, powerCut, reboot, uninstall, useAgain } from './drive.mjs';
import { files, filesLeftovers, filesLive, filesReadOnly } from './files.mjs';
import { homepage, homepageCheck } from './homepage.mjs';
import { dns01 } from './https.mjs';
import { reset } from './lab.mjs';
import { accountLeaks, installLeaks } from './leaks.mjs';
import { marketing } from './marketing.mjs';
import { network } from './network.mjs';
import { owner } from './owner.mjs';
import { platformUpdate } from './platform.mjs';

// Step name (see steps.mjs) → what runs it, given the run context and the arg.
export const MODULES = {
  absent,
  'account-leaks': accountLeaks,
  'install-leaks': installLeaks,
  ai,
  'ai-service': aiService,
  app,
  backup,
  cleanup,
  compare,
  connect,
  diagnostics,
  dns01,
  drive,
  'drive-check': driveCheck,
  'drive-eject': driveEject,
  'drive-hibernated': driveHibernated,
  'drive-pull': drivePull,
  'drive-files': files,
  'drive-files-leftovers': filesLeftovers,
  'drive-found': driveFound,
  'drive-files-live': filesLive,
  'drive-files-read-only': filesReadOnly,
  'erase-other-archive': eraseOtherArchive,
  'drive-away': driveAway,
  homepage,
  'homepage-check': homepageCheck,
  install,
  installed,
  lifecycle,
  marketing,
  network,
  owner,
  password,
  'platform-update': platformUpdate,
  'power-cut': powerCut,
  reboot,
  'rename-storage': renameStorage,
  reset,
  restore,
  routes,
  'suite-sign-in': suiteSignIn,
  takeover,
  tiles,
  uninstall,
  update,
  'update-offered': updateOffered,
  'use-again': useAgain,
  verify,
};
