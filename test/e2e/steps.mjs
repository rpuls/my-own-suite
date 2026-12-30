// What every step token means, how long it may take, and the named paths built
// from them. Pure on purpose: the CLI lists and resolves paths with no browser,
// and the unit tests hold it to naming no app.

export const STEPS = {
  reset: { arg: 'none', budgetMinutes: 5, describe: 'Reset the lab to first-run setup: apps, owner, settings and the domain go; backups stay.' },
  owner: { arg: 'none', budgetMinutes: 4, describe: 'Create the owner, or sign in, and answer the terms and handover gates.' },
  homepage: { arg: 'none', budgetMinutes: 6, describe: 'Add a website and a home-network app to Homepage, to look for after a restore.' },
  'homepage-check': { arg: 'none', budgetMinutes: 4, describe: 'The Homepage entries `homepage` added are still there.' },
  drive: { arg: 'filesystem', budgetMinutes: 2, describe: 'Give the lab a drive for apps that keep files on one, unless it has one already: a FAT32 disk image on a loop device, or NTFS for `drive:ntfs`.' },
  'drive-pull': { arg: 'none', budgetMinutes: 8, describe: "Pull the apps' drive out without ejecting it and plug it back in; it must come back working, read-write, with its apps running on it and its row saying it was pulled while in use." },
  'drive-hibernated': { arg: 'none', budgetMinutes: 8, describe: "Pull the apps' NTFS drive, mark it as a Windows computer that hibernated with it plugged in would, and plug it back in; it must open read-only with its readers running." },
  'drive-check': { arg: 'none', budgetMinutes: 15, describe: "The read-only drive's row explains how to check it on a Windows computer; the lab stands in for that trip, and the drive must come back read-write with its apps running." },
  'drive-eject': { arg: 'none', budgetMinutes: 10, describe: 'Eject the drive from Settings, unplug it and plug it back in; it must come back working with no check.' },
  'power-cut': { arg: 'none', budgetMinutes: 15, restartsLab: true, describe: 'Reset the lab on the spot with the drive mounted, as a power cut would; the drive must come back working with its apps running.' },
  'drive-files': { arg: 'none', budgetMinutes: 30, describe: "In the files screen of the apps' drive: make a folder, add a multi-GB file while the connection is cut twice, download it back byte for byte, rename it, move it, and delete the lot." },
  'drive-files-read-only': { arg: 'none', budgetMinutes: 5, describe: "The apps' drive needs a check: its files can be browsed and downloaded, and every change is refused." },
  'drive-files-live': { arg: 'none', budgetMinutes: 10, describe: "Eject the apps' drive under an open files screen, which closes, then plug it back in, and the screen opens again without a reload." },
  'drive-files-leftovers': { arg: 'none', budgetMinutes: 5, describe: 'The folder an uninstalled app left on a drive is listed last and greyed in the apps folder, and deleting it whole from its row gives the space back.' },
  'drive-found': { arg: 'none', budgetMinutes: 8, describe: "A drive MOS was never told about, holding another server's backups, is opened on sight when plugged in: Storage says what it holds and Backups lists them, with no claim made." },
  'erase-other-archive': { arg: 'none', budgetMinutes: 10, describe: "Plant another server's archive beside this run's disk backup and erase it from Backups: it goes from the list and the drive, and this server's own backups beside it stay." },
  'drive-away': { arg: 'none', budgetMinutes: 12, describe: "Back up to a spare drive from Back up now and pull it: the drive and its backups leave Storage and Backups, and plugged back in they are listed again as this server's." },
  'rename-storage': { arg: 'none', budgetMinutes: 6, describe: 'Rename the backup drive and a spare drive in Settings → Storage: Backups and the picker use the new names, and an empty name gives a drive its own label back.' },
  'use-again': { arg: 'none', budgetMinutes: 10, describe: "Eject the apps' drive and bring it back with Use it again on its row, no cable touched: it is ready read-write and its apps run." },
  reboot: { arg: 'none', budgetMinutes: 15, restartsLab: true, describe: "Restart the lab; every drive open before is open again, with the same app folders, uninstalled apps' included." },
  dns01: { arg: 'none', budgetMinutes: 30, describe: 'Move the suite to the DNS-01 domain in test/e2e/.env, which rebuilds every installed app one at a time; later steps use its https address.' },
  install: { arg: 'app', budgetMinutes: 25, describe: 'Install the app from the Apps screen with its Homepage tile, and wait until it runs.' },
  app: { arg: 'app', budgetMinutes: 20, describe: "Open the app from its Homepage tile and run the app's own journey." },
  verify: { arg: 'app', budgetMinutes: 12, describe: "Run the app's own check that what its journey made is still there." },
  ai: { arg: 'app', budgetMinutes: 8, https: true, describe: "Connect a scripted assistant through the AI gateway with See and do for the app: it must be offered exactly the tools the app's ai-tools.json offers, and the app's own AI checks must call every one." },
  'ai-service': { arg: 'app', budgetMinutes: 20, describe: "Add a fake AI service on this machine in Settings and turn it on for the app, which restarts it; the app's own module makes the app ask it something as a user would, the request must reach it with the model and key, and the app is turned off and the service removed again." },
  update: { arg: 'app', budgetMinutes: 30, describe: 'Review and apply the update the app is offered, and wait until the new version runs.' },
  'update-offered': { arg: 'app', budgetMinutes: 30, describe: 'As `update`, for an app that may be offered none: one already on the newest package is left as it is.' },
  lifecycle: { arg: 'app', budgetMinutes: 15, describe: 'Stop the app, start it again, and wait until it runs.' },
  password: { arg: 'app', budgetMinutes: 10, describe: "Set a new app password from the app's settings with the Suite Manager password: the app must take the new one and refuse the old, and is set back. An app that cannot reset must not offer it." },
  'suite-sign-in': { arg: 'app', budgetMinutes: 5, https: true, describe: "In a browser signed in to nothing, use the app's Sign in with My Own Suite: MOS asks the owner to sign in, hands the browser back, and the app opens as the account MOS linked to the owner. MOS offers it only on HTTPS, so a plain lab moves to HTTPS first." },
  tiles: { arg: 'none', budgetMinutes: 6, describe: 'Every installed app tile on Homepage leads to that app on the current address.' },
  routes: { arg: 'none', budgetMinutes: 8, describe: 'Every installed app answers on its address without a server error.' },
  connect: { arg: 'none', budgetMinutes: 5, describe: 'Connect every installed app to the installed providers it can use.' },
  installed: { arg: 'apps', budgetMinutes: 1, describe: 'Exactly these apps are installed (comma-separated; `installed:` alone means none).' },
  absent: { arg: 'app', budgetMinutes: 1, describe: 'The app is not installed.' },
  uninstall: { arg: 'app', budgetMinutes: 3, describe: 'Uninstall the app; folders it kept on a drive stay there.' },
  backup: { arg: 'destination', budgetMinutes: 25, describe: 'Back up now, to the backup disk (`backup`) or to a new folder in the lab bucket (`backup:bucket`).' },
  restore: { arg: 'destination', budgetMinutes: 30, describe: "Restore this run's latest backup. `restore:bucket` first disconnects and reconnects the bucket, and opens it with the saved recovery key if it is locked." },
  takeover: { arg: 'none', budgetMinutes: 35, describe: "Find this run's latest disk backup beside a copy only another server's key opens: listed apart and locked, opened with that key but not changeable, and restoring from it makes this server that one, with its key and the drive." },
  'platform-update': { arg: 'wait', budgetMinutes: 50, describe: 'Apply the platform update the lab track offers. `platform-update:wait` waits up to 40 minutes for the track to move first.' },
  diagnostics: { arg: 'none', budgetMinutes: 8, describe: 'Export the diagnostics file and check it for leaked secrets, crashes and missing sections.' },
  'account-leaks': { arg: 'none', budgetMinutes: 40, describe: 'Give every installed app whose account MOS created a random canary password, then search the whole server for the canaries and for every install password this run typed: files, docker inspect, process environments and command lines, the journal, and the diagnostics export. Any hit fails. Passwords are set back afterwards.' },
  'install-leaks': { arg: 'none', budgetMinutes: 30, describe: 'After an upgrade: search the whole server for every install password this run typed, which the release before kept as a setup value, the same way `account-leaks` does. Any hit fails. Backup folders are left out, since a backup made before the update still holds what the server held then.' },
  marketing: { arg: 'none', budgetMinutes: 10, describe: 'Refresh the public site screenshots from the installed suite.' },
  compare: { arg: 'none', budgetMinutes: 5, describe: 'Pair every app screenshot taken earlier with the same one taken later; writes compare.html and compare.png.' },
  network: { arg: 'none', budgetMinutes: 2, describe: 'Check every host each app contacted, from the lab or in the browser, against the outbound list in its privacy review. The capture runs from the first step.' },
  cleanup: { arg: 'none', budgetMinutes: 10, describe: 'Delete the restore points and bucket folder this run made.' },
};

