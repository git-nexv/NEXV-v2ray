'use strict';
// macOS integration: system proxy through networksetup, TUN through tun2socks started as root.
// One administrator prompt per TUN connection; a root watcher cleans up when the app stops or quits.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

function run(file, args, timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout }, (error, stdout, stderr) => {
      if (error) return reject(Object.assign(error, { stdout, stderr }));
      resolve(String(stdout).trim());
    });
  });
}
const sh = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
const TUN_IF = 'utun229';
const TUN_IP = '198.18.0.1';

class MacSystem {
  constructor(binDir, dataDir) {
    this.binDir = binDir;
    this.dataDir = dataDir;
    this.ctrl = null;
    this.stopFile = path.join(dataDir, 'tun.stop');
    this.logFile = path.join(dataDir, 'tun.log');
  }

  async services() {
    const out = await run('/usr/sbin/networksetup', ['-listallnetworkservices']);
    return out.split('\n').slice(1).filter(l => l && !l.startsWith('*'));
  }

  async setSystemProxy(enabled, httpPort, socksPort) {
    const ns = '/usr/sbin/networksetup';
    for (const svc of await this.services()) {
      try {
        if (enabled) {
          await run(ns, ['-setwebproxy', svc, '127.0.0.1', String(httpPort)]);
          await run(ns, ['-setsecurewebproxy', svc, '127.0.0.1', String(httpPort)]);
          if (socksPort) await run(ns, ['-setsocksfirewallproxy', svc, '127.0.0.1', String(socksPort)]);
          await run(ns, ['-setproxybypassdomains', svc, 'localhost', '127.0.0.1', '*.local', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16']);
        } else {
          await run(ns, ['-setwebproxystate', svc, 'off']);
          await run(ns, ['-setsecurewebproxystate', svc, 'off']);
          await run(ns, ['-setsocksfirewallproxystate', svc, 'off']);
        }
      } catch { /* service without proxy support (e.g. some VPNs) */ }
    }
  }

  async defaultRoute() {
    const out = await run('/sbin/route', ['-n', 'get', 'default']);
    const gw = (out.match(/gateway:\s*(\S+)/) || [])[1];
    const alias = (out.match(/interface:\s*(\S+)/) || [])[1];
    if (!gw || !alias || alias.startsWith('utun')) throw Error('No active network connection was found.');
    return { gw, alias, ifIndex: 0 };
  }

  async startTun({ socksPort, bypassIps, route }) {
    const tun2socks = path.join(this.binDir, 'tun2socks');
    if (!fs.existsSync(tun2socks)) throw Error('tun2socks is missing; TUN mode is unavailable.');
    try { fs.unlinkSync(this.stopFile); } catch { /* none */ }
    try { fs.unlinkSync(this.logFile); } catch { /* none */ }
    const ips = bypassIps.filter(ip => /^\d+\.\d+\.\d+\.\d+$/.test(ip));
    const script = path.join(this.dataDir, 'tun-root.sh');
    fs.writeFileSync(script, `#!/bin/sh
T2S=${sh(tun2socks)}; STOP=${sh(this.stopFile)}; LOG=${sh(this.logFile)}; APP=${process.pid}; GW=${sh(route.gw)}
pkill -f "tun2socks -device ${TUN_IF}" 2>/dev/null
"$T2S" -device ${TUN_IF} -proxy socks5://127.0.0.1:${socksPort} -mtu 1500 -udp-timeout 120s -loglevel error >>"$LOG" 2>&1 &
PID=$!
i=0; while [ $i -lt 100 ]; do ifconfig ${TUN_IF} >/dev/null 2>&1 && break; kill -0 $PID 2>/dev/null || { echo "FAIL tun2socks exited: $(tail -c 300 "$LOG")"; exit 1; }; sleep 0.1; i=$((i+1)); done
ifconfig ${TUN_IF} >/dev/null 2>&1 || { kill $PID; echo "FAIL TUN adapter timeout"; exit 1; }
ifconfig ${TUN_IF} ${TUN_IP} ${TUN_IP} up
${ips.map(ip => `route -n delete -host ${ip} >/dev/null 2>&1; route -n add -host ${ip} "$GW" >/dev/null`).join('\n')}
route -n add -net 0.0.0.0/1 -interface ${TUN_IF} >/dev/null
route -n add -net 128.0.0.0/1 -interface ${TUN_IF} >/dev/null
(
  while kill -0 $APP 2>/dev/null && kill -0 $PID 2>/dev/null && [ ! -f "$STOP" ]; do sleep 1; done
  route -n delete -net 0.0.0.0/1 -interface ${TUN_IF} >/dev/null 2>&1
  route -n delete -net 128.0.0.0/1 -interface ${TUN_IF} >/dev/null 2>&1
${ips.map(ip => `  route -n delete -host ${ip} >/dev/null 2>&1`).join('\n')}
  kill $PID 2>/dev/null
  rm -f "$STOP"
) >/dev/null 2>&1 &
echo OK
`, { mode: 0o755 });
    let out;
    try {
      out = await run('/usr/bin/osascript', ['-e', `do shell script "/bin/sh " & quoted form of ${JSON.stringify(script)} with prompt "NEXV Ray needs permission to route all traffic through the tunnel (TUN mode)." with administrator privileges`], 120000);
    } catch (e) {
      if (/-128|cancel/i.test(String(e.stderr))) throw Error('Administrator permission is required for TUN mode.');
      throw Error(`TUN failed: ${String(e.stderr || e.message).trim()}`);
    }
    if (!/OK\s*$/.test(out)) throw Error(out.replace(/^FAIL\s*/, '') || 'Could not create the TUN adapter.');
    this.ctrl = { tun: true };
    return { ok: true };
  }

  async stopTun() {
    if (!this.ctrl) return;
    fs.writeFileSync(this.stopFile, '1');
    for (let i = 0; i < 30 && fs.existsSync(this.stopFile); i++) await new Promise(r => setTimeout(r, 100));
    this.ctrl = null;
  }

  async armKillSwitch() { throw Error('The kill switch is only available on Windows.'); }
  async disarmKillSwitch() {}
  async recoverKillSwitch() {}
  async lanFirewall() {}
  async hotspot() { throw Error('Use System Settings → General → Sharing → Internet Sharing on macOS.'); }
  async quit() { await this.stopTun(); }
}

module.exports = { MacSystem };
