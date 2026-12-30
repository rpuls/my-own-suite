const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { APP_FOLDER_FILESYSTEMS, ARCHIVE_DIR_PATTERN, BACKUPS_DIR, BACKUP_FILESYSTEMS, FILES_DIR, FILES_ID, FORMATTED_DRIVE_LABEL, STORAGE_MOUNT_ROOT } = require('../../shared/storage-contract.cjs');
const { VAULT_MOUNTPOINT } = require('../../shared/vault-contract.cjs');
const { LSBLK_ARGS, directorySize, holdsSystem, isWholeDiskFilesystem } = require('../lib/block-devices.cjs');
const { StorageRegistry, isRememberedDrive, publicBucket } = require('../lib/storage-registry.cjs');
const { NetworkShares, isCurrentShareMount, isShareId } = require('./shares.cjs');
const { StorageError } = require('./storage-error.cjs');

// The drives side of the storage module: every drive plugged in, found by its
// filesystem UUID, and every shared folder the owner connected, each mounted under
// MOS's own root. An app sees only its folder; where that lives is known here alone.

const STORAGE_DRIVE_LABEL = 'mos.storage-drive';
// Every file on a drive shows as the files identity, 0664 and folders 0775, whoever
// made it: drives keep no Linux owners, and a service that writes runs as that identity.
const OWNERLESS_OPTIONS = `uid=${FILES_ID},gid=${FILES_ID},fmask=0113,dmask=0002,noatime,nodev,nosuid,noexec`;
// `quiet` makes FAT32's refusals of owner and mode changes silent no-ops, as exFAT's are.
// ntfs-3g stores no Linux owners on the drive; `usermapping` keeps a planted mapping
// file from switching it to per-file owners, and `windows_names` refuses names
// Windows could not open.
const MOUNTS = new Map([
  ['exfat', { options: OWNERLESS_OPTIONS, type: 'exfat' }],
  // norecover: by default ntfs-3g discards the journal of a drive Windows did not close and opens it read-write.
  ['ntfs', { options: `${OWNERLESS_OPTIONS},big_writes,windows_names,usermapping=/dev/null/none,norecover`, type: 'ntfs-3g' }],
  ['vfat', { options: `${OWNERLESS_OPTIONS},quiet`, type: 'vfat' }],
  // ext4 keeps its own owners and modes, so it takes only the safety options.
  ['ext4', { options: 'noatime,nodev,nosuid,noexec', type: 'ext4' }],
]);
// A drive ntfs-3g refuses is shown through the kernel driver, read-only: never
// written in the state where writing can damage it.
const NTFS_READ_ONLY = { options: `ro,${OWNERLESS_OPTIONS}`, type: 'ntfs3' };
const UUID_PATTERN = /^[A-Za-z0-9-]{4,64}$/u;
const WINDOWS_CHECK = 'Plug it into a Windows computer, open the drive\'s Properties, choose Tools and then Check, and eject it before plugging it back in here.';
// No Linux tool repairs NTFS safely: ntfsfix lost saved files in the lab, so only Windows checks it.
const READ_ONLY_REASON = 'Your apps can read this drive, but nothing can be saved to it until a Windows computer checks it. It was unplugged or lost power without being ejected, or Windows did not shut down fully.';
const WRITER_HELD_REASON = 'This app saves files to its drive, which can only be read right now, so it stays stopped. It starts by itself once the drive can be written again.';
const UNREADABLE_REASON = `This drive could not be opened, even to read it. ${WINDOWS_CHECK}`;
const BUSY_REASON = 'Something on the server is still using this drive, so it was not ejected. Try again in a minute.';
const BUSY_REOPEN_REASON = 'Something on the server is still using this drive, so it stays open with the settings it had.';
const NOT_OPENED_REASON = 'MOS could not open this drive. Unplug it and plug it back in.';
const SAME_ID_REASON = 'Two drives plugged in look identical to MOS, as a drive and a copy of it do, so MOS opens neither. Unplug the one MOS should not use.';
const REMOVED_IN_USE_NOTICE = 'This drive was unplugged or lost power while MOS had it open. It opened as normal, but a file being saved at that moment may be incomplete; a check on a Windows computer is the only full one. Eject it here before unplugging it.';
const ONE_GIB = 1024 * 1024 * 1024;
const EFI_PARTITION_TYPE = 'c12a7328-f81f-11d2-ba4b-00a0c93ec93b';
// The file the image builder writes on the stick's EFI partition, which is how the
// stick knows itself. A disk this does not prove is never offered for formatting.
const INSTALLER_IMAGE_ID = 'mos-image.json';
const BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';
const SYS_BLOCK_ROOT = '/sys/class/block';
const UNIT_RELEASE_MS = 15_000;
const UNIT_POLL_MS = 250;
const UNMOUNT_ATTEMPTS = 6;