const DESTINATIONS = new Set(['local', 'bucket']);
const FILESYSTEMS = new Set(['ntfs']);

const feeds = (provider, consumer) => (provider.provides || []).some((type) => (consumer.accepts || []).includes(type));

// The app and the catalog apps it works with, read from their manifests so no path names
// a pair. Providers come first, so a consumer's journey finds them installed and running.
export function appGroup(app, catalog = []) {
  const self = catalog.find((item) => item.id === app);
  if (!self) return [app];
  const group = [self, ...catalog.filter((item) => item !== self && item.hasModule && (feeds(item, self) || feeds(self, item)))];
  const feedsGroup = (item) => group.some((other) => other !== item && feeds(item, other));
  return [...group.filter(feedsGroup), ...group.filter((item) => !feedsGroup(item))].map((item) => item.id);
}

const each = (step, apps) => apps.map((id) => `${step}:${id}`);
const offeringAi = (apps, catalog) => apps.filter((id) => catalog.find((item) => item.id === id)?.offersAiTools);
const readingAiService = (apps, catalog) => apps.filter((id) => catalog.find((item) => item.id === id)?.readsAiService);
const withAccount = (apps, catalog) => apps.filter((id) => catalog.find((item) => item.id === id)?.hasAccount);
const signingInWithSuite = (apps, catalog) => apps.filter((id) => catalog.find((item) => item.id === id)?.signsInWithSuite);

