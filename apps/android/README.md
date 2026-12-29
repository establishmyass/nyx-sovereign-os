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

- **Private alerts.** Your phone connects directly to your server. Notifications show a generic reminder, even with older servers. Tap to review and answer in the signed-in app. Android 13 and later hide the app preview in recent tasks.
- **Voice** supports dictation, calls and reading aloud. Hold the Nyx icon on your home screen and press **Talk** to start a call in the main bot’s conversation.
- **Files:** photos, camera and documents into a message, and everything she makes saved where you want it.
- **Share to Nyx** from other apps to add files and text to a draft with the main bot. Nothing is sent before you press send.
- **App settings:** hold the Nyx icon on your home screen. There you turn alerts on or off, send a test, or change the server.

## Alerts, and why there is a standing notice

Web pages on Android get alerts through Google's push service. Android gives that only to browsers. An app would need an account and a project at Google for it, and every alert would pass through Google. So this app keeps a line to your server open by itself.

- Android wants a standing notice for that. You can hide it alone: hold it, and turn off "Connection to your server". The alerts stay.
- Allow Nyx to **run in the background** when Android asks. Without it, alerts can wait until you pick up the phone.
- Phones from Xiaomi, Huawei, Oppo, Vivo, OnePlus and Samsung sometimes stop such apps anyway. If alerts stop coming, set the battery use of Nyx to "unrestricted", and allow "autostart" where the phone has it.
- After a lost connection the phone asks for what it missed in the last four hours.

## How it stays safe

- The microphone needs Android permission and a visible page on the configured server. Screen sharing during optional [direct voice calls](../../docs/realtime.md) uses Android's `MediaProjection` consent dialog with a visible foreground-service notification while active. Hiding the app ends voice calls and stops screen capture. **Open in browser** remains available if you prefer a separate browser session.

- Only the owner's own server opens in the app. Every other link opens in the browser, and only when you tap it.
- Only the page of that one address gets what the app adds. Frames inside the page and other sites get nothing (`WebViewCompat.addWebMessageListener` with one allowed origin).
- No connection without encryption, and only certificates that Android itself trusts (`res/xml/only_https.xml`).
- The sign-in is the same as everywhere: password and code, and a key of its own for this phone. You can remove the phone in her list of devices, and it is cut off within seconds. The key goes into no backup.
- The app can't read the files of the phone. You pick each one in Android's own window. It asks for the microphone at the first dictation, and for notifications when you turn on alerts. It can't use the camera itself or your location.
- One library: `androidx.webkit`, from Android.

Speech to text goes to your server when you gave her a speech service. If not, the phone's own service does it, and on most phones that is Google's. Chrome does the same.

## Build it

GitHub does it for every change that touches the app, in `.github/workflows/android.yml`. On your own computer you need JDK 21 for Gradle, the Android SDK with platform 37.0 and Build Tools 37.0.0, and Gradle 9.9.4 (the CI version):

```bash
cd apps/android
gradle assembleRelease testReleaseUnitTest lintRelease
```

Gradle uses a development certificate. CI replaces it with disposable keys and installs the same APK on Android 10, 13, 16 and 17. `tests/upgrade.sh` checks a clean install, an in-place update from the legacy key and a second hybrid update. It checks Android's signing history, the UID and a private file excluded from backups. On Android 17 it also checks that a higher version signed with only the old key is rejected. These are adjacent version codes built from the same sources.

On Android 13, 16 and 17, `tests/check.mjs` exercises sign-in, chat, certificates, alerts, voice controls, sharing and more. Android 17 applies public certificate transparency requirements to the test DNS name. Its network UI tests use a separate `localUi` build that trusts a temporary CA only for `nyx.example.com`. This build stays on the test runner. The install and upgrade suite still uses the same candidate on all four versions. CI inspects the candidate's packaged resources for system-only trust and rejects the test CA. These emulators do not test real speech, battery life or manufacturer-specific behavior. Each CI run discards the test keys. Use a disposable emulator for CI artifacts. They cannot update an official installation.

