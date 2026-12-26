# NEXV Ray

A V2Ray / Xray client for Windows with a clean, macOS-style interface. Import share links or subscriptions, pick a server, and connect with one tap — through the Windows system proxy or a TUN adapter that covers every app.

[![Download NEXV Ray for Windows](https://img.shields.io/badge/Download-Windows%20Installer-0a84ff?style=for-the-badge&logo=windows)](https://github.com/git-nexv/NEXV-v2ray/releases/latest/download/NEXV-Ray-Setup-3.3.3.exe)

## Features

- **One-tap connect** with live upload/download speed, session duration and real latency through the tunnel.
- **Three connection modes**
  - *System Proxy* — sets the Windows proxy for browsers and most apps; restored on disconnect, or on next launch after a crash.
  - *TUN* — routes the whole device through a Wintun adapter (asks for administrator permission once per session). Optional kill switch.
  - *Manual* — only runs the local SOCKS5 (`127.0.0.1:10808`) and HTTP (`127.0.0.1:10809`) proxies.
- **Protocols**: VLESS (TCP, WebSocket, gRPC, XHTTP, HTTPUpgrade, HTTP/2; TLS and REALITY), VMess, Trojan, Shadowsocks, and full Xray JSON configs.
- **Subscriptions** with data usage and expiry (from the `subscription-userinfo` header), provider name, manual and automatic updates.
- **Routing**: Global, Bypass Iran (geosite/geoip), or Direct, plus custom Direct / Proxy / Block rules and ad blocking.
- **Hotspot:** Settings → Hotspot turns on Windows Mobile Hotspot, configures Windows Internet Connection Sharing, and opens the local proxy to devices on it. In TUN mode the tunnel is shared with the hotspot through two independent paths (ICS on the tunnel adapter, and Mobile Hotspot's own NAT re-anchored to the tunnel profile), so devices on the hotspot use the VPN automatically; in System Proxy / Manual mode, set the address it shows as the proxy on each device.
- **Hotspot on macOS:** Settings → Hotspot opens the local proxy to other devices and shows the address to use. A Wi-Fi hotspot needs macOS Internet Sharing (System Settings), with the Mac's internet coming from Ethernet or USB.
- Import from the clipboard (`Ctrl+V`), from a file, or through `nexv://import/<link>` links.
- TCP latency test for every server, notification-area menu, launch at login, light/dark themes and Mica on Windows 11.

NEXV Ray does not provide servers. You need a working link or subscription from your provider.

## Build

```sh
npm ci
npm test            # parser and config tests
npm start           # run in development
npm run build       # Windows only: downloads Xray, tun2socks and Wintun, compiles nex-helper, builds the installer
```

`npm run build` writes `dist/NEXV-Ray-Setup-3.3.3.exe`. Binaries already present in `assets/bin` are reused. ## Releases

The workflow in `docs/release-workflow.yml` builds the installer on a Windows runner and publishes it as the GitHub Release `v<version>` (from `package.json`). Copy it to `.github/workflows/release.yml` in the repository to enable it; every push to `main` then rebuilds and updates the release for the current version.

## Layout

| Path | Purpose |
| --- | --- |
| `main.js` | Electron main process: core lifecycle, tray, subscriptions, IPC |
| `lib/parser.js` | Share-link and subscription parsing |
| `lib/xray-config.js` | Xray config generation (routing, stats API, TUN interface binding) |
| `lib/windows.js` | System proxy, elevated TUN/kill-switch helper, default route detection |
| `renderer/` | User interface |
| `scripts/nex-helper.cs` | Native helper for TUN routes, proxy refresh and the firewall kill switch |