// Each provider among the apps is uninstalled and installed again, and every app
// it fed must still stop and start in between, without it.
function providerRemovals(apps, catalog) {
  const byId = new Map(catalog.map((item) => [item.id, item]));
  const fed = (provider) => apps.filter((id) => id !== provider && byId.has(id) && feeds(byId.get(provider), byId.get(id)));
  return apps.filter((id) => byId.has(id) && fed(id).length > 0)
    .flatMap((provider) => [`uninstall:${provider}`, `absent:${provider}`, ...each('lifecycle', fed(provider)), `install:${provider}`, 'connect']);
}

function installTogether(group) {
  return [...each('install', group), ...(group.length > 1 ? ['connect'] : []), ...each('app', group)];
}

export const NAMED_PATHS = {
  smoke: {
    describe: 'Reset the lab and create the owner.',
    build: () => ['reset', 'owner'],
  },
  'app-cycle': {
    app: true,
    describe: 'One app on a clean lab: back up, install, use it and its AI features, restore, and prove the restore removed it.',
    build: (app, catalog = []) => ['reset', 'owner', 'homepage', 'backup', `install:${app}`, `app:${app}`, ...each('password', withAccount([app], catalog)), ...each('ai-service', readingAiService([app], catalog)), 'tiles', 'routes', 'restore', 'homepage-check', `absent:${app}`, 'network', 'cleanup'],
  },
  'app-dr': {
    app: true,
    describe: "Disaster recovery: the app's data survives a bucket backup, a wiped lab and a restore from the bucket, with the apps it works with installed and connected.",
    build: (app, catalog) => {
      const group = appGroup(app, catalog);
      return ['reset', 'owner', ...installTogether(group), 'backup:bucket', 'reset', 'owner', 'restore:bucket', ...each('verify', group), ...each('suite-sign-in', signingInWithSuite(group, catalog)), 'routes', 'network', 'cleanup'];
    },
  },
  'drive-drills': {
    app: true,
    describe: "The app on an NTFS drive through what real life does to one: pulled without ejecting, left hibernated by Windows and checked there, ejected, a power cut, and a restart after it is uninstalled, its files still there after each.",
    build: (app) => [
      'reset', 'owner', 'drive:ntfs', `install:${app}`, `app:${app}`,
      'drive-pull', `verify:${app}`, 'drive-hibernated', 'drive-check', `verify:${app}`,
      'drive-eject', `verify:${app}`,
      'power-cut', `verify:${app}`,
      `uninstall:${app}`, 'reboot',
    ],
  },
  'drive-files': {
    app: true,
    describe: "The files screen on the app's NTFS drive: browse, add, download, rename, move and delete, then read-only, ejected and replugged under an open screen, and the folders it leaves when uninstalled.",
    build: (app) => [
      'reset', 'owner', 'drive:ntfs', `install:${app}`, `app:${app}`,
      'drive-files', 'drive-pull', 'drive-hibernated', 'drive-files-read-only', 'drive-check', 'drive-files-live',
      `uninstall:${app}`, 'drive-files-leftovers',
    ],
  },
  'drive-dr': {
    app: true,
    describe: "The storage story: the app's files on an NTFS drive and its data in a disk backup, a reset lab restored from that backup finds its files on the drive again, a copy of that backup only another server's key opens is taken over, and then another server's archive is erased, a spare backup drive forgotten, drives renamed, and the apps' drive ejected and used again.",
    build: (app) => ['reset', 'owner', 'drive:ntfs', `install:${app}`, `app:${app}`, 'backup', 'reset', 'owner', 'restore', `verify:${app}`, 'drive-found', 'takeover', 'erase-other-archive', 'drive-away', 'rename-storage', 'use-again', 'routes', 'network', 'cleanup'],
  },
  update: {
    app: true,
    describe: 'Update insurance: the journeys, the platform update, the app update, the checks, and before/after screenshot and network reports, with the apps it works with installed and connected.',
    build: (app, catalog) => {
      const group = appGroup(app, catalog);
      return ['reset', 'owner', ...installTogether(group), 'platform-update:wait', `update:${app}`, ...each('verify', group), ...each('ai', offeringAi(group, catalog)), 'routes', 'compare', 'network'];
    },
  },
  upgrade: {
    apps: true,
    describe: "Upgrade insurance on a lab installed from the last release: every catalog app (or the listed ones) is installed and used there, the platform is updated, each app is updated if it is offered one, and each app's own check must find its data and its sign-in, by password and with My Own Suite; then each new password, each app's AI tools and the diagnostics file are checked, and the install passwords must be gone from the server.",
    build: (apps, catalog = []) => [
      'reset', 'owner', 'drive', ...each('install', apps), 'connect', ...each('app', apps), 'platform-update:wait',
      ...each('update-offered', apps), ...each('verify', apps), ...each('suite-sign-in', signingInWithSuite(apps, catalog)),
      ...each('password', withAccount(apps, catalog)), ...each('ai', offeringAi(apps, catalog)), 'diagnostics', 'install-leaks',
      'routes', 'network',
    ],
  },
  full: {
    apps: true,
    describe: 'The whole platform with every catalog app (or the listed ones): what e2e:full ran, for all apps.',
    build: (apps, catalog) => {
      const byId = new Map(catalog.map((item) => [item.id, item]));
      const plain = apps.filter((id) => !byId.get(id)?.needsHttps);
      const secure = apps.filter((id) => byId.get(id)?.needsHttps);
      const [first, ...rest] = plain;
      if (!first) throw new Error('@full needs at least one app that works without HTTPS, so the backup it restores holds an app.');
      return [
        'reset', 'owner', 'homepage',
        `install:${first}`, 'backup',
        ...rest.map((id) => `install:${id}`),
        // Connected before the journeys, so apps that work together are used together.
        'connect', 'tiles', 'routes',
        ...plain.map((id) => `app:${id}`),
        'dns01',
        ...secure.map((id) => `install:${id}`),
        'connect', ...providerRemovals(apps, catalog), 'marketing',
        ...plain.map((id) => `verify:${id}`),
        ...each('password', withAccount(plain, catalog)),
        ...secure.map((id) => `app:${id}`),
        ...each('password', withAccount(secure, catalog)),
        ...each('ai', offeringAi(apps, catalog)),
        ...each('ai-service', readingAiService(apps, catalog)),
        ...each('suite-sign-in', signingInWithSuite(apps, catalog)),
        'tiles', 'routes', 'diagnostics', 'account-leaks',
        'restore', 'homepage-check', `installed:${first}`, 'cleanup',
      ];
    },
  },
};

