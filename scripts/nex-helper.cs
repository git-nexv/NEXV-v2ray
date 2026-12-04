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

        static void ArmKillSwitch(IEnumerable<string> bypassIps, bool enabled) {
            dynamic policy = GetFwPolicy();
            RemoveRule(policy, KS_RULE_V4);
            RemoveRule(policy, KS_RULE_V6);

            Type ruleType = Type.GetTypeFromProgID("HNetCfg.FWRule");

            // Rule 1: Block ALL outbound public IPv4 (except bypassIps) from any non-NexVTun local IP
            dynamic r4 = Activator.CreateInstance(ruleType);
            r4.Name = KS_RULE_V4;
            r4.Grouping = KS_GROUP;
            r4.Direction = 2; // NET_FW_RULE_DIR_OUT
            r4.Action = 0;    // NET_FW_ACTION_BLOCK
            r4.Profiles = 0x7FFFFFFF; // ALL
            r4.LocalAddresses = "1.0.0.0-172.17.255.255,172.18.0.4-223.255.255.255";
            r4.RemoteAddresses = BuildKillSwitchV4RemoteRanges(bypassIps);
            r4.Enabled = enabled;
            policy.Rules.Add(r4);

            // Rule 2: Block ALL public IPv6 (2000::/3) outside NexVTun (which uses ULA fd00:18::1)
            dynamic r6 = Activator.CreateInstance(ruleType);
            r6.Name = KS_RULE_V6;
            r6.Grouping = KS_GROUP;
            r6.Direction = 2;
            r6.Action = 0;
            r6.Profiles = 0x7FFFFFFF;
            r6.LocalAddresses = "2000::/3";
            r6.RemoteAddresses = "2000::/3";
            r6.Enabled = enabled;
            policy.Rules.Add(r6);

            if (enabled) killSwitchArmed = true;
        }

        static void DisarmKillSwitch() {
            try {
                dynamic policy = GetFwPolicy();
                RemoveRule(policy, KS_RULE_V4);
                RemoveRule(policy, KS_RULE_V6);
            } catch {}
            killSwitchArmed = false;
        }

        static void TestFirewallRule() {
            ArmKillSwitch(new[] { "1.2.3.4" }, false);
            DisarmKillSwitch();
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
                Arguments = "-d tun://NexVTun -p socks5://127.0.0.1:" + socksPort + " --mtu 1500 --tcp-auto-tuning --udp-timeout 120s --loglevel silent",
                WorkingDirectory = binDir,
                CreateNoWindow = true,
                UseShellExecute = false
            };
            tunProc = Process.Start(psi);

            int tunIdx = -1;
            for (int i = 0; i < 80; i++) {
                if (tunProc.HasExited) {
                    int ec = tunProc.ExitCode;
                    StopTun();
                    return "{\"ok\":false,\"error\":\"tun2socks exited (" + ec + ")\"}";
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
                                            var ips = GetJsonStringArray(line, "bypassIps");
                                            ArmKillSwitch(ips, true);
                                            resp = "{\"ok\":true}";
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
