'use strict';
// Windows integration: system proxy, elevated TUN/kill-switch helper, default route discovery.

const fs = require('fs');
const net = require('net');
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

  async startTun({ socksPort, bypassIps, route, killSwitch }) {
    await this.ensureDaemon();
    const res = await this.send({ cmd: 'start-tun', socksPort, bypassIps, physGw: route.gw, physIfIndex: route.ifIndex }, 30000);
    if (!res.ok) throw Error(res.error || 'Could not create the TUN adapter.');
    if (killSwitch) {
      const ks = await this.send({ cmd: 'arm-killswitch', bypassIps });
      if (!ks.ok) throw Error('Could not enable the kill switch.');
    }
    return res;
  }

  async stopTun() {
    if (!this.ctrl) return;
    try {
      await this.send({ cmd: 'disarm-killswitch' });
      await this.send({ cmd: 'stop-tun' });
    } catch { /* helper already gone */ }
  }

  async quit() {
    if (!this.ctrl) return;
    try { await this.send({ cmd: 'quit' }, 5000); } catch { /* already gone */ }
    this.ctrl = null;
  }
}

module.exports = { WindowsSystem, run };
