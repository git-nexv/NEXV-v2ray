## NEXV Ray 3.3.2 for Windows

**Download:** `NEXV-Ray-Setup-3.3.2.exe` below, then run it. Windows 10 and 11 (64-bit).

### What's new
- **Hotspot internet fixed.** The hotspot turned on and devices got an IP address, but no internet: Windows Mobile Hotspot alone does not share anything. NEXV Ray now also configures Windows Internet Connection Sharing between the right pair of adapters, so devices actually get online.
- **The VPN now covers hotspot devices in TUN mode.** This was the core bug: ICS was sharing the physical internet adapter, so phones on the hotspot got the raw internet — connected, but silently bypassing the VPN. In TUN mode the share now points at the tunnel adapter (NexVTun), so hotspot traffic is NATted through the tunnel like the PC's own traffic. It is re-asserted on every connect, so it survives reconnects and server switches.
- **Robust hotspot start.** If Windows' "internet connection profile" was momentarily missing (right after a reconnect, on metered links), hotspot start failed with a "cannot share" error; the script now falls back through every connection profile. The hotspot gateway address is read from the actual Wi-Fi Direct adapter instead of assuming 192.168.137.1.
- **Honest cleanup.** Turning the hotspot off (or quitting NEXV Ray) now disables the ICS share and removes the firewall rules, so nothing is left behind.

Windows SmartScreen may warn because the installer is not code-signed: choose **More info → Run anyway**.
