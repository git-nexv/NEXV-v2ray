'use strict';
// macOS integration: system proxy through networksetup, TUN through tun2socks started as root.
// The first TUN connection asks for the administrator password once and installs a root-owned
// helper plus a sudoers rule limited to that helper; later connections need no password.
// A root watcher cleans up when the app stops or quits.

const fs = require('fs');
const os = require('os');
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
const HELPER_DIR = '/Library/NEXVRay';
const HELPER = `${HELPER_DIR}/nexv-helper`;
const SUDOERS = '/etc/sudoers.d/nexv-ray';

// Runs as root without a password, so it takes no file paths and validates every argument.
const HELPER_SCRIPT = `#!/bin/sh
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
T2S=${HELPER_DIR}/tun2socks
STOP=/var/run/nexvray-tun.stop
RUN=/var/run/nexvray-tun.running
LOG=/var/run/nexvray-tun.log
DNS=/var/db/nexvray-dns
IF=${TUN_IF}

die() { echo "FAIL $*"; exit 1; }
number() { case "$1" in ''|*[!0-9]*) return 1;; esac; [ \${#1} -le 7 ]; }
ipv4() { case "$1" in ''|-*|*[!0-9.]*) return 1;; *.*.*.*) return 0;; esac; return 1; }

# The router's DNS is on the local network, so it bypasses the tunnel and answers with
# blocked addresses. While TUN is on, the active network service uses public DNS instead.
set_dns() {
  dev=$(route -n get default 2>/dev/null | awk '/interface:/ {print $2}')
  svc=$(networksetup -listnetworkserviceorder | awk -v d="Device: $dev)" '/^\\([0-9*]+\\) / {sub(/^\\([0-9*]+\\) /, ""); name=$0} index($0, d) {print name; exit}')
  [ -n "$svc" ] || return 0
  old=$(networksetup -getdnsservers "$svc" | grep '^[0-9a-fA-F.:]*$' | tr '\\n' ' ')
  printf '%s\\n%s\\n' "$svc" "\${old:-Empty}" > "$DNS"
  networksetup -setdnsservers "$svc" 1.1.1.1 8.8.8.8
  flush_dns
}
restore_dns() {
  [ -f "$DNS" ] || return 0
  { read -r svc; read -r old; } < "$DNS"
  networksetup -setdnsservers "$svc" $old && rm -f "$DNS"
  flush_dns
}
flush_dns() { dscacheutil -flushcache; killall -HUP mDNSResponder; } >/dev/null 2>&1

stop_tun() {
  [ -f "$RUN" ] || return 0
  : > "$STOP"
  n=0; while [ -f "$RUN" ] && [ $n -lt 50 ]; do sleep 0.1; n=$((n+1)); done
  rm -f "$RUN" "$STOP"
}

case "$1" in
  check) echo OK; exit 0;;
  stop) stop_tun; restore_dns; echo OK; exit 0;;
  start) shift;;
  *) die "unknown command";;
esac

PORT=$1; APP=$2; GW=$3
number "$PORT" || die "bad port"
number "$APP" || die "bad process id"
ipv4 "$GW" || die "bad gateway"
shift 3
for ip in "$@"; do ipv4 "$ip" || die "bad address"; done

stop_tun
restore_dns
pkill -f "tun2socks -device $IF" 2>/dev/null
rm -f "$STOP" "$LOG"
"$T2S" -device $IF -proxy socks5://127.0.0.1:$PORT -mtu 1500 -udp-timeout 120s -loglevel error >>"$LOG" 2>&1 &
PID=$!
i=0; while [ $i -lt 100 ]; do ifconfig $IF >/dev/null 2>&1 && break; kill -0 $PID 2>/dev/null || die "tun2socks exited: $(tail -c 300 "$LOG")"; sleep 0.1; i=$((i+1)); done
ifconfig $IF >/dev/null 2>&1 || { kill $PID; die "TUN adapter timeout"; }
ifconfig $IF ${TUN_IP} ${TUN_IP} up
for ip in "$@"; do route -n delete -host $ip >/dev/null 2>&1; route -n add -host $ip "$GW" >/dev/null; done
route -n add -net 0.0.0.0/1 -interface $IF >/dev/null
route -n add -net 128.0.0.0/1 -interface $IF >/dev/null
# IPv6 goes into the tunnel too, otherwise apps such as WhatsApp and Instagram go around it.
ifconfig $IF inet6 fd00:18::1 prefixlen 64 >/dev/null 2>&1
route -n add -inet6 -net ::/1 -interface $IF >/dev/null 2>&1
route -n add -inet6 -net 8000::/1 -interface $IF >/dev/null 2>&1
set_dns
: > "$RUN"
trap '' HUP
(
  while kill -0 $APP 2>/dev/null && kill -0 $PID 2>/dev/null && [ ! -f "$STOP" ]; do sleep 1; done
  route -n delete -net 0.0.0.0/1 -interface $IF >/dev/null 2>&1
  route -n delete -net 128.0.0.0/1 -interface $IF >/dev/null 2>&1
  for ip in "$@"; do route -n delete -host $ip >/dev/null 2>&1; done
  route -n delete -inet6 -net ::/1 -interface $IF >/dev/null 2>&1
  route -n delete -inet6 -net 8000::/1 -interface $IF >/dev/null 2>&1
  restore_dns
  kill $PID 2>/dev/null
  rm -f "$RUN" "$STOP"
) >/dev/null 2>&1 &
echo OK
`;

