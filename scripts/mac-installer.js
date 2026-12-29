'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync: run } = require('node:child_process');
const { createHash } = require('node:crypto');
const { prepare } = require('../lib/mac-update');
const { version } = require('../package.json');

async function build(arch) {
  const base = path.resolve('dist', `NEXV-Ray-${version}-mac-${arch}`);
  const zip = base + '.zip';
  const digest = 'sha256:' + createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
  // Exercise the same ditto, plist and executable checks as the installed app.
  const stage = await prepare(zip, digest, version, '/Volumes/Test/NEXV Ray.app');
  try {
    const bundle = path.join(stage, 'NEXV Ray.app');
    const plist = base + '.plist';
    run('/usr/bin/lipo', [path.join(bundle, 'Contents/MacOS/NEXV Ray'), '-verify_arch', arch === 'x64' ? 'x86_64' : arch]);
    run('/usr/bin/pkgbuild', ['--analyze', '--root', stage, plist]);
    run('/usr/libexec/PlistBuddy', ['-c', 'Set :0:BundleIsRelocatable false', plist]);
    run('/usr/bin/pkgbuild', ['--root', stage, '--component-plist', plist,
      '--identifier', 'ir.nexv.rayclient.installer', '--version', version,
      '--install-location', '/Applications', base + '.pkg']);
    run('/usr/sbin/pkgutil', ['--expand', base + '.pkg', base + '.expanded']);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

build('arm64').then(() => build('x64')).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
