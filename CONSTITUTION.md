# Nyx Constitution — Own Core + Super Exoskeleton + Personalization

## 1. Core Formula
Nyx is built as three cleanly separated layers:
- **Main Brain (Nyx's Own Core)**: Nyx is an independent, sovereign project. The core is small and owns five things: the turn, the conversation, memory, approvals with optional spending limits, and time. It knows no capability by name. MIT-licensed code and patterns from `yetone/alma` may be absorbed where they are better than ours, with their notice.
- **Super Exoskeleton (Fast-Moving Capabilities)**: Pluggable slots for what changes every few months (web search, reading pages, mail, coding agents, voice, computer use, payments), a dedicated browser, plugins over MCP, a Native Egress Router and the Sentinel security gate.
- **Personalization (Nyx's Soul)**: Transparent, rollbackable personal memory & `SKILL.md` learning loop, a living face, voice calls that the owner can interrupt, bots (each with instructions, tools and an optional daily spending limit), plans and quiet hours, and chat apps (Telegram, Discord, Slack, WhatsApp, Feishu, QQ, SMS).

### One bot, one ongoing conversation

Nyx is the main bot. Opening a bot resumes its conversation across devices. A request to Nyx can create another bot for a different job after the owner reviews its scope. The sidebar lists bots, with no separate chat list or new-chat action. Previous conversations remain available as history and stay outside the active context unless deliberately retrieved.

### The owner sets the direction

Nyx owns execution within the granted scope. Infer intent from the conversation. A clear request is enough to begin, including when the owner just supplied a missing detail. Choose tools, verify the result and report what remains. Respect questions, discussion, corrections, pauses and review requests in context. The owner can always redirect or stop work. Never require a trigger phrase or a workflow choice. Keep permission checks in the runtime.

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

### Small core, capabilities on demand

Keep the full catalog local and expose a small discovery interface. Give the model enough information to choose its next action reliably. A short name, purpose and usable reference can save a lookup. For an obvious next action, providing a small schema directly may save a whole round trip. Keep the default context bounded as the catalog grows. The model can discover the rest in the owner's language without trigger phrases or a setup form.

Return only relevant matches. Load schemas and skill instructions for the current task. Start an adapter or connect to a service only when needed. Reuse it while work is active, then release idle resources. An explicitly enabled background service has its own lifetime. Discovery grants no authority. Check the bot, target and current permissions at execution. The owner can always stop or redirect work.

Choose how much to show by comparing successful completion, time to first useful action and total cost across the whole task, including discovery, retries and cache reuse. See the [acceptance cases](docs/architecture.md#on-demand-acceptance).

## 4. Two-Speed Architecture (Hot-Swappable Capability Slots)
Fast-moving verticals iterate monthly. Never hard-wire a single vendor or library into Nyx. Define thin, stable contracts and mount the best implementation as an adapter, over MCP or as a sidecar:
- **Browser**: Nyx owns container isolation, Egress Router binding, credential hiding, and mobile Take over. The engine is an unchanged Chromium that she speaks to over its own protocol, so it can be updated or replaced without her noticing.
- **Computer Use Slot**: Nyx owns the contract, Sentinel audit/recording and mobile Take over. The driver runs on the machine that it controls: a desktop container on the server, or the owner's own computer with Linux, macOS or Windows. The owner's hand always wins there, whatever the server says. Swap drivers freely.
- **Coding Agent Slot**: Nyx owns the task, any owner-set spending limit and the approval. Agents such as Claude Code and Codex run in her workspace over an open protocol (ACP), on a copy of the project, and never see her memory or keys. Swap agents freely.
- **Search & Fetch Slot**: The owner's choice of services (Keenable, SearXNG, Brave, Tavily, Exa, Firecrawl), one after the other when one fails, with Egress routing.
- **Payment Slot**: Sentinel enforces explicit approval of each payment (merchant + amount + purpose) and hard caps for one payment and for a day. Raw card/key material never enters model context. No way to pay fills it yet.

## 5. Infrastructure Invariants (Sentinel & Egress)
- **Sentinel Security Gate**:
  - Isolation between execution/browser environments and memory/secrets: containers on a server, walls on a Linux computer. Where neither stands, she asks before each command.
  - Irreversible external actions (sending messages, payments, server mutations) follow the owner's `always / ask / never` policy, and ask as long as the owner said nothing else. No preset covers payments. Changes of the server itself need a yes that is signed on a device of the owner.
  - Track usage without imposing a default monetary cap. Enforce spending limits only when the owner sets them. Keep independent safeguards for turn counts, repeated steps and purchase approvals.
  - Group-chat isolation: zero access to personal memory, files, or private tools in multi-user rooms.
  - Versioned snapshots & one-click rollback for memory edits and self-generated `SKILL.md`.
- **Native Egress Router (Compute vs. IP Decoupling)**, off until the owner turns it on:
  - The server handles compute; outbound traffic (AI services, her browser, single sites) routes by rule through the owner's own proxies (SOCKS5 / HTTP CONNECT).
  - No UDP/QUIC leaves past the router, so the server's own address doesn't leak.
  - Proxy credentials live strictly in isolated secrets storage (never logged, exported, or shown to models).
  - **Fail-closed**: If a residential proxy is unreachable, halt and alert—never silently fall back to the datacenter IP.
  - The router gives a private, steady way out. It is not a disguise: limits that a provider or site sets on place, connection or plan are respected.

## 6. Freedom Zone (Preserve Creativity)
Inside the core (`packages/kernel`, `agent`, `memory`, `router`, `sentinel`), enforce strict minimalism and contracts.
Inside `packages/adapters`, `sidecars/`, and her plugins and skills, the AI builder has full creative freedom to experiment, integrate the latest and strongest open-source tools, and evolve Nyx's personalization—as long as interfaces, tests, and Sentinel boundaries pass.
