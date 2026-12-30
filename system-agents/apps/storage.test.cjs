const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { AppStorage, MOUNTS, NTFS_READ_ONLY, REMOVED_IN_USE_NOTICE, WRITER_HELD_REASON, mountUnitName, storageCandidates, systemSpaces } = require('./storage.cjs');

const EXFAT_OPTIONS = MOUNTS.get('exfat').options;
const BOOT = 'boot-1';

const SYSTEM_DISK = {
  children: [
    { fstype: 'vfat', label: null, mountpoints: ['/boot/efi'], name: 'sda1', path: '/dev/sda1', size: 1_000_000_000, type: 'part', uuid: 'AAAA-1111' },
    { fstype: 'ext4', mountpoints: ['/'], name: 'sda2', path: '/dev/sda2', size: 20_000_000_000, type: 'part', uuid: 'root-uuid' },
    { fstype: 'exfat', mountpoints: [null], name: 'sda3', path: '/dev/sda3', size: 200_000_000_000, type: 'part', uuid: 'SAME-DISK' },
  ],
  model: 'Internal SSD',
  name: 'sda',
  type: 'disk',
};
const USB_DRIVE = {
  children: [{ fstype: 'exfat', label: 'FILMS', mountpoints: [null], name: 'sdb1', path: '/dev/sdb1', size: 2_000_000_000_000, type: 'part', uuid: '1A2B-3C4D' }],
  model: 'Portable',
  name: 'sdb',
  tran: 'usb',
  type: 'disk',
};
const LINUX_DRIVE = { fstype: 'ext4', label: 'linux', mountpoints: [null], name: 'sdc', path: '/dev/sdc', size: 500_000_000_000, type: 'disk', uuid: 'e1e1e1e1-0000' };

test('only drives off the system disk are candidates, and only permission-less filesystems are usable', () => {
  const snap = { fstype: 'squashfs', mountpoints: ['/snap/core/1'], name: 'loop0', path: '/dev/loop0', size: 70_000_000, type: 'loop', uuid: null };
  const image = { fstype: 'vfat', label: 'LABDRIVE', mountpoints: [null], name: 'loop1', path: '/dev/loop1', size: 2_147_483_648, type: 'loop', uuid: 'ABCD-0001' };
  const drives = storageCandidates([SYSTEM_DISK, USB_DRIVE, LINUX_DRIVE, snap, image]);
  assert.deepEqual(drives.map((drive) => [drive.id, drive.holdsAppFoldersFormat, drive.holdsBackupsFormat]), [['1A2B-3C4D', true, true], ['e1e1e1e1-0000', false, true], ['ABCD-0001', true, true]]);
  assert.equal(drives[0].label, 'FILMS');
  assert.equal(drives[0].transport, 'usb');
  assert.match(drives[1].reason, /can hold backups but not app files/u);
});

test('a read-only disk the machine came with is not a candidate, but a read-only stick in a port is', () => {
  const setupDisk = { fstype: 'iso9660', label: '2026-12-15-09-49-45-00', mountpoints: [null], name: 'vdb', path: '/dev/vdb', ro: true, size: 479_232, type: 'disk', uuid: '2026-12-15-09-49-45-00' };
  const lockedCard = { ...USB_DRIVE, children: USB_DRIVE.children.map((part) => ({ ...part, ro: '1' })), ro: '1' };
  assert.deepEqual(storageCandidates([setupDisk, lockedCard]).map((drive) => drive.id), ['1A2B-3C4D']);
});

// Both `mount` and `systemd-mount` as one call. ntfs-3g's own options never show in
// the mount table, as on a real host, so only its type tells its mount apart.
function mountCall(file, args) {
  if (file === 'systemd-mount') {
    const value = (name) => args.find((arg) => arg.startsWith(`--${name}=`)).slice(name.length + 3);
    return { options: value('options'), source: args.at(-2), target: args.at(-1), type: value('type') };
  }
  return { options: args[args.indexOf('-o') + 1], source: args.at(-2), target: args.at(-1), type: args[args.indexOf('-t') + 1] };
}

// `refuse` names the mounts the "driver" turns down, and why.
function fakeHost(blockdevices, { busy = [], refuse = () => null } = {}) {
  const mounts = new Map();
  const calls = [];
  const sealed = new Set();
  const executeCapture = async (file, args) => {
    if (file === 'lsblk') return JSON.stringify({ blockdevices });
    if (file === 'findmnt') {
      const mount = mounts.get(args.at(-1));
      if (!mount) throw new Error('not mounted');
      return JSON.stringify({ filesystems: [{ fstype: mount.fsType, options: mount.options, source: mount.source }] });
    }
    if (file === 'docker') return 'c1\nc2\n';
    throw new Error(`unexpected ${file}`);
  };
  const execute = async (file, args) => {
    if (file === 'chattr') return args[0] === '-i' ? sealed.delete(args.at(-1)) : sealed.add(args.at(-1));
    calls.push([file, ...args]);
    if (file === 'mount' || file === 'systemd-mount') {
      const call = mountCall(file, args);
      const refusal = refuse(call);
      if (refusal) throw Object.assign(new Error('COMMAND_FAILED'), { output: refusal });
      const readOnly = call.options.split(',').includes('ro');
      const shown = call.type === 'ntfs-3g' ? `${readOnly ? 'ro' : 'rw'},user_id=0,group_id=0,allow_other` : `${readOnly ? 'ro' : 'rw'},${call.options}`;
      mounts.set(call.target, { fsType: call.type === 'ntfs-3g' ? 'fuseblk' : call.type, options: shown, readOnly, source: call.source });
    }
    if (file === 'umount') {
      if (busy.includes(args.at(-1))) throw new Error('target is busy');
      mounts.delete(args.at(-1));
    }
    return { stdout: '' };
  };
  return { calls, execute, executeCapture, mounts, sealed };
}

