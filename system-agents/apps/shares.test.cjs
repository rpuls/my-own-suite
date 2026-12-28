const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { AppStorage } = require('./storage.cjs');
const { mountFailure, parseCredentials, parseShareAddress } = require('./shares.cjs');

const FORM = { address: '\\\\nas\\backups', folder: 'home-server', label: 'NAS backups', password: 'pa,ss=word', username: 'mos-backup' };

test('an address is read the way Windows, a NAS and a URL write it', () => {
  assert.deepEqual(parseShareAddress('\\\\nas\\backups\\home'), { folder: 'home', server: 'nas', share: 'backups' });
  assert.deepEqual(parseShareAddress('smb://192.168.1.20/backups', 'a/b'), { folder: 'a/b', server: '192.168.1.20', share: 'backups' });
  assert.deepEqual(parseShareAddress('//truenas.local/mos'), { folder: '', server: 'truenas.local', share: 'mos' });
  assert.throws(() => parseShareAddress('nas'), /\\\\server\\shared-folder/u);
  assert.throws(() => parseShareAddress('\\\\nas\\backups', '../etc'), /cannot be part of a folder name/u);
  assert.throws(() => parseShareAddress('\\\\-nas\\backups'), /not a server name/u);
});

test('a Windows domain user is split into its domain and name', () => {
  assert.deepEqual(parseCredentials('HOME\\rasmus', 'x'), { domain: 'HOME', password: 'x', username: 'rasmus' });
  assert.deepEqual(parseCredentials('rasmus', 'x'), { domain: '', password: 'x', username: 'rasmus' });
  assert.throws(() => parseCredentials('', 'x'), /username/u);
  assert.throws(() => parseCredentials('rasmus', 'line\nbreak'), /password/u);
});

test('a comma in the username, domain, shared folder or folder is refused, since it would add a mount option', () => {
  assert.throws(() => parseCredentials('mos,vers=1.0', 'x'), /username cannot contain a comma/u);
  assert.throws(() => parseCredentials('HOME,vers=1.0\\rasmus', 'x'), /username cannot contain a comma/u);
  assert.throws(() => parseShareAddress('\\\\nas\\backups,vers=1.0'), /shared folder name cannot contain a comma/u);
  assert.throws(() => parseShareAddress('\\\\nas\\backups', 'home,vers=1.0'), /folder name cannot contain a comma/u);
  assert.deepEqual(parseCredentials('rasmus', 'pa,ss'), { domain: '', password: 'pa,ss', username: 'rasmus' });
});

test('mount.cifs refusals become one sentence each, and only a wrong place or password stops the retries', () => {
  const connection = { folder: 'home', server: 'nas', share: 'backups' };
  const said = (output) => mountFailure({ output }, connection);
  assert.match(said('mount error(13): Permission denied').reason, /refused that username and password/u);
  assert.equal(said('mount error(13): Permission denied').retry, false);
  assert.match(said('mount error(2): No such file or directory').reason, /no shared folder at nas\/backups\/home/u);
  assert.equal(said('mount error(2): No such file or directory').retry, true);
  assert.match(said('mount: /media/x: bad option; for several filesystems (e.g. nfs, cifs) you might need a /sbin/mount.<type> helper program.').reason, /missing what it needs to open shared folders/u);
  assert.match(said('mount error: could not resolve address for nas: Unknown error').reason, /could not look up the name nas/u);
  assert.match(said('mount error(95): Operation not supported').reason, /old, unsafe version of SMB/u);
  assert.equal(said('mount error(112): Host is down').retry, true);
  assert.match(said('something new').reason, /could not open nas\/backups\/home/u);
});

