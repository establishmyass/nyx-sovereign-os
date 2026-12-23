# Nyx OS v2.0

**Pure Zero-Dependency Sovereign Personal AI Agent OS Micro-Kernel**

Independent 15-package `@nyx-os/*` TypeScript 6 + Node.js 24 micro-kernel with **0 external runtime dependencies** and **85 native autonomous weapons** — engineered as a self-hosted, open-source superset of Grok Bot and Meta Muse on a GPU-less VPS paired with your home PC GPU.

Repository: [`https://github.com/establishmyass/nyx-sovereign-os`](https://github.com/establishmyass/nyx-sovereign-os)

## Core Architecture (15 Packages · 85 Native Weapons)

- **L0 `@nyx-os/kernel`**: DI micro-kernel, waterfall interceptors, AES-256-GCM credentials vault, literal-safe prompt registry, tool registry with `rawInputSchema` pass-through, HTTP/SSE auth server.
- **L1 `@nyx-os/llm`**: Native Anthropic, Gemini, and OpenAI-compatible SSE drivers with **multimodal attachments** (`image`, `audio`, `document` including visual tool-screenshot frames), dynamic `pc-gpu` endpoint resolution, pre-token failover, and **STT/TTS** (`transcribeAudio` / `synthesizeSpeech`).
- **L2 Domain Engines**:
  - `@nyx-os/memory` (13 tools): Hybrid FTS5 + 256-dim hash + **Dense Embedding RRF fusion** (`setDenseEmbedder` / `rememberAsync` / `recallAsync`), HippoRAG 2 spreading, bi-temporal KG, MemGate trust tiers, EverOS superseding.
  - `@nyx-os/sentinel` (1 tool): Catastrophic blocks, rate breaker, SHA-256 audit chain, trust leases, CaMeL taint tracking, Spotlighting, Anti-Zombie lock, Lethal Trifecta egress firewall, and **blocking human-approval holds** (`blockOnAsk: true`).
  - `@nyx-os/pulse` (2 tools): Proactive watchdog, quiet hours, digest buffer.
  - `@nyx-os/mesh` (6 tools): Home PC GPU heartbeat discovery, A2A agent card, Home Assistant IoT bridge.
  - `@nyx-os/router` (7 tools): 5-Crown Fleet (`Claude Max`, `ChatGPT Pro`, `Gemini Ultra 5x`, `X Premium`, `DeepSeek API`, tunneled `pc-gpu/*`), Declarative Model Role Matrix, UCB1 bandit feedback, cost ledger.
  - `@nyx-os/missions` (8 tools): Multi-stage mission ledger, Reflexion playbooks, and **autonomous step executor** (`mission_autopilot_step`).
  - `@nyx-os/forge` (13 tools): Dynamic `custom_*` tools, Library Drift auto-quarantine, **zero-dep MCP Client (`stdio` + Streamable `http`)**, **6 Productivity Connectors** (`gmail`, `google_calendar`, `google_drive`, `notion`, `linear`, `x`), and **Business Draft-and-Approve staging** (`draft_stage` / `draft_decide`).
  - `@nyx-os/channels` (4 tools): Discord, Slack (outbound + **Events API `v0=` HMAC two-way**), Email (Resend + **Spotlighted `email_inbox_triage`**), **WhatsApp Cloud API (`GET` challenge + `POST` HMAC two-way)**, GitHub HMAC webhooks + **reactive auto-wake**, and **multimodal streaming Telegram Bot** (voice/photo/doc download, `editMessageText` streaming, `/stop`, Sentinel & Draft inline buttons).
  - `@nyx-os/skydive` (5 tools): Full-duplex co-pilot state machine, 5-slot frame arena, **4 MB visual frame buffer** (`/api/skydive/frame`), HUD annotations, 2-stage safety gate.
  - `@nyx-os/cortex` (3 tools): Sleep-time memory consolidation, predictive care anticipation, and **LLM-backed dream reflection** (`setDreamSynthesizer`).
- **L3 `@nyx-os/agent` (23 tools)**: Multimodal ReAct loop, **mid-flight Hard Stop** (`abortSession`), **timezone-aware 5-field Cron & one-shot scheduler**, SSRF-hardened `web_fetch`, **Set-of-Mark `browser_cdp`** (Vault `secretRef` autofill, vision screenshot attachments, human login takeover), **sandbox & workspace path confinement** (`none`/`ulimit`/`bwrap`/`docker`), **persistent Named Teammates & Group Chat**, **`SKILL.md` procedural crystallization with owner diff guard**, **dynamic `tool_search`**, **Artifact Studio with HMAC-SHA256 signed share links** (`/share/:id`), and **Commerce Checkout spend-envelope guard**.
- **L4 `@nyx-os/web` & `@nyx-os/cli`**: Zero-CDN Cockpit PWA at `/` & `/sovereign` with Hard Stop, attachment picker, live browser frame/input takeover, voice turn API (`/api/voice/turn`), PWA Service Worker (`/sw.js`), live SSE event bus (`/api/events/stream`), and standalone `nyx` CLI (`up|ask|doctor|version`).

## Quick Start

```bash
export PATH="/opt/nvm/current/bin:$PATH"
pnpm install
pnpm run verify:pure && pnpm run lint && pnpm run typecheck && pnpm run build && pnpm test
node packages/cli/dist/bin.js doctor
node packages/cli/dist/bin.js up --host 127.0.0.1 --port 3080
```

Home PC GPU + Skydive Co-Pilot Daemon (runs on your local Windows/macOS/Linux PC):

```bash
SOVEREIGN_VPS_URL=https://agent.example.com SOVEREIGN_MESH_SECRET=... \
  node deploy/vps/pc-agent/sovereign-pc-bridge.mjs --enable-skydive --hud-port 21435
```

## License

MIT — Copyright (c) 2026 establishmyass
