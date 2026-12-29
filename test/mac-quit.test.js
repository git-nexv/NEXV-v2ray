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

test('close keeps the app in the Dock by default', () => {
  const { DEFAULT_SETTINGS } = require('../lib/store');
  assert.equal(DEFAULT_SETTINGS.closeToTray, true);
  assert.equal(DEFAULT_SETTINGS.macHideOnClose, true);
});

test('Mac close hides only the window, Dock activation restores it and Quit exits', async t => {
  const { EventEmitter } = require('node:events');
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'nexv-window-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'nexv-data.json'), JSON.stringify({ settings: { macKeepRunning: false } }));
  const main = require.resolve('../main');
  const load = require('node:module').createRequire(main);
  const calls = [];
  const app = Object.assign(new EventEmitter(), {
    requestSingleInstanceLock: () => true, whenReady: async () => {}, isReady: () => true,
    getPath: () => dir, setAppUserModelId() {}, setAsDefaultProtocolClient() {},
    quit: () => calls.push('quit'), exit: () => calls.push('exit'),
    dock: { hide: () => calls.push('dock.hide') }
  });
  const window = Object.assign(new EventEmitter(), {
    webContents: { setWindowOpenHandler() {}, on() {} }, loadFile() {},
    isMinimized: () => false, show: () => calls.push('show'), focus() {},
    hide: () => calls.push('hide')
  });
  const electron = {
    app, BrowserWindow: function () { return window; },
    ipcMain: { handle() {} }, nativeTheme: new EventEmitter(),
    nativeImage: { createFromPath: () => ({ isEmpty: () => false, resize() {} }) },
    Menu: { buildFromTemplate() {} },
    Tray: class extends EventEmitter { setToolTip() {} setContextMenu() {} }
  };
  require('node:vm').runInNewContext(fs.readFileSync(main, 'utf8'), {
    require: id => id === 'electron' ? electron : load(id),
    __dirname: path.dirname(main), process: { platform: 'darwin', argv: [] },
    setImmediate, setTimeout, clearInterval, console
  });
  await tick();
  const event = { preventDefault: () => calls.push('prevent') };
  window.emit('close', event);
  await tick();
  assert.deepEqual(calls, ['prevent', 'hide']);
  app.emit('activate');
  assert.equal(calls.at(-1), 'show');
  app.emit('before-quit', event);
  await tick();
  assert.equal(calls.at(-1), 'exit');
});
