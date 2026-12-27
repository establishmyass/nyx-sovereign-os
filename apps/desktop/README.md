# Nyx for Linux, Windows and macOS

Nyx in a window of her own. It shows the same screens as the browser, from your own server, and adds:

- a tray icon, and a window that only hides when you close it, so her questions still reach you
- a shortcut that opens and hides her from any program: `Ctrl + Alt + N`, which you can change in the settings
- alerts of your desktop when she needs your answer or has finished one
- the microphone for dictation and voice calls
- a switch that lets her use the apps on this computer, if you want that

## Install

Open `https://your-domain/download` or the [releases on GitHub](https://github.com/establishmyass/nyx-sovereign-os/releases). Check the download against `SHA256SUMS.txt`. Desktop files lack publisher signatures. You can use Nyx in the browser if you prefer, or if there is no package for your computer yet.

**Windows** offers an installer ending in `-windows-x64-setup.exe` for your user account, and a portable `.zip`. Windows cannot verify the publisher. If installation is blocked, use Nyx in your browser.

**macOS** offers a `.dmg` for Apple silicon and another for Intel. These packages have no Apple developer signature. If macOS blocks the app, use Nyx in your browser.

**Debian and Ubuntu** have a `.deb` package. After checking the checksum, open the package with your software installer. **Portable Linux** users can keep the `.AppImage` in a permanent folder, allow execution with `chmod +x nyx-desktop-*-linux-amd64.AppImage`, then launch it. On systems without FUSE, use `./nyx-desktop-*-linux-amd64.AppImage --appimage-extract-and-run`. If the browser sandbox is unavailable, use the web app. When moving the file, turn “Start with the computer” off and back on to update its path.

To build it yourself, on the system you want it for (Windows needs Inno Setup 6, Linux needs curl, dpkg-deb and squashfs-tools):

```bash
cd apps/desktop
pnpm install
pnpm package     # the files are in out/
pnpm start       # or run it without packaging
```

The first start asks for the public address from the download page. It has to start with `https://`, unless Nyx runs on the same computer (`localhost:3080`). Sign in as on any other device. To create the first sign-in on a new server, check the domain before pasting the private link into the **Private link** field. Keep it out of the address field and chats.

## Good to know

- **Signing:** without the warnings, the Windows app needs a code signing certificate (or Azure Artifact Signing), and the macOS app needs a paid Apple Developer account, a Developer ID certificate and notarization.
- **Tested by GitHub:** each app is installed there, connects to a server, signs in and shows the chat. The Mac app for Intel is only built.
- **Wayland:** the desktop may ask whether Nyx may use the shortcut. Where it can't, set a shortcut in the system settings that runs `nyx-desktop --toggle`.
- **No tray icon in GNOME:** it needs the AppIndicator extension. Without it, the shortcut or starting Nyx again opens the window.
- **Reading aloud** on Linux uses the voices of `speech-dispatcher`. Without one, choose the voice from your server under Settings, Voice.
- **Updates:** the screens come from your server, so they are always current. The app itself updates only when you install a newer file.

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

The app opens the line to your server, and nothing on this computer listens. This feature needs an unlocked system keyring. On Linux, use GNOME Keyring with libsecret or KWallet. Chat works without a keyring.

Before sending the six digits, Nyx checks that the system can protect and read back a key. If the check fails, unlock or enable the keyring and try again. The app saves only encrypted keys for new connections. If the keyring locks while the server is answering, the digits may already be used. Remove the new computer on your server before pairing again.

When a saved key is locked, Nyx keeps it and retries every 15 seconds. Older versions may have saved a key as plain text. The app tells you when it finds one it cannot protect. It leaves the original record in place and waits until it can save the encrypted copy before reconnecting.

## How it stays safe

The pages run in a sandbox without access to this computer. They can use only the few calls in `src/preload.cjs`, and the app checks each time that the call comes from your server. Only your server opens in the window. Web and mail links open in your browser, and any other link is ignored. The microphone is allowed for your server alone, the camera and your location for nobody.
