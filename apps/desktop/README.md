# Nyx for Linux, Windows and macOS

The desktop client connects to your own Nyx server. It includes a tray icon, a configurable shortcut (`Ctrl + Alt + N`), desktop notifications, dictation and voice calls. Closing the window keeps the client running in the tray. You can also pair this computer to use selected applications from another device.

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

- **Conversations** stay with each bot. The app starts with the main bot. Reopening the window from the tray or using the global shortcut preserves the current view and draft.
- **Signing:** without the warnings, the Windows app needs a code signing certificate (or Azure Artifact Signing), and the macOS app needs a paid Apple Developer account, a Developer ID certificate and notarization.
- **Tested by GitHub:** each app is installed there, connects to a server, signs in and shows the chat. The Mac app for Intel is only built.
- **Wayland:** the desktop may ask whether Nyx may use the shortcut. Where it can't, set a shortcut in the system settings that runs `nyx-desktop --toggle`.
- **No tray icon in GNOME:** it needs the AppIndicator extension. Without it, the shortcut or starting Nyx again opens the window.
- **Reading aloud** uses the configured voice service. On Linux, `speech-dispatcher` provides a fallback.
- **[Direct voice calls](../../docs/realtime.md)** use microphone audio while the app is visible, and support native screen sharing after choosing a window or display in the confirmation dialog (video only, no system audio). Hiding or minimizing the window ends the call and stops capture. **Open in browser** remains available if you prefer a separate browser session.
- **Updates:** the screens come from your server, so they are always current. The app itself updates only when you install a newer file.

## Pair a computer

1. Sign in to the same server in the desktop app and on your phone. On the phone, go to **Settings → Computers → Connect a computer**. Keep the six-digit code open. It expires in ten minutes and works once.
2. In the desktop app, go to **Settings → Computers → Enter pairing code**. Enter the code and confirm the server address in the native dialog. Alternatively choose **Connect this computer** on the desktop to pair directly.
3. Wait for **Connected** on both devices. If the app reports a missing permission, grant it locally and follow the instructions shown. If the server accepts the code but stays offline, check WebSocket support on the reverse proxy.
4. Select the computer on your phone. **Start a task** opens a draft for you to complete. **Start voice task** opens a voice call. For each session, review the requested apps and time limit.

The desktop client enforces the [app and time limits](src/computer/README.md) locally. Moving the mouse or pressing a key takes over. **Resume control** returns control to Nyx. Press Escape twice or select **Stop session** to end the session. **Disconnect this computer** ends the session and removes the saved key. From your phone you can also select the computer and choose **Remove**.

**Linux** requires `at-spi2-core`, a supported desktop, and an unlocked keyring. On X11 a running window manager and XTEST and XInput 2 support are required. Nyx can capture the apps you approve.

**GNOME on Wayland** supports keyboard input and actions exposed by accessibility services. Screenshots and mouse input are unavailable. GNOME displays its own indicator and Nyx displays a notification in place of the frame.

- When GNOME prompts for keyboard use, select **Allow Remote Interaction** and **Share** for the session. Restart Nyx to request access again after a denial.
- If Nyx cannot detect your local input to allow immediate takeover, control stays unavailable. Try X11 or consult your administrator. Granting system-wide input access would let other applications read your keystrokes.

**macOS** may require Accessibility, Input Monitoring and Screen Recording under System Settings → Privacy & Security. System prompts may recur after updates.

**Windows** does not allow Nyx to control apps running as administrator.

The app opens the line to your server, and nothing on this computer listens. This feature needs an unlocked system keyring. On Linux, use GNOME Keyring with libsecret or KWallet. Chat works without a keyring.

Nyx protects the pairing key, server address and computer ID together using the system keyring. Older keys are migrated with the server and computer ID already in your settings. Check that address before upgrading. If a protected pairing no longer matches, disconnect and pair again. Changing servers closes old notifications and connections and clears the app’s local browser data, including cookies and HTTP credentials.

Before sending the six digits, Nyx checks that the system can protect and read back a key. If the check fails, unlock or enable the keyring and try again. The app saves only encrypted keys for new connections. If the keyring locks while the server is answering, the digits may already be used. Remove the new computer on your server before pairing again.

When a saved key is locked, Nyx keeps it and retries every 15 seconds. Older versions may have saved a key as plain text. The app tells you when it finds one it cannot protect. It leaves the original record in place and waits until it can save the encrypted copy before reconnecting.

## How it stays safe

The pages run in a sandbox without access to this computer. They can use only the few calls in `src/preload.cjs`, and the app checks each time that the call comes from your server. Only your server opens in the window. Web and mail links open in your browser, and any other link is ignored. The microphone is allowed for your server alone, the camera and your location for nobody.
