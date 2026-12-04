const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {AppStorage} = require('../../system-agents/apps/storage.cjs');
const {SystemAppAdapter} = require('../../system-agents/apps/system-adapter.cjs');
const {digestAppPackage} = require('../../suite-manager/backend/src/apps/package-contracts.cjs');
const {validateAppPackageManifest} = require('../../suite-manager/backend/src/apps/package-manifest.cjs');

const run = promisify(execFile);
const image = process.env.MOS_SHARED_POC_IMAGE;
if (process.platform !== 'linux' || process.getuid() !== 0 || !/^\S+@sha256:[a-f0-9]{64}$/u.test(image || '')) throw Error('Run as root on a disposable Linux Docker host with MOS_SHARED_POC_IMAGE set to a pinned image providing sh, sleep, ln, stat and cat.');
const base = path.resolve(__dirname, '../../.tmp');
fs.mkdirSync(base, {recursive: true});
const root = fs.mkdtempSync(path.join(base, 'shared-storage-poc-'));
const mountedRoot = path.join(root, 'mounts');
const instances = path.join(root, 'instances');
const names = [];
let loop;
let driveId;
const checks = [];
let lastAgent;

function manifest(id) {
  return {manifestVersion: 1, id, name: id, version: '0.1.0', minimumMosVersion: '0.25.0', summary: 'Disposable shared storage fixture', category: 'tools', resources: {services: {web: {dockerfile: 'Dockerfile', internalPort: 8080}}}, health: {type: 'http', url: 'http://web:8080/'}};
}

function snapshot(value) {
  const instanceId = crypto.randomUUID();
  const dir = path.join(instances, instanceId, 'installed');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(value));
  fs.writeFileSync(path.join(dir, 'Dockerfile'), `FROM ${image}\n`);
  assert.deepEqual(validateAppPackageManifest(value, {packageDir: dir}), []);
  return {packageId: value.id, instanceId, packageDigest: digestAppPackage(dir)};
}

function consumer(id, access, target) {
  const value = manifest(id);
  value.integrations = {files: {accepts: [{type: 'shared-storage', interfaceVersion: 1}], apply: {kind: 'shared-storage', service: 'web', path: target, access}}};
  return snapshot(value);
}

function adapter() {
  const execute = async (file, args, options = {}) => run(file, args, {timeout: options.timeoutMs || 30000});
  const executeCapture = async (file, args, options) => (await execute(file, args, options)).stdout;
  const storage = new AppStorage({execute, executeCapture, mountRoot: mountedRoot, registryPath: path.join(root, 'storage.json'), runtimeDir: root});
  lastAgent = new SystemAppAdapter({appPackageRoot: instances, execute, executeCapture, storage, runtimeDir: root, sharedMountRoot: path.join(root, 'shared-mounts'), routesPath: path.join(root, 'routes.caddy')});
  return lastAgent;
}

async function start(agent, identity) {
  const name = agent.containerName(identity.packageId, 'web', 1);
  names.push(name);
  const mounts = await agent.containerMountArgs(identity.packageId, [{id: 'web'}], identity);
  try {
    await run('docker', ['run', '--detach', '--name', name, '--label', `mos.package=${identity.packageId}`, '--network', 'none', '--user', '1000:61000', '--entrypoint', '/bin/sleep', ...mounts.get('web'), image, '300']);
  } finally { mounts.release(); }
  return name;
}

async function exec(name, command) {
  return run('docker', ['exec', name, '/bin/sh', '-c', command]);
}

