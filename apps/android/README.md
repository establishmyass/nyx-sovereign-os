# Nyx for Android

Nyx as an app of her own on your phone. It shows the same screens as the browser, from your own server, and adds what a web page on a phone can't do by itself. Everything new on her server is in the app at once.

## Install it

You need a server with a **domain** and https, as in the [setup guide](../../deploy/vps/README.md). If you can open Nyx in your phone's browser at `https://…`, the app works too.

1. Run `nyx update` on your server once, so that it can send alerts to the app.
2. Open `https://your-domain/download` or scan the public QR code from `nyx link`. Look for the signed `nyx-android.apk` from [GitHub Releases](https://github.com/establishmyass/nyx-sovereign-os/releases). Check its SHA-256 against the published checksum. If no signed APK is available, open Nyx in the browser.
3. The APK installs outside the Play Store. Android may ask whether your browser or file app may install packages. If you see a security warning or cannot verify the download, use the web app.
4. Open Nyx, enter the public server address from the download page and sign in. To create the first sign-in here, check the server domain before pasting the private link in the **Private link** field. Keep it out of the server address field and chats.

It needs Android 10 or newer, and a current "Android System WebView" from the Play Store.

**No domain yet?** Then your phone can't reach her. Set one first. The app opens nothing without encryption, and there is no way to skip a wrong certificate.

## What it adds

- **Alerts that need nobody else.** Your phone keeps a quiet line to your server and shows her questions on the lock screen, with Approve and Deny. Approve asks you to unlock the phone first.
- **Voice:** dictation, calls and reading aloud, also with the phone's own voice and speech service. Hold the Nyx icon on your home screen and press **Talk** to call her at once.
- **Files:** photos, camera and documents into a message, and everything she makes saved where you want it.
- **Share to Nyx** from other apps. Nothing is sent before you press send.
- **App settings:** hold the Nyx icon on your home screen. There you turn alerts on or off, send a test, or change the server.

## Alerts, and why there is a standing notice

Web pages on Android get alerts through Google's push service. Android gives that only to browsers. An app would need an account and a project at Google for it, and every alert would pass through Google. So this app keeps a line to your server open by itself.

- Android wants a standing notice for that. You can hide it alone: hold it, and turn off "Connection to your server". The alerts stay.
- Allow Nyx to **run in the background** when Android asks. Without it, alerts can wait until you pick up the phone.
- Phones from Xiaomi, Huawei, Oppo, Vivo, OnePlus and Samsung sometimes stop such apps anyway. If alerts stop coming, set the battery use of Nyx to "unrestricted", and allow "autostart" where the phone has it.
- After a lost connection the phone asks for what it missed in the last four hours.

## How it stays safe

- Only the owner's own server opens in the app. Every other link opens in the browser, and only when you tap it.
- Only the page of that one address gets what the app adds. Frames inside the page and other sites get nothing (`WebViewCompat.addWebMessageListener` with one allowed origin).
- No connection without encryption, and only certificates that Android itself trusts (`res/xml/only_https.xml`).
- The sign-in is the same as everywhere: password and code, and a key of its own for this phone. You can remove the phone in her list of devices, and it is cut off within seconds. The key goes into no backup.
- The app can't read the files of the phone. You pick each one in Android's own window. It asks for the microphone at the first dictation, and for notifications when you turn on alerts. It can't use the camera itself or your location.
- One library: `androidx.webkit`, from Android.

Speech to text goes to your server when you gave her a speech service. If not, the phone's own service does it, and on most phones that is Google's. Chrome does the same.

## Build it

GitHub does it for every change that touches the app, in `.github/workflows/android.yml`. On your own computer you need JDK 17 or newer, the Android SDK with platform 36, and Gradle 9.6 or newer:

```bash
cd apps/android
gradle assembleRelease testReleaseUnitTest lintRelease
```

`tests/check.mjs` uses the finished app on a virtual phone: first screen, wrong addresses and certificates, sign-in, chat, dark and light, turning, back, alerts with an answer, a lost line, microphone, files, sharing and leaving. It runs on Android 13 and 16. Not tested there: a real phone, how long the battery lasts, the battery rules of single makers, and real speech.

## Your own signing key

Android knows an app by the key that signed it, and lets a newer file replace it only when the key is the same.

**Without a key of yours, the files from GitHub are signed with a test key.** Each test build makes a new one and throws it away. Publication requires the permanent signing key and stops if it is missing. So a newer test file doesn't install over an older one: uninstall Nyx first, then install and sign in again. Your chats are on the server, so nothing is lost.

With a key of your own, updates install over the old app. Make it once, on your own computer:

```bash
keytool -genkeypair -keystore nyx-release.p12 -storetype PKCS12 -alias nyx -keyalg RSA -keysize 4096 -validity 10000
```

- **Keep it safe.** Put the file and its password into your password manager, and a second copy offline. Whoever has both can make an app that your phone takes for yours. If you lose it, you can never update the installed app again, only replace it.
- **Never put it into this repository**, a chat or an issue. `.gitignore` leaves out such files, but don't rely on that.

Then either build on your own computer:

```bash
export NYX_ANDROID_KEY_FILE=/path/to/nyx-release.p12
read -rs NYX_ANDROID_KEY_PASSWORD && export NYX_ANDROID_KEY_PASSWORD
gradle assembleRelease        # build/outputs/apk/release/
```

or let GitHub sign what is in `main`, and the app in each release. In the settings of the repository, under Secrets and variables, Actions, add:

- `NYX_ANDROID_KEY`: what `base64 -w0 nyx-release.p12` prints
- `NYX_ANDROID_KEY_PASSWORD`: its password

Pull requests never get the key.

## Make a release

Raise `version` in the `package.json` of the repository, and `versionCode` in `build.gradle`, or phones won't take the new file as newer. When that is in `main`, tag it with the same version:

```bash
git tag v4.2.0 && git push origin v4.2.0
```

`.github/workflows/release.yml` checks the main commit and its CI results, then builds and tests the clients for Linux, Windows, macOS and Android. Publication requires all of them and the repository signing key.

Alternatively, after the checks on main pass, start **Release** on main from GitHub Actions or explicitly create a branch named `publish/v4.2.0` at that exact main commit. Either action requests publication of the matching version. The workflow creates the tag after the clients pass. Normal pushes to main do not publish releases.
