'use strict';
// Downloads the Windows runtime binaries into assets/bin before packaging.
// Existing files are kept, so a manually prepared assets/bin is never overwritten.
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const binDir = path.join(root, 'assets', 'bin');
const XRAY = 'https://github.com/XTLS/Xray-core/releases/download/v25.6.8/Xray-windows-64.zip';
const TUN2SOCKS = 'https://github.com/xjasonlyu/tun2socks/releases/download/v2.5.2/tun2socks-windows-amd64.zip';
const WINTUN = 'https://www.wintun.net/builds/wintun-0.14.1.zip';

const ci = !!process.env.GITHUB_ACTIONS;
const annotate = (level, msg) => { const text = String(msg).replace(/\r?\n/g, '%0A'); console.log(ci ? `::${level}::${text}` : `[prepare-bins] ${level}: ${msg}`); };
const has = name => { const f = path.join(binDir, name); return fs.existsSync(f) && fs.statSync(f).size > 1024; };

function download(uri, file, depth = 0) {
  if (depth > 8) throw Error(`Too many redirects: ${uri}`);
  return new Promise((resolve, reject) => https.get(uri, { headers: { 'User-Agent': 'nexv-build' } }, res => {
    if ([301, 302, 303, 307, 308].includes(res.statusCode)) { res.resume(); return download(new URL(res.headers.location, uri).toString(), file, depth + 1).then(resolve, reject); }
    if (res.statusCode !== 200) { res.resume(); return reject(Error(`Download failed (${res.statusCode}): ${uri}`)); }
    const out = fs.createWriteStream(file);
    res.pipe(out);
    out.on('finish', () => out.close(resolve));
    out.on('error', reject);
  }).on('error', reject));
}

async function fetchZip(url) {
  console.log(`[prepare-bins] downloading ${url}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexv-bin-'));
  const zip = path.join(tmp, 'a.zip');
  await download(url, zip);
  const out = path.join(tmp, 'x');
  fs.mkdirSync(out);
  // Windows' bundled bsdtar extracts zip files; use its full path so Git's GNU tar on PATH is not picked up.
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  execFileSync(tar, ['-xf', zip, '-C', out], { stdio: 'inherit' });
  return { dir: out, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

function listing(dir) {
  const names = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : names.push(path.relative(dir, path.join(d, e.name))); };
  walk(dir);
  return names.join(', ') || '(nothing)';
}

function find(dir, test) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { const hit = find(full, test); if (hit) return hit; }
    else if (test(full, entry.name.toLowerCase())) return full;
  }
  return null;
}

async function main() {
  if (process.platform === 'darwin' || process.env.NEXV_TARGET === 'mac') return mac();
  if (process.platform !== 'win32') { console.log('[prepare-bins] Not on Windows or macOS; skipping binary download.'); return; }
  fs.mkdirSync(binDir, { recursive: true });

  if (!has('xray.exe') || !has('geoip.dat') || !has('geosite.dat')) {
    console.log('[prepare-bins] Xray-core');
    const z = await fetchZip(XRAY);
    for (const name of ['xray.exe', 'geoip.dat', 'geosite.dat', 'LICENSE']) {
      const src = find(z.dir, (_f, n) => n === name.toLowerCase());
      if (src) fs.copyFileSync(src, path.join(binDir, name));
      else if (name !== 'LICENSE') throw Error(`${name} not found in the Xray archive. Extracted: ${listing(z.dir)}`);
    }
    z.cleanup();
  }
  if (!has('tun2socks.exe')) {
    console.log('[prepare-bins] tun2socks');
    const z = await fetchZip(TUN2SOCKS);
    const src = find(z.dir, (_f, n) => n.startsWith('tun2socks') && n.endsWith('.exe'));
    if (src) fs.copyFileSync(src, path.join(binDir, 'tun2socks.exe'));
    z.cleanup();
  }
  if (!has('wintun.dll')) {
    console.log('[prepare-bins] Wintun');
    const z = await fetchZip(WINTUN);
    const src = find(z.dir, f => /[\\/]amd64[\\/]wintun\.dll$/i.test(f));
    if (src) fs.copyFileSync(src, path.join(binDir, 'wintun.dll'));
    const lic = find(z.dir, (_f, n) => n === 'license.txt');
    if (lic) fs.copyFileSync(lic, path.join(binDir, 'LICENSE-Wintun'));
    z.cleanup();
  }
  if (!has('nex-helper.exe')) {
    const csc = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    if (fs.existsSync(csc)) {
      console.log('[prepare-bins] Compiling nex-helper.exe');
      try {
        execFileSync(csc, ['/nologo', '/optimize+', '/platform:x64', '/r:Microsoft.CSharp.dll', '/r:System.Core.dll', `/out:${path.join(binDir, 'nex-helper.exe')}`, path.join(__dirname, 'nex-helper.cs')], { encoding: 'utf8' });
      } catch (e) {
        annotate('warning', `nex-helper.exe did not compile; TUN mode will be unavailable.\n${(e.stdout || '') + (e.stderr || '') || e.message}`);
      }
    } else annotate('warning', 'csc.exe not found; TUN mode will be unavailable.');
  }
  for (const name of ['xray.exe', 'geoip.dat', 'geosite.dat']) if (!has(name)) throw Error(`${name} is missing after preparation.`);
}

// macOS: Xray + tun2socks for both architectures into assets/bin-mac/{x64,arm64}.
async function mac() {
  const sets = { x64: ['Xray-macos-64.zip', 'tun2socks-darwin-amd64.zip'], arm64: ['Xray-macos-arm64-v8a.zip', 'tun2socks-darwin-arm64.zip'] };
  for (const [arch, [xz, tz]] of Object.entries(sets)) {
    const dir = path.join(root, 'assets', 'bin-mac', arch);
    fs.mkdirSync(dir, { recursive: true });
    const grab = async (url, pick) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexv-bin-'));
      const zip = path.join(tmp, 'a.zip');
      console.log(`[prepare-bins] downloading ${url}`);
      await download(url, zip);
      if (fs.existsSync('/usr/bin/unzip')) execFileSync('/usr/bin/unzip', ['-q', '-o', zip, '-d', path.join(tmp, 'x')], { stdio: 'inherit' });
      else execFileSync('python3', ['-I', '-m', 'zipfile', '-e', zip, path.join(tmp, 'x')], { stdio: 'inherit' });
      for (const [want, as] of pick) {
        const hit = find(path.join(tmp, 'x'), (_f, n) => want.test(n));
        if (!hit) throw Error(`${want} not found in ${url}: ${listing(path.join(tmp, 'x'))}`);
        fs.copyFileSync(hit, path.join(dir, as));
        fs.chmodSync(path.join(dir, as), 0o755);
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    };
    if (!fs.existsSync(path.join(dir, 'xray'))) await grab(`https://github.com/XTLS/Xray-core/releases/download/v25.6.8/${xz}`, [[/^xray$/, 'xray'], [/^geoip\.dat$/, 'geoip.dat'], [/^geosite\.dat$/, 'geosite.dat']]);
    if (!fs.existsSync(path.join(dir, 'tun2socks'))) await grab(`https://github.com/xjasonlyu/tun2socks/releases/download/v2.5.2/${tz}`, [[/^tun2socks/, 'tun2socks']]);
    console.log(`[prepare-bins] mac ${arch}: ${fs.readdirSync(dir).join(', ')}`);
  }
}

main().catch(e => { annotate('error', `prepare-bins: ${e.stack || e.message}`); process.exitCode = 1; });
