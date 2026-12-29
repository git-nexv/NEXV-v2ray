const test = require('node:test');
const assert = require('node:assert/strict');
const macQuit = require('../lib/mac-quit');
const tick = () => new Promise(resolve => setImmediate(resolve));

test('repeated quit waits for one disconnect', async () => {
  const calls = [];
  const quit = macQuit(async () => calls.push('disconnect'), () => calls.push('exit'));
  const event = { preventDefault: () => calls.push('prevent') };
  quit(event);
  quit(event);
  await tick();
  assert.deepEqual(calls, ['prevent', 'prevent', 'disconnect', 'exit']);
});

test('stalled cleanup exits once even if it later completes', async () => {
  let resume, count = 0;
  await new Promise(resolve => {
    const quit = macQuit(() => new Promise(done => { resume = done; }), () => { count++; resolve(); }, 10);
    quit({ preventDefault() {} });
  });
  resume();
  await tick();
  assert.equal(count, 1);
});