// The unit systemd names a mount point by, as `systemd-escape --path --suffix=mount`.
function mountUnitName(target) {
  const escapeChar = (char, index) => (/[A-Za-z0-9:_]/u.test(char) || (char === '.' && index > 0) ? char : `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`);
  const parts = target.replace(/^\/+|\/+$/gu, '').split('/');
  return `${parts.map((part) => [...part].map(escapeChar).join('')).join('-')}.mount`;
}

// ntfs-3g's own options never show in the mount table, so its filesystem type is the sign.
function isCurrentMount(fileSystem, mount) {
  if (fileSystem === 'ext4') return true;
  if (fileSystem === 'ntfs') return mount.fsType === 'fuseblk' || (mount.fsType === 'ntfs3' && mount.readOnly);
  return mount.options.includes(`uid=${FILES_ID}`);
}

function readBootId() {
  try { return fs.readFileSync(BOOT_ID_PATH, 'utf8').trim() || null; } catch { return null; }
}

function driveMountPath(driveId, root = STORAGE_MOUNT_ROOT) {
  if (!UUID_PATTERN.test(String(driveId))) throw new StorageError('That drive id is not valid.');
  return path.posix.join(root, driveId);
}

function appFolderPath(driveId, packageId, name, root = STORAGE_MOUNT_ROOT) {
  return path.posix.join(driveMountPath(driveId, root), FILES_DIR, 'apps', packageId, name);
}

function formatReason(fileSystem) {
  if (APP_FOLDER_FILESYSTEMS.includes(fileSystem)) return null;
  if (BACKUP_FILESYSTEMS.includes(fileSystem)) return `This drive is formatted as ${fileSystem}, so it can hold backups but not app files. App files go on drives formatted as exFAT, NTFS or FAT32, which open on any computer.`;
  return `This drive is formatted as ${fileSystem}, which MOS cannot use for app files or backups. Drives formatted as exFAT, NTFS or FAT32 work for both.`;
}

// lsblk reports its flag columns as booleans or as "0"/"1", depending on its version.
function lsblkFlag(value) {
  return value === true || value === 1 || value === '1';
}

function isRemovable(device, disk) {
  return [device.rm, disk?.rm].some(lsblkFlag);
}

// A read-only disk that came with the machine, such as a cloud provider's setup disk,
// can never become storage. One plugged into a port stays listed: the owner can fix it.
function isFixedReadOnly(device, disk) {
  if (![device.ro, disk?.ro].some(lsblkFlag)) return false;
  return !['usb', 'removable'].includes(transportOf(device, disk));
}

function transportOf(device, disk) {
  const tran = String(device.tran || disk?.tran || '').toLowerCase();
  const removable = isRemovable(device, disk);
  if (tran === 'usb') return 'usb';
  if (device.type === 'loop') return 'image';
  return removable ? 'removable' : tran || 'internal';
}

// Shaped like the image the installer writes: an EFI partition and a Linux system
// partition on a disk that boots from a port. Proven by reading the stick itself.
// Whether anything on it is mounted is no part of the shape: plugging a drive in
// opens each partition at once, so the stick is often half open when first looked at.
function looksLikeInstallerStick(disk) {
  if (disk.type !== 'disk' || holdsSystem(disk)) return false;
  if (transportOf(disk) !== 'usb' && transportOf(disk) !== 'removable') return false;
  const parts = disk.children || [];
  const efi = parts.filter((part) => String(part.parttype || '').toLowerCase() === EFI_PARTITION_TYPE && part.fstype === 'vfat');
  return efi.length === 1 && parts.some((part) => part.fstype === 'ext4');
}

// Every filesystem lsblk reports off the system disk. Partitions too small or shaped
// like a boot partition are not drives, and the disks in `skip` are listed elsewhere.
function storageCandidates(blockdevices = [], skip = new Set()) {
  const drives = [];
  function visit(device, disk = null) {
    if (device.type === 'disk' && (holdsSystem(device) || skip.has(device.path || `/dev/${device.name}`))) return;
    if (isFixedReadOnly(device, disk)) return;
    const fileSystem = String(device.fstype || '').toLowerCase();
    const sizeBytes = Number(device.size) || null;
    const reason = fileSystem ? formatReason(fileSystem) : null;
    // A disk image attached as a loop device counts only when it could hold app
    // files, so the read-only images snaps mount never show up as drives.
    const isFilesystem = (device.type === 'part' || isWholeDiskFilesystem(device) || (device.type === 'loop' && APP_FOLDER_FILESYSTEMS.includes(fileSystem))) && fileSystem && device.uuid;
    const bootShaped = String(device.label || '').toLowerCase() === 'efi' || (fileSystem === 'vfat' && sizeBytes && sizeBytes < ONE_GIB);
    if (isFilesystem && !bootShaped && !holdsSystem(device)) {
      drives.push({
        devicePath: device.path || `/dev/${device.name}`,
        fileSystem,
        holdsAppFoldersFormat: APP_FOLDER_FILESYSTEMS.includes(fileSystem),
        holdsBackupsFormat: BACKUP_FILESYSTEMS.includes(fileSystem),
        id: device.uuid,
        label: device.label || device.model || disk?.model || device.name,
        model: String(disk?.model || device.model || '').trim() || null,
        mountpoints: (device.mountpoints || []).filter(Boolean),
        reason,
        removable: isRemovable(device, disk),
        sizeBytes,
        transport: transportOf(device, disk),
      });
    }
    for (const child of device.children || []) visit(child, device.type === 'disk' ? device : disk);
  }
  for (const device of blockdevices) visit(device);
  return drives;
}

