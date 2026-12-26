# Nyx Constitution — Own Core + Super Exoskeleton + Personalization

## 1. Core Formula
Nyx is built as three cleanly separated layers:
- **Main Brain (Nyx's Own Core)**: Nyx is an independent, sovereign project. Her core is small and owns five things: the turn, the conversation, memory, approvals with budgets, and time. It knows no capability by name. MIT-licensed code and patterns from `yetone/alma` may be absorbed where they are better than ours, with their notice.
- **Super Exoskeleton (Fast-Moving Capabilities)**: Pluggable, hot-swappable slots for the strongest open-source tools (Browser, Computer Use, Web Search/Fetch, Payments, External Coding Agents, PC GPU Bridge), plus a Native Egress Router and Sentinel security gate.
- **Personalization (Nyx's Soul)**: Transparent, rollbackable personal memory & `SKILL.md` learning loop, Living Face, Full-Duplex Voice, Helpers (role-scoped sub-agents with independent daily budgets), proactive heartbeat/attention triage, and multi-IM gateways (Feishu, Telegram, WhatsApp, etc.).

## 2. Absorb, Don't Depend (Stay Sovereign)
`yetone/alma` is a source to learn from, never a runtime dependency and never an upstream to rebase on.
1. **Own code first**: Keep Nyx's part where it is already as good or better.
2. **Absorb selectively**: Take a piece only if it does one job, is small, comes with its tests and pulls in nothing large. Adapt it to Nyx's names and contracts. Record its source, version and license in `NOTICE`.
3. **Outside before inside**: Build a capability as a plugin, MCP server, adapter or sidecar. It enters the core only when a hard boundary can't be enforced from outside, such as the Sentinel gate or the budget circuit breaker.
4. **Never absorb**: weak approvals, open interfaces, sign-ins that pose as another product, anything with an unclear or stricter license, and Alma's name and artwork.
5. **Data outlives code**: Every change of the core keeps memory, chats, settings and backups, and can be undone.

The same rules hold for every other open source project. From closed products Nyx takes only ideas that their makers publish, never code.

## 3. Model-First & Unhobbling Principle
The frontier model itself is the primary source of intelligence. Tools and plugins exist to empower it, never to handcuff it.
- **No rigid workflows**: Do not hard-code multi-step state machines or forced reasoning pipelines.
- **Best path per task**:
  - Direct reasoning -> zero tool calls.
  - Structured API / MCP available -> prefer API/MCP over UI automation.
  - Multi-step data/logic -> execute in Code/Shell sandbox.
  - No-API websites -> fall back to containerized browser with human Take over.
  - Heavy repo engineering -> delegate to external coding agents (Claude Code, Codex, etc.).
- **Progressive disclosure**: Never dump dozens of tool schemas into the default system prompt. Keep only minimal high-leverage primitives loaded; discover and mount plugins, MCPs, and `SKILL.md` on demand.

## 4. Two-Speed Architecture (Hot-Swappable Capability Slots)
Fast-moving verticals iterate monthly. Never hard-wire a single vendor or library into Nyx. Define thin, stable contracts and mount the best open-source implementation via MCP or Sidecar:
- **Browser Slot**: Nyx owns container isolation, Egress Router binding, credential hiding, and mobile Take over stream; swap the underlying browser engine freely.
- **Computer Use Slot**: Nyx owns the contract, Sentinel audit/recording and mobile Take over. The driver runs on the machine that it controls: a desktop container on the server, or the user's own Mac or PC. Swap vision/OS drivers freely.
- **Coding Agent Slot**: Nyx owns the task, the budget and the approval. Agents such as Claude Code and Codex run in her workspace container over an open protocol (ACP), and never see her memory or keys. Swap agents freely.
- **Search & Fetch Slot**: Configurable provider router (e.g., SearXNG, Firecrawl, Exa, Tavily) with fallback and Egress routing.
- **Payment Slot**: Sentinel enforces explicit mobile approval (merchant + amount + purpose) and per-tx/daily hard caps; swap payment adapters (virtual cards, Stripe/agentic rails, wallets) freely. Raw card/key material never enters model context.

## 5. Infrastructure Invariants (Sentinel & Egress)
- **Sentinel Security Gate**:
  - Physical/container isolation between execution/browser environments and memory/secrets.
  - Irreversible external actions (sending messages, payments, deletions, server mutations) require explicit approval (`always / ask / never` policy).
  - Hard circuit breakers on token spend, step loops, and daily budgets.
  - Group-chat isolation: zero access to personal memory, files, or private tools in multi-user rooms.
  - Versioned snapshots & one-click rollback for memory edits and self-generated `SKILL.md`.
- **Native Egress Router (Compute vs. IP Decoupling)**:
  - High-spec datacenter VPS handles compute; sensitive outbound traffic (`preset:ai` providers, OAuth, browser profiles) routes by domain/rule through authenticated Static Residential / ISP proxies (SOCKS5 / HTTP CONNECT).
  - Block UDP/QUIC on matched proxy routes to prevent real datacenter IP leaks.
  - Proxy credentials live strictly in isolated secrets storage (never logged, exported, or shown to models).
  - **Fail-closed**: If a residential proxy is unreachable, halt and alert—never silently fall back to the datacenter IP.
  - The router gives a private, steady way out. It is not a disguise: limits that a provider or site sets on place, connection or plan are respected.

## 6. Freedom Zone (Preserve Creativity)
Inside `core`, enforce strict minimalism and contracts.
Inside `plugins/`, `skills/`, `adapters/`, and `sidecars/`, the AI builder has full creative freedom to experiment, integrate the latest and strongest open-source tools, and evolve Nyx's personalization—as long as interfaces, tests, and Sentinel boundaries pass.