async function storageFor(host, { imageFiles = {} } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mos-storage-'));
  const sysBlockRoot = path.join(root, 'sys');
  for (const [name, file] of Object.entries(imageFiles)) {
    fs.mkdirSync(path.join(sysBlockRoot, name, 'loop'), { recursive: true });
    fs.writeFileSync(path.join(sysBlockRoot, name, 'loop', 'backing_file'), `${file}\n`);
  }
  const storage = new AppStorage({ bootId: BOOT, registryPath: path.join(root, 'storage.json'), execute: host.execute, executeCapture: host.executeCapture, mountRoot: path.join(root, 'media'), sysBlockRoot });
  return { root, storage };
}

const COPY_DRIVE = { ...USB_DRIVE, children: USB_DRIVE.children.map((part) => ({ ...part, name: 'sdd1', path: '/dev/sdd1' })), model: 'Bigger copy', name: 'sdd' };

test('two drives plugged in with one filesystem ID are one entry that neither opens, and say why', async () => {
  const host = fakeHost([USB_DRIVE, COPY_DRIVE]);
  const { storage } = await storageFor(host);
  const listed = (await storage.drives()).filter((drive) => drive.id === '1A2B-3C4D');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].state, 'failed');
  assert.equal(listed[0].usable, false);
  assert.match(listed[0].reason, /look identical .* Unplug the one MOS should not use/u);
  await assert.rejects(storage.prepareFolders('jellyfin', [{ drive: '1A2B-3C4D', name: 'Movies', path: '/media/movies' }]), /look identical/u);
  assert.deepEqual(host.calls, []);
  assert.equal(storage.registry.read().drives['1A2B-3C4D'], undefined, 'a copy plugged in is not a problem with the drive');
});

test('a copy plugged in beside a drive MOS has open leaves that drive open and in use', async () => {
  const host = fakeHost([USB_DRIVE]);
  const { storage } = await storageFor(host);
  await storage.open('1A2B-3C4D');
  const withCopy = fakeHost([COPY_DRIVE, USB_DRIVE]);
  withCopy.mounts.set(...host.mounts.entries().next().value);
  const sameStorage = new AppStorage({ bootId: BOOT, registryPath: storage.registry.registryPath, execute: withCopy.execute, executeCapture: withCopy.executeCapture, mountRoot: storage.mountRoot, sysBlockRoot: storage.sysBlockRoot });
  const [listed] = (await sameStorage.drives()).filter((drive) => drive.id === '1A2B-3C4D');
  assert.deepEqual([listed.devicePath, listed.state], ['/dev/sdb1', 'ready']);
  await sameStorage.attach('1A2B-3C4D');
  assert.deepEqual(withCopy.calls, []);
});

test('a disk image whose file was replaced is a pulled drive, so its replacement is the only one', async () => {
  const image = (name) => ({ fstype: 'exfat', label: 'LABDRIVE', mountpoints: [null], name, path: `/dev/${name}`, size: 2_147_483_648, type: 'loop', uuid: 'ABCD-0001' });
  const host = fakeHost([image('loop0'), image('loop1')]);
  const { storage } = await storageFor(host, { imageFiles: { loop0: '/var/lib/lab/drive.img (deleted)', loop1: '/var/lib/lab/drive.img' } });
  const listed = (await storage.drives()).filter((drive) => drive.id === 'ABCD-0001');
  assert.deepEqual(listed.map((drive) => [drive.devicePath, drive.state]), [['/dev/loop1', 'available']]);
  await storage.attach('ABCD-0001');
  assert.equal(host.calls.find((call) => call[0] === 'mount').at(-2), '/dev/loop1');
});

test('the folder a drive mounts on is sealed only while nothing is mounted on it, so an app cannot write to the system disk', async () => {
  const host = fakeHost([USB_DRIVE]);
  const { root, storage } = await storageFor(host);
  const target = path.posix.join(path.join(root, 'media'), '1A2B-3C4D');
  await storage.attach('1A2B-3C4D');
  assert.deepEqual([...host.sealed], [target]);
  host.sealed.clear();
  await storage.sealIdleMountPoints();
  assert.deepEqual([...host.sealed], [], 'chattr on a mounted folder would reach the drive itself');
  host.mounts.clear();
  await storage.sealIdleMountPoints();
  assert.deepEqual([...host.sealed], [target]);
});