// A loop device's medium is its image file, so one whose file was replaced is a
// pulled drive the kernel keeps only for a process that still has it open.
function isPulledImage(devicePath, sysBlockRoot) {
  const name = path.posix.basename(devicePath);
  if (!name.startsWith('loop')) return false;
  try { return fs.readFileSync(path.join(sysBlockRoot, name, 'loop', 'backing_file'), 'utf8').trim().endsWith('(deleted)'); } catch { return false; }
}

// One entry per filesystem ID, the identity MOS keeps a drive by. Of devices sharing
// one, the device MOS has open stays the drive; with none open, none may open.
function onePerDrive(drives, openSources) {
  const byId = new Map();
  for (const drive of drives) byId.set(drive.id, [...(byId.get(drive.id) || []), drive]);
  return [...byId.values()].map((same) => (same.length === 1 ? same[0]
    : same.find((drive) => drive.devicePath === openSources.get(drive.id)) || { ...same[0], sameId: true }));
}

function sharedIds(drives) {
  const seen = new Set();
  const shared = new Set();
  for (const { id } of drives) (seen.has(id) ? shared : seen).add(id);
  return shared;
}

// The five states an owner is shown, or `available` for a drive MOS keeps nothing on.
function driveState({ claim, connected, mount, sameId = false }) {
  if (claim?.ejected) return 'ejected';
  if (!connected) return 'away';
  if (sameId) return 'failed';
  if (mount) return mount.readOnly ? 'read-only' : 'ready';
  return isRememberedDrive(claim) ? 'failed' : 'available';
}

function stateReason(state, claim) {
  if (state === 'read-only') return claim?.problem?.reason || READ_ONLY_REASON;
  if (state === 'failed') return claim?.problem?.reason || NOT_OPENED_REASON;
  if (state === 'away') return 'This drive is not connected.';
  if (state === 'ejected') return 'You ejected this drive. Plug it back in to use it again.';
  return null;
}

// Backups are on a drive once one archive folder is.
function holdsArchive(roots) {
  return roots.some((root) => readDirectoryNames(path.join(root, BACKUPS_DIR)).some((name) => ARCHIVE_DIR_PATTERN.test(name)));
}

function awayDrive(id, claim) {
  const state = driveState({ claim, connected: false });
  return {
    apps: claim.apps || [],
    availableBytes: null,
    connected: false,
    detail: null,
    devicePath: null,
    fileSystem: claim.fileSystem || null,
    holdsAppFoldersFormat: APP_FOLDER_FILESYSTEMS.includes(claim.fileSystem),
    holdsBackups: false,
    holdsBackupsFormat: BACKUP_FILESYSTEMS.includes(claim.fileSystem),
    id,
    label: claim.label || id,
    model: claim.model || null,
    mountPath: null,
    name: claim.name || null,
    reason: stateReason(state, claim),
    sizeBytes: claim.sizeBytes || null,
    state,
    transport: claim.transport || null,
    usable: false,
    usableForBackups: false,
    writers: claim.writers || [],
  };
}

class AppStorage {
  constructor({ bootId = readBootId(), execute, executeCapture, mountRoot = STORAGE_MOUNT_ROOT, probe, registryPath, runtimeDir, sysBlockRoot = SYS_BLOCK_ROOT }) {
    this.bootId = bootId;
    this.unmountRetryMs = 2000;
    this.registry = new StorageRegistry({ registryPath });
    this.execute = execute;
    this.executeCapture = executeCapture;
    this.mountRoot = mountRoot;
    this.provenSticks = new Map();
    this.sysBlockRoot = sysBlockRoot;
    this.shares = new NetworkShares({ execute, holdsArchive, mountOn: (target) => this.mountOn(target), mountPoint: (target) => this.mountPoint(target), mountRoot, probe, registry: this.registry, runtimeDir });
  }

  // The folder a drive or share mounts on is on the system disk. Immutable while nothing is
  // mounted on it, nothing written while the storage is away can land there, and an app's
  // folder below it cannot exist, so Docker refuses to start the app rather than bind the bare disk.
  async mountPoint(target) {
    fs.mkdirSync(target, { recursive: true });
    if (await this.mountOn(target)) return;
    await this.execute('chattr', ['+i', target], { timeoutMs: 10_000 }).catch(() => {});
  }

