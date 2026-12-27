# Nyx for Linux, Windows and macOS

Nyx in a window of her own. It shows the same screens as the browser, from your own server, and adds:

- a tray icon, and a window that only hides when you close it, so her questions still reach you
- a shortcut that opens and hides her from any program: `Ctrl + Alt + N`, which you can change in the settings
- alerts of your desktop when she needs your answer or has finished one
- the microphone for dictation and voice calls
- a switch that lets her use the apps on this computer, if you want that

## Install

You get the files from the checks on GitHub: `nyx-desktop-linux` and `nyx-desktop-windows` from a pull request, and `nyx-desktop-mac` from the newest run under Actions, Mac app. You can start that one by hand.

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

## Tauri 2 Native Host & Local Companion (`src-tauri/`)

In addition to the Electron wrapper above, `apps/desktop/src-tauri/` provides the native Tauri 2 Rust desktop host with system tray integration, transparent companion overlay window, and the Local Companion Daemon state machine (immediate physical human yield and 600ms double-`Escape` emergency stop).

```bash
# Run Rust companion unit tests
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml

# Build a release binary and native installer (Linux requires libwebkit2gtk-4.1-dev, libayatana-appindicator3-dev, librsvg2-dev, patchelf)
npx @tauri-apps/cli build --bundles deb
```

Cross-platform release builds are configured in `.github/workflows/desktop-release.yml`.

## Let her use this computer

It is off until you turn it on under Settings and type the six digits that Nyx shows under **Connections, Connect a computer**. The app asks you once more in a window of its own. When something is missing, such as a permission of your system, the switch says what. You see the switch only where the app has a driver for your system.

She asks each time which apps she may use and for how long. While she does, a frame stands around the screen. Move the mouse or press a key to take over, and press Escape twice to stop her. The app itself makes sure of that, whatever the server says: [how it is built](src/computer/README.md).

**On Linux** it works on X11 with every desktop that has a window manager, and on Wayland in GNOME. It needs the package `at-spi2-core`, which most desktops have. With X11 she can also look at pictures of the apps that you allowed.

GNOME on Wayland is stricter, and so a few things are different there:

- Nyx has to notice your mouse and keyboard, or you couldn't take over. Only members of the group `input` can do that: `sudo usermod -aG input $USER`, then sign out and in again. Know what you allow with it: every program that you run can then read the keyboard, as on X11.
- GNOME asks once whether Nyx may use the keyboard. Turn on "Allow Remote Interaction" and choose "Share". While she is at it, GNOME shows its orange sign at the top, which also stops her.
- No program can draw over the others, so there is no frame. A message says that she is at it, and it stays until she is done.
- She gets no pictures and has no mouse. She presses what a program offers by name, and uses the keys for the rest.

**On macOS and Windows:**

- **macOS** asks you to allow Nyx under System Settings, Privacy & Security: Accessibility, Input Monitoring, and Screen Recording for pictures of the screen. Because the app isn't signed, macOS asks again after each new version.
- **Windows** asks for nothing. She can't use programs that run as administrator.

The app opens the line to your server, and nothing on this computer listens. The key for it lies in the settings of the app, sealed by your system where it can do that.

## How it stays safe

The pages run in a sandbox without access to this computer. They can use only the few calls in `src/preload.cjs`, and the app checks each time that the call comes from your server. Only your server opens in the window. Web and mail links open in your browser, and any other link is ignored. The microphone is allowed for your server alone, the camera and your location for nobody.
