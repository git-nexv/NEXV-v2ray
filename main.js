'use strict';
const { app, BrowserWindow, ipcMain, dialog, Tray, Menu, nativeImage, nativeTheme, clipboard, shell, net: enet } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const net = require('net');
const dns = require('dns').promises;
const http = require('http');
const { spawn, execFile } = require('child_process');

const { Store, newId } = require('./lib/store');
const { parseMany, parseUserInfo } = require('./lib/parser');
const { buildConfig, buildTestConfig } = require('./lib/xray-config');
const { WindowsSystem } = require('./lib/windows');
const { MacSystem, hotspotInfo: macHotspotInfo } = require('./lib/mac');
const isMac = process.platform === 'darwin';

const APP_NAME = 'NEXV Ray';
const SUB_USER_AGENT = 'v2rayN/7.0';
const RECONNECT_KEYS = ['mode', 'routing', 'socksPort', 'httpPort', 'allowLan', 'blockAds', 'killSwitch', 'dns', 'rules', 'logLevel', 'hotspot'];

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();

let win = null;
let tray = null;
let store;
let sys;
let core = null;
let quitting = false;
let statsTimer = null;
let activeRoute = null;   // physical default route while TUN is on
let hotspotInfo = null;
const REPO = 'git-nexv/NEXV-v2ray';
let stagedUpdate;
const update = { state: 'idle', version: null, progress: 0, error: '', file: null, notes: '' };
const logs = [];
const status = { state: 'disconnected', profileId: null, mode: null, since: null, error: '', socks: null, http: null };
const traffic = { up: 0, down: 0, upRate: 0, downRate: 0 };

const binDir = () => app.isPackaged ? path.join(process.resourcesPath, 'bin') : path.join(__dirname, 'assets', 'bin');
const xrayPath = () => path.join(binDir(), process.platform === 'win32' ? 'xray.exe' : 'xray');
const asset = name => path.join(__dirname, 'assets', name);
const send = (channel, payload) => { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); };

// ---------------------------------------------------------------- logging
function log(line, level = 'info') {
  const entry = { t: Date.now(), level, line: String(line).trimEnd() };
  if (!entry.line) return;
  logs.push(entry);
  if (logs.length > 800) logs.splice(0, logs.length - 800);
  send('log', entry);
}

// ---------------------------------------------------------------- window & tray
function createWindow() {
  const rounded = process.platform === 'win32';
  win = new BrowserWindow({
    width: 1020, height: 680, minWidth: 540, minHeight: 460,
    title: APP_NAME,
    icon: asset('icon.png'),
    show: false,
    ...(isMac ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 23, y: 17 }, vibrancy: 'sidebar', visualEffectState: 'active' } : { frame: false, transparent: rounded }),
    resizable: true,
    backgroundColor: rounded || isMac ? '#00000000' : (nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#f7f7f8'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: {
    rounded: rounded ? '1' : '0', platform: process.platform,
    dark: nativeTheme.shouldUseDarkColors ? '1' : '0',
    tint: store.settings.glassTint, depth: store.settings.glassDepth
  } });
  win.once('ready-to-show', () => { if (!process.argv.includes('--hidden')) win.show(); });
  const sendMax = () => send('maximized', win.isMaximized());
  win.on('maximize', sendMax);
  win.on('unmaximize', sendMax);
  win.on('close', event => {
    if (quitting) return;
    if (isMac ? store.settings.macHideOnClose : tray && store.settings.closeToTray) {
      event.preventDefault();
      win.hide();
      return;
    }
    if (isMac) {
      // Finish the window close callback before Electron starts closing windows.
      event.preventDefault();
      setImmediate(() => app.quit());
      return;
    }
    quitting = true;
    app.quit();
  });
  win.on('closed', () => { win = null; });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', e => e.preventDefault());
}

function showWindow() {
  if (quitting) return;
  if (!win) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createTray() {
  let image = nativeImage.createFromPath(asset('tray-icon.png'));
  if (image.isEmpty()) image = nativeImage.createFromPath(asset('icon.png'));
  image = image.resize({ width: isMac ? 18 : 16, height: isMac ? 18 : 16 });
  tray = new Tray(image);
  tray.on('click', showWindow);
  updateTray();
}

function updateTray() {
  if (!tray) return;
  const connected = status.state === 'connected';
  const busy = status.state === 'connecting' || status.state === 'disconnecting';
  const current = store.profiles.find(p => p.id === store.data.selectedId);
  tray.setToolTip(connected ? `${APP_NAME} — Connected to ${current?.name || 'server'}` : `${APP_NAME} — Not connected`);
  const servers = store.profiles.slice(0, 40).map(p => ({
    label: p.name.length > 48 ? `${p.name.slice(0, 47)}…` : p.name,
    type: 'radio',
    checked: p.id === store.data.selectedId,
    click: () => selectProfile(p.id, true)
  }));
  const modes = [['proxy', 'System Proxy'], ['tun', 'TUN (Whole device)'], ['manual', 'Manual (local proxy only)']].map(([id, label]) => ({
    label, type: 'radio', checked: store.settings.mode === id, click: () => updateSettings({ mode: id })
  }));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: connected ? `Connected · ${current?.name || ''}` : status.state === 'connecting' ? 'Connecting…' : 'Not connected', enabled: false },
    { label: connected ? 'Disconnect' : 'Connect', enabled: !busy && (connected || !!current), click: () => toggle().catch(() => {}) },
    { type: 'separator' },
    { label: 'Servers', submenu: servers.length ? servers : [{ label: 'No servers', enabled: false }] },
    { label: 'Mode', submenu: modes },
    { label: 'Import from Clipboard', click: () => importClipboard().then(() => showWindow(), e => { showWindow(); send('toast', e.message); }) },
    { type: 'separator' },
    { label: `Open ${APP_NAME}`, click: showWindow },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } }
  ]));
}