  // Mount points an older MOS made before they were sealed, sealed once at start.
  async sealIdleMountPoints() {
    for (const id of readDirectoryNames(this.mountRoot)) await this.mountPoint(driveMountPath(id, this.mountRoot));
  }

  async blockDevices() {
    const output = await this.executeCapture('lsblk', [...LSBLK_ARGS], { timeoutMs: 10_000 }).catch(() => null);
    try { return JSON.parse(output).blockdevices || []; } catch { return []; }
  }

  async candidates() {
    const devices = await this.blockDevices();
    const sticks = await this.installerSticks(devices);
    const present = storageCandidates(devices, new Set(sticks.map((stick) => stick.devicePath))).filter((drive) => !isPulledImage(drive.devicePath, this.sysBlockRoot));
    const openSources = new Map();
    for (const id of sharedIds(present)) openSources.set(id, (await this.mountOn(driveMountPath(id, this.mountRoot)))?.source);
    return onePerDrive(present, openSources);
  }

  async mountOn(target) {
    const output = await this.executeCapture('findmnt', ['--json', '--output', 'SOURCE,OPTIONS,FSTYPE', '--mountpoint', target], { timeoutMs: 10_000 }).catch(() => '');
    let found;
    try { [found] = JSON.parse(output).filesystems; } catch { return null; }
    if (!found?.source) return null;
    const options = String(found.options || '').split(',');
    return { fsType: found.fstype || null, options, readOnly: options.includes('ro'), source: found.source };
  }

  // Every drive plugged in, plus remembered ones that are away. A remembered drive
  // nothing claims any more is still mounted while connected, for what is left on it.
  // The state's reason comes first; a format limitation is said only when the
  // state has nothing to say.
  async drives() {
    const claims = this.registry.read().drives;
    const listed = [];
    for (const drive of await this.candidates()) {
      const target = driveMountPath(drive.id, this.mountRoot);
      const found = await this.mountOn(target);
      const mount = found?.source === drive.devicePath ? found : null;
      const claim = claims[drive.id];
      const state = driveState({ claim, connected: true, mount, sameId: drive.sameId });
      const roots = mount ? [target, ...drive.mountpoints] : drive.mountpoints;
      const open = ['available', 'ready'].includes(state);
      listed.push({
        apps: claim?.apps || [],
        availableBytes: mount ? availableBytes(target) : drive.mountpoints.length ? availableBytes(drive.mountpoints[0]) : null,
        connected: true,
        detail: claim?.problem?.detail || null,
        devicePath: drive.devicePath,
        fileSystem: drive.fileSystem,
        holdsAppFoldersFormat: drive.holdsAppFoldersFormat,
        holdsBackups: holdsArchive(roots),
        holdsBackupsFormat: drive.holdsBackupsFormat,
        id: drive.id,
        label: drive.label,
        model: drive.model,
        mountPath: mount ? target : null,
        name: claim?.name || null,
        notice: state === 'ready' ? claim?.notice || null : null,
        // Still on the mount an older MOS made, because something held the drive when the update reopened it.
        outdated: Boolean(mount && claim?.fileSystem && !isCurrentMount(claim.fileSystem, mount)),
        reason: drive.sameId ? SAME_ID_REASON : stateReason(state, claim) || drive.reason,
        removable: drive.removable,
        sizeBytes: drive.sizeBytes,
        state,
        transport: drive.transport,
        usable: drive.holdsAppFoldersFormat && open,
        usableForBackups: drive.holdsBackupsFormat && open,
        writers: claim?.writers || [],
      });
    }
    for (const [id, claim] of Object.entries(claims)) {
      if (!listed.some((drive) => drive.id === id) && isRememberedDrive(claim)) listed.push(awayDrive(id, claim));
    }
    for (const record of this.shares.records()) listed.push(await this.shares.describe(record));
    return listed;
  }

  // The disk MOS runs from, as the owner needs it: what MOS itself takes, what the
  // apps and their data take, and what is left for them. On a machine with a vault
  // the apps live there, so the system partition's own free space is not theirs.
  async systemDrive() {
    const devices = await this.blockDevices();
    const disk = devices.find((device) => device.type === 'disk' && holdsSystem(device));
    const spaces = systemSpaces(disk, (point) => {
      try { const stat = fs.statfsSync(point); return { availableBytes: stat.bavail * stat.bsize, sizeBytes: stat.blocks * stat.bsize }; } catch { return null; }
    });
    const system = spaces.find((space) => space.role === 'system');
    const apps = spaces.filter((space) => space.role === 'apps');
    const sum = (list, key) => list.reduce((total, space) => total + space[key], 0);
    const appsBytes = apps.length ? sum(apps, 'sizeBytes') - sum(apps, 'availableBytes') : 0;
    return {
      appsBytes,
      availableBytes: apps.length ? sum(apps, 'availableBytes') : system?.availableBytes ?? null,
      encrypted: JSON.stringify(disk || {}).includes('"crypto_LUKS"'),
      model: String(disk?.model || '').trim() || null,
      sizeBytes: Number(disk?.size) || null,
      systemBytes: system ? system.sizeBytes - system.availableBytes : null,
      usableBytes: spaces.length ? sum(spaces, 'sizeBytes') : null,
    };
  }

