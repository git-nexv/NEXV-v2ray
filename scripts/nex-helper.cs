using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32;

namespace NexHelper {
    class Program {
        [DllImport("wininet.dll", SetLastError = true, CharSet = CharSet.Auto)]
        static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);

        const string KS_RULE_V4 = "nex v2ray KillSwitch IPv4";
        const string KS_RULE_V6 = "nex v2ray KillSwitch IPv6";
        const string KS_GROUP = "nex v2ray KillSwitch";

        static Process tunProc = null;
        static readonly StringBuilder tunErr = new StringBuilder();
        static string JsonEsc(string v) {
            if (v == null) return "";
            var sb = new StringBuilder();
            foreach (char c in v) {
                if (c == '"' || c == '\\') sb.Append('\\').Append(c);
                else if (c < ' ') sb.Append(' ');
                else sb.Append(c);
            }
            return sb.ToString();
        }
        static readonly List<string> activeBypassRoutes = new List<string>();
        static int activeTunIfIndex = -1;
        static string activeCtrlPath = null;
        static bool killSwitchArmed = false;

        static int Main(string[] args) {
            if (args.Length == 0) return 1;
            string mode = args[0].ToLowerInvariant();
            try {
                if (mode == "proxy") {
                    string action = args.Length > 1 ? args[1].ToLowerInvariant() : "refresh";
                    string server = args.Length > 2 ? args[2] : "127.0.0.1:10809";
                    string over = args.Length > 3 ? args[3] : "localhost;127.*;[::1];10.*;172.16.*;192.168.*;<local>";
                    ApplyProxy(action, server, over);
                    Console.WriteLine("OK");
                    return 0;
                } else if (mode == "fw-test") {
                    TestFirewallRule();
                    Console.WriteLine("FW_TEST_OK");
                    return 0;
                } else if (mode == "fw-dry") {
                    string ipArg = args.Length > 1 ? args[1] : "185.1.2.3";
                    Console.WriteLine(BuildKillSwitchV4RemoteRanges(ipArg.Split(',')));
                    return 0;
                } else if (mode == "disarm-ks") {
                    if (args.Length > 1) ksBackupPath = Path.Combine(args[1], "killswitch-backup.txt");
                    DisarmKillSwitch();
                    Console.WriteLine("OK");
                    return 0;
                } else if (mode == "daemon") {
                    int parentPid = args.Length > 1 ? int.Parse(args[1]) : 0;
                    string ctrlPath = args.Length > 2 ? args[2] : "";
                    RunDaemon(parentPid, ctrlPath);
                    return 0;
                }
            } catch (Exception ex) {
                Console.Error.WriteLine(ex.Message);
                return 2;
            }
            return 1;
        }

        static void ApplyProxy(string action, string proxyServer, string proxyOverride) {
            using (var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Internet Settings", true)) {
                if (key != null) {
                    if (action == "enable") {
                        key.SetValue("ProxyEnable", 1, RegistryValueKind.DWord);
                        key.SetValue("ProxyServer", proxyServer, RegistryValueKind.String);
                        key.SetValue("ProxyOverride", proxyOverride, RegistryValueKind.String);
                        if (key.GetValue("AutoConfigURL") != null) {
                            key.DeleteValue("AutoConfigURL", false);
                        }
                    } else if (action == "disable") {
                        key.SetValue("ProxyEnable", 0, RegistryValueKind.DWord);
                    }
                }
            }
            InternetSetOption(IntPtr.Zero, 39, IntPtr.Zero, 0);
            InternetSetOption(IntPtr.Zero, 37, IntPtr.Zero, 0);
        }

        static uint IpToUint(string ip) {
            byte[] b = IPAddress.Parse(ip).GetAddressBytes();
            return ((uint)b[0] << 24) | ((uint)b[1] << 16) | ((uint)b[2] << 8) | b[3];
        }

        static string UintToIp(uint v) {
            return string.Format("{0}.{1}.{2}.{3}", (v >> 24) & 0xFF, (v >> 16) & 0xFF, (v >> 8) & 0xFF, v & 0xFF);
        }