test('preparing folders mounts the drive with MOS options, creates them on it, flushes it, and claims it', async () => {
  const host = fakeHost([USB_DRIVE]);
  const { root, storage } = await storageFor(host);
  const binds = await storage.prepareFolders('jellyfin', [
    { drive: '1A2B-3C4D', name: 'Movies', path: '/media/movies' },
    { drive: '1A2B-3C4D', name: 'Series', path: '/media/series' },
  ]);

  const target = path.posix.join(path.join(root, 'media'), '1A2B-3C4D');
  assert.deepEqual(host.calls, [['mount', '-t', 'exfat', '-o', EXFAT_OPTIONS, '/dev/sdb1', target], ['sync', '--file-system', target]]);
  assert.match(EXFAT_OPTIONS, /^uid=61000,gid=61000,fmask=0113,dmask=0002,/u);
  assert.deepEqual(binds.map((bind) => [bind.target, path.relative(target, bind.source).split(path.sep).join('/')]), [
    ['/media/movies', 'MOS-files/apps/jellyfin/Movies'],
    ['/media/series', 'MOS-files/apps/jellyfin/Series'],
  ]);
  assert.ok(fs.statSync(binds[0].source).isDirectory());
  assert.deepEqual(storage.registry.read().drives['1A2B-3C4D'], { apps: ['jellyfin'], fileSystem: 'exfat', label: 'FILMS', model: 'Portable', opened: BOOT, sizeBytes: 2_000_000_000_000, transport: 'usb' });

  await storage.prepareFolders('jellyfin', [{ drive: '1A2B-3C4D', name: 'Movies', path: '/media/movies' }]);
  assert.equal(host.calls.length, 2, 'a drive already mounted with its folders made is neither mounted nor flushed again');
});

test('a drive that is not there creates nothing, and a pulled drive is remounted fresh', async () => {
  const host = fakeHost([]);
  const { root, storage } = await storageFor(host);
  await assert.rejects(storage.prepareFolders('jellyfin', [{ drive: '1A2B-3C4D', name: 'Movies', path: '/media/movies' }]), /not connected/u);
  assert.equal(fs.existsSync(path.join(root, 'media')), false);

  const stale = fakeHost([USB_DRIVE]);
  stale.mounts.set(path.posix.join(path.join(root, 'media'), '1A2B-3C4D'), { fsType: 'exfat', options: `rw,${EXFAT_OPTIONS}`, readOnly: false, source: '/dev/sdz1' });
  const fresh = new AppStorage({ registryPath: storage.registry.registryPath, execute: stale.execute, executeCapture: stale.executeCapture, mountRoot: path.join(root, 'media') });
  await fresh.attach('1A2B-3C4D');
  assert.deepEqual(stale.calls.map((call) => call[0]), ['umount', 'mount']);
});

test('opening a drive for its files mounts it and remembers it without claiming it for anything', async () => {
  const host = fakeHost([USB_DRIVE, LINUX_DRIVE]);
  const { storage } = await storageFor(host);
  await assert.rejects(storage.open('e1e1e1e1-0000'), /can hold backups but not app files/u);
  assert.deepEqual(await storage.open('1A2B-3C4D'), { readOnly: false });
  assert.equal(host.calls.filter((call) => call[0] === 'mount').length, 1);
  assert.deepEqual(storage.registry.read().drives['1A2B-3C4D'].apps, []);
  assert.equal(storage.isRemembered('1A2B-3C4D'), true);
  assert.equal((await storage.drives()).find((drive) => drive.id === '1A2B-3C4D').state, 'ready');
});

// A folder under MOS-backups that is not an archive is simply a folder: only an
// archive folder, or the owner's own choice, makes a drive one that holds backups.
test('a drive MOS was never told about is opened on sight and listed with what it holds, without being remembered', async () => {
  const host = fakeHost([USB_DRIVE]);
  const { storage } = await storageFor(host);
  await storage.attach('1A2B-3C4D');
  fs.mkdirSync(path.join(storage.mountRoot, '1A2B-3C4D', 'MOS-backups', 'repository'), { recursive: true });
  assert.equal((await storage.drives())[0].holdsBackups, false);
  fs.mkdirSync(path.join(storage.mountRoot, '1A2B-3C4D', 'MOS-backups', 'archive-0000beef'), { recursive: true });
  const [drive] = await storage.drives();
  assert.deepEqual([drive.state, drive.apps, drive.holdsBackups], ['ready', [], true]);
  assert.equal(storage.isRemembered('1A2B-3C4D'), false);

  const gone = new AppStorage({ registryPath: storage.registry.registryPath, execute: host.execute, executeCapture: fakeHost([]).executeCapture, mountRoot: storage.mountRoot });
  assert.deepEqual(await gone.drives(), []);
});

const NTFS = { fstype: 'ntfs', label: 'Ext HDD', mountpoints: [null], name: 'sdc1', path: '/dev/sdc1', size: 1_000_000_000_000, type: 'part', uuid: '20C2CDDCC2CDB676' };
const NTFS_3G_REFUSAL = 'The disk contains an unclean file system (0, 0). Metadata kept in Windows cache, refused to mount.';
const UNCLEAN = ({ type }) => (type === 'ntfs-3g' ? NTFS_3G_REFUSAL : null);