  async inventory() {
    const devices = await this.blockDevices();
    const sticks = await this.installerSticks(devices);
    return {
      buckets: this.registry.bucketList().map(publicBucket),
      drives: await this.drives(),
      installerSticks: sticks.map(({ devicePath, model, sizeBytes }) => ({ devicePath, model, sizeBytes })),
      system: await this.systemDrive(),
    };
  }

  // A stick is proven once by its own image file and remembered by the EFI
  // partition's identity, so the page's polling does not mount it every minute.
  async installerSticks(devices) {
    const sticks = [];
    for (const disk of devices) {
      if (!looksLikeInstallerStick(disk)) continue;
      const efi = disk.children.find((part) => String(part.parttype || '').toLowerCase() === EFI_PARTITION_TYPE);
      const key = `${efi.path}:${efi.uuid}`;
      if (!this.provenSticks.has(key)) this.provenSticks.set(key, await this.carriesInstallerImage(efi.path || `/dev/${efi.name}`));
      if (this.provenSticks.get(key)) sticks.push({ devicePath: disk.path || `/dev/${disk.name}`, model: String(disk.model || '').trim() || null, sizeBytes: Number(disk.size) || null });
    }
    return sticks;
  }

  async carriesInstallerImage(efiPath) {
    const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-stick-'));
    try {
      await this.execute('mount', ['-t', 'vfat', '-o', 'ro,nodev,nosuid,noexec', efiPath, probe], { timeoutMs: 30_000 });
    } catch {
      fs.rmSync(probe, { force: true, recursive: true });
      return false;
    }
    try {
      return Boolean(JSON.parse(fs.readFileSync(path.join(probe, INSTALLER_IMAGE_ID), 'utf8')));
    } catch {
      return false;
    } finally {
      await this.execute('umount', [probe], { timeoutMs: 30_000 }).catch(() => {});
      fs.rmSync(probe, { force: true, recursive: true });
    }
  }

  // Erases the install stick into one exFAT drive that opens on any computer. Only a
  // disk proven to be the stick right now is touched, after closing what MOS opened on it.
  async formatInstallerStick(devicePath) {
    const devices = await this.blockDevices();
    this.provenSticks.clear();
    const stick = (await this.installerSticks(devices)).find((item) => item.devicePath === devicePath);
    if (!stick) throw new StorageError('That is not the MOS install stick, so nothing was erased.');
    const disk = devices.find((device) => (device.path || `/dev/${device.name}`) === devicePath);
    const open = (disk?.children || []).flatMap((part) => (part.mountpoints || []).filter(Boolean));
    if (open.some((target) => !target.startsWith(`${this.mountRoot}/`))) throw new StorageError('Something on this server has the stick open, so nothing was erased. Unplug it and plug it back in, then try again.');
    for (const target of open) await this.execute('umount', [target], { timeoutMs: 30_000 });
    await this.execute('wipefs', ['--all', '--force', devicePath], { timeoutMs: 60_000 });
    await this.execute('sh', ['-c', `printf 'type=7\\n' | sfdisk --quiet --label dos ${devicePath}`], { timeoutMs: 60_000 });
    await this.execute('udevadm', ['settle'], { timeoutMs: 60_000 }).catch(() => {});
    const partition = (await this.blockDevices()).find((device) => (device.path || `/dev/${device.name}`) === devicePath)?.children?.[0];
    if (!partition) throw new StorageError('The stick was erased, but MOS could not make a drive on it. Unplug it and plug it back in.');
    await this.execute('mkfs.exfat', ['-L', FORMATTED_DRIVE_LABEL, partition.path || `/dev/${partition.name}`], { timeoutMs: 10 * 60_000 });
    await this.execute('udevadm', ['settle'], { timeoutMs: 60_000 }).catch(() => {});
  }

