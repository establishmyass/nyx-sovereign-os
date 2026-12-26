# Nyx for Linux, Windows and macOS

Nyx in a window of her own. It shows the same screens as the browser, from your own server, and adds:

- a tray icon, and a window that only hides when you close it, so her questions still reach you
- a shortcut that opens and hides her from any program: `Ctrl + Alt + N`, which you can change in the settings
- alerts of your desktop when she needs your answer or has finished one
- the microphone for dictation and voice calls

## Install

Every [release on GitHub](https://github.com/establishmyass/nyx-sovereign-os/releases) has the files, and `SHA256SUMS.txt` with their checksums. When there is no release yet, or you want something newer, take them from the checks: `nyx-desktop-linux` and `nyx-desktop-windows` from a run of CI, and `nyx-desktop-mac` from the newest run under Actions, Mac app. You can start that one by hand. Or build the app yourself, as below.

**Windows:** start `nyx-desktop-1.0.0-windows-x64-setup.exe`. It installs for you alone, without administrator rights. Windows warns that it doesn't know the maker, because the app isn't signed: choose "More info", then "Run anyway". The `.zip` runs from any folder without installing.

**macOS:** open the `.dmg` for your Mac (Apple silicon or Intel) and drag Nyx to Applications. The app isn't signed with an Apple account, so macOS refuses the first start. Open System Settings, Privacy & Security, scroll down and choose "Open Anyway".

**Debian and Ubuntu:** `sudo apt install ./nyx-desktop-1.0.0-linux-amd64.deb`, then start Nyx from your programs. **Other Linux:** unpack the `.tar.gz` and start `Nyx/nyx-desktop`. If it says that the sandbox isn't set up, run `sudo chown root:root Nyx/chrome-sandbox && sudo chmod 4755 Nyx/chrome-sandbox` once.

To build it yourself, on the system you want it for (Windows also needs Inno Setup 6):

```bash
cd apps/desktop
pnpm install
pnpm package     # the files are in out/
pnpm start       # or run it without packaging
```

The first start asks for the address of your server. It has to start with `https://`, unless Nyx runs on the same computer (`localhost:3080`). Then you sign in as on every other device.

## Good to know

- **Signing:** without the warnings, the Windows app needs a code signing certificate (or Azure Artifact Signing), and the macOS app needs a paid Apple Developer account, a Developer ID certificate and notarization.
- **Tested by GitHub:** each app is installed there, connects to a server, signs in and shows the chat. The Mac app for Intel is only built.
- **Wayland:** the desktop may ask whether Nyx may use the shortcut. Where it can't, set a shortcut in the system settings that runs `nyx-desktop --toggle`.
- **No tray icon in GNOME:** it needs the AppIndicator extension. Without it, the shortcut or starting Nyx again opens the window.
- **Reading aloud** on Linux uses the voices of `speech-dispatcher`. Without one, choose the voice from your server under Settings, Voice.
- **Updates:** the screens come from your server, so they are always current. The app itself updates only when you install a newer file.

## How it stays safe

The pages run in a sandbox without access to this computer. They can use only the five calls in `src/preload.cjs`, and the app checks each time that the call comes from your server. Only your server opens in the window. Web and mail links open in your browser, and any other link is ignored. The microphone is allowed for your server alone, the camera and your location for nobody.
