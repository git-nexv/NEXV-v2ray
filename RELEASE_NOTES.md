# NEXV Ray 3.4.0 — now on macOS

**Downloads**
- **Windows 10/11 (64-bit):** `NEXV-Ray-Setup-3.4.0.exe`
- **Mac with Apple silicon (M1/M2/M3/M4):** `NEXV-Ray-3.4.0-mac-arm64.dmg`
- **Mac with Intel:** `NEXV-Ray-3.4.0-mac-x64.dmg`

### What's new
- **NEXV Ray for macOS.** The same app and the same look: servers, subscriptions, real ping, routing, logs and in-app updates. It uses native macOS window buttons.
- macOS modes: **System Proxy** (set for every network service), **TUN** (whole device; asks for your Mac password once per connection) and **Manual**.
- The kill switch and hotspot sharing are Windows-only for now. On a Mac, use System Settings → General → Sharing → Internet Sharing.

### Opening the Mac app the first time
The app is not signed by Apple. After you drag it to Applications, **right-click NEXV Ray → Open → Open**. If macOS says the app is "damaged", run this in Terminal:
```
xattr -cr "/Applications/NEXV Ray.app"
```

Windows SmartScreen may warn because the installer is not code-signed: choose **More info → Run anyway**.