  // Every app folder on the drives mounted right now, with its size, including
  // the folders of apps that were uninstalled, and what the backups there take.
  async usage() {
    const folders = [];
    const backups = [];
    const openShares = new Set((await Promise.all(this.shares.records().map((record) => this.shares.describe(record)))).filter((share) => share.mountPath).map((share) => share.id));
    for (const driveId of readDirectoryNames(this.mountRoot)) {
      const target = driveMountPath(driveId, this.mountRoot);
      if (isShareId(driveId) ? !openShares.has(driveId) : !await this.mountOn(target)) continue;
      const appsDir = path.join(target, FILES_DIR, 'apps');
      for (const app of readDirectoryNames(appsDir)) {
        for (const name of readDirectoryNames(path.join(appsDir, app))) {
          folders.push({ app, bytes: directorySize(path.join(appsDir, app, name)), driveId, name });
        }
      }
      if (fs.existsSync(path.join(target, BACKUPS_DIR))) backups.push({ bytes: directorySize(path.join(target, BACKUPS_DIR)), driveId });
    }
    return { backups, folders };
  }

  async connectedDrive(driveId) {
    if (isShareId(driveId)) return this.shares.descriptor(this.shares.record(driveId));
    const drive = (await this.candidates()).find((item) => item.id === driveId);
    if (!drive) throw new StorageError('That drive is not connected.');
    if (!drive.holdsBackupsFormat) throw new StorageError(drive.reason);
    return drive;
  }

  // Whether attach would close a mount still at the drive's path. The apps holding it
  // must stop first: the kernel keeps their mount alive under any new one.
  async replacesMount(driveId) {
    if (isShareId(driveId)) return false;
    const current = await this.mountOn(driveMountPath(driveId, this.mountRoot));
    if (!current) return false;
    const drive = (await this.candidates()).find((item) => item.id === driveId);
    return !(drive && current.source === drive.devicePath && isCurrentMount(drive.fileSystem, current));
  }

  async isOpen(driveId) {
    if (isShareId(driveId)) return true;
    const current = await this.mountOn(driveMountPath(driveId, this.mountRoot));
    const drive = (await this.candidates()).find((item) => item.id === driveId);
    return Boolean(current && drive && current.source === drive.devicePath);
  }

  // Replaces a mount a pulled drive left behind, or one an older MOS made with other
  // options, which closes for real once its apps have stopped. An apply keeps an
  // older MOS's mount (keepOlder) rather than pull it from under the drive's other apps.
  // A drive Windows would check first opens read-only, so its apps keep their files.
  async attach(driveId, { keepOlder = false } = {}) {
    if (isShareId(driveId)) return this.shares.attach(driveId);
    const target = driveMountPath(driveId, this.mountRoot);
    const drive = await this.connectedDrive(driveId);
    if (drive.sameId) throw new StorageError(SAME_ID_REASON);
    const current = await this.mountOn(target);
    const reopeningOwn = current?.source === drive.devicePath;
    if (reopeningOwn && (keepOlder || isCurrentMount(drive.fileSystem, current))) return { drive, readOnly: current.readOnly, target };
    if (reopeningOwn) await this.unmountWhenFree(target, BUSY_REOPEN_REASON);
    else if (current) await this.execute('umount', ['--lazy', target], { timeoutMs: 30_000 });
    await this.mountPoint(target);
    let refusal = null;
    try {
      await this.mount(drive, MOUNTS.get(drive.fileSystem), target);
    } catch (error) {
      if (drive.fileSystem !== 'ntfs') {
        this.registry.recordDrive(driveId, { ejected: undefined, problem: { detail: String(error.output || error.message), reason: NOT_OPENED_REASON } });
        throw error;
      }
      refusal = String(error.output || error.message || 'ntfs-3g refused the drive');
      await this.mount(drive, NTFS_READ_ONLY, target).catch(() => {
        this.registry.recordDrive(driveId, { ejected: undefined, problem: { detail: refusal, reason: UNREADABLE_REASON } });
        throw new StorageError(UNREADABLE_REASON);
      });
    }
    const mounted = await this.mountOn(target);
    if (mounted?.source !== drive.devicePath) throw new StorageError('The drive could not be opened.');
    // ntfs-3g opens a drive Windows left hibernated, or with fast startup on, read-only by itself.
    const needsCheck = refusal || (drive.fileSystem === 'ntfs' && mounted.readOnly ? 'ntfs-3g opened the drive read-only' : null);
    const opened = this.openedRecord(driveId, { readOnly: mounted.readOnly, reopeningOwn });
    this.registry.update((record) => { this.remember(record, driveId, drive); });
    this.registry.recordDrive(driveId, { ejected: undefined, problem: needsCheck ? { detail: needsCheck, reason: READ_ONLY_REASON } : undefined, ...opened });
    return { drive, readOnly: mounted.readOnly, target };
  }

  // ntfs-3g leaves no dirty flag, so MOS notes each drive it opens for writing until
  // it is ejected. Only a note from this boot counts: a server restart unmounts cleanly.
  openedRecord(driveId, { readOnly, reopeningOwn }) {
    const claim = this.registry.read().drives[driveId];
    const removedInUse = !reopeningOwn && Boolean(this.bootId) && claim?.opened === this.bootId;
    const notice = removedInUse ? REMOVED_IN_USE_NOTICE : reopeningOwn ? claim?.notice : undefined;
    return { notice, opened: readOnly ? undefined : this.bootId || undefined };
  }

