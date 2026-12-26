'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { MacSystem, HELPER_SCRIPT, installScript } = require('../lib/mac');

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