async function main() {
  try {
    const disk = path.join(root, 'fixture.ntfs');
    await run('truncate', ['-s', '512M', disk]);
    await run('mkfs.ntfs', ['-F', '-Q', '-L', 'MOS-SHARED-POC', disk]);
    loop = (await run('losetup', ['--find', '--show', disk])).stdout.trim();
    assert.match(loop, /^\/dev\/loop[0-9]+$/u);
    driveId = (await run('blkid', ['-s', 'UUID', '-o', 'value', loop])).stdout.trim();
    const prefix = 'poc-' + crypto.randomBytes(4).toString('hex');
    const origin = manifest(prefix + '-origin');
    origin.storage = {required: true, folders: [{name: 'Data', service: 'web', path: '/data', access: 'write'}]};
    origin.exports = Object.fromEntries([['workspace', '', 'write'], ['downloads', 'downloads', 'write'], ['media', 'media', 'read']].map(([key, subpath, access]) => [key, {type: 'shared-storage', interfaceVersion: 1, folder: 'Data', subpath, access}]));
    const provider = snapshot(origin);
    const importer = consumer(prefix + '-importer', 'write', '/data');
    const downloader = consumer(prefix + '-downloader', 'write', '/downloads');
    const reader = consumer(prefix + '-reader', 'read', '/media');
    const agent = adapter();
    const ungranted = await start(agent, reader);
    await exec(ungranted, 'test ! -e /media/movie.txt');
    await agent.stopAppService({packageId: reader.packageId, serviceIds: ['web']});
    checks.push('no-grant-no-mount');
    const connect = (consumer, capabilityId) => agent.sharedStorage.connect({provider, consumer, capabilityId, slotId: 'files', driveId});
    await connect(importer, 'workspace');
    await connect(downloader, 'downloads');
    const readGrant = await connect(reader, 'media');
    const importerName = await start(agent, importer);
    const downloaderName = await start(agent, downloader);
    const readerName = await start(agent, reader);
    const downloadsPath = path.join(mountedRoot, driveId, 'MOS-files/apps', provider.packageId, 'Data/downloads');
    const downloadsMode = fs.statSync(downloadsPath);
    assert.ok((downloadsMode.mode & 0o020) !== 0 && downloadsMode.gid === 61000, `Downloads folder is not writable by the declared group: mode=${(downloadsMode.mode & 0o777).toString(8)},gid=${downloadsMode.gid}`);
    await exec(downloaderName, 'printf fixture > /downloads/movie.txt');
    assert.equal((await exec(importerName, 'cat /data/downloads/movie.txt')).stdout, 'fixture');
    await exec(importerName, 'ln /data/downloads/movie.txt /data/media/movie.txt; test "$(stat -c %i /data/downloads/movie.txt)" = "$(stat -c %i /data/media/movie.txt)"; test "$(stat -c %h /data/media/movie.txt)" = 2');
    assert.equal((await exec(readerName, 'cat /media/movie.txt')).stdout, 'fixture');
    checks.push('cross-container-visibility-and-hardlinks');
    await assert.rejects(exec(readerName, 'printf denied > /media/forbidden.txt'));
    await exec(downloaderName, 'test ! -e /media/movie.txt');
    await exec(readerName, 'test ! -e /data/downloads/movie.txt');
    checks.push('read-only-and-subtree-isolation');
    await exec(importerName, 'printf move > /data/downloads/rename.txt; before=$(stat -c %i /data/downloads/rename.txt); mv /data/downloads/rename.txt /data/media/renamed.txt; test "$before" = "$(stat -c %i /data/media/renamed.txt)"; test ! -e /data/downloads/rename.txt');
    checks.push('same-mount-rename');
    await run('docker', ['restart', importerName]);
    assert.equal((await exec(importerName, 'cat /data/media/movie.txt')).stdout, 'fixture');
    checks.push('docker-restart-after-descriptor-close');
    await agent.ejectDrive(driveId);
    await agent.reattachDrive(driveId);
    assert.equal((await exec(importerName, 'cat /data/media/movie.txt')).stdout, 'fixture');
    await assert.rejects(exec(readerName, 'printf denied > /media/forbidden-after-reattach.txt'));
    checks.push('drive-ejection-and-native-reattachment');
    fs.rmSync(path.join(instances, provider.instanceId), {recursive: true});
    await agent.stopAppService({packageId: importer.packageId, serviceIds: ['web']});
    const restarted = adapter();
    const recreated = await start(restarted, importer);
    assert.equal((await exec(recreated, 'cat /data/media/movie.txt')).stdout, 'fixture');
    checks.push('agent-restart-and-provider-snapshot-removal');
    await restarted.sharedStorage.revoke(readGrant.id);
    const revoked = await start(restarted, reader);
    await exec(revoked, 'test ! -e /media/movie.txt');
    assert.equal((await exec(recreated, 'cat /data/media/movie.txt')).stdout, 'fixture');
    checks.push('revocation-stops-consumer-and-preserves-files');
    process.stdout.write(JSON.stringify({status: 'passed', filesystem: 'ntfs3', checks}) + '\n');
  } finally {
    for (const name of new Set(names)) await run('docker', ['rm', '--force', name]).catch(() => {});
    if (lastAgent) for (const grant of lastAgent.sharedStorage.list()) await lastAgent.sharedStorage.revoke(grant.id);
    if (driveId) {
      const mountPath = path.join(mountedRoot, driveId);
      if (fs.existsSync(mountPath)) await run('umount', [mountPath]);
    }
    if (loop) await run('losetup', ['--detach', loop]);
    assert.ok(root.startsWith(base + path.sep));
    fs.rmSync(root, {recursive: true, force: true});
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
