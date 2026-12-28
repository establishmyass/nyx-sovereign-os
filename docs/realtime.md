# Direct voice calls

A **Voice task** continues the current bot conversation. It uses transcription, the chat model and speech synthesis. It can use the bot's tools, ask for approval and work with a paired computer.

A **Direct call** starts a separate speech-to-speech conversation over WebRTC. Use it to talk through an idea or ask about a screen you choose to share. The direct voice model has no Nyx tools, bot history or saved memory. It cannot operate your computer, approve actions or continue a running task. Choosing a paired computer always starts a voice task.

## When a call ends

Switching bots, leaving the tab, signing out, losing microphone access or going offline ends both kinds of call. Returning to the conversation or restoring access leaves capture off. A new call needs a fresh start. Hanging up stops recording and playback. Work already submitted to the bot can continue. Use the task's stop control to cancel that work.

Voice tasks check the server session and any selected computer even during silence. The client renews access about every three seconds, waits at most seven seconds per renewal and checks again before submitting recognized text. If the computer disconnects or loses permission, the next check ends the call. Browser speech recognition can use the browser vendor's service if no transcription service is configured. Configure a trusted transcription endpoint to control where recordings go.

Each voice task uses the transcription and synthesis settings selected at the start. Changing those settings in Nyx interrupts current requests, including prefetched speech. A service can retain data it already received.

The server requires each spoken message to carry the current speech settings revision. It rechecks the signed-in device, the selected computer's pairing and permissions, and the revision after looking up that computer. If the revision is missing or expired, refresh the app and start a new call. Regular text, standalone dictation and playback still work without a revision.

Saying “yes” during a voice task sends a message to the selected bot. In the text composer, Nyx and browser dictation fill in a draft. If a dictated “yes” or “no” would decide a request or send a prepared draft, Nyx stops dictation and focuses the review card. Choose an action on the card yourself. This also applies to restored drafts and partial transcripts. Clear the field and type an answer to use the written shortcut. Regular dictated messages still send normally.

## Set up a direct call

1. Open **Settings → Voice → Direct call service**. Use a trusted self-hosted or hosted service compatible with the OpenAI Realtime calls API.
2. Enter the **base URL** such as `https://voice.example.org/v1`. The server adds `/realtime/calls`. Use HTTPS. HTTP works only on loopback, and `localhost` on a VPS refers to the server environment. Your device must also be able to reach the service's WebRTC media endpoint.
3. Enter the service's **model** and **voice ID**. For a service that offers them, example IDs are `gpt-realtime` and `marin`. Enter the dedicated **service key** separately if required. Changing the address clears its saved key. Clearing the address disables direct calls.
4. Tap the phone in a chat. Check the displayed service and model, then choose **Direct call**. Each call needs a fresh choice. Use **Mute**, **Interrupt reply** or **Hang up** whenever needed. A provider with automatic turn detection can stop its reply when you speak over it.

A direct call sends your device IP and microphone audio to the chosen service. The device connects directly, outside the server proxy and chat provider rules. This may incur separate charges. A hard spending limit blocks direct calls because Nyx cannot meter the peer connection. Use a voice task if you need chat routing, approvals or tools.

Nyx keeps the captions only in the call window. It saves no recording, chat entry or screenshot from the call. Check the service's retention terms before sharing. A provider can retain content it has received.

## Share an image or continuous screen

In a supported desktop browser, the Nyx desktop app or the Android app, choose **Preview screen**. Select a window, screen or tab using the browser or native confirmation prompt. Hide anything private. The preview stays on the device until you choose to send. You can tap the preview to mark a point.

- **Send one image** sends the current frame and stops capture. Ask your question aloud.
- **Share every 4 seconds** sends up to 15 still images over one minute. Each image includes the entire selected area. A marker highlights a point and does not crop the image.
- **Share continuously** watches the preview every second, sends an updated JPEG whenever visible content changes (or on tap/click), and sends a keepalive frame every 8 seconds while the call remains active. Each frame still passes the server authorization check before transmission.
- **Stop sharing** releases the capture and discards any image still awaiting permission. Muting the microphone leaves the separate image permission active. Ending the call stops both.

Images require a service that accepts `input_image`. The client sends a resized JPEG, up to 1280 pixels on the long edge (up to 960 pixels on Android) and within the negotiated message size. No display video or system audio track is added. A stopped or muted screen track ends sharing.

The desktop app uses an explicit native window/screen chooser (`desktopCapturer`) and requires the window to remain visible on your configured server origin. The Android app uses Android's `MediaProjection` consent prompt with an active foreground-service notification while sharing. **Open in browser** remains available in the call menu if you prefer a separate browser session. Screen capture support varies by browser and operating system.

