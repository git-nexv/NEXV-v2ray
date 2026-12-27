'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { MacSystem, hotspotInfo, HELPER_SCRIPT, installScript } = require('../lib/mac');

const posix = { skip: process.platform === 'win32' };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nexv-'));

test('mac helper and install scripts are valid shell', posix, () => {
  for (const script of [HELPER_SCRIPT, installScript("/Applications/NEXV Ray.app/it's/tun2socks", 501)]) {
    execFileSync('/bin/sh', ['-n'], { input: script });
  }
});

test('mac helper rejects bad input before doing anything', posix, () => {
  const file = path.join(tmp(), 'helper');
  fs.writeFileSync(file, HELPER_SCRIPT);
  for (const args of [['rm'], ['start', '1;id', '1', '1.2.3.4'], ['start', '10808', 'x', '1.2.3.4'], ['start', '10808', '1', '-net'], ['start', '10808', '1', '1.2.3.4', '$(id)']]) {
    const res = spawnSync('/bin/sh', [file, ...args], { encoding: 'utf8' });
    assert.equal(res.status, 1, args.join(' '));
    assert.match(res.stdout, /^FAIL /);
  }
});

test('mac TUN asks for the password only when the helper is not installed', posix, async () => {
  const bin = tmp(), helperDir = tmp();
  fs.writeFileSync(path.join(bin, 'tun2socks'), 'binary');
  let prompts = 0;
  const exec = async file => {
    if (file === '/usr/bin/osascript') {
      prompts++;
      fs.writeFileSync(path.join(helperDir, 'nexv-helper'), HELPER_SCRIPT);
      fs.writeFileSync(path.join(helperDir, 'tun2socks'), 'binary');
    }
    return 'OK';
  };
  const sys = new MacSystem(bin, tmp(), { exec, helperDir });
  const opts = { socksPort: 10808, bypassIps: ['1.2.3.4'], route: { gw: '192.168.1.1' } };
  for (let i = 0; i < 3; i++) { await sys.startTun(opts); await sys.stopTun(); }
  assert.equal(prompts, 1);
});

test('mac hotspot reports Internet Sharing address, else the LAN address', () => {
  const lan = { en0: [{ family: 'IPv4', address: '192.168.1.20', internal: false }] };
  const off = hotspotInfo(lan);
  assert.deepEqual([off.sharing, off.ip], [false, '192.168.1.20']);
  const on = hotspotInfo({ ...lan, bridge100: [{ family: 'IPv4', address: '192.168.2.1', internal: false }] });
  assert.deepEqual([on.sharing, on.ip], [true, '192.168.2.1']);
});

test('mac TUN sets public DNS and restores the previous one', posix, () => {
  const dir = tmp();
  const calls = path.join(dir, 'calls');
  const stub = (name, body) => fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('route', 'echo "  interface: en0"');
  stub('networksetup', `case "$1" in
  -listnetworkserviceorder) printf '(1) USB LAN\\n(Hardware Port: USB, Device: en5)\\n\\n(2) Wi-Fi\\n(Hardware Port: Wi-Fi, Device: en0)\\n';;
  -getdnsservers) echo "There aren't any DNS Servers set on $2.";;
  *) echo "$*" >> ${calls};;
esac`);
  stub('dscacheutil', ':');
  stub('killall', ':');
  const functions = HELPER_SCRIPT.slice(HELPER_SCRIPT.indexOf('set_dns() {'), HELPER_SCRIPT.indexOf('stop_tun() {'));
  execFileSync('/bin/sh', [], { input: `PATH=${dir}:$PATH; DNS=${dir}/backup\n${functions}\nset_dns; restore_dns` });
  assert.equal(fs.readFileSync(calls, 'utf8'), '-setdnsservers Wi-Fi 1.1.1.1 8.8.8.8\n-setdnsservers Wi-Fi Empty\n');
});

test('failed helper verification does not repeat the password prompt', posix, async () => {
  const bin = tmp();
  fs.writeFileSync(path.join(bin, 'tun2socks'), 'binary');
  let prompts = 0;
  const sys = new MacSystem(bin, tmp(), { helperDir: tmp(), exec: async () => { prompts++; } });
  const start = () => sys.startTun({});
  await Promise.all([assert.rejects(start(), /verify/), assert.rejects(start(), /verify/)]);
  await assert.rejects(start(), /permissions/);
  assert.equal(prompts, 1);
});
