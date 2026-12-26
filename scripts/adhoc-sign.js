'use strict';
// electron-builder afterPack hook: ad-hoc sign the macOS app so the bundle seal is valid.
// Without this, a Linux-built app shows "damaged" and needs Terminal; with it, macOS only asks
// once in System Settings → Privacy & Security → Open Anyway.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const RCS = 'https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F0.29.0/apple-codesign-0.29.0-x86_64-unknown-linux-musl.tar.gz';

function rcodesign() {
  const dir = path.join(os.tmpdir(), 'nexv-rcodesign');
  const bin = path.join(dir, 'apple-codesign-0.29.0-x86_64-unknown-linux-musl', 'rcodesign');
  if (fs.existsSync(bin)) return bin;
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('curl', ['-fsSL', '-o', path.join(dir, 'r.tgz'), RCS], { stdio: 'inherit' });
  execFileSync('tar', ['-xzf', path.join(dir, 'r.tgz'), '-C', dir], { stdio: 'inherit' });
  return bin;
}

exports.default = async function afterPack(ctx) {
  if (ctx.electronPlatformName !== 'darwin') return;
  const app = path.join(ctx.appOutDir, `${ctx.packager.appInfo.productFilename}.app`);
  console.log(`[adhoc-sign] ${app}`);
  if (process.platform === 'darwin') execFileSync('codesign', ['--force', '--deep', '-s', '-', app], { stdio: 'inherit' });
  else execFileSync(rcodesign(), ['sign', app], { stdio: 'inherit' });
};
