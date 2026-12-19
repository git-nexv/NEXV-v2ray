'use strict';
// Windows integration: system proxy, elevated TUN/kill-switch helper, default route discovery.

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const isWin = process.platform === 'win32';
const PROXY_BYPASS = 'localhost;127.*;[::1];10.*;172.16.*;172.17.*;172.18.*;172.19.*;172.20.*;172.21.*;172.22.*;172.23.*;172.24.*;172.25.*;172.26.*;172.27.*;172.28.*;172.29.*;172.30.*;172.31.*;192.168.*;<local>';

function run(file, args, timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout }, (error, stdout, stderr) => {
      if (error) return reject(Object.assign(error, { stdout, stderr }));
      resolve(String(stdout).trim());
    });
  });
}

const psQuote = s => `'${String(s).replace(/'/g, "''")}'`;
const powershell = (script, timeout) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], timeout);

class WindowsSystem {
  constructor(binDir, dataDir) {
    this.binDir = binDir;
    this.dataDir = dataDir;
    this.helper = path.join(binDir, 'nex-helper.exe');
    this.ctrlPath = path.join(dataDir, 'helper-ctrl.json');
    this.ctrl = null;
  }

  // ---- System proxy (per-user, no elevation needed) ----
  async setSystemProxy(enabled, httpPort) {
    if (!isWin) return;
    const server = `127.0.0.1:${httpPort}`;
    if (fs.existsSync(this.helper)) {
      await run(this.helper, ['proxy', enabled ? 'enable' : 'disable', server, PROXY_BYPASS]);
      return;
    }
    const script = path.join(this.binDir, 'proxy-helper.ps1');
    await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Action', enabled ? 'enable' : 'disable', '-ProxyServer', server, '-ProxyOverride', PROXY_BYPASS]);
  }

  // ---- Default route of the physical adapter (needed before TUN takes over) ----
  async defaultRoute() {
    if (!isWin) throw Error('TUN mode is only available on Windows.');
    const out = await powershell(
      "$r = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Where-Object { $_.InterfaceAlias -ne 'NexVTun' -and $_.NextHop -ne '0.0.0.0' } | " +
      "Sort-Object { $_.RouteMetric + (Get-NetIPInterface -InterfaceIndex $_.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue).InterfaceMetric } | Select-Object -First 1; " +
      "if ($r) { @{ gw = $r.NextHop; ifIndex = $r.ifIndex; alias = $r.InterfaceAlias } | ConvertTo-Json -Compress }");
    if (!out) throw Error('No active network connection was found.');
    return JSON.parse(out);
  }

  // ---- Elevated helper daemon (TUN adapter + kill switch) ----
  async ensureDaemon() {
    if (this.ctrl && await this.send({ cmd: 'ping' }).then(r => r.ok, () => false)) return;
    this.ctrl = null;
    if (!fs.existsSync(this.helper)) throw Error('nex-helper.exe is missing; TUN mode is unavailable.');
    try { fs.unlinkSync(this.ctrlPath); } catch { /* not present */ }
    const args = `daemon ${process.pid} "${this.ctrlPath}"`;
    try {
      await powershell(`Start-Process -FilePath ${psQuote(this.helper)} -ArgumentList ${psQuote(args)} -Verb RunAs -WindowStyle Hidden`, 60000);
    } catch {
      throw Error('Administrator permission is required for TUN mode.');
    }
    for (let i = 0; i < 100; i++) {
      await new Promise(r => setTimeout(r, 150));
      try {
        this.ctrl = JSON.parse(fs.readFileSync(this.ctrlPath, 'utf8'));
        if (this.ctrl.port && this.ctrl.token) return;
      } catch { /* not written yet */ }
    }
    throw Error('The TUN helper did not start.');
  }

  send(message, timeout = 20000) {
    return new Promise((resolve, reject) => {
      if (!this.ctrl) return reject(Error('Helper is not running.'));
      const socket = net.connect(this.ctrl.port, '127.0.0.1');
      let data = '';
      const timer = setTimeout(() => { socket.destroy(); reject(Error('Helper did not respond.')); }, timeout);
      socket.on('connect', () => socket.write(JSON.stringify({ token: this.ctrl.token, ...message }) + '\n'));
      socket.on('data', chunk => {
        data += chunk;
        const nl = data.indexOf('\n');
        if (nl >= 0) {
          clearTimeout(timer);
          socket.end();
          try { resolve(JSON.parse(data.slice(0, nl))); } catch (e) { reject(e); }
        }
      });
      socket.on('error', e => { clearTimeout(timer); reject(e); });
    });
  }

  async startTun({ socksPort, bypassIps, route }) {
    await this.ensureDaemon();
    const res = await this.send({ cmd: 'start-tun', socksPort, bypassIps, physGw: route.gw, physIfIndex: route.ifIndex }, 40000);
    if (!res.ok) throw Error(res.error || 'Could not create the TUN adapter.');
    return res;
  }

  async stopTun() {
    if (!this.ctrl) return;
    try { await this.send({ cmd: 'stop-tun' }); } catch { /* helper already gone */ }
  }

  // Blocks all outbound traffic except Xray, the TUN adapter and the local network (any mode).
  async armKillSwitch(xrayPath) {
    if (!isWin) return;
    await this.ensureDaemon();
    const res = await this.send({ cmd: 'arm-killswitch', xray: xrayPath });
    if (!res.ok) throw Error(`Could not enable the kill switch: ${res.error || 'unknown error'}`);
  }

  async disarmKillSwitch() {
    if (!this.ctrl) return;
    try { await this.send({ cmd: 'disarm-killswitch' }); } catch { /* helper already gone */ }
  }