Leaving the tab, hiding the app, losing the connection, losing microphone access or reaching 15 minutes ends the direct call. The client starts watching access before it asks for a microphone. Saving direct call settings interrupts pending connections and tells clients to close open calls. The server rechecks the destination, key binding and budget every three seconds while the client renews its authenticated connection. Each image also needs a fresh check before transmission. These checks go to the Nyx server without sending it audio or screen contents.

Network delay can slow down revocation. A watch request times out after seven seconds. An invalid response or timeout stops the call and releases both captures. Access checks and the time limit rely on a responsive, cooperating client. Use service-side quotas and access controls for enforcement by the provider.

## Server configuration

The settings screen stores the service configuration in the vault. Alternatively, set the following together on the server. A server-managed configuration is read-only in the app.

| Variable | Purpose |
| --- | --- |
| `NYX_REALTIME_URL` | Service base URL |
| `NYX_REALTIME_MODEL` | Speech-to-speech model ID |
| `NYX_REALTIME_VOICE` | Voice ID |
| `NYX_REALTIME_API_KEY` | Optional, dedicated bearer credential |
| `NYX_REALTIME_API_KEY_URL` | Exact copy of `NYX_REALTIME_URL` when using a key |

Keep credentials out of URLs. Nyx sends the key only when its binding matches the destination and both settings come from the same source. It never substitutes the chat, transcription or synthesis key. Provider redirects are refused.

The browser posts its offer to the authenticated Nyx server. Nyx removes device ICE candidates and interface addresses, then sends a multipart `sdp` and `session` request to the configured service. The service returns an `application/sdp` answer with DTLS audio and a data channel. It must include a reachable numeric ICE candidate. Private candidates need an explicitly matching IP in the configured URL. Some managed networks block peer traffic. Nyx adds no external STUN or TURN service. If negotiation fails, check the provider, protocol and network, or choose **Voice task**. Nyx never automatically transfers a direct call to another service.

## Verification

Use `pnpm exec vitest run packages/web/tests/realtime.spec.ts packages/web/tests/realtime-lifecycle.spec.ts packages/web/tests/voice-routes.spec.ts packages/web/tests/voice-messages.spec.ts packages/web/tests/voice-lifecycle.spec.ts packages/web/tests/voice-playback.spec.ts packages/web/tests/dictation.spec.ts` to check authentication, credential scope, routing, SDP rejection, interruptions, bot changes, mid-call service changes, permission withdrawal, late image grants, dictation and event parsing.

After building the server, run `node scripts/check-screens/check.mjs chromium /tmp/nyx-voice 31-dictation,33-voice,34-realtime,79-voice-task` for browser coverage. It uses a local speech server, generated sound and screen patterns, native browser SDP and a simulated data channel. This verifies the interface and signaling on systems without working ICE. It does not certify provider connectivity, speech quality or hardware support.

### Native WebRTC on Linux

After building the server, install the desktop dependencies, Xvfb, xauth and D-Bus. With Electron's sandbox available, run these checks from the repository root. Linux desktop CI runs the same three tests using the matching sandbox from the installed package.

```sh
run_nyx_webrtc() {
  xvfb-run -a -s '-screen 0 1280x900x24' dbus-run-session -- \
    apps/desktop/node_modules/electron/dist/electron "$@"
}
run_nyx_webrtc apps/desktop/tests/realtime.mjs
run_nyx_webrtc apps/desktop/tests/realtime-devices.mjs
run_nyx_webrtc apps/desktop/tests/realtime.mjs --share-limit
```

- **Call lifecycle.** The peers exchange audio in both directions and an approved JPEG over SCTP. Peer loss, offline status, a stalled access check, device removal and server shutdown must each stop capture. Restoring access must leave capture off.
- **Two active calls.** Independent browser sessions sign in to one disposable account. One session removes the other. The test checks that only the removed session loses access, the remaining call keeps exchanging audio and sharing images, and signing in again requires a fresh call. Disabling the service then ends both calls.
- **One-minute sharing limit.** The receiving peer checks the marker and size of all 15 JPEGs, then waits another sharing interval to catch extra images. The test also checks reply interruption, mute and unmute, and that only audio travels over RTP.

To check the full 15-minute call limit manually, run `run_nyx_webrtc apps/desktop/tests/realtime.mjs --call-limit` in the same shell. It repeats the sharing checks, samples two-way audio and waits for automatic hangup in real time. CI skips this longer run.

All of these tests use native WebRTC over loopback, a local signaling service, generated tones and a synthetic canvas on a virtual display. They use no external model, STUN or TURN service. They do not measure physical device support, speech quality or connectivity across public networks.