        // Compute sorted complement IPv4 intervals covering everything outside [excluded intervals]
        static string BuildKillSwitchV4RemoteRanges(IEnumerable<string> bypassIps) {
            var excludes = new List<ulong[]>() {
                new ulong[] { IpToUint("0.0.0.0"), IpToUint("0.255.255.255") },         // Current network
                new ulong[] { IpToUint("10.0.0.0"), IpToUint("10.255.255.255") },       // LAN
                new ulong[] { IpToUint("100.64.0.0"), IpToUint("100.127.255.255") },    // CGNAT
                new ulong[] { IpToUint("127.0.0.0"), IpToUint("127.255.255.255") },     // Loopback
                new ulong[] { IpToUint("169.254.0.0"), IpToUint("169.254.255.255") },   // Link-local
                new ulong[] { IpToUint("172.16.0.0"), IpToUint("172.31.255.255") },     // LAN + NexVTun 172.18.0.x
                new ulong[] { IpToUint("192.168.0.0"), IpToUint("192.168.255.255") },   // LAN + Hotspot 192.168.137.x
                new ulong[] { IpToUint("224.0.0.0"), IpToUint("255.255.255.255") }      // Multicast & Broadcast
            };

            if (bypassIps != null) {
                foreach (string raw in bypassIps) {
                    IPAddress addr;
                    if (!string.IsNullOrWhiteSpace(raw) && IPAddress.TryParse(raw.Trim(), out addr) && addr.AddressFamily == AddressFamily.InterNetwork) {
                        uint v = IpToUint(raw.Trim());
                        excludes.Add(new ulong[] { v, v });
                    }
                }
            }

            excludes.Sort((a, b) => a[0].CompareTo(b[0]));
            var merged = new List<ulong[]>();
            foreach (var cur in excludes) {
                if (merged.Count == 0 || cur[0] > merged[merged.Count - 1][1] + 1) {
                    merged.Add(new ulong[] { cur[0], cur[1] });
                } else if (cur[1] > merged[merged.Count - 1][1]) {
                    merged[merged.Count - 1][1] = cur[1];
                }
            }

            var blockRanges = new List<string>();
            ulong cursor = 0;
            foreach (var ex in merged) {
                if (ex[0] > cursor) {
                    blockRanges.Add(UintToIp((uint)cursor) + "-" + UintToIp((uint)(ex[0] - 1)));
                }
                if (ex[1] >= 0xFFFFFFFFUL) { cursor = 0x100000000UL; break; }
                cursor = ex[1] + 1;
            }
            if (cursor <= 0xFFFFFFFFUL) {
                blockRanges.Add(UintToIp((uint)cursor) + "-255.255.255.255");
            }
            return string.Join(",", blockRanges.ToArray());
        }

        static dynamic GetFwPolicy() {
            Type t = Type.GetTypeFromProgID("HNetCfg.FwPolicy2");
            return Activator.CreateInstance(t);
        }

        static void RemoveRule(dynamic policy, string name) {
            try { policy.Rules.Remove(name); } catch {}
        }

        const string KS_ALLOW_XRAY = "nex v2ray KillSwitch Allow Xray";
        const string KS_ALLOW_TUN = "nex v2ray KillSwitch Allow TUN";
        const string KS_ALLOW_LAN = "nex v2ray KillSwitch Allow LAN";
        static string ksBackupPath = null;

        static string KsBackupFile() {
            if (ksBackupPath != null) return ksBackupPath;
            string dir = !string.IsNullOrEmpty(activeCtrlPath) ? Path.GetDirectoryName(activeCtrlPath) : Path.GetTempPath();
            return Path.Combine(dir, "killswitch-backup.txt");
        }

        static int GetOutbound(object policy, int prof) {
            return Convert.ToInt32(policy.GetType().InvokeMember("DefaultOutboundAction", System.Reflection.BindingFlags.GetProperty, null, policy, new object[] { prof }));
        }
        static void SetOutbound(object policy, int prof, int action) {
            policy.GetType().InvokeMember("DefaultOutboundAction", System.Reflection.BindingFlags.SetProperty, null, policy, new object[] { prof, action });
        }

