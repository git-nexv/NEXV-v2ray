const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: tick, setTimeout: delay } = require('node:timers/promises');
const macQuit = require('../lib/mac-quit');

function simulate(overrides = {}) {
  const calls = [];
  const request = macQuit({
    cleanup: () => calls.push('cleanup'),
    applyUpdate: () => calls.push('update'),
    exit: () => calls.push('exit'),
    timeout: 100,
    ...overrides
  });
  const send = () => request({ preventDefault: () => calls.push('prevent') });
  return { calls, send };
}

test('Dock quit finishes updates before direct exit, even with repeated clicks', async () => {
  const { calls, send } = simulate();
  send();
  send();
  await tick();
  assert.deepEqual(calls, ['prevent', 'prevent', 'cleanup', 'update', 'exit']);
});

test('idle quit exits on the next turn', async () => {
  const { calls, send } = simulate({ cleanup() {}, applyUpdate() {} });
  send();
  await tick();
  assert.deepEqual(calls, ['prevent', 'exit']);
});

test('failed cleanup and update cannot prevent exit', async () => {
  const fail = async () => { throw Error('failed'); };
  const { calls, send } = simulate({ cleanup: fail, applyUpdate: fail });
  send();
  await tick();
  assert.deepEqual(calls, ['prevent', 'exit']);
});

for (const step of ['cleanup', 'applyUpdate']) {
  test('deadline exits once during stalled ' + step, async () => {
    let resume;
    const { calls, send } = simulate({ [step]: () => new Promise(resolve => { resume = resolve; }) });
    send();
    await tick();
    await delay(150);
    resume();
    await tick();
    assert.deepEqual(calls, step === 'cleanup' ? ['prevent', 'exit'] : ['prevent', 'cleanup', 'exit']);
  });
}

test('legacy tray preference does not hide the Mac window by default', () => {
  const { DEFAULT_SETTINGS } = require('../lib/store');
  assert.equal(DEFAULT_SETTINGS.closeToTray, true);
  assert.equal(DEFAULT_SETTINGS.macKeepRunning, false);
});
