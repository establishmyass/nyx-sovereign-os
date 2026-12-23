# Nyx OS v1.0

**A 100% pure, self-developed, zero-dependency-runtime Sovereign Personal AI Agent OS micro-kernel built for Node.js 24.**

15 clean `@nyx-os/*` TypeScript 6 packages. **0** external runtime npm dependencies. **65** native autonomous weapons. Full-duplex **Skydive Live** voice + screen co-pilot. **CaMeL + Spotlighting + Anti-Zombie + Lethal Trifecta** defense-in-depth. **5-Crown Subscription Fleet + Declarative Model Role Matrix + Zero-VPS-GPU Home PC Bridge**.

---

## Architecture (15 Pure `@nyx-os/*` Packages)

| Layer | Package | Purpose | Tools |
| :--- | :--- | :--- | :---: |
| L0 Micro-Kernel | `@nyx-os/kernel` | Typed DI, lifecycle, pub/sub, async waterfall hooks, AES-256-GCM vault, literal-safe prompt registry, tool registry, zero-dep HTTP/SSE server | — |
| L1 LLM Gateway | `@nyx-os/llm` | Native streaming drivers for Anthropic `/v1/messages`, Gemini `streamGenerateContent`, and OpenAI-compatible providers (`openai-codex`, `xai`, `deepseek`, `pc-gpu`, `openrouter`, `kimi`, `zai`) + pre-token failover | — |
| L2 Domain | `@nyx-os/memory` | Hybrid FTS5 + local vector memory, HippoRAG 2 spreading, Zep/Graphiti bi-temporal KG, MemGate trust tiers, EverOS superseding, live Soul persona | 13 |
| L2 Domain | `@nyx-os/sentinel` | Catastrophic guardrails, rate circuit breaker, SHA-256 hash-chained audit ledger, trust leases, CaMeL taint, Spotlighting, Anti-Zombie lock, Lethal Trifecta firewall | 1 |
| L2 Domain | `@nyx-os/pulse` | Proactive notifications, timezone-aware quiet-hours digest buffer, HMAC webhooks, VPS health watchdog | 2 |
| L2 Domain | `@nyx-os/mesh` | Cross-platform SSH/Tailscale/webhook device mesh, Home Assistant IoT, live PC GPU discovery, A2A v1.0.0 Agent Card | 7 |
| L2 Domain | `@nyx-os/router` | 5-Crown subscription billing (\$0 marginal cash), **Declarative Model Role Matrix**, 429 cooldown failover, vLLM Semantic Router heuristics, UCB1 bandit | 6 |
| L2 Domain | `@nyx-os/missions` | Multi-stage verifiable missions, Reflexion failure-to-rule playbooks, Pulse escalations | 7 |
| L2 Domain | `@nyx-os/forge` | Dynamic `custom_*` tool synthesis (`{{secret:ENV_VAR_NAME}}`), hot-mounting, vault redaction, Library Drift auto-quarantine | 5 |
| L2 Domain | `@nyx-os/channels` | Discord/Slack/Email senders, zero-dep native **Telegram Bot** bridge (inline Sentinel approvals), HMAC inbound & GitHub webhooks (`/webhooks/github`) | 3 |
| L2 Domain | `@nyx-os/skydive` | Full-duplex voice + screen co-pilot, 5-slot visual state arena, distant frame folding, HUD annotations, 2-stage Sentinel safety gate, Double-`Esc` kill switch | 5 |
| L2 Domain | `@nyx-os/cortex` | Sleep-time dream consolidation, cross-subsystem predictive-care anticipation, unified cognitive telemetry | 3 |
| L3 Runtime | `@nyx-os/agent` | Streaming ReAct loop, parallel tool calls, SQLite WAL+FTS5 sessions + context compaction, 11 core weapons (incl. SSRF-hardened `web_fetch`), zero-dep Node 24 WebSocket `browser_cdp`, `subagent_delegate` | 13 |
| L4 Interface | `@nyx-os/web` | Zero-CDN 11-tab Cockpit PWA at `/` and `/sovereign`, live SSE **Nyx Chat**, **Model Role Matrix** editor, anonymous `/api/health` | — |
| L4 Binary | `@nyx-os/cli` | `nyx up`, `nyx ask`, `nyx doctor`, `nyx version` — boots all 14 services and 65 native weapons in one command | — |

---

## Quick Start

```bash
# Requires Node.js >= 24 and pnpm 11.28.5
pnpm install
pnpm run verify:pure
pnpm run lint
pnpm run typecheck
pnpm run build
pnpm test

# Check environment, vault keys, and mounted weapons
node packages/cli/dist/bin.js doctor

# Launch Nyx OS v1.0 Cockpit PWA (prints authenticated launch URL)
node packages/cli/dist/bin.js up --host 127.0.0.1 --port 3080

# One-shot autonomous CLI turn
node packages/cli/dist/bin.js ask --role coder "Audit this repository layout"
```

---

## Declarative Model Role Matrix (5-Crown + PC GPU)

Every cognitive role resolves dynamically through SQLite-backed `role_routes`, respecting active 429 cooldowns and live home PC GPU heartbeats:

| Role | Default Primary | Default Fallback | Priority |
| :--- | :--- | :--- | :--- |
| `coordinator` | `anthropic/claude-opus-5-5` | `google/gemini-4-carbon` | `balanced` |
| `architect` | `anthropic/claude-opus-5-5` | `openai-codex/gpt-6.3-astra` | `quality` |
| `coder` | `anthropic/claude-sonnet-5-5` | `openai-codex/gpt-6.2-sol` | `balanced` |
| `researcher` | `xai/grok-4.7` | `google/gemini-4-carbon` | `balanced` |
| `vision-gui` | `openai-codex/gpt-6.3-astra` | `google/gemini-4-carbon` | `balanced` |
| `companion` | `google/gemini-4-carbon` | `anthropic/claude-sonnet-5-5` | `balanced` |
| `heartbeat-daemon` | `deepseek/deepseek-flash` | `google/gemini-3.8-flash` | `cost` |
| `private-local` | `pc-gpu/local-model` | `pc-gpu/local-model` | `sovereign-local` |

Edit live via the Cockpit PWA **Router & Omnichannel** tab, or via the `router_role_matrix` tool.

---

## VPS Deployment & Home PC GPU Bridge

See [`deploy/vps/README.md`](deploy/vps/README.md) for hardened Docker Compose (with isolated Chromium Browser Vault + Caddy TLS + optional Tailscale profile) and bare-metal `systemd` setup.

Zero GPU runs on the VPS. Forward your home PC's Ollama/LM Studio/vLLM/llama.cpp server via [`deploy/vps/pc-agent/sovereign-pc-bridge.mjs`](deploy/vps/pc-agent/sovereign-pc-bridge.mjs) so `pc-gpu/*` wakes automatically when your PC is online and falls back to cloud subscriptions/DeepSeek when asleep.

---

## Verification & Purity Guarantee

Run `pnpm run verify:pure` at any time to confirm zero legacy upstream package/repo contamination across `packages/`, `deploy/`, `scripts/`, `.github/`, `package.json`, and `README.md`.

## License

MIT