const STEPS_NEEDING_HTTPS = new Set(['install', 'app', 'verify', 'ai-service', 'update', 'update-offered', 'lifecycle', 'password', 'suite-sign-in']);
const STEPS_WITH_DESTINATION = new Set(['backup', 'restore']);

// A plain backup or restore goes where the lab keeps its backups: the bucket, on a lab with no backup disk.
function toLabDestination(step, backupTo) {
  if (!backupTo || step.arg !== null || !STEPS_WITH_DESTINATION.has(step.name)) return step;
  return { arg: backupTo, name: step.name, token: `${step.name}:${backupTo}` };
}

export function parseToken(text) {
  const separator = text.indexOf(':');
  if (separator === -1) return { arg: null, name: text };
  return { arg: text.slice(separator + 1), name: text.slice(0, separator) };
}

function checkStep(step, catalogIds) {
  const definition = STEPS[step.name];
  if (!definition) return `Unknown step "${step.name}". Run with --list to see them.`;
  const { arg } = step;
  switch (definition.arg) {
    case 'none':
      return arg === null ? null : `${step.name} takes no argument.`;
    case 'app':
      if (!arg) return `${step.name} needs an app: ${step.name}:<app>.`;
      return catalogIds.has(arg) ? null : `${step.name}:${arg} names no catalog app (${[...catalogIds].join(', ')}).`;
    case 'apps': {
      const unknown = String(arg || '').split(',').filter(Boolean).filter((id) => !catalogIds.has(id));
      return unknown.length ? `${step.name} names unknown apps: ${unknown.join(', ')}.` : null;
    }
    case 'destination':
      return arg === null || DESTINATIONS.has(arg) ? null : `${step.name}:${arg} is not a destination (local or bucket).`;
    case 'wait':
      return arg === null || arg === 'wait' ? null : `${step.name} takes only :wait.`;
    case 'filesystem':
      return arg === null || FILESYSTEMS.has(arg) ? null : `${step.name} takes only :ntfs.`;
    default:
      return null;
  }
}