        static void AddAllowRule(dynamic policy, Type ruleType, string name, string program, string localAddr, string remoteAddr) {
            RemoveRule(policy, name);
            dynamic r = Activator.CreateInstance(ruleType);
            r.Name = name;
            r.Grouping = KS_GROUP;
            r.Direction = 2; // out
            r.Action = 1;    // allow
            r.Profiles = 0x7FFFFFFF;
            if (program != null) r.ApplicationName = program;
            if (localAddr != null) r.LocalAddresses = localAddr;
            if (remoteAddr != null) r.RemoteAddresses = remoteAddr;
            r.Enabled = true;
            policy.Rules.Add(r);
        }

        // Strict kill switch: outbound is blocked by default; only Xray, the TUN adapter and the local network may connect.
        // If Xray stops for any reason, nothing else can reach the internet until the user disconnects.
        static void ArmKillSwitch(string xrayPath) {
            dynamic policy = GetFwPolicy();
            RemoveRule(policy, KS_RULE_V4);
            RemoveRule(policy, KS_RULE_V6);
            string backup = KsBackupFile();
            if (!File.Exists(backup)) {
                var sb = new StringBuilder();
                foreach (int prof in new[] { 1, 2, 4 }) sb.Append(prof).Append('=').Append(GetOutbound(policy, prof)).Append('\n');
                File.WriteAllText(backup, sb.ToString());
            }
            Type ruleType = Type.GetTypeFromProgID("HNetCfg.FWRule");
            if (!string.IsNullOrEmpty(xrayPath)) AddAllowRule(policy, ruleType, KS_ALLOW_XRAY, xrayPath, null, null);
            AddAllowRule(policy, ruleType, KS_ALLOW_TUN, null, "172.18.0.1,fd00:18::1", null);
            AddAllowRule(policy, ruleType, KS_ALLOW_LAN, null, null, "LocalSubnet,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16,224.0.0.0-255.255.255.255,fe80::/10,ff00::/8");
            foreach (int prof in new[] { 1, 2, 4 }) SetOutbound(policy, prof, 0); // block
            killSwitchArmed = true;
        }

        static void DisarmKillSwitch() {
            try {
                dynamic policy = GetFwPolicy();
                RemoveRule(policy, KS_RULE_V4);
                RemoveRule(policy, KS_RULE_V6);
                // Also close the hotspot/LAN proxy ports on the way out.
                RemoveRule(policy, "nex v2ray Proxy");
                RemoveRule(policy, "nex v2ray Proxy UDP");
                string backup = KsBackupFile();
                if (File.Exists(backup) || killSwitchArmed) {
                    var restore = new Dictionary<int, int> { { 1, 1 }, { 2, 1 }, { 4, 1 } };
                    try {
                        foreach (string line in File.ReadAllLines(backup)) {
                            var kv = line.Split('=');
                            if (kv.Length == 2) restore[int.Parse(kv[0])] = int.Parse(kv[1]);
                        }
                    } catch {}
                    foreach (var kv in restore) SetOutbound(policy, kv.Key, kv.Value);
                    try { File.Delete(backup); } catch {}
                }
                RemoveRule(policy, KS_ALLOW_XRAY);
                RemoveRule(policy, KS_ALLOW_TUN);
                RemoveRule(policy, KS_ALLOW_LAN);
            } catch {}
            killSwitchArmed = false;
        }