async function claimedNtfs(options) {
  const host = fakeHost([NTFS], options);
  const { storage } = await storageFor(host);
  storage.claim(NTFS.uuid, 'jellyfin', { fileSystem: 'ntfs', label: 'Ext HDD' });
  return { host, storage, target: path.posix.join(storage.mountRoot, NTFS.uuid) };
}

test('NTFS opens through ntfs-3g in a mount unit of its own, with no Linux owners kept on the drive', async () => {
  const { host, storage, target } = await claimedNtfs();
  assert.equal((await storage.attach(NTFS.uuid)).readOnly, false);
  assert.deepEqual(host.calls, [
    ['systemctl', 'stop', mountUnitName(target)],
    ['systemctl', 'kill', mountUnitName(target)],
    ['systemd-mount', '--no-ask-password', '--collect', '--type=ntfs-3g', `--options=${MOUNTS.get('ntfs').options}`, '/dev/sdc1', target],
  ]);
  assert.equal(mountUnitName('/media/mos-storage/20C2-CDDC'), 'media-mos\\x2dstorage-20C2\\x2dCDDC.mount');
  assert.match(MOUNTS.get('ntfs').options, /uid=61000,gid=61000,.*big_writes,windows_names,usermapping=\/dev\/null\/none,norecover$/u);
  assert.equal((await storage.drives())[0].state, 'ready');
});

test('a pulled drive\'s ntfs-3g left in its old unit is ended and waited out before the drive opens again', async () => {
  const { host, storage } = await claimedNtfs();
  let lingering = 2;
  storage.executeCapture = async (file, args) => {
    if (file !== 'systemctl') return host.executeCapture(file, args);
    host.calls.push(['show', lingering]);
    return lingering > 0 ? String(lingering--) : '0';
  };
  await storage.attach(NTFS.uuid);
  assert.deepEqual(host.calls.map((call) => call[0] === 'show' ? `show ${call[1]}` : call[0]), ['systemctl', 'systemctl', 'show 2', 'show 1', 'show 0', 'systemd-mount']);
});

test('an NTFS drive ntfs-3g refuses opens read-only through the kernel driver, so its apps keep their files', async () => {
  const { host, storage, target } = await claimedNtfs({ refuse: UNCLEAN });
  assert.equal((await storage.attach(NTFS.uuid)).readOnly, true);
  assert.deepEqual(host.calls.at(-1), ['mount', '-t', 'ntfs3', '-o', NTFS_READ_ONLY.options, '/dev/sdc1', target]);
  assert.ok(!host.calls.some((call) => call.join(' ').includes('force')), 'ntfs3 force is never used');
  assert.equal(host.mounts.get(target).readOnly, true);

  const [drive] = await storage.drives();
  assert.equal(drive.state, 'read-only');
  assert.equal(drive.usable, false);
  assert.match(drive.reason, /can read this drive, but nothing can be saved/u);
  assert.match(drive.detail, /unclean file system/u);

  await storage.attach(NTFS.uuid);
  assert.equal(host.calls.filter((call) => call[0] === 'umount').length, 0, 'a read-only fallback is not reopened on every look');
});

test('a drive in use when MOS would open it again says it stays as it was, not that it was not ejected', async () => {
  const { host, storage, target } = await claimedNtfs();
  host.mounts.set(target, { fsType: 'ntfs3', options: 'rw,uid=0,gid=61000,fmask=0113,dmask=0002', readOnly: false, source: '/dev/sdc1' });
  storage.execute = (file, args, options) => (file === 'umount' ? Promise.reject(new Error('target is busy')) : host.execute(file, args, options));
  storage.unmountRetryMs = 0;
  await assert.rejects(storage.attach(NTFS.uuid), (error) => /stays open with the settings it had/u.test(error.message) && !/ejected/u.test(error.message));
  assert.equal(await storage.isOpen(NTFS.uuid), true);
});

test('a drive Windows left hibernated, which ntfs-3g opens read-only by itself, needs a check too', async () => {
  const { storage } = await claimedNtfs();
  const execute = storage.execute;
  storage.execute = (file, args, options) => execute(file, file === 'systemd-mount' ? args.map((arg) => (arg.startsWith('--options=') ? `--options=ro,${arg.slice(10)}` : arg)) : args, options);
  assert.equal((await storage.attach(NTFS.uuid)).readOnly, true);
  assert.equal((await storage.drives())[0].state, 'read-only');
});

test('a drive an older MOS opened with other options is opened again', async () => {
  const { host, storage, target } = await claimedNtfs();
  host.mounts.set(target, { fsType: 'ntfs3', options: 'rw,uid=0,gid=61000,fmask=0113,dmask=0002', readOnly: false, source: '/dev/sdc1' });
  assert.equal(await storage.outdatedMount(NTFS.uuid), true);
  assert.equal((await storage.drives())[0].outdated, true, 'the list says so, so a mount the update could not reopen is offered a Reopen');
  assert.equal(await storage.replacesMount(NTFS.uuid), true, 'its apps stop first');
  await storage.attach(NTFS.uuid);
  assert.deepEqual(host.calls.map((call) => call[0]), ['umount', 'systemctl', 'systemctl', 'systemd-mount']);
  assert.equal(host.calls[0].includes('--lazy'), false, 'a lazy unmount would leave the old mount alive under ntfs-3g, which then cannot open the drive');
  assert.equal(await storage.outdatedMount(NTFS.uuid), false);
  assert.equal((await storage.drives())[0].outdated, false);
  assert.equal(await storage.replacesMount(NTFS.uuid), false);
});