// Expands named paths, checks every token, and puts `dns01` in front of the first
// step that needs HTTPS for an app that requires it, since a reset drops the domain.
// Likewise `drive` goes in front of the first install of an app that keeps files on
// a drive; a reset leaves the drive attached, so once is enough.
// A cloud server serves HTTPS from its first address, so `startsSecure` runs need no
// dns01, and a reset returns them to HTTPS rather than to plain HTTP.
export function resolvePath(items, catalog, { backupTo = null, eachApp = null, runsOnLab = false, startsSecure = false } = {}) {
  const catalogIds = new Set(catalog.map((item) => item.id));
  const byId = new Map(catalog.map((item) => [item.id, item]));
  const tokens = [];
  const errors = [];
  const names = [];

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!item.startsWith('@')) {
      tokens.push(item);
      continue;
    }
    const pathName = item.slice(1);
    const named = NAMED_PATHS[pathName];
    if (!named) {
      errors.push(`Unknown path "${item}". Run with --list to see them.`);
      continue;
    }
    names.push(item);
    const next = items[index + 1];
    const nextIsApps = next && !next.startsWith('@') && !STEPS[parseToken(next).name] && next.split(',').every((id) => catalogIds.has(id));
    if (named.app) {
      const app = eachApp || (nextIsApps ? next : null);
      if (nextIsApps && !eachApp) index += 1;
      if (!app) {
        errors.push(`${item} needs an app, for example ${item} ${catalog[0]?.id || '<app>'}, or --each-app.`);
        continue;
      }
      if (!catalogIds.has(app)) {
        errors.push(`${item} ${app}: not a catalog app.`);
        continue;
      }
      tokens.push(...named.build(app, catalog));
    } else if (named.apps) {
      const apps = nextIsApps ? next.split(',') : catalog.filter((entry) => entry.hasModule).map((entry) => entry.id);
      if (nextIsApps) index += 1;
      try {
        tokens.push(...named.build(apps, catalog));
      } catch (error) {
        errors.push(error.message);
      }
    } else {
      tokens.push(...named.build());
    }
  }

  const steps = [];
  let secure = startsSecure;
  let drive = false;
  for (const token of tokens) {
    const step = toLabDestination({ ...parseToken(token), token }, backupTo);
    const problem = checkStep(step, catalogIds) || (runsOnLab && STEPS[step.name].restartsLab ? `${step.name} restarts the lab, which would end this run with it: run it from another computer.` : null);
    if (problem) {
      errors.push(problem);
      continue;
    }
    if (step.name === 'reset') secure = startsSecure;
    if (step.name === 'dns01') secure = true;
    if (step.name === 'drive') drive = true;
    if (!drive && step.name === 'install' && byId.get(step.arg)?.keepsFilesOnDrive) {
      steps.push({ arg: null, auto: 'the app keeps its files on a drive', name: 'drive', token: 'drive' });
      drive = true;
    }
    const stepNeedsHttps = STEPS[step.name].https === true;
    if (!secure && (stepNeedsHttps || (STEPS_NEEDING_HTTPS.has(step.name) && byId.get(step.arg)?.needsHttps))) {
      steps.push({ arg: null, auto: stepNeedsHttps ? `${step.name} needs HTTPS` : 'the app needs HTTPS', name: 'dns01', token: 'dns01' });
      secure = true;
    }
    steps.push(step);
  }

  const budgetMinutes = steps.reduce((total, step) => total + STEPS[step.name].budgetMinutes, 0);
  return { budgetMinutes, errors, names, steps };
}
