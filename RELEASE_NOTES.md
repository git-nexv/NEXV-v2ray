# NEXV Ray 3.6.2

**Downloads**
- **Windows 10/11 (64-bit):** `NEXV-Ray-Setup-3.6.2.exe`
- **Mac with Apple silicon (M1–M4):** `NEXV-Ray-3.6.2-mac-arm64.zip`
- **Mac with Intel:** `NEXV-Ray-3.6.2-mac-x64.zip`

### What's new
The Mac build now uses Electron 43.10.1. Install the matching .pkg in Applications.

On macOS, Dock Quit and Command-Q now use one shutdown path. NEXV Ray disconnects, handles pending updates, and exits directly without requesting Quit a second time.

Automatic updates check on launch and every six hours. Verified updates install on a normal quit without relaunching, or immediately with Restart & Update. The app must be in a writable Applications folder.

### Installing on Mac
Quit all older copies. Open the extracted app and choose Install in Applications if prompted. Confirm replacement of the previous copy. Profiles and settings are stored separately. This build is not notarized by Apple.

Windows SmartScreen may warn because the installer is not code-signed: choose **More info → Run anyway**.