        // Opens the local proxy ports to devices on the hotspot / LAN.
        static void SetLanFirewall(bool open, int socksPort, int httpPort) {
            dynamic policy = GetFwPolicy();
            RemoveRule(policy, "nex v2ray Proxy UDP");
            RemoveRule(policy, "nex v2ray Proxy");
            if (!open) return;
            Type ruleType = Type.GetTypeFromProgID("HNetCfg.FWRule");
            dynamic r = Activator.CreateInstance(ruleType);
            r.Name = "nex v2ray Proxy";
            r.Grouping = KS_GROUP;
            r.Direction = 1; // in
            r.Action = 1;
            r.Protocol = 6;  // TCP
            r.LocalPorts = socksPort + "," + httpPort;
            // Only other devices on the local network may use this proxy.
            r.RemoteAddresses = "LocalSubnet,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16";
            r.Profiles = 0x7FFFFFFF;
            r.Enabled = true;
            policy.Rules.Add(r);
            dynamic u = Activator.CreateInstance(ruleType);
            u.Name = "nex v2ray Proxy UDP";
            u.Grouping = KS_GROUP;
            u.Direction = 1; // in
            u.Action = 1;
            u.Protocol = 17;  // UDP (SOCKS5 UDP associate)
            u.LocalPorts = socksPort.ToString();
            u.RemoteAddresses = "LocalSubnet,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16";
            u.Profiles = 0x7FFFFFFF;
            u.Enabled = true;
            policy.Rules.Add(u);
        }

        static void TestFirewallRule() {
            GetFwPolicy();
        }

        static void RunCmd(string fileName, string arguments) {
            var psi = new ProcessStartInfo {
                FileName = fileName,
                Arguments = arguments,
                CreateNoWindow = true,
                UseShellExecute = false
            };
            using (var p = Process.Start(psi)) {
                p.WaitForExit(3000);
            }
        }

        static int FindNexVTunIndex() {
            foreach (NetworkInterface ni in NetworkInterface.GetAllNetworkInterfaces()) {
                if (ni.Name.Equals("NexVTun", StringComparison.OrdinalIgnoreCase)) {
                    try {
                        var props = ni.GetIPProperties().GetIPv4Properties();
                        if (props != null) return props.Index;
                    } catch {}
                }
            }
            return -1;
        }

        static void StopTun() {
            if (activeTunIfIndex > 0) {
                RunCmd("netsh", "interface ipv4 delete route prefix=0.0.0.0/1 interface=" + activeTunIfIndex + " store=active");
                RunCmd("netsh", "interface ipv4 delete route prefix=128.0.0.0/1 interface=" + activeTunIfIndex + " store=active");
                RunCmd("netsh", "interface ipv6 delete route prefix=::/1 interface=" + activeTunIfIndex + " store=active");
                RunCmd("netsh", "interface ipv6 delete route prefix=8000::/1 interface=" + activeTunIfIndex + " store=active");
            }
            RunCmd("netsh", "interface ipv4 delete route prefix=0.0.0.0/1 interface=\"NexVTun\" store=active");
            RunCmd("netsh", "interface ipv4 delete route prefix=128.0.0.0/1 interface=\"NexVTun\" store=active");
            RunCmd("netsh", "interface ipv6 delete route prefix=::/1 interface=\"NexVTun\" store=active");
            RunCmd("netsh", "interface ipv6 delete route prefix=8000::/1 interface=\"NexVTun\" store=active");

            foreach (string ip in activeBypassRoutes) {
                RunCmd("route", "delete " + ip + " mask 255.255.255.255");
            }
            activeBypassRoutes.Clear();
            activeTunIfIndex = -1;

            if (tunProc != null && !tunProc.HasExited) {
                try { tunProc.Kill(); } catch {}
            }
            tunProc = null;
            foreach (var p in Process.GetProcessesByName("tun2socks")) {
                try { p.Kill(); } catch {}
            }
        }

