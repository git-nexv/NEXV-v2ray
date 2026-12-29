'use strict';
// Electron's virtual filesystem can treat the staged app.asar as a directory.
const fs = process.versions.electron ? require('original-fs') : require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const run = require('node:util').promisify(execFile);
const { once } = require('node:events');

// All moves stay on the same volume. Keep the backup until Launch Services
// accepts the replacement. Never remove the backup on a failed restore.
const swap = `
set -eu
pid=$1; target=$2; stage=$3; launcher=$4
old="$stage/previous.app"
new="$stage/NEXV Ray.app"
n=0
while kill -0 "$pid" 2>/dev/null; do
  n=$((n+1))
  [ "$n" -lt 600 ] || exit 1
  sleep 0.1
done
if ! /bin/mv "$target" "$old"; then
  "$launcher" "$target"
  exit 1
fi
if /bin/mv "$new" "$target"; then
  if "$launcher" "$target"; then
    /bin/rm -rf "$old"
    /bin/rmdir "$stage" 2>/dev/null || true
    exit 0
  fi
  /bin/mv "$target" "$new"
fi
/bin/mv "$old" "$target"
"$launcher" "$target"
exit 1
`;

async function verify(file, digest) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  if ('sha256:' + hash.digest('hex') !== digest) throw Error('Update checksum mismatch. Download again.');
}

function installed(target) {
  return [ '/Applications', path.join(require('node:os').homedir(), 'Applications') ]
    .includes(path.dirname(target)) && target.endsWith('.app') &&
    !!fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory();
}

async function prepare(file, digest, version, target, execute = run) {
  await verify(file, digest);
  const stage = installed(target)
    ? await fs.promises.mkdtemp(path.join(path.dirname(target), '.nexv-update-')).catch(e => {
        if (['EACCES', 'EPERM', 'EROFS'].includes(e.code)) return null;
        throw e;
      })
    : null;
  return extract(execute, file, version, stage || await fs.promises.mkdtemp(path.join(require('node:os').tmpdir(), 'NEXV-Update-')));
}

async function extract(execute, file, version, stage) {
  try {
    await execute('/usr/bin/ditto', ['-x', '-k', file, stage]);
    const bundle = path.join(stage, 'NEXV Ray.app');
    const info = path.join(bundle, 'Contents', 'Info.plist');
    if (!fs.lstatSync(bundle).isDirectory()) throw Error('Invalid app bundle.');
    for (const [key, expected] of [['CFBundleIdentifier', 'ir.nexv.rayclient'], ['CFBundleShortVersionString', version], ['CFBundleExecutable', 'NEXV Ray']]) {
      const { stdout } = await execute('/usr/bin/plutil', ['-extract', key, 'raw', info]);
      if (stdout.trim() !== expected) throw Error('Unexpected update metadata: ' + key);
    }
    await fs.promises.access(path.join(bundle, 'Contents/MacOS/NEXV Ray'), fs.constants.X_OK);
    const archive = await fs.promises.lstat(path.join(bundle, 'Contents/Resources/app.asar'));
    if (!archive.isFile() || !archive.size) throw Error('Missing or invalid app archive.');
    return stage;
  } catch (e) {
    try {
      await fs.promises.rm(stage, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    } catch (cleanupError) {
      // Preserve the installation error even when Spotlight or Finder is still using the stage.
      console.warn('Update staging cleanup failed:', cleanupError.code);
    }
    throw e;
  }
}

async function stageUpdate(file, digest, version) {
  const target = path.resolve(process.execPath, '../../..');
  const stage = await prepare(file, digest, version, target);
  if (path.dirname(stage) !== path.dirname(target) || !installed(target)) {
    return { manual: path.join(stage, 'NEXV Ray.app') };
  }
  return {
    discard() {
      try {
        fs.rmSync(stage, { recursive: true, force: true });
      } catch (error) {
        console.warn('Staged update cleanup failed:', error.code);
      }
    },
    async apply(restart) {
      // During ordinary quit, replace the bundle without reopening the app.
      const launcher = restart ? '/usr/bin/open' : '/usr/bin/true';
      const child = spawn('/bin/sh', ['-c', swap, 'nexv-update', String(process.pid), target, stage, launcher],
        { detached: true, stdio: 'ignore', cwd: '/' });
      child.unref();
      await once(child, 'spawn');
    }
  };
}
module.exports = { installed, stageUpdate, prepare, verify, swap };