test('an apply keeps the mount an older MOS made, rather than pull it from under the drive\'s other apps', async () => {
  const { host, storage, target } = await claimedNtfs();
  host.mounts.set(target, { fsType: 'ntfs3', options: 'rw,uid=0,gid=61000,fmask=0113,dmask=0002', readOnly: false, source: '/dev/sdc1' });
  const [bind] = await storage.prepareFolders('jellyfin', [{ access: 'read', drive: NTFS.uuid, name: 'Music', path: '/media/music' }]);
  assert.equal(bind.access, 'read');
  assert.equal(host.calls.some((call) => call[0] === 'umount' || call[0] === 'systemd-mount'), false);
});

test('an app that writes to its folder is held on a read-only drive, while a reader still gets its folder', async () => {
  const { storage } = await claimedNtfs({ refuse: UNCLEAN });
  await assert.rejects(storage.prepareFolders('recorder', [{ access: 'write', drive: NTFS.uuid, name: 'Takes', path: '/takes' }]), (error) => error.message === WRITER_HELD_REASON);
  const [bind] = await storage.prepareFolders('jellyfin', [{ access: 'read', drive: NTFS.uuid, name: 'Music', path: '/media/music' }]);
  assert.equal(bind.access, 'read');
});

test('a read-only drive refuses a new folder in plain words', async () => {
  const { storage } = await claimedNtfs({ refuse: UNCLEAN });
  const mkdir = fs.mkdirSync;
  fs.mkdirSync = (target, options) => {
    if (String(target).endsWith('Music')) throw Object.assign(new Error('read-only file system'), { code: 'EROFS' });
    return mkdir(target, options);
  };
  try {
    await assert.rejects(storage.prepareFolders('jellyfin', [{ drive: NTFS.uuid, name: 'Music', path: '/media/music' }]), /nothing can be saved/u);
  } finally {
    fs.mkdirSync = mkdir;
  }
});

test('a drive that cannot be opened even to read it says so and points at Windows', async () => {
  const { storage } = await claimedNtfs({ refuse: () => 'NTFS signature is missing.' });
  await assert.rejects(storage.attach(NTFS.uuid), /even to read it\. Plug it into a Windows computer/u);
  const [drive] = await storage.drives();
  assert.deepEqual([drive.state, drive.usable], ['failed', false]);
  assert.match(drive.reason, /even to read it/u);
});

test('a drive that needs a check stays read-only, is never repaired by MOS, and points at Windows', async () => {
  const { host, storage } = await claimedNtfs({ refuse: UNCLEAN });
  await storage.attach(NTFS.uuid);
  assert.equal(host.calls.some((call) => call[0] === 'ntfsfix'), false);
  assert.equal(typeof storage.check, 'undefined');
  const [drive] = await storage.drives();
  assert.equal(drive.state, 'read-only');
  assert.match(drive.reason, /until a Windows computer checks it/u);
});

test('eject unmounts the drive everywhere, never lazily, and plugging it back in opens it again', async () => {
  const backupPoint = '/media/mos-backup';
  const { host, storage, target } = await claimedNtfs();
  NTFS.mountpoints = [backupPoint];
  try {
    await storage.attach(NTFS.uuid);
    await storage.eject(NTFS.uuid);
    assert.deepEqual(host.calls.filter((call) => call[0] === 'umount'), [['umount', target], ['umount', backupPoint]]);
    assert.equal((await storage.drives())[0].state, 'ejected');

    await storage.attach(NTFS.uuid);
    assert.equal((await storage.drives())[0].state, 'ready');
  } finally {
    NTFS.mountpoints = [null];
  }
});

test('a drive something still holds open is not called safe to unplug', async () => {
  const { storage } = await storageFor(fakeHost([USB_DRIVE]));
  storage.claim('1A2B-3C4D', 'jellyfin', { fileSystem: 'exfat', label: 'FILMS' });
  const target = path.posix.join(storage.mountRoot, '1A2B-3C4D');
  const busy = fakeHost([USB_DRIVE], { busy: [target] });
  busy.mounts.set(target, { fsType: 'exfat', options: `rw,${EXFAT_OPTIONS}`, readOnly: false, source: '/dev/sdb1' });
  const held = new AppStorage({ registryPath: storage.registry.registryPath, execute: busy.execute, executeCapture: busy.executeCapture, mountRoot: storage.mountRoot });
  held.unmountRetryMs = 0;
  await assert.rejects(held.eject('1A2B-3C4D'), /still using this drive/u);
  assert.equal(busy.calls.filter((call) => call[0] === 'umount').length, 6, 'a short read by an agent is waited out first');
  assert.equal((await held.drives())[0].state, 'ready');
});

