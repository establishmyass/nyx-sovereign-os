# Nyx OS v1.0 VPS Deployment Guide

Turn any Ubuntu/Debian VPS (2 vCPU / 4 GB RAM recommended with the Browser Vault; 1 vCPU / 1 GB RAM works in lightweight `systemd` mode) into an always-on **Nyx OS v1.0** sovereign personal AI agent OS. Zero GPU on the VPS is required.

## 1. Quick Start (Docker Compose — Full Stack + Browser Vault)

```sh
git clone https://github.com/establishmyass/nyx-os.git
cd nyx-os/deploy/vps
cp .env.example .env
chmod 600 .env
docker run --rm caddy:2-alpine caddy hash-password --plaintext 'your-strong-password'
# Fill in domain, bcrypt hash, VNC_PASSWORD, and model/subscription keys in .env
./install.sh --mode docker
./sovereignctl doctor
./sovereignctl status
```

Optional zero-open-port Tailscale mode:

```sh
./sovereignctl up --profile tailnet
```

## 2. Lightweight Bare-Metal Mode (`systemd`)

```sh
sudo ./install.sh --mode systemd
sudo systemctl status sovereign
```

The hardened unit invokes `node packages/cli/dist/bin.js up --host 127.0.0.1 --port 3080` as unprivileged user `sovereign` with `ProtectSystem=strict`, `ProtectHome=true`, `NoNewPrivileges=true`, and `PrivateTmp=true`.

## 3. Unified Nyx OS Cockpit PWA (`/` and `/sovereign`)

Open `https://<your-domain>/` (or `/sovereign`) protected by Caddy Basic Auth + Nyx session token/cookie (`/?token=<NYX_AUTH_TOKEN>`). Install it as a mobile PWA — all 11 tabs ship with zero external CDN dependencies:

1. **Nyx Chat · 主权对话中枢** — Persistent SQLite WAL+FTS5 sessions, cognitive role selector, route overrides, collapsible thinking traces, live tool cards, and SSE streaming (`/api/chat/stream`)
2. **Overview & Pulse** — VPS CPU/RAM/disk health, quiet-hours digest queue, `@nyx-os/*` subsystem matrix, spend & subscription savings
3. **Soul & Tuning (`灵魂调教`)** — Live-tune name (`Nyx`), owner pet name, archetype, mood, intimacy (`1–5`), and standing whispers
4. **Skydive Live · 全双工视听共驾** — Live screen share + SVG HUD overlay, full-duplex voice steering & interim interrupt, 4 trust modes (`guide`/`dry-run`/`paced`/`turbo`), 5-slot visual arena + folded timeline, Double-`Esc` emergency kill switch
5. **Mesh & IoT (`万物互联`)** — Pair Mac/Windows/Linux/iOS/Android/IoT nodes, live PC GPU heartbeats, Home Assistant control
6. **Cortex & Research (`大脑皮层`)** — Sleep-time dream consolidation, predictive-care signals, CaMeL taint shield, Forge drift health, UCB1 bandit, Reflexion playbook
7. **Memory & Commitments** — Hybrid FTS5 + vector memory, bi-temporal KG, pinned context, open commitments
8. **Sentinel Security** — 1-click Approve / Trust Lease / Deny cards, active leases, SHA-256 hash-chained audit ledger
9. **Autonomous Missions** — Multi-stage verifiable mission board with step evidence
10. **Sovereign Forge** — Dynamic `custom_*` tool synthesis (`{{secret:ENV_VAR_NAME}}`) with hot-mounting & drift auto-quarantine
11. **Router & Omnichannel** — **Declarative Model Role Matrix**, 5-Crown subscription fleet & PC GPU status, daily spend firewall, Discord/Slack/Email readiness, verified webhook & GitHub inbox

## 4. 5-Crown Fleet & Declarative Model Role Matrix

Flat-rate subscriptions are billed at \$0 against `SOVEREIGN_DAILY_BUDGET_USD` while tracking estimated API value saved:

- **Claude Max**: `ANTHROPIC_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` (`anthropic/claude-opus-5-5`, `anthropic/claude-sonnet-5-5`)
- **ChatGPT Pro (\$100)**: `OPENAI_OAUTH_TOKEN` or `OPENAI_API_KEY` (`openai-codex/gpt-6.3-astra`, `openai-codex/gpt-6.2-sol`)
- **Gemini Ultra (5x)**: `GOOGLE_OAUTH_ACCESS_TOKEN` or `GEMINI_API_KEY` (`google/gemini-4-carbon`, `google/gemini-3.8-flash`)
- **X Premium**: `XAI_OAUTH_TOKEN` or `XAI_API_KEY` (`xai/grok-4.7`, `xai/grok-4.6`)
- **DeepSeek API Key**: `DEEPSEEK_API_KEY` (`deepseek/deepseek-flash`, `deepseek/deepseek-v4-pro`)

## 5. Zero-VPS-GPU Bridge (Home PC GPU -> VPS)

Run `node deploy/vps/pc-agent/sovereign-pc-bridge.mjs` on your home PC (Ollama / LM Studio / vLLM / llama.cpp) over Tailscale or `--ssh-reverse`. Heartbeats hit `POST /nyx/mesh/heartbeat` (and legacy alias `/sovereign/mesh/heartbeat`) so `@nyx-os/llm` dynamically routes `pc-gpu/*` requests to your home GPU while awake and falls back seamlessly when asleep.

## 6. Native Telegram Bot & Signed Webhooks

- **Telegram**: Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_USER_IDS` in `.env` — `@nyx-os/channels` starts a zero-dep Node 24 long-polling bridge with `/status`, `/fleet`, `/new`, `/approve`, `/trust`, `/deny`, and inline Sentinel buttons.
- **GitHub Webhook**: Set `GITHUB_WEBHOOK_SECRET` and point GitHub webhooks to `https://<your-domain>/webhooks/github` (`X-Hub-Signature-256`).
- **Inbound Webhook**: Set `SOVEREIGN_INBOUND_SECRET` and send HMAC-signed `POST /nyx/webhooks/inbound`.

## 7. Operations

```sh
./sovereignctl backup                  # archive sovereign_data volume (0600)
./sovereignctl restore <file.tar.gz>   # restore sovereign_data volume
./sovereignctl logs sovereign          # tail live logs
./sovereignctl token                   # print Cockpit launch URL
curl -fsS http://127.0.0.1:3080/api/health
```
