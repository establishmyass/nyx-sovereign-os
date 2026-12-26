# Nyx Sovereign OS

A self-hosted, local-first AI operating system that runs on your own server or workstation — built around explicit security boundaries, isolated execution, and full ownership of your data.

[Install](#install) · [Core Capabilities](#core-capabilities) · [Security Model](#security-model) · [Development](#development) · [Documentation](#documentation)

## Overview

Nyx runs as a single sovereign runtime on your own hardware, connecting your chosen LLM providers (Anthropic, OpenAI, Google, DeepSeek, OpenRouter, or local models) to your workspace, browser, mail, calendar, and messaging channels. Chats, memory, credentials, and task state stay on your machine — there is no hosted Nyx cloud, no external account, and no telemetry.

The web interface supports English and Chinese, with companion clients for desktop (`apps/desktop`) and Android (`apps/android`).

## Install

**Requirements**

- Linux server (Ubuntu or Debian recommended; 4 GB RAM and 10 GB free disk if running the isolated browser)
- Node.js `>= 24.0.0` (installed automatically by the setup script when missing)
- An API key from at least one AI provider
- Optional: a domain pointing to your server for remote mobile/PWA access

**One-line install / update**

```bash
curl -fsSL https://raw.githubusercontent.com/establishmyass/nyx-sovereign-os/main/install.sh | bash
```

The installer builds Nyx and walks through optional integrations (AI provider, web search, messaging channels, mail/calendar, approval policy, and remote domain). Re-running the same command updates the runtime while preserving existing data and configuration.

For local workstation setups or Docker deployments, see the [Guide](docs/guide.md#install) and [VPS Deployment](deploy/vps/README.md).

## Core Capabilities

- **Sentinel Policy & Autonomy Presets**: Configurable approval tiers (`ask-first`, `approve-for-me`, `turbo`, `full-access`) with fine-grained, service/tool-scoped approvals and immediate session revocation when device or permission policies tighten.
- **Isolated Browser & TaskSpace**: Dedicated browser runtime with compact CDP accessibility trees, per-task disk checkpoints, isolated task storage, and seamless agent-to-human handoff/takeover for logins or CAPTCHAs.
- **Non-Blocking Workers & Context Engine**: Main conversation stays responsive while background workers execute longer tasks with mid-run steering, phase-aware model routing, and note-anchored context folding.
- **Hierarchical Git + Markdown Memory**: Human-readable `nyx://` memory tree (`L0`/`L1`/`L2` progressive recall) backed by Git snapshots and rollback, with multi-agent scope isolation (`shared`, `private:<botId>`, `team:<a+b>`).
- **Multi-Channel Bus & Clients**: Pluggable 3-layer channel bus supporting Telegram, Discord, Slack, WhatsApp, Feishu, and extensible bridges/webhooks, alongside the Web PWA, Tauri desktop host, and Android client.
- **Search, Coding & Skills**: Keyless default web search via Keenable (plus Brave, Tavily, Exa, SearXNG, and DuckDuckGo), sandboxed coding orchestration (including Claude Code, Codex, and Gemini CLI delegation), and reusable user-editable skills.

## Security Model

- **Host-Side Egress Secrets Proxy**: API keys and vault secrets are injected strictly on allowlisted HTTPS hosts on the host side, blocking credential leakage across redirects and scrubbing echoed secrets.
- **Sandboxed Execution**: Workspace commands run inside isolated directories with symlink-escape protection and `bwrap` confinement; browser sessions and logins are separated from core memory and keys.
- **Cryptographic Delegation & Tool Pinning**: Sub-agents receive HMAC-SHA256 monotonically attenuated capability tokens (`AGENTCAP`), and external MCP tool definitions are pinned by SHA-256 to detect silent schema/description tampering.
- **Local Companion Safety**: Desktop control enforces immediate physical mouse/keyboard yield and a double-`Escape` emergency stop.
- **Authentication & Backups**: Device access requires password + TOTP authenticator verification with per-device revocation and scheduled encrypted backups.

## Development

Nyx is a TypeScript ESM monorepo managed with `pnpm` (`>= 11`, Node.js `>= 24`).

```bash
pnpm install
pnpm run build
pnpm run typecheck
pnpm run test
pnpm run lint
pnpm run verify:pure
```

Key directories:

- `packages/` — Core runtime packages (`agent`, `sentinel`, `kernel`, `browser`, `memory`, `router`, `workspace`, `channels`, `computer`, `coding`, `forge`, `adapters`, `web`, `cli`, etc.)
- `apps/desktop` — Desktop host (Tauri 2) and companion daemon integration
- `apps/android` — Android client
- `deploy/vps` — Server deployment and operations configs
- `scripts/` — Verification, build, and end-to-end screen check harnesses

## Documentation

- [User Guide](docs/guide.md) — Setup, channels, voice, backups, and troubleshooting
- [Architecture](docs/architecture.md) — Package boundaries and internal design
- [Architecture Upgrade Notes](docs/UPGRADE_2026_Q4.md) — Core subsystem upgrade summary
- [VPS Deployment](deploy/vps/README.md) — Docker, reverse proxy, updates, and operations
- [Desktop Client](apps/desktop/README.md) — Building and running the desktop app
- [Issues](https://github.com/establishmyass/nyx-sovereign-os/issues)

## License

[MIT](LICENSE)