        static string StartTun(int socksPort, List<string> bypassIps, string physGw, int physIfIndex) {
            StopTun();
            string binDir = AppDomain.CurrentDomain.BaseDirectory;
            string tunExe = Path.Combine(binDir, "tun2socks.exe");
            if (!File.Exists(tunExe)) return "{\"ok\":false,\"error\":\"tun2socks.exe not found\"}";

            if (!string.IsNullOrEmpty(physGw) && physIfIndex > 0 && bypassIps != null) {
                foreach (string ip in bypassIps) {
                    IPAddress addr;
                    if (!string.IsNullOrWhiteSpace(ip) && IPAddress.TryParse(ip.Trim(), out addr) && addr.AddressFamily == AddressFamily.InterNetwork) {
                        RunCmd("route", "delete " + ip.Trim() + " mask 255.255.255.255");
                        RunCmd("route", "add " + ip.Trim() + " mask 255.255.255.255 " + physGw + " metric 1 if " + physIfIndex);
                        activeBypassRoutes.Add(ip.Trim());
                    }
                }
            }

            var psi = new ProcessStartInfo {
                FileName = tunExe,
                Arguments = "-device tun://NexVTun -proxy socks5://127.0.0.1:" + socksPort + " -mtu 1500 -tcp-auto-tuning -udp-timeout 120s -loglevel error",
                WorkingDirectory = binDir,
                CreateNoWindow = true,
                UseShellExecute = false,
                RedirectStandardError = true,
                RedirectStandardOutput = true
            };
            tunErr.Length = 0;
            tunProc = Process.Start(psi);
            tunProc.ErrorDataReceived += (s, e) => { if (e.Data != null) lock (tunErr) { if (tunErr.Length < 2000) tunErr.Append(e.Data).Append(' '); } };
            tunProc.OutputDataReceived += (s, e) => { if (e.Data != null) lock (tunErr) { if (tunErr.Length < 2000) tunErr.Append(e.Data).Append(' '); } };
            tunProc.BeginErrorReadLine();
            tunProc.BeginOutputReadLine();

            int tunIdx = -1;
            for (int i = 0; i < 200; i++) {
                if (tunProc.HasExited) {
                    int ec = tunProc.ExitCode;
                    Thread.Sleep(100);
                    string detail;
                    lock (tunErr) { detail = tunErr.ToString().Trim(); }
                    StopTun();
                    return "{\"ok\":false,\"error\":\"tun2socks exited (" + ec + ") " + JsonEsc(detail) + "\"}";
                }
                tunIdx = FindNexVTunIndex();
                if (tunIdx > 0) break;
                Thread.Sleep(45);
            }

            if (tunIdx <= 0) {
                StopTun();
                return "{\"ok\":false,\"error\":\"NexVTun adapter timeout\"}";
            }

            activeTunIfIndex = tunIdx;
            RunCmd("netsh", "interface ipv4 set subinterface " + tunIdx + " mtu=1500 store=active");
            RunCmd("netsh", "interface ipv6 set subinterface " + tunIdx + " mtu=1500 store=active");
            RunCmd("netsh", "interface ipv4 set address name=" + tunIdx + " source=static address=172.18.0.1 mask=255.255.255.252 gateway=none store=active");
            RunCmd("netsh", "interface ipv4 set dnsservers name=" + tunIdx + " source=static address=1.1.1.1 validate=no");
            RunCmd("netsh", "interface ipv4 add dnsservers name=" + tunIdx + " address=8.8.8.8 index=2 validate=no");
            RunCmd("netsh", "interface ipv4 add route prefix=0.0.0.0/1 interface=" + tunIdx + " metric=1 store=active");
            RunCmd("netsh", "interface ipv4 add route prefix=128.0.0.0/1 interface=" + tunIdx + " metric=1 store=active");
            RunCmd("netsh", "interface ipv6 add address interface=" + tunIdx + " address=fd00:18::1/64 store=active");
            RunCmd("netsh", "interface ipv6 add route prefix=::/1 interface=" + tunIdx + " metric=1 store=active");
            RunCmd("netsh", "interface ipv6 add route prefix=8000::/1 interface=" + tunIdx + " metric=1 store=active");

            return "{\"ok\":true,\"tunIfIndex\":" + tunIdx + "}";
        }