  // ntfs-3g is a process, which would die with the service that started it, so it
  // runs in a mount unit of its own.
  async mount(drive, { options, type }, target) {
    if (drive.fileSystem === 'ntfs') await this.releaseMountUnit(target);
    if (type !== 'ntfs-3g') return this.execute('mount', ['-t', type, '-o', options, drive.devicePath, target], { timeoutMs: 60_000 });
    return this.execute('systemd-mount', ['--no-ask-password', '--collect', `--type=${type}`, `--options=${options}`, drive.devicePath, target], { timeoutMs: 120_000 });
  }

  // A pulled drive's ntfs-3g idles on in its dead unit, which stop leaves alone, and
  // while it does systemd refuses a new unit on that path (lab, 2026-12-11).
  async releaseMountUnit(target) {
    const unit = mountUnitName(target);
    await this.execute('systemctl', ['stop', unit], { timeoutMs: 60_000 }).catch(() => {});
    await this.execute('systemctl', ['kill', unit], { timeoutMs: 30_000 }).catch(() => {});
    for (let waited = 0; waited < UNIT_RELEASE_MS; waited += UNIT_POLL_MS) {
      const tasks = String(await this.executeCapture('systemctl', ['show', '--property=TasksCurrent', '--value', unit], { timeoutMs: 10_000 }).catch(() => '')).trim();
      if (!/^[1-9]/u.test(tasks)) return;
      await new Promise((resolve) => { setTimeout(resolve, UNIT_POLL_MS); });
    }
  }

  // A mount an older MOS made is replaced; one MOS made now stays as it is.
  async outdatedMount(driveId) {
    const current = await this.mountOn(driveMountPath(driveId, this.mountRoot));
    if (isShareId(driveId)) return Boolean(current && !isCurrentShareMount(current));
    const claim = this.registry.read().drives[driveId];
    return Boolean(current && claim?.fileSystem && !isCurrentMount(claim.fileSystem, current));
  }

  // A lazy unmount reports success while the drive is still in use, so every
  // mount goes and none lazily: "safe to unplug" is said only once it is closed.
  async closeDrive(drive) {
    if (isShareId(drive.id)) return this.shares.close(drive.id);
    const target = driveMountPath(drive.id, this.mountRoot);
    const points = [...new Set([...(await this.mountOn(target) ? [target] : []), ...drive.mountpoints])];
    for (const point of points) await this.unmountWhenFree(point);
  }

