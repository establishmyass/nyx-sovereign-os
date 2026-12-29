<p align="center">
  <img src="docs/pictures/nyx.svg" width="112" alt="Nyx">
</p>

<h1 align="center">Nyx Sovereign OS</h1>

<p align="center">
  <strong>A sovereign personal AI operating system on your own server.</strong><br>
  Zero external npm runtime dependencies · Rootless Podman isolation · Vault v3 blind autofill · API keys or CLI subscription plans
</p>

<p align="center">
  <a href="https://github.com/establishmyass/nyx-sovereign-os/releases/latest"><img src="https://img.shields.io/github/v/release/establishmyass/nyx-sovereign-os?label=release" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-%3E%3D24-339933.svg" alt="Node >= 24"></a>
  <a href="scripts/verify-pure-nyx.mjs"><img src="https://img.shields.io/badge/runtime%20npm%20deps-0-brightgreen.svg" alt="Zero Runtime Dependencies"></a>
  <a href="deploy/vps/README.md"><img src="https://img.shields.io/badge/deploy-rootless%20Podman-892CA0.svg" alt="Rootless Podman"></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#capabilities">Capabilities</a> ·
  <a href="#security">Security</a> ·
  <a href="#honest-limits">Honest Limits</a> ·
  <a href="#build-from-source">Build</a> ·
  <a href="#documentation">Docs</a>
</p>

---

Nyx is a personal AI assistant and autonomous workspace that runs on **your own server** (or computer), accessible from the web app (English & Chinese), desktop apps (Linux, Windows, macOS), Android, and connected chat services. Start with a conversation and turn on browser automation, email, coding agents, computer control, voice calls, and scheduled work whenever you need them.

- **Your server holds the state.** Conversations, Git-versioned Markdown memory, Vault v3 credentials, and browser profiles live on your machine. There is no central Nyx account and no built-in usage telemetry — only the model, speech, search, and channel providers you explicitly connect receive requests.
- **Own Core + Hot-Swappable Exoskeleton.** The Node 24 TypeScript core carries **zero external npm runtime dependencies** (`pnpm run verify:pure`), paired with a Go fail-closed egress router. Swap AI providers, subscription CLIs, search engines, coding agents, and MCP tools freely without lock-in.
- **Built for real work with hard boundaries.** Designed for daily coding, research, mail, browser workflows, and server maintenance — combining isolated execution, spend limits, blind credential autofill, and explicit approval gates for irreversible actions.

## Quick Start

### Requirements

- **VPS**: A full Debian or Ubuntu server with `systemd`, cgroup v2, user namespaces, and at least 10 GB free disk (4 GB RAM with isolated Chromium, or 2 GB without it)
- **Domain**: A domain or subdomain whose DNS records you can edit
- **Authenticator**: A TOTP authenticator app on your phone
- **AI Model**: An API key (DeepSeek, Anthropic, OpenAI, Google, xAI, OpenRouter, or a local/OpenAI-compatible endpoint) **or** an authenticated official subscription plan CLI (`claude-plan`, `codex-plan`, or `antigravity-plan`)

### Install or Upgrade (VPS One-Line)

Sign in to your server over SSH and run:

```bash
curl -fsSL https://raw.githubusercontent.com/establishmyass/nyx-sovereign-os/main/install.sh | bash
```

What the installer does:

1. **Rootless Podman by default**: Provisions a dedicated unprivileged `nyx-podman` account, socket-activated HTTPS via Caddy (ports 80/443), and UFW firewall protection (keeping your SSH port open).
2. **Automatic Docker → Podman upgrade**: If an existing legacy Docker installation of Nyx is detected, the installer automatically takes a verified `age`-encrypted backup, migrates all persistent volumes (app data, workspace, browser profile, certificates, and settings) in-place to rootless Podman, rolls back cleanly to Docker if startup fails, and removes only legacy Nyx Docker resources after `/api/health` passes (leaving unrelated Docker containers untouched).
3. **Private first sign-in**: Once HTTPS is live, the terminal prints a **private 10-minute sign-in link** and a **public QR code for app downloads**. Keep the terminal private (disable recording and clipboard sync). Open the link, verify your domain, set your password and authenticator, save the ten recovery codes, and connect a model.
4. **Updating later**: Re-run the command above or run `nyx update`. For the first upgrade from **4.2 to 5.0**, [back up first](docs/5.0.md#before-switching-from-42) and use the one-line command above rather than the old 4.2 updater. To re-issue an expired first sign-in link, run `nyx link` over SSH.

### Uninstall (VPS One-Line)

```bash
curl -fsSL https://raw.githubusercontent.com/establishmyass/nyx-sovereign-os/main/uninstall.sh | bash
```

Delegates to `nyx uninstall` on intact `/opt/nyx` installs (offering a **verified encrypted backup before deletion** or full purge), and cleanly removes partial Podman installs, legacy Docker installs, or standalone `systemd` installs — without touching SSH rules, shared host packages, or unrelated containers.

### Clients & Other Installations

| Target | How to get it |
| --- | --- |
| **Web App (EN / 中文)** | Open `https://<your-domain>` (installable PWA on desktop & iPhone/Android) |
| **Desktop (Linux, Windows, macOS)** | [Latest Release](https://github.com/establishmyass/nyx-sovereign-os/releases/latest) (`AppImage`, `.deb`, `.exe`, `.zip`) · [Desktop Guide](apps/desktop/README.md) |
| **Android** | [Latest Release](https://github.com/establishmyass/nyx-sovereign-os/releases/latest) (hybrid-signed `nyx-android.apk`) · [Android Guide](apps/android/README.md) |
| **Local computer (no domain)** | [Run locally from source](docs/guide.md#on-your-own-computer) |
| **Standalone `systemd` service** | [Without containers](deploy/vps/README.md#3-without-docker-systemd) |

## Architecture

Nyx separates its small, zero-dependency core from isolated execution containers over dedicated Unix domain sockets. Memory, Vault v3 keys, and sessions stay inside `sovereign-agent` and are never mounted into the workspace, browser, or desktop containers.

```mermaid
flowchart LR
  Clients["Web · Desktop · Android · Chat Apps"] -->|HTTPS 443| Caddy["sovereign-caddy (Socket-Activated TLS)"]
  Caddy --> Agent["sovereign-agent (Core · Vault v3 · Sentinel · Router · Memory)"]
  Agent -->|workspace_door| Workspace["sovereign-workspace (Shell · Files · Coding Agents)"]
  Agent -->|browser_door| Browser["sovereign-browser-vault (Chromium · Blind Autofill)"]
  Agent -->|desktop_door| Desktop["sovereign-desktop (Offline GUI & Office)"]
  Agent -->|care.sock| Care["nyx-server-care (Device-Signed Host Ops)"]
  Agent -.->|Optional| Egress["sovereign-egress (Go Fail-Closed Proxy Router)"]
  Workspace -.->|Optional| Egress
  Browser -.->|Optional| Egress
```

See [docs/architecture.md](docs/architecture.md) for package boundaries and [CONSTITUTION.md](CONSTITUTION.md) for the core design principles.

## Capabilities

### Models, Subscription Plans & Smart Routing
- **API Keys & Local Models**: Connect DeepSeek, Anthropic, OpenAI, Google, xAI, OpenRouter, or local OpenAI-compatible endpoints (such as Ollama or vLLM).
- **Official CLI Subscription Plans**: Reuse authenticated official CLI subscriptions via `claude-plan`, `codex-plan`, and `antigravity-plan` alongside standard API keys.
- **Role Routing & Budgets**: Assign models across 7 specialized roles, choose routing priorities (`balanced`, `quality`, `cost`, `speed`) or pin explicit routes, and enforce per-goal (`$3` / 40 turns by default) and daily spending caps.

### Bots, Autonomous Goals & Background Work
- **Multi-Bot Isolation**: Nyx is your main bot; create specialized bots on demand, each with one ongoing cross-device conversation, its own instructions, tool grants, memory scope, browser profile, and daily limit.
- **Durable Execution & Schedules**: Track long-running jobs in Activity with restart checkpoints, schedule work by time, incoming email, or webhook, and verify completed files in Library via SHA-256 receipts.

### Isolated Browser & Blind Autofill
- **Containerized Chromium**: Inspect live pages on desktop or phone and click **Take over** anytime for CAPTCHAs, 2FA, or human verification.
- **Blind Credential Injection**: Save website logins, payment cards, and contact profiles in Vault v3. `sign_in` and `fill_card` inject values directly into verified HTTPS forms without ever placing passwords or card numbers into model context.

### Coding Agents, Workspace, MCP & Skills
- **Isolated Workspace**: Run scripts, edit documents and spreadsheets, and build pages, trackers, and reports inside `sovereign-workspace` (or Linux Bubblewrap locally).
- **Coding Agent Delegation (ACP)**: Delegate repository work on isolated project copies to [Claude Code, Codex, Antigravity, or FreeHand](docs/guide.md#coding-agents) without exposing your memory or Vault keys.
- **MCP & Self-Evolving Skills**: Connect SHA-256-pinned MCP servers on demand, write plain-language `SKILL.md` playbooks, and review preference lessons learned from corrections (with opt-in auto-adoption for clean style rules).

### Memory, Mail, Search & Messaging
- **Git-Versioned Memory**: Inspect and edit Markdown memory files directly, review Git diffs and evidence links, restore previous versions, or erase facts cleanly.
- **Email & Calendar**: Connect Gmail, Outlook, iCloud, Yahoo, Fastmail, or custom IMAP/SMTP & CalDAV (including dedicated mailboxes, sender-bound drafts, and read-only Sent checks on Gmail, Outlook, Yahoo, and AgentMail when SMTP final replies drop).
- **Web Search**: Use [Keenable](https://keenable.ai), Tavily, Firecrawl, Brave, Exa, or your own SearXNG with automatic failover.
- **Messaging Channels**: Connect Telegram, Discord, Slack, WhatsApp, Feishu, QQ, SMS, and X.

### Voice, Screen Sharing & Computer Control
- **Voice & Live Calls**: Configure local or hosted STT/TTS under **Settings → Voice**, or enable optional [WebRTC direct voice calls](docs/realtime.md) with interruptible speech-to-speech and approved **single-frame, timed, or continuous screen sharing** across Web, Desktop, and Android.
- **Paired Computers**: Pair Linux, Windows, or macOS machines via the desktop app with per-app and timed grants. Local mouse or keyboard input always wins, and pressing **Escape** twice stops control immediately.

## Security

| Layer | Protection |
| --- | --- |
| **Runtime Isolation** | Rootless Podman (`nyx-podman`, `cap-drop=ALL`, `no-new-privileges`, explicit Chromium seccomp allowlist) on VPS; Bubblewrap on local Linux. Without isolation, every command requires confirmation. |
| **Vault v3 Encryption** | `AES-256-GCM` with per-write 256-bit `HKDF-SHA512` subkeys and `scrypt` (128 MiB) passphrase KDF (128-bit post-quantum symmetric security) protecting API keys, logins, cards, contact profiles, attachments, and sealed pages. |
| **Sentinel Gate** | Ask-first default permissions; explicit purchase approval even under Full access; untrusted content tainting; SHA-256 MCP tool schema pinning; financial, crypto/DeFi, and messaging risk classification; tool-free mail triage; strict group-chat isolation. |
| **Egress Router** | Optional Go proxy router (`sovereign-egress`) decoupling server IP from outbound traffic per bot or site, blocking UDP/QUIC leaks and failing closed if a proxy is unreachable. |
| **Access & Recovery** | Password + TOTP authenticator + 10 recovery codes; optional device-signed `nyx server-care`; `age`-encrypted backups with a separate host recovery key; private disclosure policy in [SECURITY.md](SECURITY.md). |

## Honest Limits

- **Single owner**: Nyx is designed for one owner. Shared chat rooms have no access to private memory, files, or personal tools.
- **Payments**: There is no integrated payment processor. Browser purchases require explicit approval, and `fill_card` never auto-submits payment forms.
- **Platform gaps**: WeChat and iMessage are not supported. On iPhone, use the installable web app.
- **Desktop OS quirks**: Wayland computer control is limited to GNOME without screenshots; local workspace isolation requires Linux; Windows and macOS may display unsigned-package warnings on desktop builds.
- **Direct WebRTC calls**: Direct voice/screen calls share device IP, microphone audio, and approved screen frames directly with the configured WebRTC service outside the server proxy, and do not access bot tools or chat history.

## Build from Source

Nyx is written in TypeScript and Go with **zero external npm runtime dependencies** in the server. Requires **Node 24+** and **pnpm 11**.

```bash
pnpm install
pnpm run build
pnpm run typecheck
pnpm run lint
pnpm run verify:pure     # verify zero external runtime deps, pinned Actions, and NOTICE
pnpm run test
```

| Path | Contents |
| --- | --- |
| `packages/` | Core TypeScript services (`kernel`, `agent`, `memory`, `router`, `sentinel`, `auth`, `browser`, `workspace`, `coding`, `channels`, `voice`, `web/app`, `cli`, and more) |
| `apps/desktop` | Native Linux, Windows, and macOS desktop app |
| `apps/android` | Native hybrid-signed Android app |
| `deploy/vps` | Rootless Podman orchestration, migration, firewall, recovery, and `sovereignctl` |
| `sidecars/egress` | Fail-closed outbound network router in Go |
| `scripts/` | End-to-end verification suites for VPS installs, browsers, mail servers, and releases |

See [try Nyx without a model key](docs/guide.md#for-developers) for local development workflows.

## Documentation

- [User Guide](docs/guide.md) — Complete setup and daily usage manual
- [What's New & Migration in 5.0](docs/5.0.md) — Release notes, 4.2 upgrade checklist, and verification areas
- [VPS Deployment, Migration & Recovery](deploy/vps/README.md) — Rootless Podman, Docker migration, backups, egress, server care, and uninstall
- [Architecture](docs/architecture.md) · [Direct Voice & Screen Sharing](docs/realtime.md) · [Upgrading to 4.2](docs/4.2.md)
- [Desktop App](apps/desktop/README.md) · [Android App](apps/android/README.md)
- [Constitution](CONSTITUTION.md) · [Security Policy](SECURITY.md) · [Issues & Feedback](https://github.com/establishmyass/nyx-sovereign-os/issues)

---

Released under the [MIT License](LICENSE). A few files adapt MIT-licensed parts of [Alma](https://github.com/yetone/alma); see [NOTICE](NOTICE) for exact attribution.