## Publisher keys

A single APK serves all supported phones. Android 10–16 use the original RSA-4096 certificate (`nyx`) in the v3.0 signing block. Android 17 supports [APK Signature Scheme v3.2](https://source.android.com/docs/security/features/apksigning/v3-2) with both ECDSA P-384 (`nyx-classical`) and ML-DSA-87 (`nyx-pqc`). Each new signer has its own proof of rotation from the original key. This allows the app to retain installed data. The proofs grant no permission to switch back to the original key alone after a hybrid update. Keep **all three** keys for subsequent releases.

From the repository root, use Bash, JDK 25 (`JAVA_HOME`), OpenSSL, jq and the GitHub CLI signed in as the repository owner. Review the signing scripts and `.github/workflows/release.yml` before use.

```bash
umask 077
mkdir -p "$HOME/.nyx-signing"
scripts/generate-android-signing.sh "$HOME/.nyx-signing/nyx-release.p12"
```

**If an RSA-only keystore already exists**, instead supply its path as a second argument when generating the new file. Use the original single-key RSA-4096 PKCS12 with alias `nyx` and matching key and store passwords. This preserves its exact certificate. An existing three-key keystore needs no generation step.

```bash
scripts/generate-android-signing.sh "$HOME/.nyx-signing/nyx-release.p12" /absolute/path/to/original-rsa.p12
```

Use a unique random password of at least 20 visible ASCII characters without spaces. Keep an offline backup of the file, the password and the three public SHA-256 fingerprints. Store the password separately. Anyone who obtains both file and password can sign updates. Never commit the file or send it in chat.

```bash
scripts/configure-android-signing.sh "$HOME/.nyx-signing/nyx-release.p12"
```

The script checks the workflow on main and its pinned helper digests, creates the `android-release` environment if missing and checks the protections. Only main can deploy. Only the owner can approve, with self-review allowed and administrator bypass disabled. If GitHub omits the bypass setting, check it in the environment settings before confirming. Review the displayed fingerprints. A mismatch with any existing pin stops the upload.

The environment stores the base64 PKCS12 and password as `NYX_ANDROID_KEY` and `NYX_ANDROID_KEY_PASSWORD` secrets. Its three variables `NYX_ANDROID_CERT_SHA256`, `NYX_ANDROID_CLASSICAL_CERT_SHA256` and `NYX_ANDROID_PQC_CERT_SHA256` pin the DER certificates. Use the environment only. Remove obsolete duplicate repository secrets after migration.

## Verify a release

The release notes list all three certificate fingerprints. On Linux with JDK 25 and SDK Build Tools 37.0.0, set `JAVA_HOME`, `ANDROID_HOME` and the three fingerprint variables above to trusted values. Run `scripts/sign-android.sh verify nyx-android.apk`. It checks the SDK verifier, the signatures for both Android ranges, the fingerprints and the two rotation proofs. Fingerprints obtained solely from the same download page cannot independently establish the publisher's identity.

## Make a release

Update the server and client versions together, and increase Android's integer `versionCode` for every update. Run `pnpm run verify:pure`. Once main is green, run **Release** on main from Actions. The manual run creates its tag after the builds pass. Normal pushes to main and branch creation never publish.

Approve the signing job only after checking the commit and workflow. Its fresh runner receives the tested APK and three SHA-256-pinned signing helpers, with no checkout, Gradle, emulator or publishing token. Signing compares every ZIP entry with the tested APK. The publishing job independently checks the digest, signatures and three fingerprints, then checks the draft assets before publication. If a comparison fails, inspect the unpublished draft before retrying.

When changing a signing helper, review its behavior before updating the corresponding SHA-256 line in `release.yml`. Run `scripts/test-android-signing-keys.sh` on Linux for a disposable migration and a simulated upload. It requires JDK 25 and util-linux `script` and never contacts GitHub.