  // The agents read a drive in short bursts while Storage is open (sizes, other
  // servers' backups), so a busy unmount is tried again before Eject is refused.
  async unmountWhenFree(point, busyReason = BUSY_REASON) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.execute('umount', [point], { timeoutMs: 60_000 });
      } catch {
        if (attempt === UNMOUNT_ATTEMPTS) throw new StorageError(busyReason);
        await new Promise((resolve) => { setTimeout(resolve, this.unmountRetryMs); });
      }
    }
  }

  async eject(driveId) {
    const drive = await this.connectedDrive(driveId);
    await this.closeDrive(drive);
    this.registry.recordDrive(driveId, { ejected: true, notice: undefined, opened: undefined, problem: undefined });
  }

  async prepareFolders(packageId, folders) {
    const binds = [];
    const byDrive = new Map();
    for (const folder of folders) byDrive.set(folder.drive, [...(byDrive.get(folder.drive) || []), folder]);
    for (const [driveId, onDrive] of byDrive) {
      const candidate = await this.connectedDrive(driveId);
      if (!candidate.holdsAppFoldersFormat) throw new StorageError(candidate.reason);
      const { drive, readOnly, target } = await this.attach(driveId, { keepOlder: true });
      this.claim(driveId, packageId, drive);
      if (readOnly && onDrive.some((folder) => folder.access === 'write')) throw new StorageError(WRITER_HELD_REASON);
      let created = false;
      for (const folder of onDrive) {
        const source = appFolderPath(driveId, packageId, folder.name, this.mountRoot);
        try {
          created = Boolean(fs.mkdirSync(source, { recursive: true })) || created;
        } catch (error) {
          throw error.code === 'EROFS' ? new StorageError(READ_ONLY_REASON) : error;
        }
        binds.push({ access: folder.access, drive: driveId, source, target: folder.path });
      }
      // On the drive before an app starts, so a pull right after install loses none.
      if (created) await this.execute('sync', ['--file-system', target], { timeoutMs: 60_000 });
    }
    return binds;
  }

  remember(record, driveId, drive) {
    if (isShareId(driveId)) {
      const share = record.shares[driveId];
      if (!share) throw new StorageError('MOS does not know that shared folder.');
      share.apps ||= [];
      return share;
    }
    const { drives } = record;
    const current = drives[driveId] || {};
    drives[driveId] = { ...current, apps: current.apps || [], fileSystem: drive.fileSystem, label: drive.label, model: drive.model, sizeBytes: drive.sizeBytes, transport: drive.transport };
    return drives[driveId];
  }

  claim(driveId, packageId, drive) {
    this.registry.update((record) => {
      const entry = this.remember(record, driveId, drive);
      if (!entry.apps.includes(packageId)) entry.apps = [...entry.apps, packageId].sort();
    });
  }

  // Opened for its files alone, and kept open so it opens again when plugged back in.
  async open(driveId) {
    const candidate = await this.connectedDrive(driveId);
    if (!candidate.holdsAppFoldersFormat) throw new StorageError(candidate.reason);
    const { drive, readOnly } = await this.attach(driveId);
    this.registry.update((record) => { this.remember(record, driveId, drive).keepOpen = true; });
    return { readOnly };
  }

  // Only a drive that is not plugged in: one that is goes through Eject first.
  async forget(driveId) {
    if (isShareId(driveId)) await this.shares.forget(driveId);
    else {
      if ((await this.candidates()).some((drive) => drive.id === driveId)) throw new StorageError('Eject the drive before forgetting it.');
      if (!this.registry.forgetDrive(driveId)) throw new StorageError('An app keeps its files on this drive, so MOS keeps it.');
    }
    await this.removeMountPoint(path.posix.join(this.mountRoot, driveId));
  }

  async removeMountPoint(target) {
    if (!fs.existsSync(target) || await this.mountOn(target)) return;
    await this.execute('chattr', ['-i', target], { timeoutMs: 10_000 }).catch(() => {});
    try { fs.rmdirSync(target); } catch {}
  }

  // An app lets go of every drive it no longer mounts; its folders stay on them, and
  // each drive is kept open so they are still there to see after a restart. It is
  // a writer of exactly the drives it now writes to.
  release(packageId, keptDrives = [], writtenDrives = []) {
    const letGo = (driveId, claim) => !keptDrives.includes(driveId) && claim.apps?.includes(packageId);
    const writerChanged = (driveId, claim) => Boolean(claim.writers?.includes(packageId)) !== writtenDrives.includes(driveId);
    const claims = ({ drives, shares }) => [...Object.entries(drives), ...Object.entries(shares)];
    if (!claims(this.registry.read()).some(([driveId, claim]) => letGo(driveId, claim) || writerChanged(driveId, claim))) return;
    this.registry.update((record) => {
      for (const [driveId, claim] of claims(record)) {
        if (writerChanged(driveId, claim)) {
          const others = (claim.writers || []).filter((app) => app !== packageId);
          claim.writers = writtenDrives.includes(driveId) ? [...others, packageId].sort() : others;
        }
        if (!letGo(driveId, claim)) continue;
        claim.apps = claim.apps.filter((app) => app !== packageId);
        claim.keepOpen = true;
      }
    });
  }

  isRemembered(driveId) {
    return isRememberedDrive(this.registry.drive(driveId));
  }

  rename(id, name) {
    return { name: this.registry.rename(id, name) };
  }

  testShare(input) {
    return this.shares.test(input);
  }

  saveShare(input) {
    return this.shares.save(input);
  }

  sharesWaiting() {
    return this.shares.waiting();
  }

  sharesRefusingSignIn() {
    return this.shares.refusingSignIn();
  }

  closeRefusedShare(id, detail) {
    return this.shares.closeRefused(id, detail);
  }
}

// The two filesystems of the system disk the owner is told about: `/` is MOS itself,
// and the vault, where there is one, holds the apps. `/boot` and the EFI partition are neither.
function systemSpaces(disk, measure) {
  const spaces = [];
  const visit = (device) => {
    const points = (device.mountpoints || []).filter(Boolean);
    const role = points.includes('/') ? 'system' : points.includes(VAULT_MOUNTPOINT) ? 'apps' : null;
    const measured = role && measure(role === 'system' ? '/' : VAULT_MOUNTPOINT);
    if (measured) spaces.push({ ...measured, role });
    (device.children || []).forEach(visit);
  };
  if (disk) visit(disk);
  return spaces;
}

function readDirectoryNames(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
}

function availableBytes(dir) {
  try { const stat = fs.statfsSync(dir); return stat.bavail * stat.bsize; } catch { return null; }
}

module.exports = {
  AppStorage,
  FILES_DIR,
  MOUNTS,
  NTFS_READ_ONLY,
  READ_ONLY_REASON,
  REMOVED_IN_USE_NOTICE,
  STORAGE_DRIVE_LABEL,
  STORAGE_MOUNT_ROOT,
  StorageError,
  WRITER_HELD_REASON,
  appFolderPath,
  driveMountPath,
  mountUnitName,
  storageCandidates,
  systemSpaces,
};
