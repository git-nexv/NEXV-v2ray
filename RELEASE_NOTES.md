# NEXV Ray 3.3.3

**Download:** `NEXV-Ray-Setup-3.3.3.exe` below, then run it. Windows 10 and 11 (64-bit).

### What's new
- **Hotspot VPN sharing now has two independent paths.** Until now the tunnel was shared with the hotspot only through Windows ICS — and when Windows refused, devices silently fell back to the raw internet (connected, but not through the VPN). Now there is a second, independent path: Windows Mobile Hotspot's own tethering NAT is re-anchored to the tunnel's connection profile (the hotspot restarts for a moment), so hotspot devices go through the VPN even when ICS refuses. IP forwarding is enabled on the tunnel and hotspot adapters as well, so forwarded traffic can follow the routing table into the tunnel.
- **No more false "shared" reports.** The ICS fallback script used to report success whenever it ran at all, even when Windows had refused the share. It now verifies what actually stuck and writes the result where the app can read it; the Settings note tells you honestly whether hotspot devices are using the VPN or only your normal internet.
- Clean shutdown: turning the hotspot off now also removes the IP-forwarding setting it had enabled.

Windows SmartScreen may warn because the installer is not code-signed: choose **More info → Run anyway**.
