# Nyx OS v4.0

**Pure Zero-Dependency Sovereign Personal AI Agent OS Micro-Kernel**

Independent 15-package `@nyx-os/*` TypeScript 6 + Node.js 24 micro-kernel with **0 external runtime dependencies** and **94 native autonomous weapons** — engineered as a closed-loop, self-hosted superset of Grok Bot and Meta Muse on a GPU-less VPS paired with your home PC GPU.

Repository: [`https://github.com/establishmyass/nyx-sovereign-os`](https://github.com/establishmyass/nyx-sovereign-os)

## Core Architecture (15 Packages · 94 Native Weapons)

- **L0 `@nyx-os/kernel`**: DI micro-kernel, waterfall interceptors, AES-256-GCM credentials vault (auto-discovers `<homeDir>/.env`, zero-leak `listSecretStatus`), literal-safe prompt registry, tool registry with `rawInputSchema` pass-through, HTTP/SSE auth server with baseline security headers (`nosniff`, `no-referrer`) and per-IP brute-force `429` rate limiting.
- **L1 `@nyx-os/llm`**: Native Anthropic, Gemini, and OpenAI-compatible SSE drivers with **29 Magpie-aligned Dec-2026 provider presets** (`yetone/magpie` + `models.dev`), **live `/models` discovery**, **custom OpenAI/Anthropic/Gemini providers**, **`reasoning_effort`**, **Zhipu/Z.ai HTTP-200 refusal envelope decoding**, **ephemeral prompt caching**, **jittered exponential backoff retries**, **multimodal attachments**, dynamic `pc-gpu` endpoint resolution, pre-token failover, and **STT/TTS**.
- **L2 Domain Engines**:
  - `@nyx-os/memory` (13 tools): Hybrid FTS5 + 256-dim hash + **Dense Embedding RRF fusion** (`setDenseEmbedder` / `rememberAsync` / `recallAsync`), HippoRAG 2 spreading, bi-temporal KG, MemGate trust tiers, EverOS superseding, and refreshed **v4.0 persona charter**.
  - `@nyx-os/sentinel` (1 tool): Catastrophic blocks, rate breaker, SHA-256 audit chain, trust leases, CaMeL taint tracking, Spotlighting, Anti-Zombie lock, Lethal Trifecta egress firewall, and **blocking human-approval holds** (`blockOnAsk: true`).
  - `@nyx-os/pulse` (2 tools): Proactive watchdog with **quiet-hours auto-flush on `tickWatchdog()`**, bounded recent pulse history (`recentPulses()`), and live SSE + omnichannel push hooks.
  - `@nyx-os/mesh` (8 tools): Home PC GPU heartbeat discovery, **full Linux Foundation A2A Protocol v1.0.0 Agent Card + JSON-RPC 2.0 Server** (`POST /a2a/jsonrpc` supporting `SendMessage`/`GetTask`/`CancelTask` with Spotlighting, plus `mesh_a2a_tasks`), Home Assistant IoT bridge.
  - `@nyx-os/router` (7 tools): **10 flat-rate subscriptions & coding plans** (`Claude Max`, `ChatGPT Pro`, `Gemini Ultra 5x`, `X Premium`, **`Magpie Pool`**, `GitHub Copilot`, `Kimi Code`, `GLM Coding Plan`, `Volcengine Ark`, `Qwen Token Plan`), **5 built-in one-click Routing Profiles ("方案")** + custom profiles, **`router_catalog`**, Dec-23-2026 `models.dev` pricing, multi-hop cooldown-aware `resolveRolePlan()`, **`cacheWriteTokens` (1.25x) costing**, Declarative Model Role Matrix, UCB1 bandit feedback, and cost ledger.
  - `@nyx-os/missions` (8 tools): Multi-stage mission ledger, Reflexion playbooks, and **mutex-guarded autonomous step executor** (`mission_autopilot_step`) with automatic **Reflexion preventive rule pre-injection** and default 60s autopilot loop in `nyx up`.
  - `@nyx-os/forge` (13 tools): Dynamic `custom_*` tools, Library Drift auto-quarantine, **persistent warm-pooled `stdio` + Streamable `http` MCP Client** (`StdioMcpPool`), **7 Productivity Connectors** (`gmail` with base64url MIME decoding + `<<<UNTRUSTED_EMAIL_DATA>>>` Spotlighting, `google_calendar`, `google_drive` with **automatic Google OAuth refresh token exchange**, `notion`, `linear`, **`github`** with PR/issue/actions ops, `x`), and **Business Draft-and-Approve staging** (`draft_stage` / `draft_decide`, incl. `github:create_issue` & `github:comment_issue`).
  - `@nyx-os/channels` (4 tools): Discord, Slack (outbound + **Events API `v0=` HMAC two-way**), Email (Resend + **Spotlighted `email_inbox_triage`**), **WhatsApp Cloud API (`GET` challenge + `POST` HMAC two-way)**, GitHub HMAC webhooks + **reactive auto-wake**, **always-ready outbound Telegram push** (even when polling is disabled) with Discord/Slack fallback hooks, and **multimodal streaming Telegram Bot** (voice/photo/doc download, `editMessageText` streaming, `/stop`, Sentinel & Draft inline buttons).
  - `@nyx-os/skydive` (6 tools): Full-duplex co-pilot state machine, 5-slot frame arena, **4 MB visual frame buffer** (`/api/skydive/frame`), HUD annotations, 2-stage safety gate, and **closed-loop multimodal vision brain (`skydive_vision_step` / `setCopilotBrain`)**.
  - `@nyx-os/cortex` (4 tools): Sleep-time memory consolidation, predictive care anticipation, **LLM-backed dream reflection** (`setDreamSynthesizer`), and **`cortex_self_heal`** (audit chain + memory compaction + degraded MCP resync).
- **L3 `@nyx-os/agent` (28 tools)**: Multimodal ReAct loop, **mid-flight Hard Stop** (`abortSession`), **`repairToolTranscript`**, **zero-cost secret-safe bilingual companion auto-memory & commitment extractor** (`extractCompanionSignals`), **timezone-aware 5-field Cron & one-shot scheduler**, **`web_fetch` with SSRF-safe 5-hop redirect following & HTML-to-readable-text reader (`extractReadableHtml`)**, **upgraded `browser_cdp`**, **zero-shell `git_ops` with pre-commit secret firewall**, **zero-dep `node:sqlite` read-only `data_query` SQL analytics**, **sandbox & workspace path confinement**, **persistent Named Teammates & Group Chat**, **`SKILL.md` procedural crystallization with owner diff guard**, **dynamic `tool_search`**, **Artifact Studio with HMAC-SHA256 signed share links**, **Commerce Checkout spend-envelope guard**, tokenized cross-session FTS5 **`session_recall`**, parallel Multi-Crown MoA tribunal **`council_deliberate`**, and zero-leak **`vault_status`**.
- **L4 `@nyx-os/web` & `@nyx-os/cli`**: **Sovereign Couture Cockpit PWA v4.0** (zero-CDN Obsidian & Champagne Gold dark / Porcelain light themes, left sidebar with Nyx Living Presence card & animated celestial crest, **Models & Providers Hub** with 29+ presets & live `/models` sync, **Magpie-style Searchable Model Picker `⌘M`**, **`⌘K` Command Palette**, upgraded **`Nyx Chat`** with GFM Markdown tables, code copy, collapsible tool pills, reasoning effort control, and **inline sandboxed `/share/` Artifact Preview modal**) and standalone `nyx` CLI (`up|ask|doctor|vault|backup|restore|version`).

## Quick Start

```bash
export PATH="/opt/nvm/current/bin:$PATH"
pnpm install
pnpm run verify:pure && pnpm run lint && pnpm run typecheck && pnpm run build && pnpm test
node packages/cli/dist/bin.js doctor
node packages/cli/dist/bin.js vault set DEEPSEEK_API_KEY sk-...
node packages/cli/dist/bin.js backup --out nyx-state.nyxbak --passphrase "your-strong-passphrase"
node packages/cli/dist/bin.js up --host 127.0.0.1 --port 3080
```

Home PC GPU + Skydive Co-Pilot Daemon (runs on your local Windows/macOS/Linux PC):

```bash
SOVEREIGN_VPS_URL=https://agent.example.com SOVEREIGN_MESH_SECRET=... \
  node deploy/vps/pc-agent/sovereign-pc-bridge.mjs --enable-skydive --hud-port 21435
```

## License

MIT — Copyright (c) 2026 establishmyass
