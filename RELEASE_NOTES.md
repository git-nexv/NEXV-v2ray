## NEXV Ray 3.2.1 for Windows

**Download:** `NEXV-Ray-Setup-3.2.1.exe` below, then run it. Windows 10 and 11 (64-bit).

### What's new
- **Hotspot sharing fixed:** turning the hotspot on now reconnects the tunnel so the local proxy listens on the LAN. Before, Xray kept listening on `127.0.0.1` only, so phones on the hotspot could not reach the proxy at all.
- **Hotspot proxy firewall:** the inbound rule now also covers UDP (SOCKS5 UDP associate) for hotspot devices, and is limited to the local network instead of every address.
- **Firewall cleanup:** the proxy rule is removed on disconnect, on helper shutdown and on quit, so the local proxy ports are no longer left open after NEXV Ray closes.
- **Hotspot address:** the address shown for devices is read from the network adapter instead of always assuming `192.168.137.1`.
- Settings no longer reconnect twice when the hotspot is toggled.

Windows SmartScreen may warn because the installer is not code-signed: choose **More info → Run anyway**.