// The one-time setup, run as root through the macOS password dialog.
function installScript(tun2socks, uid) {
  if (!Number.isInteger(uid) || uid < 0) throw Error('Unknown user id.');
  return `set -e
/bin/mkdir -p ${HELPER_DIR} /etc/sudoers.d
/bin/cp ${sh(tun2socks)} ${HELPER_DIR}/tun2socks
printf %s ${sh(HELPER_SCRIPT)} > ${HELPER}
/usr/sbin/chown -R root:wheel ${HELPER_DIR}
/bin/chmod 755 ${HELPER_DIR} ${HELPER} ${HELPER_DIR}/tun2socks
echo '#${uid} ALL=(root) NOPASSWD: ${HELPER}' > ${HELPER_DIR}/sudoers.tmp
/usr/sbin/visudo -cf ${HELPER_DIR}/sudoers.tmp >/dev/null
/bin/chmod 440 ${HELPER_DIR}/sudoers.tmp
/bin/mv ${HELPER_DIR}/sudoers.tmp ${SUDOERS}
`;
}

// What devices should use to reach this Mac. bridge1xx with an address means macOS
// Internet Sharing is on; otherwise devices on the same network use the Mac's LAN address.
function hotspotInfo(interfaces = os.networkInterfaces()) {
  const ipv4 = pattern => Object.entries(interfaces)
    .filter(([name]) => pattern.test(name))
    .flatMap(([, list]) => list || [])
    .find(a => (a.family === 'IPv4' || a.family === 4) && !a.internal && !a.address.startsWith('169.254.'))?.address;
  const shared = ipv4(/^bridge1\d\d$/);
  return { ok: true, state: 'On', sharing: !!shared, ip: shared || ipv4(/^en\d+$/) || '' };
}

class MacSystem {
  constructor(binDir, dataDir, { exec = run, helperDir = HELPER_DIR } = {}) {
    this.binDir = binDir;
    this.dataDir = dataDir;
    this.exec = exec;
    this.helperDir = helperDir;
    this.ctrl = null;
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

  sudo(args, timeout) {
    return this.exec('/usr/bin/sudo', ['-n', HELPER, ...args], timeout);
  }

  // True when the installed helper matches this app version and runs without a password.
  async helperReady(tun2socks) {
    try {
      if (fs.readFileSync(path.join(this.helperDir, 'nexv-helper'), 'utf8') !== HELPER_SCRIPT) return false;
      if (!fs.readFileSync(path.join(this.helperDir, 'tun2socks')).equals(fs.readFileSync(tun2socks))) return false;
      return /OK$/.test(await this.sudo(['check']));
    } catch { return false; }
  }

  async installHelper(tun2socks) {
    const script = installScript(tun2socks, process.getuid());
    try {
      await this.exec('/usr/bin/osascript', ['-e', `do shell script ${JSON.stringify(script)} with prompt "NEXV Ray needs your password once to set up TUN mode." with administrator privileges`], 120000);
    } catch (e) {
      if (/-128|cancel/i.test(String(e.stderr))) throw Error('Administrator permission is required to set up TUN mode.');
      throw Error(`TUN setup failed: ${String(e.stderr || e.message).trim()}`);
    }
  }

  async ensureHelper(tun2socks) {
    if (await this.helperReady(tun2socks)) return;
    if (this.setupFailed) throw Error('TUN setup could not be verified. Check administrator permissions and restart NEXV Ray.');
    await this.installHelper(tun2socks);
    this.setupFailed = !await this.helperReady(tun2socks);
    if (this.setupFailed) throw Error('macOS could not verify the installed TUN helper. Check administrator permissions before retrying.');
  }

  async startTun({ socksPort, bypassIps, route }) {
    const tun2socks = path.join(this.binDir, 'tun2socks');
    if (!fs.existsSync(tun2socks)) throw Error('tun2socks is missing; TUN mode is unavailable.');
    if (!this.setup) {
      this.setup = this.ensureHelper(tun2socks).finally(() => { this.setup = null; });
    }
    await this.setup;
    const ips = bypassIps.filter(ip => /^\d+\.\d+\.\d+\.\d+$/.test(ip));
    let out;
    try {
      out = await this.sudo(['start', String(socksPort), String(process.pid), route.gw, ...ips], 30000);
    } catch (e) {
      throw Error(`TUN failed: ${String(e.stdout || e.stderr || e.message).replace(/^FAIL\s*/, '').trim()}`);
    }
    if (!/OK\s*$/.test(out)) throw Error(out.replace(/^FAIL\s*/, '') || 'Could not create the TUN adapter.');
    this.ctrl = { tun: true };
    return { ok: true };
  }

  async stopTun() {
    if (!this.ctrl) return;
    await this.sudo(['stop']).catch(() => {});
    this.ctrl = null;
  }

  async armKillSwitch() { throw Error('The kill switch is only available on Windows.'); }
  async disarmKillSwitch() {}
  async recoverKillSwitch() {}
  async lanFirewall() {}
  // macOS has no supported way for an app to switch Internet Sharing on, so the user does
  // that in System Settings; NEXV Ray opens the proxy to the network and reports the address.
  async hotspot(action) { return action === 'start' ? hotspotInfo() : { ok: true, state: 'Off' }; }
  async hotspotStatus() { return null; }
  async ics() { return true; }
  async forward() {}
  async quit() { await this.stopTun(); }
}

module.exports = { MacSystem, hotspotInfo, HELPER_SCRIPT, installScript };
