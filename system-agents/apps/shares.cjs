const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { FILES_ID } = require('../../shared/storage-contract.cjs');
const { StorageError } = require('./storage-error.cjs');

// Shared folders on the network, reached over SMB and mounted where a drive would
// be. How to reach one lives here; everything above sees a drive.

const SHARE_ID_PATTERN = /^share-[0-9a-f]{12}$/u;
const SERVER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/u;
const NAME_PATTERN = /^[^/\\:*?"<>|\u0000-\u001f]{1,80}$/u;
const SECRET_PATTERN = /^[^\r\n\u0000]{0,256}$/u;
const SMB_PORT = 445;
const PROBE_TIMEOUT_MS = 2_000;
const PROBE_TTL_MS = 5_000;
// SMB 3 or later only. Soft, with a short echo, so a NAS that goes away turns
// into errors within seconds rather than a process stuck on it. Owned as a
// drive's files are, whatever owners the server itself reports.
const SHARE_MOUNT_OPTIONS = `vers=3,soft,echo_interval=10,uid=${FILES_ID},gid=${FILES_ID},forceuid,forcegid,file_mode=0664,dir_mode=0775,nounix,nodev,nosuid,noexec`;
const MOUNT_TIMEOUT_MS = 30_000;
const SPACE_TIMEOUT_MS = 3_000;
const STALLED = Symbol('stalled');
const SIGN_IN_REFUSED = 'sign-in-refused';
const SIGN_IN_RECHECK_MS = 60_000;

function shareMountPath(id, root) {
  return path.posix.join(root, id);
}

function isShareId(id) {
  return SHARE_ID_PATTERN.test(String(id));
}

function newShareId() {
  return `share-${crypto.randomBytes(6).toString('hex')}`;
}

// A share an older MOS opened with other owners is opened again.
function isCurrentShareMount(mount) {
  return mount.options.includes(`uid=${FILES_ID}`) && mount.options.includes('forceuid');
}

function refuse(message) {
  throw new StorageError(message);
}

// A comma would end the mount option it travels in and start another, such as vers=1.0.
function refuseComma(value, what) {
  if (String(value).includes(',')) refuse(`The ${what} cannot contain a comma.`);
}

function folderSegments(value) {
  const segments = String(value || '').replace(/\\/gu, '/').split('/').filter(Boolean);
  for (const segment of segments) {
    if (segment === '.' || segment === '..' || !NAME_PATTERN.test(segment)) refuse(`“${segment}” cannot be part of a folder name.`);
    refuseComma(segment, 'folder name');
  }
  return segments;
}

// `\\nas\backups\home`, `//nas/backups`, `smb://192.168.1.20/backups` or
// `nas/backups`: the server, the shared folder, and any folder below it.
function parseShareAddress(address, folder = '') {
  const [server = '', share = '', ...rest] = String(address || '').trim().replace(/^smb:/iu, '').replace(/\\/gu, '/').split('/').filter(Boolean);
  if (!server || !share) refuse('Write the address as \\\\server\\shared-folder, for example \\\\nas\\backups.');
  if (!SERVER_PATTERN.test(server)) refuse(`“${server}” is not a server name or address MOS can use.`);
  if (!NAME_PATTERN.test(share)) refuse(`“${share}” is not a shared folder name MOS can use.`);
  refuseComma(share, 'shared folder name');
  return { folder: [...folderSegments(rest.join('/')), ...folderSegments(folder)].join('/'), server, share };
}

// `DOMAIN\user` signs in to a Windows domain; anything else is the user alone.
function parseCredentials(username, password) {
  const text = String(username || '').trim();
  if (!text || !SECRET_PATTERN.test(text)) refuse('Give the username MOS signs in with.');
  if (!SECRET_PATTERN.test(String(password ?? ''))) refuse('That password cannot be used.');
  refuseComma(text, 'username');
  const slash = text.indexOf('\\');
  return slash > 0 ? { domain: text.slice(0, slash), password: String(password), username: text.slice(slash + 1) } : { domain: '', password: String(password), username: text };
}

function shareSource({ folder, server, share }) {
  return `//${server}/${share}${folder ? `/${folder}` : ''}`;
}

function shareAddress({ server, share }) {
  return `\\\\${server}\\${share}`;
}

// What leaves the agent about a share: never its password.
function publicShare(record) {
  return { address: shareAddress(record), folder: record.folder || '', server: record.server, share: record.share, username: record.domain ? `${record.domain}\\${record.username}` : record.username };
}

function plainName({ folder, server, share }) {
  return `${server}/${share}${folder ? `/${folder}` : ''}`;
}

function unreachableReason(server) {
  return `Nothing answered at ${server}. Check that it is switched on and on the same network as this server; an address such as 192.168.1.20 works too.`;
}

function signInRefusedReason(server) {
  return `${server} no longer accepts the password MOS has for this shared folder. Enter the new password to connect it again.`;
}

function failingReason(server) {
  return `${server} answers, but this shared folder does not. MOS checks it again every minute.`;
}

function stalledReason(server) {
  return `${server} accepts connections but does not answer. It may be busy or starting up; MOS keeps trying every minute.`;
}

function parseSpace(stdout) {
  const [available, blockSize, blocks] = String(stdout || '').trim().split(/\s+/u).map(Number);
  if (![available, blockSize, blocks].every(Number.isFinite) || !blockSize) return null;
  return { availableBytes: available * blockSize, sizeBytes: blocks * blockSize };
}

// mount.cifs says what went wrong as a kernel error number. A wrong password is
// never retried by itself: a NAS can lock an account that keeps failing. A missing
// folder is, because a NAS can answer before its volume is unlocked.
function mountFailure(error, connection) {
  const said = `${error?.output || ''} ${error?.message || ''}`;
  if (/error\(13\)|Permission denied/u.test(said)) return { reason: `${connection.server} refused that username and password. Check them against the user you made on the NAS.`, retry: false, signInRefused: true };
  if (/error\(2\)|No such file or directory/u.test(said)) {
    return { reason: `MOS signed in to ${connection.server}, but found no shared folder at ${plainName(connection)}. Check the spelling in the NAS's sharing settings.`, retry: true };
  }
  if (/error\(95\)|Operation not supported|error\(22\)/u.test(said)) {
    return { reason: `${connection.server} only speaks an old, unsafe version of SMB. MOS connects with SMB 3 only: turn it on in the NAS's sharing settings.`, retry: false };
  }
  if (/could not resolve/u.test(said)) {
    return { reason: `This server could not look up the name ${connection.server}. Use the NAS's address instead, for example 192.168.1.20.`, retry: true };
  }
  if (/error\((?:111|112|113|115|110)\)|Host is down|No route to host|timed out/u.test(said)) return { reason: unreachableReason(connection.server), retry: true };
  if (/cifs filesystem not supported|unknown filesystem type|helper program|not installed|ENOENT/u.test(said)) {
    return { reason: 'This server is missing what it needs to open shared folders. Updating MOS installs it.', retry: false };
  }
  return { reason: `MOS could not open ${plainName(connection)}.`, retry: true };
}

function probeSmb(server, { port = SMB_PORT, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: server, port, timeout: timeoutMs });
    const done = (answered) => { socket.destroy(); resolve(answered); };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function spaceOf(dir) {
  try {
    const stat = fs.statfsSync(dir);
    return { availableBytes: stat.bavail * stat.bsize, sizeBytes: stat.blocks * stat.bsize };
  } catch {
    return null;
  }
}

class NetworkShares {
  constructor({ execute, holdsArchive, mountOn, mountPoint, mountRoot, now = () => new Date(), probe = probeSmb, registry, runtimeDir }) {
    this.execute = execute;
    this.holdsArchive = holdsArchive;
    this.mountOn = mountOn;
    this.mountPoint = mountPoint;
    this.mountRoot = mountRoot;
    this.now = now;
    this.probe = probe;
    this.registry = registry;
    this.runtimeDir = runtimeDir;
    this.probes = new Map();
    this.attaching = new Map();
    this.spaceChecks = new Map();
    this.signInsAccepted = new Map();
  }

  // statfs on a mount whose server accepts TCP but never answers blocks in the kernel, so it
  // runs in a child process and is waited for only briefly; a check still stuck is not repeated.
  async space(target) {
    const pending = this.spaceChecks.get(target);
    if (pending?.stalled) return STALLED;
    const check = pending || {
      answer: this.execute('stat', ['-f', '-c', '%a %S %b', target], { timeoutMs: 60_000 })
        .then((answer) => parseSpace(answer?.stdout), () => null)
        .finally(() => this.spaceChecks.delete(target)),
      stalled: false,
    };
    this.spaceChecks.set(target, check);
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => { check.stalled = true; resolve(STALLED); }, SPACE_TIMEOUT_MS); });
    return Promise.race([check.answer, late]).finally(() => clearTimeout(timer));
  }

  records() {
    return Object.values(this.registry.read().shares);
  }

  record(id) {
    return this.registry.read().shares[id] || refuse('MOS does not know that shared folder.');
  }

  // Asked often while a page is open, so an answer is kept for a few seconds.
  async reachable(server, { fresh = false } = {}) {
    const known = this.probes.get(server);
    if (!fresh && known && this.now() - known.at < PROBE_TTL_MS) return known.answered;
    const answered = await this.probe(server);
    this.probes.set(server, { answered, at: this.now() });
    return answered;
  }

  async mounted(record) {
    const found = await this.mountOn(shareMountPath(record.id, this.mountRoot));
    return found && found.source.toLowerCase() === shareSource(record).toLowerCase() ? found : null;
  }

  // The password reaches mount.cifs through a root-only file in the agent's memory-backed
  // runtime directory, for the mount only; never through its arguments, which any process can read.
  // A probe signs in on a connection of its own, never on the session of a mount already open.
  async mount(connection, source, target, { probe = false } = {}) {
    const folder = fs.mkdtempSync(path.join(this.runtimeDir, 'mos-share-'));
    const credentials = path.join(folder, 'credentials');
    try {
      const lines = [`username=${connection.username}`, `password=${connection.password}`, ...(connection.domain ? [`domain=${connection.domain}`] : [])];
      fs.writeFileSync(credentials, `${lines.join('\n')}\n`, { mode: 0o600 });
      await this.execute('mount', ['-t', 'cifs', source, target, '-o', `${SHARE_MOUNT_OPTIONS}${probe ? ',nosharesock' : ''},credentials=${credentials}`], { timeoutMs: MOUNT_TIMEOUT_MS });
    } finally {
      fs.rmSync(folder, { force: true, recursive: true });
    }
  }

  // What the storage module lists for a share. A share that does not answer is
  // never looked into, so a NAS that went away cannot stall the list.
  async describe(record) {
    const target = shareMountPath(record.id, this.mountRoot);
    const found = await this.mounted(record);
    const answering = !record.ejected && await this.reachable(record.server);
    let state = record.ejected ? 'ejected' : !answering ? 'unreachable' : found ? (found.readOnly ? 'read-only' : 'ready') : 'failed';
    const space = state === 'ready' || state === 'read-only' ? await this.space(target) : null;
    const stalled = space === STALLED;
    const failing = found && answering && space === null;
    if (stalled || failing) state = 'unreachable';
    const open = state === 'ready' || state === 'read-only';
    const reasons = {
      ejected: 'You disconnected this shared folder. Connect it again to use it.',
      failed: record.problem?.reason || 'MOS has not opened this shared folder yet. It tries again every minute.',
      'read-only': 'Your apps can read this shared folder, but nothing can be saved to it.',
      unreachable: stalled ? stalledReason(record.server) : failing ? failingReason(record.server) : `${unreachableReason(record.server)} MOS keeps trying every minute.`,
    };
    return {
      apps: record.apps || [],
      availableBytes: space?.availableBytes ?? null,
      connected: true,
      detail: state === 'failed' ? record.problem?.detail || null : null,
      devicePath: null,
      fileSystem: 'cifs',
      holdsAppFoldersFormat: true,
      holdsBackups: open && this.holdsArchive([target]),
      holdsBackupsFormat: true,
      id: record.id,
      kind: 'share',
      label: record.label,
      model: null,
      mountPath: open ? target : null,
      name: record.label,
      outdated: Boolean(open && found && !isCurrentShareMount(found)),
      reason: reasons[state] || null,
      removable: false,
      share: publicShare(record),
      signInRefused: state === 'failed' && record.problem?.code === SIGN_IN_REFUSED,
      sizeBytes: space?.sizeBytes ?? null,
      state,
      transport: 'network',
      usable: state === 'ready',
      usableForBackups: state === 'ready',
      writers: record.writers || [],
    };
  }

  // What drive operations need to know about a share, in a drive's shape.
  descriptor(record) {
    return { devicePath: null, fileSystem: 'cifs', holdsAppFoldersFormat: true, holdsBackupsFormat: true, id: record.id, label: record.label, model: null, mountpoints: [], reason: null, sizeBytes: null, transport: 'network' };
  }

  // The reconnect loop and an owner's "Try now" can ask at once; they share one mount.
  attach(id) {
    if (!this.attaching.has(id)) this.attaching.set(id, this.attachNow(id).finally(() => this.attaching.delete(id)));
    return this.attaching.get(id);
  }

  async attachNow(id) {
    const record = this.record(id);
    const target = shareMountPath(id, this.mountRoot);
    if (!await this.reachable(record.server, { fresh: true })) refuse(unreachableReason(record.server));
    const current = await this.mountOn(target);
    if (current && current.source.toLowerCase() === shareSource(record).toLowerCase() && isCurrentShareMount(current)) return { drive: this.descriptor(record), readOnly: current.readOnly, target };
    // Lazily, since the apps on it hold it until they are restarted onto the new mount.
    if (current) await this.execute('umount', ['--lazy', target], { timeoutMs: MOUNT_TIMEOUT_MS });
    await this.mountPoint(target);
    try {
      await this.mount(record, shareSource(record), target);
    } catch (error) {
      const failure = mountFailure(error, record);
      const detail = String(error?.output || error?.message || '');
      if (failure.signInRefused) this.recordSignInRefused(id, detail);
      else this.registry.recordDrive(id, { ejected: undefined, problem: { detail, reason: failure.reason, retry: failure.retry } });
      refuse(failure.signInRefused ? signInRefusedReason(record.server) : failure.reason);
    }
    const mounted = await this.mounted(record);
    if (!mounted) refuse(`MOS could not open ${plainName(record)}.`);
    this.registry.recordDrive(id, { ejected: undefined, problem: undefined });
    return { drive: this.descriptor(record), readOnly: mounted.readOnly, target };
  }

  // The kernel keeps a share's mount after its server stops answering, and nothing
  // on a dead mount can be flushed, so it is let go lazily rather than refused.
  async stillOpen(record) {
    if (!await this.mounted(record)) return false;
    if (await this.reachable(record.server, { fresh: true })) return true;
    await this.execute('umount', ['-l', shareMountPath(record.id, this.mountRoot)], { timeoutMs: MOUNT_TIMEOUT_MS });
    return false;
  }

  // A NAS whose password changed leaves the mount failing every call while the kernel signs in
  // with the old password every few seconds, which can get this server locked out. A failing
  // mount is told apart from a merely failing NAS by one sign-in of its own, at most once a minute.
  async refusingSignIn() {
    const refused = [];
    for (const record of this.records()) {
      if (record.ejected || !await this.mounted(record) || !await this.reachable(record.server)) continue;
      if (await this.space(shareMountPath(record.id, this.mountRoot)) !== null) continue;
      if (this.now() - (this.signInsAccepted.get(record.id) ?? -Infinity) < SIGN_IN_RECHECK_MS) continue;
      const detail = await this.signInRefusal(record);
      if (detail === null) this.signInsAccepted.set(record.id, this.now());
      else refused.push({ detail, id: record.id });
    }
    return refused;
  }

  // What mount.cifs said when the NAS refused the saved password, or null when it did not.
  async signInRefusal(connection) {
    const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-share-probe-'));
    try {
      await this.mount(connection, `//${connection.server}/${connection.share}`, probe, { probe: true });
      await this.execute('umount', [probe], { timeoutMs: MOUNT_TIMEOUT_MS }).catch(() => {});
      return null;
    } catch (error) {
      return mountFailure(error, connection).signInRefused ? String(error?.output || error?.message || '') : null;
    } finally {
      try { fs.rmdirSync(probe); } catch {}
    }
  }

  // Once nothing holds the mount, closing it ends the kernel's sign-ins; it waits for a new password.
  async closeRefused(id, detail) {
    const target = shareMountPath(id, this.mountRoot);
    if (await this.mountOn(target)) {
      await this.execute('umount', [target], { timeoutMs: MOUNT_TIMEOUT_MS }).catch(() => this.execute('umount', ['-l', target], { timeoutMs: MOUNT_TIMEOUT_MS }));
    }
    this.recordSignInRefused(id, detail);
  }

  recordSignInRefused(id, detail) {
    this.registry.recordDrive(id, { ejected: undefined, problem: { code: SIGN_IN_REFUSED, detail, reason: signInRefusedReason(this.record(id).server), retry: false } });
  }

  async close(id) {
    const target = shareMountPath(id, this.mountRoot);
    if (!await this.mountOn(target)) return;
    try {
      await this.execute('umount', [target], { timeoutMs: 60_000 });
    } catch {
      refuse('Something on the server is still using this shared folder, so it was not disconnected. Try again in a minute.');
    }
  }

  // Shares the reconnect loop should try: not disconnected by the owner, not open,
  // answering, and not refused for a reason that trying again cannot fix.
  async waiting() {
    const ids = [];
    for (const record of this.records()) {
      if (record.ejected || record.problem?.retry === false || await this.mounted(record)) continue;
      if (await this.reachable(record.server, { fresh: true })) ids.push(record.id);
    }
    return ids;
  }

  // A connection from the form; an edit that leaves the password empty keeps the saved one.
  connectionFrom(input) {
    const saved = input.id ? this.record(input.id) : null;
    const address = parseShareAddress(input.address, input.folder);
    const credentials = parseCredentials(input.username, input.password || saved?.password || '');
    return { ...address, ...credentials };
  }

  // Signs in, makes the folder if it is missing, and saves and removes a file in
  // it, so a share that only reads is caught here rather than by the first backup.
  async test(input) {
    let connection;
    try {
      connection = this.connectionFrom(input);
    } catch (error) {
      return { message: error.message, ok: false };
    }
    if (!await this.reachable(connection.server, { fresh: true })) return { message: unreachableReason(connection.server), ok: false };
    const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-share-probe-'));
    try {
      try {
        await this.mount(connection, `//${connection.server}/${connection.share}`, probe, { probe: true });
      } catch (error) {
        return { message: mountFailure(error, connection).reason, ok: false };
      }
      try {
        const folder = path.join(probe, ...connection.folder.split('/').filter(Boolean));
        fs.mkdirSync(folder, { recursive: true });
        const testFile = path.join(folder, `.mos-test-${crypto.randomBytes(4).toString('hex')}`);
        fs.writeFileSync(testFile, 'MOS checks that it can save here.\n');
        fs.rmSync(testFile);
        const holdsBackups = this.holdsArchive([folder]);
        return {
          availableBytes: spaceOf(folder)?.availableBytes ?? null,
          holdsBackups,
          message: holdsBackups
            ? 'There are MOS backups in this shared folder already. Connect it, then find them under Backup & Restore.'
            : `MOS signed in to ${connection.server}, saved a test file in ${plainName(connection)} and removed it again.`,
          ok: true,
        };
      } catch {
        return { message: `MOS can open ${plainName(connection)} but cannot save to it. Give ${connection.username} permission to write there on the NAS, then test again.`, ok: false };
      } finally {
        await this.execute('umount', [probe], { timeoutMs: MOUNT_TIMEOUT_MS }).catch(() => {});
      }
    } finally {
      // Never recursive: if the unmount failed, this is still the NAS's folder.
      try { fs.rmdirSync(probe); } catch {}
    }
  }

  // Tested again before it is kept, so nothing the form did not prove is saved.
  // How an open share is reached is changed only after it is disconnected.
  async save(input) {
    const result = await this.test(input);
    if (!result.ok) refuse(result.message);
    const connection = this.connectionFrom(input);
    if (input.id && await this.stillOpen(this.record(input.id))) refuse('Disconnect this shared folder before changing how MOS reaches it.');
    const id = input.id || newShareId();
    const label = String(input.label || '').replace(/\s+/gu, ' ').trim().slice(0, 60) || `${connection.share} on ${connection.server}`;
    this.registry.update(({ shares }) => {
      const current = shares[id] || { apps: [], createdAt: this.now().toISOString() };
      shares[id] = { ...current, ...connection, id, label, problem: undefined };
    });
    return id;
  }

  async forget(id) {
    const record = this.record(id);
    if (await this.stillOpen(record)) refuse('Disconnect this shared folder before forgetting it.');
    if (!this.registry.forgetDrive(id)) refuse('An app keeps its files in this shared folder, so MOS keeps it.');
  }
}

module.exports = {
  NetworkShares,
  SHARE_MOUNT_OPTIONS,
  isCurrentShareMount,
  isShareId,
  mountFailure,
  parseCredentials,
  parseShareAddress,
  publicShare,
  shareSource,
};
