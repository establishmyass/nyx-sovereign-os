# Nyx for Linux

Nyx in a window of her own. It shows the same screens as the browser, from your own server, and adds:

- a tray icon, and a window that only hides when you close it, so her questions still reach you
- a shortcut that opens and hides her from any program: `Ctrl + Alt + N`, which you can change under Devices
- alerts of your desktop when she needs your answer or has finished one
- the microphone for dictation and voice calls

## Install

Debian and Ubuntu: `sudo apt install ./nyx-desktop-1.0.0-linux-amd64.deb`, then start Nyx from your programs. Others: unpack the `.tar.gz` and start `Nyx/nyx-desktop`. If it says that the sandbox isn't set up, run `sudo chown root:root Nyx/chrome-sandbox && sudo chmod 4755 Nyx/chrome-sandbox` once.

You get both files from the "desktop" check of a pull request on GitHub, or build them yourself on Linux:

```bash
cd apps/desktop
pnpm install
pnpm package     # the files are in out/
pnpm start       # or run it without packaging
```

The first start asks for the address of your server. It has to start with `https://`, unless Nyx runs on the same computer (`localhost:3080`). Then you sign in as on every other device.

## Good to know

- **Wayland:** the desktop may ask whether Nyx may use the shortcut. Where it can't, set a shortcut in the system settings that runs `nyx-desktop --toggle`.
- **No tray icon in GNOME:** it needs the AppIndicator extension. Without it, the shortcut or starting Nyx again opens the window.
- **Reading aloud** uses the voices of `speech-dispatcher`. Without one, choose the voice from your server under Nyx, Voice.
- **Updates:** the screens come from your server, so they are always current. The app itself updates only when you install a newer file.

## How it stays safe

The pages run in a sandbox without access to this computer. They can use only the five calls in `src/preload.cjs`, and the app checks each time that the call comes from your server. Only your server opens in the window. Web and mail links open in your browser, and any other link is ignored. The microphone is allowed for your server alone, the camera and your location for nobody.