test('a drive an agent reads for a moment during Eject is still ejected', async () => {
  const host = fakeHost([USB_DRIVE]);
  const { storage } = await storageFor(host);
  await storage.prepareFolders('jellyfin', [{ drive: '1A2B-3C4D', name: 'Movies', path: '/media/movies' }]);
  let refusals = 2;
  storage.execute = (file, args) => (file === 'umount' && refusals-- > 0 ? Promise.reject(new Error('target is busy')) : host.execute(file, args));
  storage.unmountRetryMs = 0;
  await storage.eject('1A2B-3C4D');
  assert.equal(storage.registry.read().drives['1A2B-3C4D'].ejected, true);
});

test('a drive that is not NTFS and will not mount stays the command failure', async () => {
  const host = fakeHost([USB_DRIVE], { refuse: () => 'bad superblock' });
  const { storage } = await storageFor(host);
  await assert.rejects(storage.attach('1A2B-3C4D'), /COMMAND_FAILED/u);
  assert.equal(host.calls.length, 1, 'only NTFS falls back to read-only');
});

test('a Linux-formatted drive is refused for app folders in plain words, before anything is mounted', async () => {
  const host = fakeHost([LINUX_DRIVE]);
  const { storage } = await storageFor(host);
  await assert.rejects(storage.prepareFolders('jellyfin', [{ drive: 'e1e1e1e1-0000', name: 'Movies', path: '/media/movies' }]), /exFAT, NTFS or FAT32/u);
  assert.deepEqual(host.calls, []);
});

test('a Linux drive is opened with the safety options its format takes, and holding backups does not make MOS remember it', async () => {
  const host = fakeHost([LINUX_DRIVE]);
  const { root, storage } = await storageFor(host);
  await storage.attach('e1e1e1e1-0000');
  assert.deepEqual(host.calls, [['mount', '-t', 'ext4', '-o', 'noatime,nodev,nosuid,noexec', '/dev/sdc', path.posix.join(path.join(root, 'media'), 'e1e1e1e1-0000')]]);
  fs.mkdirSync(path.join(storage.mountRoot, 'e1e1e1e1-0000', 'MOS-backups', 'archive-0000beef'), { recursive: true });
  assert.equal((await storage.drives())[0].holdsBackups, true);
  assert.equal(storage.isRemembered('e1e1e1e1-0000'), false);
  const away = new AppStorage({ registryPath: storage.registry.registryPath, execute: host.execute, executeCapture: fakeHost([]).executeCapture, mountRoot: storage.mountRoot });
  assert.deepEqual(await away.drives(), []);
});

// The state's reason comes first, so a drive that failed to open says why rather
// than what format it is in.
test('a drive that failed to open gives the failure as its reason, and only a working one its format note', async () => {
  const host = fakeHost([LINUX_DRIVE]);
  const { storage } = await storageFor(host);
  await storage.attach('e1e1e1e1-0000');
  storage.claim('e1e1e1e1-0000', 'jellyfin', { fileSystem: 'ext4', label: 'LINUX' });
  assert.match((await storage.drives())[0].reason, /can hold backups but not app files/u);
  const failing = new AppStorage({ registryPath: storage.registry.registryPath, execute: async (file) => { if (file === 'mount') throw new Error('COMMAND_FAILED'); return { stdout: '' }; }, executeCapture: fakeHost([LINUX_DRIVE]).executeCapture, mountRoot: storage.mountRoot });
  await assert.rejects(failing.attach('e1e1e1e1-0000'), /COMMAND_FAILED/u);
  const [drive] = await failing.drives();
  assert.equal(drive.state, 'failed');
  assert.match(drive.reason, /^MOS could not open this drive/u);
});

test('naming a drive changes only what MOS calls it, and does not make MOS keep anything on it', async () => {
  const { storage } = await storageFor(fakeHost([USB_DRIVE]));
  assert.deepEqual(storage.rename('1A2B-3C4D', '  Movies   drive '), { name: 'Movies drive' });
  const [drive] = await storage.drives();
  assert.deepEqual([drive.name, drive.label, drive.state], ['Movies drive', 'FILMS', 'available']);
  assert.equal(storage.isRemembered('1A2B-3C4D'), false);
  storage.rename('1A2B-3C4D', '');
  assert.equal((await storage.drives())[0].name, null);
});

