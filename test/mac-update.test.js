'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { swap, verify } = require('../lib/mac-update');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "NEXV's test "));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  return dir;
}
test('reject invalid download without changing app', async t => {
  const file = path.join(fixture(t), 'bad.zip');
  fs.writeFileSync(file, 'invalid');
  await assert.rejects(verify(file, 'sha256:wrong'), /checksum/);
});
for (const mode of ['success','missing','rejected']) {
  test('mac replacement: ' + mode, {skip: process.platform === 'win32'}, t => {
    const dir = fixture(t);
    const target = path.join(dir,'NEXV Ray.app');
    const stage = path.join(dir,'.stage');
    const next = path.join(stage,'NEXV Ray.app');
    fs.mkdirSync(target);
    fs.mkdirSync(stage);
    fs.writeFileSync(path.join(target,'old'), 'old');
    if (mode !== 'missing') {
      fs.mkdirSync(next);
      fs.writeFileSync(path.join(next,'new'), 'new');
    }
    const result = spawnSync('/bin/sh',['-c', swap, 'test','99999999',target,stage,mode === 'rejected' ? '/usr/bin/false' : '/usr/bin/true'],{timeout:5000});
    assert.equal(result.status, mode === 'success' ? 0 : 1);
    assert.deepEqual(fs.readdirSync(target), [mode === 'success' ? 'new' : 'old']);
    assert.equal(fs.existsSync(path.join(stage,'previous.app')), false);
  });
}

test('use Finder for downloaded, mounted and translocated copies', () => {
  const { installed } = require('../lib/mac-update');
  for (const root of ['/Users/example/Downloads','/Volumes/Disk','/private/var/AppTranslocation/id/d']) {
    assert.equal(installed(path.join(root, 'NEXV Ray.app')), false);
  }
});
test('manual installation still rejects an invalid checksum', async t => {
  const file = path.join(fixture(t), 'bad.zip');
  fs.writeFileSync(file, 'invalid');
  await assert.rejects(require('../lib/mac-update').prepare(file, 'sha256:wrong', '3.5.5', '/Volumes/Disk/NEXV Ray.app'), /checksum/);
});