// Answers as the host does: findmnt in its JSON form, and a umount that can fail.
function fakeNas({ answering = true, refuse = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-shares-'));
  const runtimeDir = path.join(root, 'run');
  fs.mkdirSync(runtimeDir);
  const mounts = new Map();
  const calls = [];
  const credentials = [];
  const state = { answering, refuse, umountFails: false };
  const executeCapture = async (file, args) => {
    if (file === 'findmnt') {
      const mount = mounts.get(args.at(-1));
      return JSON.stringify({ filesystems: mount ? [{ options: 'rw,nosuid,nodev,noexec,vers=3.1.1', source: mount }] : [] });
    }
    if (file === 'docker') return '';
    throw new Error(`unexpected ${file}`);
  };
  const execute = async (file, args) => {
    calls.push([file, ...args]);
    if (file === 'stat' && state.statHangs) return new Promise(() => {});
    if (file === 'stat' && state.statFails) throw Object.assign(new Error('stat failed'), { output: 'stat: cannot read file system information: Host is down' });
    if (file === 'stat') return { stdout: '1000 4096 2000\n' };
    if (file === 'mount') {
      const options = args[args.indexOf('-o') + 1];
      credentials.push({ path: options.split('credentials=')[1], text: fs.readFileSync(options.split('credentials=')[1], 'utf8') });
      if (state.refuse) throw Object.assign(new Error('mount failed'), { output: state.refuse });
      mounts.set(args[3], args[2]);
    }
    if (file === 'umount') {
      if (state.umountFails && args[0] !== '-l') throw Object.assign(new Error('umount failed'), { output: 'target is busy' });
      mounts.delete(args.at(-1));
    }
    return { stdout: '' };
  };
  const storage = new AppStorage({ execute, executeCapture, mountRoot: path.join(root, 'media'), probe: async () => state.answering, registryPath: path.join(root, 'storage.json'), runtimeDir });
  return { calls, credentials, mounts, root, runtimeDir, state, storage };
}

async function connectedShare(nas) {
  const id = await nas.storage.saveShare(FORM);
  await nas.storage.attach(id);
  return id;
}

test('a shared folder is tested, kept and opened like a drive, and its password never leaves the agent', async () => {
  const nas = fakeNas();
  const id = await connectedShare(nas);
  const share = (await nas.storage.drives()).find((drive) => drive.id === id);
  assert.equal(share.kind, 'share');
  assert.equal(share.state, 'ready');
  assert.equal(share.mountPath, path.posix.join(path.join(nas.root, 'media'), id));
  assert.deepEqual(share.share, { address: '\\\\nas\\backups', folder: 'home-server', server: 'nas', share: 'backups', username: 'mos-backup' });
  assert.deepEqual([share.holdsAppFoldersFormat, share.holdsBackupsFormat], [true, true]);
  assert.ok(!JSON.stringify(await nas.storage.inventory()).includes('pa,ss=word'));
  assert.ok(nas.calls.every((call) => !call.join(' ').includes('pa,ss=word')));
  assert.match(nas.credentials.at(-1).text, /^username=mos-backup\npassword=pa,ss=word\n$/u);
  assert.equal(path.dirname(path.dirname(nas.credentials.at(-1).path)), nas.runtimeDir);
  assert.ok(nas.calls.some((call) => call.includes('//nas/backups/home-server') && call.some((arg) => arg.startsWith('vers=3,soft'))));
  const lastOptions = nas.calls.filter(([file]) => file === 'mount').at(-1).at(-1);
  assert.ok(!fs.existsSync(lastOptions.split('credentials=')[1]));
});

test('a share that does not answer is listed as such and never looked into', async () => {
  const nas = fakeNas();
  const id = await connectedShare(nas);
  nas.state.answering = false;
  nas.storage.shares.probes.clear();
  const share = (await nas.storage.drives()).find((drive) => drive.id === id);
  assert.deepEqual([share.state, share.mountPath, share.availableBytes], ['unreachable', null, null]);
  assert.match(share.reason, /Nothing answered at nas/u);
  assert.deepEqual((await nas.storage.usage()).backups, []);
});

test('a share that accepts connections but never answers is listed as stalled without holding up the list', async () => {
  const nas = fakeNas();
  const id = await connectedShare(nas);
  nas.state.statHangs = true;
  const started = Date.now();
  const share = (await nas.storage.drives()).find((drive) => drive.id === id);
  assert.ok(Date.now() - started < 10_000);
  assert.deepEqual([share.state, share.mountPath, share.availableBytes, share.holdsBackups], ['unreachable', null, null, false]);
  assert.match(share.reason, /^nas accepts connections but does not answer/u);
  const restarted = Date.now();
  const again = (await nas.storage.drives()).find((drive) => drive.id === id);
  assert.equal(again.state, 'unreachable');
  assert.ok(Date.now() - restarted < 1_000, 'a check already past its wait answers at once');
  assert.equal(nas.calls.filter(([file]) => file === 'stat').length, 1, 'a check still stuck in the kernel is not started again');
});

test('the reconnect loop opens a share that should be open, and leaves one the NAS refused', async () => {
  const nas = fakeNas();
  const id = await connectedShare(nas);
  nas.mounts.clear();
  assert.deepEqual(await nas.storage.sharesWaiting(), [id]);
  nas.state.refuse = 'mount error(13): Permission denied';
  await assert.rejects(nas.storage.attach(id), /nas no longer accepts the password MOS has for this shared folder/u);
  assert.deepEqual(await nas.storage.sharesWaiting(), []);
  const share = (await nas.storage.drives()).find((drive) => drive.id === id);
  assert.deepEqual([share.state, share.signInRefused], ['failed', true]);
  nas.state.refuse = null;
  await nas.storage.attach(id);
  assert.equal(nas.storage.registry.drive(id).problem, undefined);
});

test('a NAS whose password changed under an open share is caught by a sign-in of its own, closed, and waits for the new password', async () => {
  const nas = fakeNas();
  const id = await connectedShare(nas);
  assert.deepEqual(await nas.storage.sharesRefusingSignIn(), [], 'a share that answers is never signed in to again');
  nas.state.statFails = true;
  nas.state.refuse = 'mount error(13): Permission denied';
  const failing = (await nas.storage.drives()).find((drive) => drive.id === id);
  assert.deepEqual([failing.state, failing.mountPath], ['unreachable', null], 'a mount that fails every call is not ready');
  const [refused] = await nas.storage.sharesRefusingSignIn();
  assert.deepEqual(refused, { detail: 'mount error(13): Permission denied', id });
  const probe = nas.calls.filter(([file]) => file === 'mount').at(-1);
  assert.notEqual(probe[3], path.posix.join(path.join(nas.root, 'media'), id));
  assert.match(probe.at(-1), /,nosharesock,/u, 'a probe that shared the open mount\'s session would only see it fail');
  await nas.storage.closeRefusedShare(id, refused.detail);
  assert.equal(nas.mounts.has(path.posix.join(path.join(nas.root, 'media'), id)), false);
  const share = (await nas.storage.drives()).find((drive) => drive.id === id);
  assert.deepEqual([share.state, share.signInRefused], ['failed', true]);
  assert.match(share.reason, /^nas no longer accepts the password MOS has for this shared folder\. Enter the new password/u);
  assert.deepEqual(await nas.storage.sharesWaiting(), [], 'the old password is never tried again by itself');
  nas.state.refuse = null;
  nas.state.statFails = false;
  await nas.storage.saveShare({ ...FORM, id, password: 'new password' });
  await nas.storage.attach(id);
  const back = (await nas.storage.drives()).find((drive) => drive.id === id);
  assert.deepEqual([back.state, back.signInRefused], ['ready', false]);
  assert.match(nas.credentials.at(-1).text, /password=new password\n/u);
});

test('a share failing while its password still works is shown as not answering and left mounted', async () => {
  const nas = fakeNas();
  const id = await connectedShare(nas);
  nas.state.statFails = true;
  assert.deepEqual(await nas.storage.sharesRefusingSignIn(), []);
  const signIns = nas.calls.filter(([file]) => file === 'mount').length;
  assert.deepEqual(await nas.storage.sharesRefusingSignIn(), []);
  assert.equal(nas.calls.filter(([file]) => file === 'mount').length, signIns, 'a password that still works is not tried again within the minute');
  const share = (await nas.storage.drives()).find((drive) => drive.id === id);
  assert.equal(share.state, 'unreachable');
  assert.match(share.reason, /^nas answers, but this shared folder does not/u);
  assert.ok(nas.mounts.has(path.posix.join(path.join(nas.root, 'media'), id)));
});

test('disconnecting keeps the share listed and out of the loop; forgetting needs it closed and unclaimed', async () => {
  const nas = fakeNas();
  const id = await connectedShare(nas);
  await assert.rejects(nas.storage.forget(id), /Disconnect this shared folder before forgetting it/u);
  await nas.storage.eject(id);
  assert.equal((await nas.storage.drives()).find((drive) => drive.id === id).state, 'ejected');
  assert.deepEqual(await nas.storage.sharesWaiting(), []);
  nas.storage.claim(id, 'jellyfin', null);
  await assert.rejects(nas.storage.forget(id), /An app keeps its files/u);
  nas.storage.release('jellyfin');
  await nas.storage.forget(id);
  assert.equal((await nas.storage.drives()).some((drive) => drive.id === id), false);
});

test('an app folder on a share is claimed in the share record', async () => {
  const nas = fakeNas();
  const id = await connectedShare(nas);
  const binds = await nas.storage.prepareFolders('jellyfin', [{ drive: id, name: 'Movies', path: '/media/movies' }]);
  assert.equal(binds[0].source, path.posix.join(path.join(nas.root, 'media'), id, 'MOS-files', 'apps', 'jellyfin', 'Movies'));
  assert.deepEqual(nas.storage.registry.read().shares[id].apps, ['jellyfin']);
  assert.deepEqual(nas.storage.registry.read().drives, {});
});

test('a test that cannot save, or a server that does not answer, keeps nothing', async () => {
  const nas = fakeNas({ answering: false });
  assert.match((await nas.storage.testShare(FORM)).message, /Nothing answered at nas/u);
  await assert.rejects(nas.storage.saveShare(FORM), /Nothing answered/u);
  assert.deepEqual(nas.storage.registry.read().shares, {});
});

test('a shared folder whose name has a space is found mounted and matches its record', async () => {
  const nas = fakeNas();
  const id = await nas.storage.saveShare({ ...FORM, address: '\\\\nas\\My Backups' });
  await nas.storage.attach(id);
  const share = (await nas.storage.drives()).find((drive) => drive.id === id);
  assert.equal(share.state, 'ready');
  assert.deepEqual(await nas.storage.sharesWaiting(), []);
});

test('with the server switched off, a mounted share can still be forgotten and its connection changed', async () => {
  const nas = fakeNas();
  const id = await connectedShare(nas);
  const spare = await connectedShare(nas);
  nas.state.answering = false;
  nas.storage.shares.probes.clear();
  await assert.rejects(nas.storage.attach(id), /Nothing answered at nas/u);
  nas.state.answering = true;
  nas.storage.shares.reachable = async (server) => server !== 'nas';
  await nas.storage.saveShare({ ...FORM, address: '\\\\192.168.1.20\\backups', id });
  assert.equal(nas.storage.registry.read().shares[id].server, '192.168.1.20');
  await nas.storage.forget(spare);
  assert.equal(nas.storage.registry.read().shares[spare], undefined);
  assert.ok(nas.calls.some((call) => call[0] === 'umount' && call[1] === '-l'));
});

test('a share whose server answers is still refused until it is disconnected', async () => {
  const nas = fakeNas();
  const id = await connectedShare(nas);
  await assert.rejects(nas.storage.forget(id), /Disconnect this shared folder before forgetting it/u);
  await assert.rejects(nas.storage.saveShare({ ...FORM, id }), /Disconnect this shared folder before changing/u);
});