// ---------------------------------------------------------------- state broadcast
function snapshot() {
  return {
    settings: store.settings,
    profiles: store.profiles.map(({ config, ...p }) => p),
    subscriptions: store.subscriptions,
    selectedId: store.data.selectedId,
    status: { ...status },
    traffic: { ...traffic },
    hotspot: hotspotInfo,
    update: { ...update, file: undefined },
    version: app.getVersion(),
    platform: process.platform
  };
}
function broadcast() { store.save(); send('state', snapshot()); updateTray(); }
function setStatus(patch) { Object.assign(status, patch); send('status', { ...status }); updateTray(); }

// ---------------------------------------------------------------- core lifecycle
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

function portOpen(port, timeout = 400) {
  return new Promise(resolve => {
    const socket = net.connect(port, '127.0.0.1');
    const done = ok => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeout, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function stopCore() {
  clearInterval(statsTimer); statsTimer = null;
  if (!core) return;
  const child = core; core = null;
  await new Promise(resolve => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 2000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill(); } catch { clearTimeout(timer); resolve(); }
  });
}

async function resolveIPv4(host) {
  if (net.isIP(host)) return [host];
  const found = await dns.lookup(host, { all: true, family: 4 });
  return [...new Set(found.map(a => a.address))];
}

async function connect(profileId = store.data.selectedId) {
  const profile = store.profiles.find(p => p.id === profileId);
  if (!profile) throw Error('Choose a server first.');
  if (!fs.existsSync(xrayPath())) throw Error('Xray-core is missing from this installation.');
  if (status.state === 'connected' || status.state === 'connecting') await disconnect(true, store.settings.killSwitch);

  const s = store.settings;
  const mode = s.mode;
  setStatus({ state: 'connecting', profileId, mode, error: '', since: null });
  traffic.up = traffic.down = traffic.upRate = traffic.downRate = 0;
  try {
    for (const port of [s.socksPort, s.httpPort]) {
      if (await portOpen(port)) throw Error(`Port ${port} is already used by another program. Change it in Settings.`);
    }
    const apiPort = await freePort();
    const opts = { apiPort, lan: !!s.hotspot };
    let bypassIps = [];
    let route = null;
    if (mode === 'tun') {
      route = await sys.defaultRoute();
      if (profile.address) {
        bypassIps = await resolveIPv4(profile.address).catch(() => { throw Error(`Could not resolve ${profile.address}.`); });
        opts.resolvedAddress = profile.protocol === 'custom' ? undefined : bypassIps[0];
      }
      Object.assign(opts, { tun: true, iface: route.alias });
      activeRoute = route;
    }

    const configPath = path.join(app.getPath('userData'), 'active-config.json');
    fs.writeFileSync(configPath, JSON.stringify(buildConfig(profile, s, opts), null, 2));
    log(`Starting Xray for "${profile.name}" (${mode} mode)`);
    const child = spawn(xrayPath(), ['run', '-c', configPath], { cwd: binDir(), windowsHide: true, env: { ...process.env, XRAY_LOCATION_ASSET: binDir() } });
    core = child;
    let exitReason = '';
    child.stdout.on('data', d => String(d).split(/\r?\n/).forEach(l => log(l)));
    child.stderr.on('data', d => String(d).split(/\r?\n/).forEach(l => { log(l, 'error'); if (/failed|error/i.test(l)) exitReason = l.trim(); }));
    child.once('error', e => { exitReason = e.message; });
    child.once('exit', code => {
      log(`Xray exited with code ${code}`, code ? 'error' : 'info');
      if (core === child) {
        core = null;
        cleanupAfterCore(!!code).finally(() => setStatus({ state: 'disconnected', since: null, error: code ? `${exitReason || `Xray stopped unexpectedly (${code}).`}${store.data.state.killSwitch ? ' Kill switch is blocking the internet until you reconnect or press the button.' : ''}` : '' }));
      }
    });

    let ready = false;
    for (let i = 0; i < 40 && core === child; i++) {
      if (await portOpen(s.socksPort, 250)) { ready = true; break; }
      await new Promise(r => setTimeout(r, 125));
    }
    if (!ready) { await stopCore(); throw Error(exitReason || 'Xray could not start. Check Logs for details.'); }

    if (mode === 'proxy') {
      await sys.setSystemProxy(true, s.httpPort, s.socksPort);
      store.data.state.systemProxySet = true;
    } else if (mode === 'tun') {
      store.data.state.tunActive = true;
      store.save();
      await sys.startTun({ socksPort: s.socksPort, bypassIps, route });
    }
    if (s.killSwitch && !isMac) {
      store.data.state.killSwitch = true;
      store.save();
      await sys.armKillSwitch(xrayPath());
      log('Kill switch on: only NEXV Ray can reach the internet');
    }
    if (s.hotspot) await sys.lanFirewall(true, s.socksPort, s.httpPort).catch(e => log(`Hotspot firewall: ${e.message}`, 'error'));
    // Share the hotspot through the right path for this mode. In TUN mode that means the
    // tunnel, by one of two independent Windows mechanisms (see shareHotspotIcs), so
    // hotspot devices go through the VPN instead of straight out of the physical adapter.
    if (s.hotspot) await shareHotspotIcs(mode === 'tun').catch(e => log(`Hotspot ICS: ${e.message}`, 'error'));
    store.save();
    startStats(apiPort);
    setStatus({ state: 'connected', since: Date.now(), socks: `127.0.0.1:${s.socksPort}`, http: `127.0.0.1:${s.httpPort}` });
    log(`Connected (${mode})`);
    return { ...status };
  } catch (error) {
    log(error.message, 'error');
    await stopCore();
    await cleanupAfterCore();
    setStatus({ state: 'disconnected', since: null, error: error.message });
    throw error;
  }
}

async function cleanupAfterCore(keepKillSwitch = false) {
  if (store.data.state.systemProxySet) {
    try { await sys.setSystemProxy(false, store.settings.httpPort); } catch (e) { log(`Could not reset system proxy: ${e.message}`, 'error'); }
    store.data.state.systemProxySet = false;
  }
  if (store.data.state.tunActive) {
    await sys.stopTun();
    store.data.state.tunActive = false;
  }
  activeRoute = null;
  if (store.data.state.killSwitch && !keepKillSwitch) {
    if (sys.ctrl) await sys.disarmKillSwitch();
    else await sys.recoverKillSwitch().catch(e => log(`Could not reset the kill switch: ${e.message}`, 'error'));
    store.data.state.killSwitch = false;
  }
  store.save();
}

async function disconnect(silent, keepKillSwitch = false) {
  if (!silent) setStatus({ state: 'disconnecting' });
  await stopCore();
  // Close the hotspot/LAN proxy ports (no-op when the helper never ran, so
  // quitting never triggers a UAC prompt just for cleanup).
  await sys.lanFirewall(false).catch(() => {});
  await cleanupAfterCore(keepKillSwitch);
  setStatus({ state: 'disconnected', since: null, error: '' });
  if (!silent) log('Disconnected');
}

async function toggle() {
  if (status.state === 'connected') return disconnect();
  if (store.data.state.killSwitch) { await cleanupAfterCore(); setStatus({ error: '' }); }
  return connect();
}

function startStats(apiPort) {
  clearInterval(statsTimer);
  let last = Date.now();
  let busy = false;
  statsTimer = setInterval(() => {
    if (busy || !core) return;
    busy = true;
    execFile(xrayPath(), ['api', 'statsquery', `--server=127.0.0.1:${apiPort}`, '-pattern', 'outbound>>>proxy>>>', '-reset'], { windowsHide: true, timeout: 2500 }, (err, stdout) => {
      busy = false;
      if (err) return;
      let up = 0, down = 0;
      try {
        for (const st of JSON.parse(stdout).stat || []) {
          const v = Number(st.value || 0);
          if (st.name.endsWith('uplink')) up += v; else if (st.name.endsWith('downlink')) down += v;
        }
      } catch { return; }
      const now = Date.now();
      const dt = Math.max((now - last) / 1000, 0.25);
      last = now;
      Object.assign(traffic, { up: traffic.up + up, down: traffic.down + down, upRate: up / dt, downRate: down / dt });
      send('traffic', { ...traffic });
    });
  }, 1000);
}

// ---------------------------------------------------------------- latency tests
function tcpPing(host, port, timeout = 3000) {
  return new Promise(resolve => {
    const start = process.hrtime.bigint();
    const socket = net.connect({ host, port });
    const done = ms => { socket.destroy(); resolve(ms); };
    socket.setTimeout(timeout, () => done(-1));
    socket.once('connect', () => done(Math.max(1, Math.round(Number(process.hrtime.bigint() - start) / 1e6))));
    socket.once('error', () => done(-1));
  });
}

function httpViaProxy(port, target, timeout) {
  return new Promise(resolve => {
    const start = Date.now();
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: target.href, headers: { Host: target.host, Connection: 'close' }, timeout }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode < 500 ? Date.now() - start : -1));
    });
    req.on('timeout', () => { req.destroy(); resolve(-1); });
    req.on('error', () => resolve(-1));
    req.end();
  });
}

