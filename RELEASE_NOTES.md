# NEXV Ray 3.5.2

**Downloads**
- **Windows 10/11 (64-bit):** `NEXV-Ray-Setup-3.5.2.exe`
- **Mac with Apple silicon (M1–M4):** `NEXV-Ray-3.5.2-mac-arm64.zip`
- **Mac with Intel:** `NEXV-Ray-3.5.2-mac-x64.zip`

### What's new
- Darker surfaces, native Mac window controls and a compact layout for split screen.
- Menus stay inside the window and close when resizing.
- Personal Hotspot on macOS lets you copy the proxy address. Enable Internet Sharing in System Settings and configure the proxy on each device.
- TUN verifies setup after authorization and avoids repeated prompts if verification fails. First use or a changed helper may require administrator approval.
- To remove the TUN helper: `sudo rm -rf /Library/NEXVRay /etc/sudoers.d/nexv-ray`

### Opening the Mac app the first time
1. Double-click the zip and drag **NEXV Ray** into **Applications**.
2. Open it. When macOS says it "could not verify" the app, press **Done**.
3. Go to **System Settings → Privacy & Security**, scroll down and press **Open Anyway** next to NEXV Ray, then confirm.

This is needed only once, because the app is not notarized by Apple.

Windows SmartScreen may warn because the installer is not code-signed: choose **More info → Run anyway**.