test('drives lists remembered drives that are away, release keeps a drive open for what an app left, and forget lets it go', async () => {
  const host = fakeHost([USB_DRIVE]);
  const { storage } = await storageFor(host);
  await storage.prepareFolders('jellyfin', [{ drive: '1A2B-3C4D', name: 'Movies', path: '/media/movies' }]);
  storage.claim('1A2B-3C4D', 'immich', { fileSystem: 'exfat', label: 'FILMS' });

  const away = new AppStorage({ registryPath: storage.registry.registryPath, execute: host.execute, executeCapture: fakeHost([]).executeCapture, mountRoot: storage.mountRoot });
  assert.deepEqual((await away.drives()).map((drive) => [drive.id, drive.connected, drive.apps]), [['1A2B-3C4D', false, ['immich', 'jellyfin']]]);

  storage.release('jellyfin', ['1A2B-3C4D']);
  assert.deepEqual(storage.registry.read().drives['1A2B-3C4D'].apps, ['immich', 'jellyfin'], 'a drive the app still mounts stays claimed');
  storage.release('jellyfin');
  assert.deepEqual(storage.registry.read().drives['1A2B-3C4D'].apps, ['immich']);
  storage.release('immich');
  assert.equal(storage.isRemembered('1A2B-3C4D'), true, 'its folders are still mounted after a restart');
  storage.claim('1A2B-3C4D', 'recorder', { fileSystem: 'exfat', label: 'FILMS' });
  storage.release('recorder', ['1A2B-3C4D'], ['1A2B-3C4D']);
  assert.deepEqual((await storage.drives())[0].writers, ['recorder']);
  storage.release('recorder', ['1A2B-3C4D']);
  assert.deepEqual((await storage.drives())[0].writers, [], 'an update that only reads its folder is no longer a writer');
  storage.release('recorder');
  assert.deepEqual((await away.drives()).map((drive) => [drive.id, drive.state, drive.apps]), [['1A2B-3C4D', 'away', []]]);
  await assert.rejects(storage.forget('1A2B-3C4D'), /Eject the drive/u);
  const mountPoint = path.posix.join(storage.mountRoot, '1A2B-3C4D');
  fs.rmSync(mountPoint, { force: true, recursive: true });
  fs.mkdirSync(mountPoint, { recursive: true }); // what is left with the drive away
  await away.forget('1A2B-3C4D');
  assert.equal(fs.existsSync(mountPoint), false, 'the sealed folder it mounted on goes with it');
  assert.deepEqual(await away.drives(), [], 'a forgotten drive is no longer listed');
  assert.equal(away.isRemembered('1A2B-3C4D'), false);
  assert.equal(fs.existsSync(`${storage.registry.registryPath}.lock`), false);
});

test('a claims lock left by a process that died is taken over', async () => {
  const { storage } = await storageFor(fakeHost([USB_DRIVE]));
  const lock = `${storage.registry.registryPath}.lock`;
  fs.writeFileSync(lock, '');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  storage.claim('1A2B-3C4D', 'jellyfin', { fileSystem: 'exfat', label: 'FILMS' });
  assert.deepEqual(storage.registry.read().drives['1A2B-3C4D'].apps, ['jellyfin']);
});

const INSTALL_STICK = {
  children: [
    { fstype: 'vfat', mountpoints: [null], name: 'sdd1', parttype: 'c12a7328-f81f-11d2-ba4b-00a0c93ec93b', path: '/dev/sdd1', size: 800_000_000, type: 'part', uuid: '21A9-69FB' },
    { fstype: 'ext4', mountpoints: [null], name: 'sdd2', parttype: '0fc63daf-8483-4772-8e79-3d69d8477de4', path: '/dev/sdd2', size: 7_516_192_768, type: 'part', uuid: '723ed40b-0000' },
  ],
  model: 'SanDisk 3.2Gen1', name: 'sdd', path: '/dev/sdd', rm: true, size: 30_816_600_064, tran: 'usb', type: 'disk',
};

// The stick's EFI partition carries the image's own id file, which only the stick can show.
function stickHost(devices, { carriesImage = true } = {}) {
  const host = fakeHost(devices);
  const execute = host.execute;
  host.execute = async (file, args, options) => {
    if (file === 'mount' && args.includes('ro,nodev,nosuid,noexec') && carriesImage) fs.writeFileSync(path.join(args.at(-1), 'mos-image.json'), '{"version":"0.23.0"}');
    return execute(file, args, options);
  };
  return host;
}

test('the install stick is recognised by its own image file, kept out of the drives, and nothing else is taken for it', async () => {
  const { storage } = await storageFor(stickHost([SYSTEM_DISK, INSTALL_STICK, USB_DRIVE]));
  const inventory = await storage.inventory();
  assert.deepEqual(inventory.installerSticks.map((stick) => stick.devicePath), ['/dev/sdd']);
  assert.ok(!inventory.drives.some((drive) => drive.devicePath?.startsWith('/dev/sdd')));

  const lookalike = await storageFor(stickHost([INSTALL_STICK], { carriesImage: false }));
  assert.deepEqual((await lookalike.storage.inventory()).installerSticks, []);
  const internal = { ...INSTALL_STICK, rm: false, tran: 'sata' };
  assert.equal((await (await storageFor(stickHost([internal]))).storage.inventory()).installerSticks.length, 0, 'an internal disk with a MOS system on it is never the stick');
});

test('formatting erases only the proven stick, into one exFAT drive', async () => {
  const host = stickHost([INSTALL_STICK]);
  const { storage } = await storageFor(host);
  await assert.rejects(storage.formatInstallerStick('/dev/sdb'), /not the MOS install stick/u);
  assert.ok(!host.calls.some(([file]) => file === 'wipefs'));
  await storage.formatInstallerStick('/dev/sdd');
  const erasing = host.calls.filter(([file]) => ['wipefs', 'sh', 'mkfs.exfat'].includes(file));
  assert.deepEqual(erasing[0], ['wipefs', '--all', '--force', '/dev/sdd']);
  assert.deepEqual(erasing.at(-1), ['mkfs.exfat', '-L', 'MOS STORAGE', '/dev/sdd1']);
});