// Real delay: every server gets its own port on a temporary Xray, and we time an HTTP request through it.
async function realPingBatch(list) {
  const target = new URL(store.settings.pingUrl.replace(/^https:/, 'http:'));
  const items = [];
  for (const profile of list) {
    let resolvedAddress;
    if (activeRoute && profile.address && profile.protocol !== 'custom') resolvedAddress = (await resolveIPv4(profile.address).catch(() => []))[0];
    items.push({ profile, port: await freePort(), resolvedAddress });
  }
  const configPath = path.join(app.getPath('temp'), `nexv-ping-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(configPath, JSON.stringify(buildTestConfig(items, { iface: activeRoute?.alias })));
  const child = spawn(xrayPath(), ['run', '-c', configPath], { cwd: binDir(), windowsHide: true, env: { ...process.env, XRAY_LOCATION_ASSET: binDir() } });
  let exited = false;
  child.on('error', () => { exited = true; });
  child.on('exit', () => { exited = true; });
  child.stdout.resume(); child.stderr.resume();
  try {
    let up = false;
    for (let i = 0; i < 40 && !up && !exited; i++) { up = await portOpen(items[items.length - 1].port, 200); if (!up) await new Promise(r => setTimeout(r, 100)); }
    // A single broken server makes Xray refuse the whole config: split the batch until it is isolated.
    if (!up && list.length > 1) {
      try { child.kill(); } catch { /* gone */ }
      const half = Math.ceil(list.length / 2);
      await realPingBatch(list.slice(0, half));
      await realPingBatch(list.slice(half));
      return;
    }
    await Promise.all(items.map(async ({ profile, port }) => {
      let ms = -1;
      if (up) {
        const first = await httpViaProxy(port, target, 6000);
        // The second request reuses the warmed path, like the Latency tile on Home.
        if (first > 0) { const second = await httpViaProxy(port, target, 6000); ms = second > 0 ? Math.min(first, second) : first; }
      }
      profile.ping = ms;
      send('ping', { id: profile.id, ms });
    }));
  } finally {
    try { child.kill(); } catch { /* gone */ }
    try { fs.unlinkSync(configPath); } catch { /* gone */ }
  }
}

async function pingProfiles(ids) {
  const list = store.profiles.filter(p => !ids || ids.includes(p.id));
  list.forEach(p => send('ping', { id: p.id, ms: null }));
  if (!fs.existsSync(xrayPath())) {
    for (const p of list) { p.ping = p.address && p.port ? await tcpPing(p.address, p.port) : -1; send('ping', { id: p.id, ms: p.ping }); }
  } else {
    for (let i = 0; i < list.length; i += 40) await realPingBatch(list.slice(i, i + 40));
  }
  store.save();
  return list.map(p => ({ id: p.id, ms: p.ping }));
}

// Measures a real HTTP round trip through the running local proxy.
function realDelay() {
  if (status.state !== 'connected') return Promise.resolve(-1);
  const target = new URL(store.settings.pingUrl.replace(/^https:/, 'http:'));
  return new Promise(resolve => {
    const start = Date.now();
    const req = http.request({ host: '127.0.0.1', port: store.settings.httpPort, method: 'GET', path: target.href, headers: { Host: target.host }, timeout: 8000 }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode < 500 ? Date.now() - start : -1));
    });
    req.on('timeout', () => { req.destroy(); resolve(-1); });
    req.on('error', () => resolve(-1));
    req.end();
  });
}

// ---------------------------------------------------------------- profiles & subscriptions
function addProfiles(list, subId = null) {
  const existing = new Set(store.profiles.filter(p => p.subId === subId).map(p => p.link).filter(Boolean));
  const added = [];
  for (const p of list) {
    if (p.link && existing.has(p.link)) continue;
    const item = { ...p, id: newId(), subId };
    store.profiles.push(item);
    added.push(item);
  }
  if (!store.data.selectedId && added[0]) store.data.selectedId = added[0].id;
  return added;
}

async function fetchText(url) {
  const res = await enet.fetch(url, { headers: { 'User-Agent': SUB_USER_AGENT }, cache: 'no-store' });
  if (!res.ok) throw Error(`Subscription server answered ${res.status}.`);
  return { text: await res.text(), headers: res.headers };
}

function subscriptionName(url, headers) {
  const title = headers.get('profile-title');
  if (title) {
    if (title.startsWith('base64:')) { try { return Buffer.from(title.slice(7), 'base64').toString('utf8'); } catch { /* fall through */ } }
    return title;
  }
  try { return new URL(url).hostname; } catch { return 'Subscription'; }
}

async function updateSubscription(sub) {
  const { text, headers } = await fetchText(sub.url);
  const found = parseMany(text, sub.name);
  if (!found.length) throw Error('The subscription has no supported servers.');
  const selected = store.profiles.find(p => p.id === store.data.selectedId);
  const pings = new Map(store.profiles.filter(p => p.subId === sub.id).map(p => [p.link, p.ping]));
  store.data.profiles = store.profiles.filter(p => p.subId !== sub.id);
  const fresh = found.map(p => ({ ...p, id: newId(), subId: sub.id, ping: pings.get(p.link) }));
  store.profiles.push(...fresh);
  if (selected?.subId === sub.id) {
    const same = fresh.find(p => p.link === selected.link);
    store.data.selectedId = same ? same.id : fresh[0].id;
  }
  if (!store.data.selectedId) store.data.selectedId = fresh[0].id;
  sub.info = parseUserInfo(headers.get('subscription-userinfo')) || sub.info || null;
  sub.supportUrl = headers.get('support-url') || sub.supportUrl || '';
  sub.webPage = headers.get('profile-web-page-url') || sub.webPage || '';
  if (!sub.customName) sub.name = subscriptionName(sub.url, headers);
  sub.updatedAt = Date.now();
  sub.error = '';
  return fresh.length;
}

async function addInput(text) {
  const value = String(text || '').trim();
  if (!value) throw Error('Paste a link first.');
  const urls = value.split(/\s+/).filter(v => /^https?:\/\//i.test(v));
  if (urls.length && urls.length === value.split(/\s+/).length) {
    let total = 0;
    for (const url of urls) {
      if (store.subscriptions.some(s => s.url === url)) throw Error('This subscription is already added.');
      const sub = { id: newId(), url, name: 'Subscription', updatedAt: 0 };
      total += await updateSubscription(sub);
      store.subscriptions.push(sub);
    }
    broadcast();
    return { kind: 'subscription', count: total };
  }
  const found = parseMany(value);
  if (!found.length) throw Error('No VLESS, VMess, Trojan or Shadowsocks links were found.');
  const added = addProfiles(found);
  if (added.length) store.data.selectedId = added[added.length - 1].id;
  broadcast();
  return { kind: 'profiles', count: added.length };
}

function importClipboard() { return addInput(clipboard.readText()); }

async function selectProfile(id, reconnect) {
  if (!store.profiles.some(p => p.id === id)) return;
  const changed = store.data.selectedId !== id;
  store.data.selectedId = id;
  broadcast();
  if (reconnect && changed && status.state === 'connected') await connect(id).catch(e => send('toast', e.message));
}

// Makes the hotspot go through the VPN in TUN mode, with two independent Windows
// mechanisms tried in order:
//   1. ICS sharing the NexVTun adapter (public) with the hotspot adapter (private),
//      plus IP forwarding on both, so the routing stack sends hotspot traffic into
//      the tunnel (tun2socks accepts packets from the hotspot subnet).
//   2. Windows Mobile Hotspot's own tethering NAT, re-anchored to the tunnel's
//      connection profile by restarting the hotspot (briefly) with -Share tun.
// If both are refused, the physical adapter is shared so devices stay online, and the
// Settings note says plainly that they are not using the VPN. In other modes the
// physical adapter is shared, so devices at least get online.
async function shareHotspotIcs(preferTun) {
  const pair = await sys.hotspotStatus();
  if (!pair || !pair.hotspot) return;
  if (preferTun) {
    if (await sys.ics('NexVTun', pair.hotspot, true)) {
      await sys.forward(['NexVTun', pair.hotspot]);
      log(`Hotspot sharing: NexVTun -> ${pair.hotspot}`);
      setHotspotVpnShared(true);
      return;
    }
    log('ICS would not share the NexVTun adapter; re-anchoring Mobile Hotspot to the tunnel.');
    try {
      await sys.hotspot('stop');
      hotspotInfo = await sys.hotspot('start', 'tun');
      if (hotspotInfo.state === 'On') {
        await sys.forward(['NexVTun', pair.hotspot]);
        log(`Hotspot sharing: tunnel profile -> ${hotspotInfo.ssid}`);
        setHotspotVpnShared(true);
        return;
      }
    } catch (e) {
      log(`Re-anchoring the hotspot to the tunnel failed: ${e.message}`, 'error');
    }
    log('Windows refused to share the tunnel with the hotspot; sharing the physical connection instead (hotspot devices will not use the VPN).', 'error');
  }
  const pub = pair.internet || 'auto';
  await sys.ics(pub, pair.hotspot, true);
  await sys.forward([pair.hotspot]);
  log(`Hotspot sharing: ${pub} -> ${pair.hotspot}`);
  setHotspotVpnShared(false);
}

// hotspotInfo drives the Settings note; vpnShared tells the UI whether hotspot traffic
// really goes through the VPN (only meaningful while TUN mode is connected).
function setHotspotVpnShared(vpnShared) {
  if (!hotspotInfo) return;
  hotspotInfo = { ...hotspotInfo, vpnShared };
  broadcast();
}

async function setHotspot(on) {
  hotspotInfo = { state: on ? 'Starting' : 'Stopping' };
  broadcast();
  try {
    hotspotInfo = await sys.hotspot(on ? 'start' : 'stop', on && store.settings.mode === 'tun' && status.state === 'connected' ? 'tun' : 'auto');
    if (on) {
      log(isMac ? 'Hotspot sharing on: the local proxy is open to other devices' : `Hotspot on: ${hotspotInfo.ssid}`);
      if (isMac) {
        watchMacHotspot();
        if (!hotspotInfo.sharing) openSharingSettings();
      }
      await shareHotspotIcs(store.settings.mode === 'tun' && status.state === 'connected').catch(e => log(`Hotspot ICS: ${e.message}`, 'error'));
    } else {
      // Best-effort cleanup: IP forwarding on the hotspot adapter, then the ICS share
      // and the firewall rules, so nothing is left behind.
      const pair = await sys.hotspotStatus().catch(() => null);
      if (pair && pair.hotspot) await sys.forward(pair.hotspot, false);
      await sys.ics('', '', false).catch(() => {});
      await sys.lanFirewall(false).catch(() => {});
    }
  } catch (e) {
    hotspotInfo = null;
    if (on) store.settings.hotspot = false;
    broadcast();
    throw e;
  }
  // The local proxy binds to the hotspot/LAN only when the hotspot flag is on
  // at connect time, so an active connection must reconnect to share (or
  // unshare) the VPN. A failed reconnect must not turn the hotspot setting
  // back off: the hotspot itself is already on in Windows.
  if (status.state === 'connected') {
    try {
      await connect();
    } catch (e) {
      const msg = on ? `Hotspot is on, but the VPN could not be shared with it: ${e.message}` : `Hotspot is off, reconnect failed: ${e.message}`;
      log(msg, 'error');
      send('toast', msg);
    }
  } else {
    broadcast();
  }
}

const openSharingSettings = () => shell.openExternal('x-apple.systempreferences:com.apple.Sharing-Settings.extension');

// The user switches Internet Sharing on and off in System Settings, so keep the shown address current.
let macHotspotTimer = null;
function watchMacHotspot() {
  clearInterval(macHotspotTimer);
  macHotspotTimer = setInterval(() => {
    if (!store.settings.hotspot) { clearInterval(macHotspotTimer); return; }
    const next = macHotspotInfo();
    if (JSON.stringify(next) !== JSON.stringify(hotspotInfo)) { hotspotInfo = next; broadcast(); }
  }, 3000);
}

async function updateSettings(patch) {
  if ('hotspot' in patch && !!patch.hotspot !== !!store.settings.hotspot) {
    store.settings.hotspot = !!patch.hotspot;
    await setHotspot(!!patch.hotspot);
    delete patch.hotspot;
  }
  const before = JSON.stringify(RECONNECT_KEYS.map(k => store.settings[k]));
  Object.assign(store.settings, patch);
  if ('launchAtLogin' in patch && app.isPackaged) app.setLoginItemSettings({ openAtLogin: !!patch.launchAtLogin, args: ['--hidden'] });
  if ('theme' in patch) applyTheme();
  broadcast();
  const after = JSON.stringify(RECONNECT_KEYS.map(k => store.settings[k]));
  if (before !== after && status.state === 'connected') await connect().catch(e => send('toast', e.message));
  return store.settings;
}

function applyTheme() {
  nativeTheme.themeSource = store.settings.theme || 'system';
}

function handleDeepLink(argv) {
  const link = argv.find(a => /^nexv:\/\//i.test(a));
  if (!link) return;
  const payload = decodeURIComponent(link.replace(/^nexv:\/\/(import\/)?/i, ''));
  addInput(payload).then(r => send('toast', `Imported ${r.count} server${r.count === 1 ? '' : 's'}.`), e => send('toast', e.message));
}

// ---------------------------------------------------------------- self-update from GitHub Releases
const newer = (a, b) => {
  const x = String(a).replace(/^v/, '').split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
function setUpdate(patch) { Object.assign(update, patch); send('update', { ...update, file: undefined }); }

async function checkAndDownloadUpdate() {
  if (update.state === 'checking' || update.state === 'downloading') return update;
  if (['ready', 'installing'].includes(update.state)) return update;
  setUpdate({ state: 'checking', error: '', progress: 0 });
  try {
    const res = await enet.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { 'User-Agent': 'NEXV-Ray', Accept: 'application/vnd.github+json' }, cache: 'no-store' });
    if (!res.ok) throw Error(`GitHub answered ${res.status}.`);
    const rel = await res.json();
    if (!newer(rel.tag_name, app.getVersion())) { setUpdate({ state: 'latest', version: app.getVersion() }); return update; }
    const asset = (rel.assets || []).find(a => isMac ? new RegExp(`mac-${process.arch}\\.zip$`, 'i').test(a.name) : /\.exe$/i.test(a.name));
    if (!asset) throw Error('The new release has no installer yet. Try again in a few minutes.');
    const version = String(rel.tag_name).replace(/^v/, '');
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid release version.');
    setUpdate({ state: 'downloading', version, digest: asset.digest, notes: rel.body || '' });
    const file = path.join(app.getPath('temp'), isMac ? `NEXV-Ray-${version}-mac-${process.arch}${path.extname(asset.name)}` : `NEXV-Ray-Setup-${version}.exe`);
    const dl = await enet.fetch(asset.browser_download_url, { headers: { 'User-Agent': 'NEXV-Ray' }, cache: 'no-store' });
    if (!dl.ok || !dl.body) throw Error(`Download failed (${dl.status}).`);
    const total = Number(dl.headers.get('content-length')) || asset.size || 0;
    const out = fs.createWriteStream(`${file}.part`);
    let got = 0, lastSent = 0;
    const reader = dl.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      if (!out.write(Buffer.from(value))) await new Promise(r => out.once('drain', r));
      if (total && Date.now() - lastSent > 250) { lastSent = Date.now(); setUpdate({ progress: got / total }); }
    }
    await new Promise((r, j) => out.end(e => (e ? j(e) : r())));
    if (asset.size && got !== asset.size) throw Error('The download was incomplete. Try again.');
    fs.renameSync(`${file}.part`, file);
    if (isMac) {
      stagedUpdate = await require('./lib/mac-update').stageUpdate(file, asset.digest, version);
    }
    setUpdate({ state: 'ready', progress: 1, file, manual: !!stagedUpdate?.manual });
    log(isMac ? `Update ${version} downloaded. Press Restart & Update to replace this app.` : `Update ${version} downloaded; it installs when NEXV Ray restarts.`);
  } catch (e) {
    setUpdate({ state: 'error', error: e.message });
  }
  return update;
}

// Runs the downloaded installer silently after we exit; it reopens NEXV Ray when done.
function launchInstaller() {
  if (update.state !== 'ready' || !update.file || !fs.existsSync(update.file) || process.platform !== 'win32') return false;
  spawn(update.file, ['/S', '--updated', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  update.state = 'installing';
  return true;
}

// ---------------------------------------------------------------- IPC
const handlers = {
  'state:get': () => snapshot(),
  'logs:get': () => logs,
  'logs:clear': () => { logs.length = 0; },
  'core:connect': (_e, id) => connect(id),
  'core:disconnect': () => disconnect(),
  'core:toggle': () => toggle(),
  'core:realDelay': () => realDelay(),
  'profiles:add': (_e, text) => addInput(text),
  'profiles:clipboard': () => importClipboard(),
  'profiles:importFile': async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'], filters: [{ name: 'Links or Xray config', extensions: ['txt', 'conf', 'json'] }, { name: 'All files', extensions: ['*'] }] });
    if (canceled) return { count: 0 };
    let count = 0;
    for (const file of filePaths) count += addProfiles(parseMany(fs.readFileSync(file, 'utf8'), path.basename(file, path.extname(file)))).length;
    broadcast();
    if (!count) throw Error('No supported servers were found in that file.');
    return { count };
  },
  'profiles:select': (_e, id) => selectProfile(id, true),
  'profiles:rename': (_e, id, name) => { const p = store.profiles.find(x => x.id === id); if (p && name.trim()) p.name = name.trim(); broadcast(); },
  'profiles:delete': async (_e, ids) => {
    ids = [].concat(ids);
    if (ids.includes(status.profileId) && status.state === 'connected') await disconnect();
    store.data.profiles = store.profiles.filter(p => !ids.includes(p.id));
    if (ids.includes(store.data.selectedId)) store.data.selectedId = store.profiles[0]?.id || null;
    broadcast();
  },
  'profiles:copy': (_e, id) => { const p = store.profiles.find(x => x.id === id); if (!p?.link) throw Error('This server has no share link.'); clipboard.writeText(p.link); },
  'profiles:ping': (_e, ids) => pingProfiles(ids),
  'subs:update': async (_e, id) => {
    const subs = id ? store.subscriptions.filter(s => s.id === id) : store.subscriptions;
    const results = [];
    for (const sub of subs) {
      try { results.push({ id: sub.id, count: await updateSubscription(sub) }); }
      catch (e) { sub.error = e.message; results.push({ id: sub.id, error: e.message }); }
    }
    broadcast();
    return results;
  },
  'subs:rename': (_e, id, name) => { const s = store.subscriptions.find(x => x.id === id); if (s && name.trim()) { s.name = name.trim(); s.customName = true; } broadcast(); },
  'subs:delete': async (_e, id) => {
    const ids = store.profiles.filter(p => p.subId === id).map(p => p.id);
    await handlers['profiles:delete'](null, ids);
    store.data.subscriptions = store.subscriptions.filter(s => s.id !== id);
    broadcast();
  },
  'subs:copy': (_e, id) => { const s = store.subscriptions.find(x => x.id === id); if (s) clipboard.writeText(s.url); },
  'settings:update': (_e, patch) => updateSettings(patch),
  'app:openSharing': () => { if (isMac) openSharingSettings(); },
  'app:openExternal': (_e, url) => { if (/^https?:\/\//.test(url)) shell.openExternal(url); },
  'app:openData': () => shell.openPath(app.getPath('userData')),
  'win:minimize': () => win?.minimize(),
  'win:maximize': () => { if (!win) return false; if (win.isMaximized()) win.unmaximize(); else win.maximize(); return win.isMaximized(); },
  'win:close': () => win?.close(),
  'app:copy': (_e, text) => clipboard.writeText(String(text)),
  'update:check': () => checkAndDownloadUpdate().then(u => ({ ...u, file: undefined })),
  'update:install': async () => {
    if (update.state !== 'ready') throw Error('No update is ready.');
    if (isMac) {
      if (!app.isPackaged) throw Error('Updates require an installed app.');
      setUpdate({ state: 'installing' });
      try {
        const manualBundle = stagedUpdate.manual;
        if (manualBundle) {
          setUpdate({ state: 'ready', manual: true });
          const result = await dialog.showMessageBox({
            type: 'info', buttons: ['Open Finder & Quit', 'Cancel'], cancelId: 1,
            message: 'Install NEXV Ray ' + update.version + ' in Applications',
            detail: 'The current copy cannot be replaced here. NEXV Ray will quit and disconnect. Drag the selected app into Applications, choose Replace, then open it from Applications.'
          });
          if (result.response !== 0) return;
          const error = await shell.openPath('/Applications');
          if (error) throw Error(error);
          shell.showItemInFolder(manualBundle);
        } else {
          await stagedUpdate.apply(true);
          stagedUpdate = null;
        }
      } catch (e) {
        if (stagedUpdate?.manual) setUpdate({ state: 'ready', manual: true });
        else setUpdate({ state: 'error', error: e.message });
        throw e;
      }
    }
    quitting = true; app.quit();
  },
  'app:coreVersion': () => new Promise(resolve => {
    if (!fs.existsSync(xrayPath())) return resolve('not installed');
    execFile(xrayPath(), ['version'], { windowsHide: true, timeout: 4000 }, (err, out) => resolve(err ? 'unknown' : (String(out).match(/Xray\s+([\d.]+)/) || [])[1] || 'unknown'));
  })
};

for (const [channel, fn] of Object.entries(handlers)) {
  ipcMain.handle(channel, async (...args) => {
    try { return { ok: true, value: await fn(...args) }; }
    catch (e) { return { ok: false, error: e.message || String(e) }; }
  });
}

// ---------------------------------------------------------------- app lifecycle
app.on('second-instance', (_e, argv) => { showWindow(); handleDeepLink(argv); });

app.whenReady().then(async () => {
  if (!gotLock) return;
  if (isMac && app.isPackaged && !app.isInApplicationsFolder()) {
    const install = dialog.showMessageBoxSync({
      type: 'question', buttons: ['Install in Applications', 'Continue here'], cancelId: 1,
      message: 'Install NEXV Ray on this Mac?',
      detail: 'Move this copy to Applications and reopen it there for automatic updates. Your profiles stay in place.'
    });
    if (install === 0) {
      try {
        if (app.moveToApplicationsFolder({
          conflictHandler: conflict => conflict === 'exists' && dialog.showMessageBoxSync({
            buttons: ['Replace', 'Cancel'], cancelId: 1, defaultId: 1,
            message: 'Replace the existing NEXV Ray app in Applications?'
          }) === 0
        })) return;
      } catch {
        dialog.showErrorBox('Installation failed', 'Quit other copies and move NEXV Ray to Applications in Finder.');
      }
    }
  }
  app.setAppUserModelId('ir.nexv.rayclient');
  if (process.defaultApp) app.setAsDefaultProtocolClient('nexv', process.execPath, [path.resolve(process.argv[1] || '.')]);
  else app.setAsDefaultProtocolClient('nexv');
  store = new Store(app.getPath('userData'));
  store.settings.hotspot = false;
  hotspotInfo = null;
  sys = isMac ? new MacSystem(binDir(), app.getPath('userData')) : new WindowsSystem(binDir(), app.getPath('userData'));
  applyTheme();
  nativeTheme.on('updated', () => { applyTheme(); send('theme', nativeTheme.shouldUseDarkColors); });
  // Recover from a crash that left Windows pointing at our proxy.
  if (store.data.state.systemProxySet || store.data.state.tunActive || store.data.state.killSwitch) await cleanupAfterCore();
  createWindow();
  createTray();
  handleDeepLink(process.argv);
  if (app.isPackaged) {
    const check = () => {
      if (!quitting && store.settings.autoUpdate) checkAndDownloadUpdate();
    };
    setTimeout(check, 8000).unref();
    if (isMac) setInterval(check, 6 * 60 * 60 * 1000).unref();
  }
  if (store.settings.autoUpdateSubs) {
    const stale = store.subscriptions.filter(s => Date.now() - (s.updatedAt || 0) > 12 * 3600 * 1000);
    for (const sub of stale) await updateSubscription(sub).catch(e => { sub.error = e.message; });
    if (stale.length) broadcast();
  }
  if (!quitting && store.settings.connectOnLaunch && store.data.selectedId) connect().catch(() => {});
});

app.on('will-quit', () => { if (!isMac) launchInstaller(); });

const quitMac = require('./lib/mac-quit')({
  async cleanup() {
    clearInterval(macHotspotTimer);
    const state = store.data.state;
    if (!core && !sys.ctrl && !state.systemProxySet && !state.tunActive &&
        !state.killSwitch && status.state === 'disconnected') return;
    try {
      await disconnect(true);
    } finally {
      await sys.quit();
    }
  },
  async applyUpdate() {
    if (!stagedUpdate || stagedUpdate.manual || update.state !== 'ready') return;
    if (store.settings.autoUpdate) await stagedUpdate.apply(false);
    else stagedUpdate.discard();
    stagedUpdate = null;
  },
  exit: () => app.exit(0)
});

app.on('before-quit', event => {
  quitting = true;
  if (isMac) {
    if (sys) {
      quitMac(event);
      win?.hide();
    }
    return;
  }
  if (core || store?.data.state.systemProxySet || store?.data.state.tunActive || store?.data.state.killSwitch || sys?.ctrl || hotspotInfo?.state === 'On') {
    event.preventDefault();
    disconnect(true).catch(() => {}).then(() => hotspotInfo?.state === 'On' && store.settings.hotspot ? sys.hotspot('stop').catch(() => {}) : null).finally(() => sys.quit().finally(() => { core = null; hotspotInfo = null; clearInterval(macHotspotTimer); store.data.state = {}; store.save(); sys.ctrl = null; app.quit(); }));
  }
});
app.on('window-all-closed', () => { if (!tray) app.quit(); });
app.on('activate', () => { if (app.isReady() && store) showWindow(); });