        // Minimal lightweight JSON field extractors (zero external dependencies)
        static string GetJsonString(string json, string key) {
            var m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*\"([^\"]*)\"");
            return m.Success ? m.Groups[1].Value : null;
        }
        static int GetJsonInt(string json, string key, int defVal) {
            var m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*(-?\\d+)");
            int v;
            return (m.Success && int.TryParse(m.Groups[1].Value, out v)) ? v : defVal;
        }
        static List<string> GetJsonStringArray(string json, string key) {
            var list = new List<string>();
            var m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*\\[([^\\]]*)\\]");
            if (m.Success) {
                foreach (Match sm in Regex.Matches(m.Groups[1].Value, "\"([^\"]+)\"")) {
                    list.Add(sm.Groups[1].Value);
                }
            }
            return list;
        }

        // Windows Internet Connection Sharing (HNetCfg.HNetShare). The hotspot is only usable
        // when ICS is actually sharing the internet-facing adapter (the Public side) to the
        // hotspot adapter (the Private side); Windows Mobile Hotspot on its own shares nothing.
        // In TUN mode the Public side is NexVTun, so hotspot traffic goes through the tunnel.
        static object IcsProps(Type hnetType, object hnet, object conn) {
            return hnetType.InvokeMember("NetConnectionProps", System.Reflection.BindingFlags.InvokeMethod, null, hnet, new object[] { conn });
        }
        static object IcsSharing(Type hnetType, object hnet, object conn) {
            return hnetType.InvokeMember("INetSharingConfigurationForINetConnection", System.Reflection.BindingFlags.InvokeMethod, null, hnet, new object[] { conn });
        }
        static object IcsGet(object target, string name) {
            return target.GetType().InvokeMember(name, System.Reflection.BindingFlags.GetProperty, null, target, null);
        }
        static void IcsCall(object target, string name, object[] args) {
            target.GetType().InvokeMember(name, System.Reflection.BindingFlags.InvokeMethod, null, target, args);
        }
        static object IcsFind(Type hnetType, object hnet, List<object> conns, string alias) {
            foreach (object conn in conns) {
                object props = IcsProps(hnetType, hnet, conn);
                object name = IcsGet(props, "Name");
                object dev = IcsGet(props, "DeviceName");
                string sName = name == null ? "" : name.ToString();
                string sDev = dev == null ? "" : dev.ToString();
                if (string.Equals(sName, alias, StringComparison.OrdinalIgnoreCase) || string.Equals(sDev, alias, StringComparison.OrdinalIgnoreCase)) return conn;
            }
            return null;
        }
        static bool IcsConfigure(Type hnetType, object hnet, object conn, int type) {
            try {
                object cfg = IcsSharing(hnetType, hnet, conn);
                bool enabled = Convert.ToBoolean(IcsGet(cfg, "SharingEnabled"));
                int current = enabled ? Convert.ToInt32(IcsGet(cfg, "SharingConnectionType")) : -1;
                if (!enabled || current != type) {
                    if (enabled) IcsCall(cfg, "DisableSharing", null);
                    IcsCall(cfg, "EnableSharing", new object[] { type });
                }
                // Windows can refuse (for example when the other side is already shared):
                // report what actually stuck instead of claiming success.
                object check = IcsSharing(hnetType, hnet, conn);
                return Convert.ToBoolean(IcsGet(check, "SharingEnabled")) && Convert.ToInt32(IcsGet(check, "SharingConnectionType")) == type;
            } catch { return false; }
        }

        static bool ConfigureIcs(string shareFromAlias, string shareToAlias, int mode) {
            Type hnetType = Type.GetTypeFromProgID("HNetCfg.HNetShare");
            if (hnetType == null) return false;
            if (mode != 0 && (string.IsNullOrEmpty(shareFromAlias) || string.IsNullOrEmpty(shareToAlias))) return false;
            object hnet = Activator.CreateInstance(hnetType);
            object every;
            try { every = hnetType.InvokeMember("EnumEveryConnection", System.Reflection.BindingFlags.InvokeMethod, null, hnet, null); }
            catch { return false; }
            var conns = new List<object>();
            foreach (object conn in (System.Collections.IEnumerable)every) conns.Add(conn);
            if (mode == 0) {
                // Turn sharing off on both sides (leaving a stale Public/Private share breaks
                // the hotspot after a reconnect or a switch between modes).
                bool off = true;
                foreach (object conn in conns) {
                    try {
                        object cfg = IcsSharing(hnetType, hnet, conn);
                        if (Convert.ToBoolean(IcsGet(cfg, "SharingEnabled"))) IcsCall(cfg, "DisableSharing", null);
                    } catch { off = false; }
                }
                return off;
            }
            object pub = IcsFind(hnetType, hnet, conns, shareFromAlias);
            object priv = IcsFind(hnetType, hnet, conns, shareToAlias);
            if (pub == null || priv == null || ReferenceEquals(pub, priv)) return false;
            bool a = IcsConfigure(hnetType, hnet, pub, 0);
            bool b = IcsConfigure(hnetType, hnet, priv, 1);
            return a && b;
        }

        // The physical adapter that currently carries the default route (real internet),
        // skipping the NexVTun adapter so TUN never becomes the ICS shared (Public) side.
        static string FindPhysicalInternetAlias() {
            string best = null;
            try {
                var r = new System.Diagnostics.ProcessStartInfo("powershell.exe",
                    "-NoProfile -NonInteractive -Command \"$r = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Where-Object { $_.InterfaceAlias -ne 'NexVTun' -and $_.NextHop -ne '0.0.0.0' } | Sort-Object { $_.RouteMetric + (Get-NetIPInterface -InterfaceIndex $_.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue).InterfaceMetric } | Select-Object -First 1; if ($r) { $r.InterfaceAlias }\"");
                r.CreateNoWindow = true; r.UseShellExecute = false; r.RedirectStandardOutput = true; r.RedirectStandardError = true;
                using (var p = System.Diagnostics.Process.Start(r)) {
                    string outText = p.StandardOutput.ReadToEnd();
                    p.WaitForExit(4000);
                    if (!string.IsNullOrWhiteSpace(outText)) best = outText.Trim();
                }
            } catch {}
            return best;
        }

        static void RunDaemon(int parentPid, string ctrlPath) {
            activeCtrlPath = ctrlPath;
            string token = Guid.NewGuid().ToString("N");
            var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            int port = ((IPEndPoint)listener.LocalEndpoint).Port;

            if (!string.IsNullOrEmpty(ctrlPath)) {
                string json = "{\"port\":" + port + ",\"token\":\"" + token + "\",\"pid\":" + Process.GetCurrentProcess().Id + "}";
                File.WriteAllText(ctrlPath, json, new UTF8Encoding(false));
            }

            try {
                while (true) {
                    if (parentPid > 0) {
                        try {
                            var p = Process.GetProcessById(parentPid);
                            if (p.HasExited) break;
                        } catch { break; }
                    }

                    if (listener.Pending()) {
                        using (TcpClient client = listener.AcceptTcpClient()) {
                            client.ReceiveTimeout = 3000;
                            using (var stream = client.GetStream())
                            using (var reader = new StreamReader(stream, Encoding.UTF8))
                            using (var writer = new StreamWriter(stream, new UTF8Encoding(false)) { AutoFlush = true }) {
                                string line = reader.ReadLine();
                                string resp = "{\"ok\":false,\"error\":\"invalid\"}";
                                if (!string.IsNullOrEmpty(line)) {
                                    string tok = GetJsonString(line, "token");
                                    string cmd = GetJsonString(line, "cmd");
                                    if (tok == token) {
                                        if (cmd == "ping") {
                                            bool tAlive = (tunProc != null && !tunProc.HasExited);
                                            resp = "{\"ok\":true,\"alive\":true,\"tunActive\":" + (tAlive ? "true" : "false") + ",\"killSwitchActive\":" + (killSwitchArmed ? "true" : "false") + "}";
                                        } else if (cmd == "start" || cmd == "start-tun") {
                                            int sp = GetJsonInt(line, "socksPort", 10808);
                                            var ips = GetJsonStringArray(line, "bypassIps");
                                            string gw = GetJsonString(line, "physGw");
                                            int ifIdx = GetJsonInt(line, "physIfIndex", 0);
                                            resp = StartTun(sp, ips, gw, ifIdx);
                                        } else if (cmd == "stop" || cmd == "stop-tun") {
                                            StopTun();
                                            resp = "{\"ok\":true}";
                                        } else if (cmd == "update-bypass") {
                                            var ips = GetJsonStringArray(line, "bypassIps");
                                            string gw = GetJsonString(line, "physGw");
                                            int ifIdx = GetJsonInt(line, "physIfIndex", 0);
                                            foreach (string oldIp in activeBypassRoutes) {
                                                RunCmd("route", "delete " + oldIp + " mask 255.255.255.255");
                                            }
                                            activeBypassRoutes.Clear();
                                            if (!string.IsNullOrEmpty(gw) && ifIdx > 0) {
                                                foreach (string ip in ips) {
                                                    IPAddress addr;
                                                    if (!string.IsNullOrWhiteSpace(ip) && IPAddress.TryParse(ip.Trim(), out addr) && addr.AddressFamily == AddressFamily.InterNetwork) {
                                                        RunCmd("route", "add " + ip.Trim() + " mask 255.255.255.255 " + gw + " metric 1 if " + ifIdx);
                                                        activeBypassRoutes.Add(ip.Trim());
                                                    }
                                                }
                                            }
                                            resp = "{\"ok\":true}";
                                        } else if (cmd == "arm-killswitch") {
                                            try {
                                                string xp = GetJsonString(line, "xray");
                                                ArmKillSwitch(xp == null ? null : Regex.Unescape(xp));
                                                resp = "{\"ok\":true}";
                                            } catch (Exception ex) {
                                                DisarmKillSwitch();
                                                resp = "{\"ok\":false,\"error\":\"" + JsonEsc(ex.Message) + "\"}";
                                            }
                                        } else if (cmd == "lan-firewall") {
                                            try {
                                                SetLanFirewall(GetJsonString(line, "open") == "1", GetJsonInt(line, "socksPort", 10808), GetJsonInt(line, "httpPort", 10809));
                                                resp = "{\"ok\":true}";
                                            } catch (Exception ex) {
                                                resp = "{\"ok\":false,\"error\":\"" + JsonEsc(ex.Message) + "\"}";
                                            }
                                        } else if (cmd == "forward") {
                                            // Enable/disable IP forwarding on the given adapters so hotspot
                                            // traffic can follow the routing table into the tunnel (TUN mode).
                                            var fAliases = GetJsonStringArray(line, "aliases");
                                            bool fwdOn = GetJsonString(line, "on") != "0";
                                            foreach (string alias in fAliases) {
                                                if (!string.IsNullOrWhiteSpace(alias)) {
                                                    RunCmd("netsh", "interface ipv4 set interface name=\"" + alias.Trim() + "\" forwarding=" + (fwdOn ? "enabled" : "disabled"));
                                                }
                                            }
                                            resp = "{\"ok\":true}";
                                        } else if (cmd == "ics") {
                                            try {
                                                string pub = GetJsonString(line, "public");
                                                string priv = GetJsonString(line, "private");
                                                int mode = GetJsonInt(line, "mode", 1);
                                                if (pub == "auto") pub = FindPhysicalInternetAlias();
                                                bool shared = ConfigureIcs(pub, priv, mode);
                                                resp = "{\"ok\":true,\"shared\":" + (shared ? "true" : "false") + "}";
                                            } catch (Exception ex) {
                                                resp = "{\"ok\":false,\"error\":\"" + JsonEsc(ex.Message) + "\"}";
                                            }
                                        } else if (cmd == "disarm-killswitch") {
                                            DisarmKillSwitch();
                                            resp = "{\"ok\":true}";
                                        } else if (cmd == "quit") {
                                            DisarmKillSwitch();
                                            StopTun();
                                            writer.WriteLine("{\"ok\":true}");
                                            break;
                                        }
                                    } else {
                                        resp = "{\"ok\":false,\"error\":\"unauthorized\"}";
                                    }
                                }
                                writer.WriteLine(resp);
                            }
                        }
                    } else {
                        Thread.Sleep(50);
                    }
                }
            } finally {
                DisarmKillSwitch();
                StopTun();
                try { listener.Stop(); } catch {}
                if (!string.IsNullOrEmpty(ctrlPath) && File.Exists(ctrlPath)) {
                    try { File.Delete(ctrlPath); } catch {}
                }
            }
        }
    }
}