  // Recovery after a crash: restores the firewall without keeping a daemon around.
  async recoverKillSwitch() {
    if (!isWin || !fs.existsSync(this.helper)) return;
    const dir = path.dirname(this.ctrlPath);
    await powershell(`Start-Process -FilePath ${psQuote(this.helper)} -ArgumentList ${psQuote(`disarm-ks "${dir}"`)} -Verb RunAs -WindowStyle Hidden -Wait`, 60000);
  }

  async lanFirewall(open, socksPort, httpPort) {
    if (!isWin) return;
    // Closing without a live daemon must not start one (no UAC prompt on
    // quit/disconnect just to remove a rule); the elevated helper removes
    // these rules itself when it exits or is disarmed.
    if (!open && !this.ctrl) return;
    await this.ensureDaemon();
    await this.send({ cmd: 'lan-firewall', open: open ? '1' : '0', socksPort, httpPort });
  }

  // Lets the IP stack forward traffic on these adapters (used in TUN mode so hotspot
  // traffic can follow the routing table into the tunnel). Never starts the daemon
  // on its own: it runs right after connect/startTun, when the helper is already up.
  async forward(aliases, on = true) {
    if (!isWin || !this.ctrl) return;
    const list = (Array.isArray(aliases) ? aliases : [aliases]).filter(Boolean);
    if (!list.length) return;
    try { await this.send({ cmd: 'forward', aliases: list, on: on ? '1' : '0' }); } catch { /* helper gone */ }
  }

  // ---- ICS: share one adapter (publicAlias) with the hotspot adapter ----
  // Turns ICS on so the physical internet adapter (or, in TUN mode, the NexVTun
  // adapter so hotspot devices go through the VPN) is shared to privateAlias (the
  // hotspot / Wi-Fi Direct adapter), or turns it off. Returns true only when ICS
  // really ended up configured that way (verified). Uses the elevated helper when
  // available and falls back to nexv-ics.ps1 (which asks for elevation itself and
  // writes its verified result to a file we can read afterwards).
  async ics(publicAlias, privateAlias, on) {
    if (!isWin) return false;
    if (!on && !this.ctrl) return true;
    try {
      await this.ensureDaemon();
      const res = await this.send({ cmd: 'ics', public: publicAlias || 'auto', private: privateAlias, mode: on ? 1 : 0 });
      if (res.ok) return res.shared !== false;
    } catch { /* no helper: fall through to the script */ }
    const script = path.join(this.binDir, 'nexv-ics.ps1');
    if (!fs.existsSync(script)) return false;
    const resultFile = path.join(os.tmpdir(), `nexv-ics-${Date.now()}.txt`);
    const arg = `-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${script}" ` +
      (on
        ? `-Action enable -Public ${psQuote(publicAlias || '')} -Private ${psQuote(privateAlias || '')} -ResultFile ${psQuote(resultFile)}`
        : `-Action disable -ResultFile ${psQuote(resultFile)}`);
    try {
      await powershell(`Start-Process -FilePath powershell.exe -ArgumentList ${psQuote(arg)} -Verb RunAs -WindowStyle Hidden -Wait`, 60000);
      const out = fs.existsSync(resultFile) ? fs.readFileSync(resultFile, 'utf8').trim() : '';
      try { fs.unlinkSync(resultFile); } catch { /* already gone */ }
      if (!on) return true;
      return out.startsWith('ICS_OK');
    } catch { return false; }
  }

  // ---- Windows Mobile Hotspot ----
  // share: 'auto' anchors the tethering NAT to the physical internet connection,
  // 'tun' prefers the tunnel's connection profile so hotspot devices use the VPN.
  async hotspot(action, share) {
    if (!isWin) throw Error('Hotspot is only available on Windows.');
    const script = path.join(this.binDir, 'nexv-hotspot.ps1');
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Action', action];
    if (share) args.push('-Share', share === 'tun' ? 'tun' : 'auto');
    let out;
    try {
      out = await run('powershell.exe', args, 45000);
    } catch (e) {
      out = String(e.stdout || '').trim();
      if (!out) throw Error(`Hotspot failed: ${(e.stderr || e.message).toString().trim().split(/\r?\n/)[0]}`);
    }
    const line = out.split(/\r?\n/).filter(l => l.trim().startsWith('{')).pop();
    const res = line ? JSON.parse(line) : { ok: false, error: out || 'No answer from Windows.' };
    if (!res.ok) throw Error(`Hotspot: ${res.error}`);
    return res;
  }

  // Reports the hotspot adapter (Wi-Fi Direct virtual adapter) and the physical
  // internet adapter, so ICS can share the right pair (never the NexVTun adapter).
  async hotspotStatus() {
    if (!isWin) return null;
    try {
      const out = await powershell(
        "$h = (Get-NetAdapter -ErrorAction Stop | Where-Object { $_.Name -like '*Wi-Fi Direct*' -or $_.InterfaceDescription -like '*Wi-Fi Direct*' } | Select-Object -First 1).Name; " +
        "$r = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Where-Object { $_.InterfaceAlias -ne 'NexVTun' -and $_.NextHop -ne '0.0.0.0' } | " +
        "Sort-Object { $_.RouteMetric + (Get-NetIPInterface -InterfaceIndex $_.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue).InterfaceMetric } | Select-Object -First 1; " +
        "if ($h -and $r) { @{ hotspot = $h; internet = $r.InterfaceAlias } | ConvertTo-Json -Compress }");
      const line = out.split(/\r?\n/).filter(l => l.trim().startsWith('{')).pop();
      return line ? JSON.parse(line) : null;
    } catch { return null; }
  }

  async quit() {
    if (!this.ctrl) return;
    try { await this.send({ cmd: 'quit' }, 5000); } catch { /* already gone */ }
    this.ctrl = null;
  }
}

module.exports = { WindowsSystem, run };
