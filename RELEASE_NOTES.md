# NEXV Ray 3.5.1

**Downloads**
- **Windows 10/11 (64-bit):** `NEXV-Ray-Setup-3.5.1.exe`
- **Mac with Apple silicon (M1–M4):** `NEXV-Ray-3.5.1-mac-arm64.zip`
- **Mac with Intel:** `NEXV-Ray-3.5.1-mac-x64.zip`

### What's new
- macOS: TUN mode now uses public DNS and carries IPv6, to fix apps such as WhatsApp and Instagram. It asks for your password once more after this update.
- macOS: new Hotspot section in Settings. It shares the NEXV Ray proxy with other devices and helps you turn on macOS Internet Sharing.
- macOS: TUN mode asks for your password only once, the first time you use it (and again only if an update changes the TUN helper).
- To remove the TUN helper: `sudo rm -rf /Library/NEXVRay /etc/sudoers.d/nexv-ray`

### Opening the Mac app the first time
1. Double-click the zip and drag **NEXV Ray** into **Applications**.
2. Open it. When macOS says it "could not verify" the app, press **Done**.
3. Go to **System Settings → Privacy & Security**, scroll down and press **Open Anyway** next to NEXV Ray, then confirm.

This is needed only once, because the app is not notarized by Apple.

Windows SmartScreen may warn because the installer is not code-signed: choose **More info → Run anyway**.
