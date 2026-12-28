<p align="center"><img src="docs/pictures/nyx.svg" width="112" alt="Nyx"></p>

# Nyx Sovereign OS

Nyx is a personal AI assistant that runs on your server. Use the web, a desktop or mobile app, or a connected messaging service. Start with a conversation and add tools, accounts and scheduled tasks when you need them.

Your server stores chats, memory and credentials. There is no central Nyx account or built-in usage telemetry. Your choice of model, speech service, plugins and other connections determines which providers receive data. Run local services and review permissions before working with sensitive material.

[Install](#install) · [Capabilities](#capabilities) · [Security](#security) · [Limits](#limits) · [Build](#build) · [Guide](docs/guide.md) · [5.0 development and migration](docs/5.0.md) · [Upgrading to 4.2](docs/4.2.md)

## Install

The current main branch is **5.0-dev-testing**. Use a separate backup and recovery key before upgrading from 4.2. This preview shares the Android app identity and local data with the stable channel. Review the [migration guide](docs/5.0.md) before switching.

You need:

- a full Ubuntu or Debian VPS with systemd, cgroup v2, user namespaces and 10 GB free. Allow 4 GB of memory with Chromium or 2 GB without it
- a domain, or a subdomain of one, whose DNS records you can change
- an authenticator app on your phone
- a key from an AI provider: DeepSeek, Anthropic, OpenAI, Google, xAI or OpenRouter. A plan such as Claude Max or ChatGPT Pro is no key

Sign in to the server with SSH and paste this:

```bash
curl -fsSL https://raw.githubusercontent.com/establishmyass/nyx-sovereign-os/main/install.sh | bash
```

The terminal guide shows the proposed changes. Fresh installs use **rootless Podman**. Builds and containers run as a dedicated unprivileged user. Enter your domain when asked. Once HTTPS works, the terminal shows a **private first sign-in link** and a **public QR code for app downloads**. Anyone with the private link can try to become the owner for ten minutes. Keep the terminal private and turn off recording and clipboard sync. To replace a lost or expired link, run `nyx link` over SSH.

Open the link, check your domain, choose a password and connect your authenticator. Save the ten recovery codes privately. Connect an AI model to start chatting. You can add search, mail and other services later. On another device, use the public server address and sign in.

For the first upgrade from 4.2 to 5.0, [back up first](docs/5.0.md#before-switching-from-42) and use the verified 5.0 installer. The old updater lacks the new rollback checks. For subsequent updates, repeat the command or run `nyx update`. To remove a default VPS installation, run [`nyx uninstall`](deploy/vps/README.md#uninstall) and choose full deletion or a verified backup first.

Existing Docker installations keep their current engine and data on update. See [migration, backups and rollback](deploy/vps/README.md#updates-and-migration). Nyx also runs [on your computer](docs/guide.md#install) without a domain or [as a standalone systemd service](deploy/vps/README.md#3-without-docker-systemd).

## Capabilities

- **Bots.** Open Nyx and ask for a bot for a new task. After approval, select it in the sidebar. Each bot keeps one ongoing conversation across devices, with its own instructions, tools and daily limit.
- **Background work.** Track longer jobs in Activity. A goal pauses for review at $3 or 40 turns by default. Schedule tasks for a specific time, an incoming email or an external event.
- **Memory.** Inspect and edit Markdown files, review changes tracked in Git, restore previous versions and remove saved information. You can also correct learned preferences.
- **Search and browser.** Use [Keenable](https://keenable.ai), Tavily, Firecrawl, Brave, Exa or your own SearXNG. Open Browser to see a page and take over for sign-in or human verification.
- **Email and calendar.** Connect Gmail, Outlook, iCloud, Yahoo, Fastmail or a provider with IMAP and CalDAV. You can dedicate a separate mailbox to Nyx.
- **Files and programs.** Work with documents and spreadsheets, run programs in a workspace, and create pages, trackers and reports. On a phone, choose File manager or Photos or camera when attaching a file.
- **Computers.** Pair the desktop app, confirm access on that computer and select the apps and duration. Use the mouse to take over. Press Escape twice to stop.
- **Code, plugins and skills.** Delegate work on a project copy to [Claude Code, Codex or Antigravity](docs/guide.md#coding-agents) in the isolated workspace. Connect MCP servers and define skills in plain language.
- **Messaging.** Connect Telegram, Discord, Slack, WhatsApp, Feishu, QQ and SMS, or work with posts and messages on X.
- **Voice.** Connect local or hosted speech services under Settings → Voice. A voice task can use bot tools or focus on a paired computer. Optional [direct calls](docs/realtime.md) support speech-to-speech conversations and approved screen images.

The English and Chinese web app can be installed on a phone. See [desktop](apps/desktop/README.md) and [Android](apps/android/README.md) for native packages.

## Security

- **Permissions.** Start with Ask me first. Review the command or message before approving it. You can change presets and set exceptions by action. Even Full access requires approval for purchases.
- **Isolation.** A separate workspace container on the VPS or Bubblewrap on Linux limits access to files, keys and local networks. Without isolation each command requires confirmation.
- **Credentials.** Use the encrypted store for keys and passwords. Tools can use a stored key through a reference. Avoid pasting secrets into chats or attachments.
- **Untrusted content.** Nyx marks outside content and asks before sensitive data can leave a mixed conversation. A tool-free model reads mail that triggers a scheduled task. Review actions carefully because model safeguards can fail.
- **Access.** Use a password and authenticator code. Revoke unneeded devices. Server management is optional and requires separate device pairing for changes.
- **Recovery.** Review the action log and save encrypted backups off the server. Store the recovery key separately. See [backup and restore](deploy/vps/README.md#server-recovery).

## Limits

- Nyx supports one owner. Shared rooms have limited access to private data and tools.
- There is no integrated payment processor. Browser purchases still require approval.
- WeChat and iMessage are unavailable. On iPhone, use the web app.
- Wayland control is limited to GNOME without screenshots. Local workspace isolation requires Linux. Windows and macOS may warn about an unsigned desktop package.
- Voice tasks use transcription, chat and synthesis. A direct call shares the device IP and audio with a separately configured WebRTC service, outside chat routing and the server proxy. Screen sharing sends selected still images in supported desktop browsers. Direct calls have no bot tools or chat history.

## Build

Nyx is written in TypeScript and Go. The server uses no runtime packages from npm. Use Node 24 or newer and pnpm 11.

```bash
pnpm install
pnpm run build
pnpm run typecheck
pnpm run lint
pnpm run verify:pure     # check runtime dependencies and NOTICE
pnpm run test
```

| Folder | What is in it |
| --- | --- |
| `packages` | Core services and the web app in `packages/web/app` |
| `apps/desktop`, `apps/android` | The apps for computers and phones |
| `deploy/vps` | The setup for a server |
| `sidecars/egress` | Outbound network router in Go |
| `scripts` | End-to-end checks for browsers, VPS installs and mail servers |

See the [architecture](docs/architecture.md) or [try Nyx without a model key](docs/guide.md#for-developers).

## More

- [Guide](docs/guide.md) · [Upgrading to 4.2](docs/4.2.md)
- [On a server](deploy/vps/README.md)
- [Constitution](CONSTITUTION.md)
- [Questions and problems](https://github.com/establishmyass/nyx-sovereign-os/issues)

[MIT](LICENSE). A few files hold parts of [Alma](https://github.com/yetone/alma), and [NOTICE](NOTICE) names them.
