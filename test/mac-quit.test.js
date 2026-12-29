const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: tick, setTimeout: delay } = require('node:timers/promises');
const macQuit = require('../lib/mac-quit');

function simulate(cleanup, active = true) {
  const calls = [];
  const request = macQuit({
    needsCleanup: () => active,
    cleanup,
    quit: () => { calls.push('quit'); send(); },
    exit: () => calls.push('exit'),
    timeout: 100
  });
  const send = () => request({ preventDefault: () => calls.push('prevent') });
  return { calls, send };
}

test('disconnected Dock quit continues without cancellation', async () => {
  const { calls, send } = simulate(() => calls.push('cleanup'), false);
  send();
  await tick();
  assert.deepEqual(calls, []);
});

test('one cleanup for repeated requests, resumed native quit passes through', async () => {
  const { calls, send } = simulate(() => calls.push('cleanup'));
  send();
  send();
  await tick();
  assert.deepEqual(calls, ['prevent', 'prevent', 'cleanup', 'quit']);
});

test('stalled cleanup cannot restart quit after deadline', async () => {
  let resume;
  const { calls, send } = simulate(() => new Promise(resolve => { resume = resolve; }));
  send();
  await delay(150);
  resume();
  await tick();
  assert.deepEqual(calls, ['prevent', 'exit']);
});

test('idle quit has a deadline if native termination stalls', async () => {
  const { calls, send } = simulate(() => calls.push('cleanup'), false);
  send();
  send();
  await delay(150);
  assert.deepEqual(calls, ['exit']);
});

test('legacy tray preference does not hide the Mac window by default', () => {
  const { DEFAULT_SETTINGS } = require('../lib/store');
  assert.equal(DEFAULT_SETTINGS.closeToTray, true);
  assert.equal(DEFAULT_SETTINGS.macKeepRunning, false);
});