function openStick(mountpoint) {
  return { ...INSTALL_STICK, children: [INSTALL_STICK.children[0], { ...INSTALL_STICK.children[1], mountpoints: [mountpoint] }] };
}

test('a stick that is already half open is still the stick, never a drive', async () => {
  const { storage } = await storageFor(stickHost([openStick('/tmp/elsewhere')]));
  const inventory = await storage.inventory();
  assert.deepEqual(inventory.installerSticks.map((stick) => stick.devicePath), ['/dev/sdd']);
  assert.ok(!inventory.drives.some((drive) => drive.devicePath?.startsWith('/dev/sdd')));
});

test('formatting closes what MOS opened on the stick first, and refuses one held open by anything else', async () => {
  const held = stickHost([openStick('/tmp/elsewhere')]);
  await assert.rejects((await storageFor(held)).storage.formatInstallerStick('/dev/sdd'), /has the stick open/u);
  assert.ok(!held.calls.some(([file]) => file === 'wipefs'));

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mos-storage-'));
  const mountRoot = path.join(root, 'media');
  const host = stickHost([openStick(`${mountRoot}/723ed40b-0000`)]);
  const storage = new AppStorage({ registryPath: path.join(root, 'storage.json'), execute: host.execute, executeCapture: host.executeCapture, mountRoot });
  await storage.formatInstallerStick('/dev/sdd');
  const order = host.calls.map(([file, ...args]) => (file === 'umount' ? `umount ${args.at(-1)}` : file)).filter((call) => call === 'wipefs' || call.startsWith(`umount ${mountRoot}`));
  assert.deepEqual(order, [`umount ${mountRoot}/723ed40b-0000`, 'wipefs']);
});

test('the system disk is measured per filesystem, so the vault that holds the apps is told apart from MOS itself', () => {
  const vaultDisk = {
    children: [
      { fstype: 'vfat', mountpoints: ['/boot/efi'], name: 'sda1', type: 'part' },
      { fstype: 'ext4', mountpoints: ['/'], name: 'sda2', type: 'part' },
      { children: [{ fstype: 'ext4', mountpoints: ['/var/lib/mos-vault', '/var/lib/docker'], name: 'mos-vault', type: 'crypt' }], fstype: 'crypto_LUKS', mountpoints: [null], name: 'sda3', type: 'part' },
    ],
    name: 'sda',
    type: 'disk',
  };
  const sizes = { '/': { availableBytes: 19e9, sizeBytes: 30e9 }, '/var/lib/mos-vault': { availableBytes: 400e9, sizeBytes: 430e9 } };
  assert.deepEqual(systemSpaces(vaultDisk, (point) => sizes[point]), [
    { availableBytes: 19e9, role: 'system', sizeBytes: 30e9 },
    { availableBytes: 400e9, role: 'apps', sizeBytes: 430e9 },
  ]);
});

test('a separate /boot on the system disk is neither MOS nor the apps, so the apps get the root filesystem\'s free space', () => {
  const cloudDisk = {
    children: [
      { fstype: 'ext4', mountpoints: ['/'], name: 'vda1', type: 'part' },
      { fstype: 'ext4', mountpoints: ['/boot'], name: 'vda16', type: 'part' },
      { fstype: 'vfat', mountpoints: ['/boot/efi'], name: 'vda15', type: 'part' },
    ],
    name: 'vda',
    type: 'disk',
  };
  const sizes = { '/': { availableBytes: 110e9, sizeBytes: 159e9 }, '/boot': { availableBytes: 719e6, sizeBytes: 913e6 } };
  assert.deepEqual(systemSpaces(cloudDisk, (point) => sizes[point]), [{ availableBytes: 110e9, role: 'system', sizeBytes: 159e9 }]);
});

test('a drive pulled while open says so when it comes back, until it is ejected; a restart or a reopen does not', async () => {
  const host = fakeHost([USB_DRIVE]);
  const { root, storage } = await storageFor(host);
  const target = path.posix.join(path.join(root, 'media'), '1A2B-3C4D');
  const notice = async (on = storage) => (await on.drives()).find((drive) => drive.id === '1A2B-3C4D').notice;
  await storage.prepareFolders('jellyfin', [{ drive: '1A2B-3C4D', name: 'Movies', path: '/media/movies' }]);
  assert.equal(await notice(), null);

  host.mounts.set(target, { ...host.mounts.get(target), options: 'rw,uid=1000' });
  await storage.attach('1A2B-3C4D');
  assert.equal(await notice(), null, 'MOS reopening its own mount is not a pull');

  host.mounts.delete(target);
  await storage.attach('1A2B-3C4D');
  assert.equal(await notice(), REMOVED_IN_USE_NOTICE);

  host.mounts.delete(target);
  const restarted = new AppStorage({ bootId: 'boot-2', registryPath: storage.registry.registryPath, execute: host.execute, executeCapture: host.executeCapture, mountRoot: storage.mountRoot });
  await restarted.attach('1A2B-3C4D');
  assert.equal(await notice(restarted), null);

  host.mounts.delete(target);
  await storage.attach('1A2B-3C4D');
  await storage.eject('1A2B-3C4D');
  await storage.attach('1A2B-3C4D');
  assert.equal(await notice(), null);
});
