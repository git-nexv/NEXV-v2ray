'use strict';
const fs = require('node:fs');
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

async function prepare(file, digest, version, target) {
  if (!target.endsWith('.app') || target.includes('/AppTranslocation/') ||
      target.startsWith('/Volumes/') || !fs.lstatSync(target).isDirectory()) {
    throw Error('Move NEXV Ray to Applications and reopen it before updating.');
  }
  await verify(file, digest);
  const stage = await fs.promises.mkdtemp(path.join(path.dirname(target), '.nexv-update-'))
    .catch(() => { throw Error('Cannot write to the app folder. Install the update manually in Applications.'); });
  try {
    await run('/usr/bin/ditto', ['-x', '-k', file, stage]);
    const bundle = path.join(stage, 'NEXV Ray.app');
    const info = path.join(bundle, 'Contents', 'Info.plist');
    if (!fs.lstatSync(bundle).isDirectory()) throw Error('Invalid app bundle.');
    for (const [key, expected] of [['CFBundleIdentifier', 'ir.nexv.rayclient'], ['CFBundleShortVersionString', version], ['CFBundleExecutable', 'NEXV Ray']]) {
      const { stdout } = await run('/usr/bin/plutil', ['-extract', key, 'raw', info]);
      if (stdout.trim() !== expected) throw Error('Unexpected update metadata: ' + key);
    }
    await fs.promises.access(path.join(bundle, 'Contents/MacOS/NEXV Ray'), fs.constants.X_OK);
    await fs.promises.access(path.join(bundle, 'Contents/Resources/app.asar'));
    return stage;
  } catch (e) {
    await fs.promises.rm(stage, { recursive: true, force: true });
    throw e;
  }
}

async function install(file, digest, version) {
  const target = path.resolve(process.execPath, '../../..');
  const stage = await prepare(file, digest, version, target);
  const child = spawn('/bin/sh', ['-c', swap, 'nexv-update', String(process.pid), target, stage, '/usr/bin/open'],
    { detached: true, stdio: 'ignore', cwd: '/' });
  await once(child, 'spawn');
  child.unref();
}
module.exports = { install, prepare, verify, swap };
