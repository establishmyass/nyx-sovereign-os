# Nyx OS v4.1

**Pure Zero-Dependency Sovereign Personal AI Agent OS Micro-Kernel**

Independent 16-package `@nyx-os/*` TypeScript 6 + Node.js 24 micro-kernel with **0 external runtime dependencies** and **106 native tools** — engineered as a closed-loop, self-hosted superset of Grok Bot and Meta Muse on a GPU-less VPS paired with your home PC GPU.

Repository: [`https://github.com/establishmyass/nyx-sovereign-os`](https://github.com/establishmyass/nyx-sovereign-os)

## Core Architecture (16 Packages · 106 Native Tools)

- **L0 `@nyx-os/kernel`**: DI micro-kernel, waterfall interceptors, AES-256-GCM credentials vault (auto-discovers `<homeDir>/.env`, zero-leak `listSecretStatus`), literal-safe prompt registry, tool registry with `rawInputSchema` pass-through, HTTP/SSE auth server with baseline security headers (`nosniff`, `no-referrer`) and per-IP brute-force `429` rate limiting.
- **L1 `@nyx-os/llm`**: Native Anthropic, Gemini, and OpenAI-compatible SSE drivers with **29 Magpie-aligned Dec-2026 provider presets** (`yetone/magpie` + `models.dev`), **built-in OAuth 2.0 S256 PKCE, GitHub Copilot Device Code flow, and automatic `refresh_token` rotation** (`@nyx-os/llm/oauth`), **live `/models` discovery**, **custom OpenAI/Anthropic/Gemini providers**, **`reasoning_effort`**, **Zhipu/Z.ai HTTP-200 refusal envelope decoding**, **ephemeral prompt caching**, **jittered exponential backoff retries**, **multimodal attachments**, dynamic `pc-gpu` endpoint resolution, pre-token failover, and **STT/TTS** with zero-key browser speech fallback.
- **L2 Domain Engines**:
  - `@nyx-os/memory` (13 tools): Hybrid FTS5 + 256-dim hash + **Dense Embedding RRF fusion** (`setDenseEmbedder` / `rememberAsync` / `recallAsync`), HippoRAG 2 spreading, bi-temporal KG, MemGate trust tiers, EverOS superseding, **`bot_avatars` SQLite persistence**, and refreshed **v4.1 Living Character Face & persona charter**.
  - `@nyx-os/sentinel` (1 tool): Catastrophic blocks, rate breaker, SHA-256 audit chain, trust leases, CaMeL taint tracking, Spotlighting, Anti-Zombie lock, Lethal Trifecta egress firewall, and **blocking human-approval holds** (`blockOnAsk: true`) wired straight into live inline chat cards.
  - `@nyx-os/pulse` (2 tools): Proactive watchdog with **quiet-hours auto-flush on `tickWatchdog()`**, bounded recent pulse history (`recentPulses()`), and live SSE + Web Push + omnichannel push hooks.
  - `@nyx-os/mesh` (8 tools): **Single-use 6-digit PC pairing codes** (`POST /nyx/mesh/pair` with brute-force rate limiting), Home PC GPU heartbeat discovery, **full Linux Foundation A2A Protocol v1.0.0 Agent Card + JSON-RPC 2.0 Server** (`POST /a2a/jsonrpc` supporting `SendMessage`/`GetTask`/`CancelTask` with Spotlighting, plus `mesh_a2a_tasks`), Home Assistant IoT bridge.
  - `@nyx-os/router` (7 tools): **10 flat-rate subscriptions & coding plans** (`Claude Max`, `ChatGPT Pro`, `Gemini Ultra 5x`, `X Premium`, **`Magpie Pool`**, `GitHub Copilot`, `Kimi Code`, `GLM Coding Plan`, `Volcengine Ark`, `Qwen Token Plan`), **5 built-in one-click Routing Profiles ("方案")** + custom profiles, **`router_catalog`**, Dec-23-2026 `models.dev` pricing, multi-hop cooldown-aware `resolveRolePlan()`, **`cacheWriteTokens` (1.25x) costing**, Declarative Model Role Matrix, UCB1 bandit feedback, and cost ledger.
  - `@nyx-os/missions` (9 tools): Multi-stage mission ledger, Reflexion playbooks, and **mutex-guarded autonomous step executor** (`mission_autopilot_step`) with automatic **Reflexion preventive rule pre-injection** and default 60s autopilot loop in `nyx up`.
  - `@nyx-os/forge` (20 tools): **the owner's mail and calendars (IMAP, SMTP, CalDAV)**, Dynamic `custom_*` tools, Library Drift auto-quarantine, **persistent warm-pooled `stdio` + Streamable `http` MCP Client** (`StdioMcpPool`), **7 Productivity Connectors** (`gmail` with base64url MIME decoding + `<<<UNTRUSTED_EMAIL_DATA>>>` Spotlighting, `google_calendar`, `google_drive` with **automatic Google OAuth refresh token exchange**, `notion`, `linear`, **`github`** with PR/issue/actions ops, `x`), and **Business Draft-and-Approve staging** (`draft_stage` / `draft_decide`, incl. `github:create_issue` & `github:comment_issue`).
  - `@nyx-os/channels` (4 tools): **Feishu (Lark)** (Custom Bot HMAC webhook, OpenAPI sender, `/webhooks/feishu` challenge & events, which require `FEISHU_VERIFICATION_TOKEN`, optional WebSocket listener), **Discord Gateway v10 WebSocket** (zero-public-IP DM & `@mention` replies), Slack (outbound + **Events API `v0=` HMAC two-way**), Email (Resend + **Spotlighted `email_inbox_triage`**), **WhatsApp Cloud API (`GET` challenge + `POST` HMAC two-way)**, GitHub HMAC webhooks + **reactive auto-wake**, **always-ready outbound Telegram push** with Discord/Slack/Feishu fallback hooks, and **multimodal streaming Telegram Bot** (voice/photo/doc download, `editMessageText` streaming, `/stop`, Sentinel & Draft inline buttons).
  - `@nyx-os/skydive` (6 tools): Full-duplex co-pilot state machine, 5-slot frame arena, **4 MB visual frame buffer** (`/api/skydive/frame`), HUD annotations, 2-stage safety gate, and **closed-loop multimodal vision brain (`skydive_vision_step` / `setCopilotBrain`)**.
  - `@nyx-os/cortex` (4 tools): Sleep-time memory consolidation, predictive care anticipation, **LLM-backed dream reflection** (`setDreamSynthesizer`), and **`cortex_self_heal`** (audit chain + memory compaction + degraded MCP resync).
- **L3 `@nyx-os/agent` (28 tools)**: Multimodal ReAct loop, **zero-dependency `node:zlib` `.pdf`/`.docx`/`.xlsx`/`.pptx` document extractor** (`doc-extract.ts`, wired into `fs_read`, chat attachments & KB ingestion), **child-process secret env scrubbing** (`buildSanitizedChildEnv`), **mid-flight Hard Stop** (`abortSession`), **`repairToolTranscript`**, **zero-cost secret-safe bilingual companion auto-memory & commitment extractor** (`extractCompanionSignals`), **timezone-aware 5-field Cron & one-shot scheduler**, **`web_fetch` with SSRF-safe 5-hop redirect following & HTML-to-readable-text reader (`extractReadableHtml`)**, **interactive `browser_cdp`** (fast JPEG frames + `click`/`wheel`/`text`/`key`/`navigate` remote canvas input), **zero-shell `git_ops` with pre-commit secret firewall**, **zero-dep `node:sqlite` read-only `data_query` SQL analytics**, **sandbox & workspace path confinement**, **persistent Named Teammates & Group Chat**, **`SKILL.md` procedural crystallization with owner diff guard**, **dynamic `tool_search`**, **Artifact Studio with HMAC-SHA256 signed share links**, **Commerce Checkout spend-envelope guard**, tokenized cross-session FTS5 **`session_recall`**, parallel Multi-Crown MoA tribunal **`council_deliberate`**, and zero-leak **`vault_status`**.
- **L4 `@nyx-os/web` & `@nyx-os/cli`**: **Sovereign Couture Cockpit PWA v4.1** — zero-CDN Obsidian & Champagne Gold dark / Porcelain light themes, **Grok Bot-inspired Living Character Face Studio** (`12×12×12×8`, cursor gaze, double-blink, 6 lifecycle states, Bot Roster & Quick Bot Recruit), **Inline Chat SSE Approval & Action Cards** (live-unblocking paused `handleAskHold` turns), **Full-Duplex Hands-Free Live Voice Call** (`📞 实时通话` with barge-in interrupt & sentence-chunked streaming TTS + browser speech fallback), **Interactive `"她的电脑 · Live View"` remote browser canvas**, **1-Click Plugins & Marketplace (`🧩 插件与工坊`)** (8 MCP presets, 6 `SKILL.md` playbooks, `.nyxbot.json` import/export, PDF/Office/MD drag-drop KB ingestion), **Models & Providers Hub** (29+ presets, OAuth login modal & live `/models` sync), **Magpie-style Searchable Model Picker `⌘M`**, **`⌘K` Command Palette**, **inline sandboxed `/share/` Artifact Preview modal**, **native RFC 8292 VAPID ES256 & RFC 8291 `aes128gcm` Web Push**, and standalone `nyx` CLI (`up|ask|pair|doctor|vault|backup|restore|version`).

## Quick Start

**On your own server** with Ubuntu or Debian, sign in with SSH and paste this:

```bash
curl -fsSL https://raw.githubusercontent.com/establishmyass/nyx-sovereign-os/main/install.sh | bash
```

It installs what she needs, starts her, asks six questions, and ends with the link for your password. You can change every answer in the app later. The same line updates her. The guide is in [deploy/vps](deploy/vps/README.md).

**On your own computer** you need Node 24 or newer, and pnpm (`npm install -g pnpm`). In her folder:

```bash
pnpm install
pnpm run build
node packages/cli/dist/bin.js up --host 127.0.0.1 --port 3080
```

One API key is enough, for example from DeepSeek. Add it in the app: Nyx, then AI model. It is kept on the server.

She backs herself up every night into `backups` in her home folder and keeps the last seven. Under Devices you save an encrypted copy of everything to keep somewhere else, and `node packages/cli/dist/bin.js restore <file>` brings it back. By hand: `node packages/cli/dist/bin.js backup --out nyx-state.nyxbak --passphrase "your-strong-passphrase"`. To check the code, run `pnpm run verify:pure && pnpm run lint && pnpm run typecheck && pnpm test`.

The first start prints a setup link. Open it to choose a password and add your authenticator app. After that every device signs in with both, and gets a key of its own that you can take away. Lost your phone? `node packages/cli/dist/bin.js auth reset --yes` on the server gives you a new setup link and keeps her memory.

Then open the app on any device:

- **Chat:** her answers appear as she writes them, with each step she takes. Questions show the exact step with Approve and Deny.
- **Activity:** what waits for you, what she is doing, what is planned, and what the AI model cost today.
- **Nyx:** her name, face, character and standing instructions, what she may do, what she remembers, the AI model and quiet hours.
- **Devices:** who is signed in, alerts, password, authenticator app and recovery codes.

On Android, open it in Chrome and choose "Install app" under Devices or in the browser's menu. Chats you opened stay readable without a connection, and a message you write there is sent when the connection is back. Installing needs `https`, so use the server setup with a domain of your own for your phone. The earlier cockpit with every setting is still there under `/cockpit`.

**On Linux, Windows and macOS** there is also an app of its own, with a tray icon, a shortcut from any program and alerts. See [apps/desktop](apps/desktop/README.md).

**Voice calls:** press the phone in a chat. She listens, answers aloud sentence by sentence, and stops when you start to speak. A question still needs your tap on the screen, so a voice from the television can't say yes for you. Turning speech into text needs an OpenAI or Gemini key, or your own server with OpenAI's speech addresses, such as whisper.cpp. Set it up on the Nyx screen, under Voice.

Models use API keys only. Plan sign-in (OAuth tokens) stays off until you set `NYX_ALLOW_PLAN_SIGN_IN=true`.

### What she asks before doing

She asks you before she runs a command, makes a Git commit, controls another device, changes a file outside her workspace, adds a tool, moves mail to another folder, writes to someone else, controls a lock, an alarm or a scene, or approves something she proposed. The question shows the exact command or message. It reaches you in the app, as an alert on your phone, and in your private Telegram chat. Under Nyx you can change each kind of step to always, ask or never. In a conversation with you the question waits for up to a day, also through a restart, and a yes runs the step exactly once. In a job of her own, such as a mission, no answer within 5 minutes means no. `nyx ask` asks in the terminal. From a script it refuses at once, unless you add `--yes`.

She also asks before she opens a web address that could carry something away: when a chat holds private data and text from the web, and she put the address together herself instead of following a link.

Commands that only show the state of the server, such as `df -h` or `uptime`, run without a question. The list is short and strict, and stands in `packages/sentinel/src/look-only.ts`.

Her workspace is `NYX_WORKSPACE`, or the folder you started her in.

### What she knows by herself

- **The whole conversation:** she reads all of it word for word, also a long one. Only when it gets longer than about 100,000 tokens (less for a small model at home) does she take notes on its oldest part. Your chat keeps every word, and `session_recall` finds it.
- **What belongs to your message:** she thinks of fitting memories without looking for them. Under your message you can open "What came to her mind" and see which ones.
- **Pictures:** a model that can't see them gives way to one that can, for example V4 Pro to Flash.
- **The web:** she searches, reads the pages she needs in full, and shows under her answer which ones she really read. Under Nyx, Web search, connect your own [SearXNG](https://docs.searxng.org) server, Brave or Tavily. Without one she asks DuckDuckGo, which often turns servers away.
- **A plain yes:** when she asks before a step, you can also write yes or no. That counts only for a single question that you can see. You can change your last message, have her answer again, name a chat or save it as a file. Steps she took for the earlier version stay done, and she knows it.
- **Mail and calendar:** under Nyx, Mail and calendar, connect Gmail, Outlook, iCloud, Yahoo, Fastmail or any provider with IMAP and CalDAV, or add a calendar by its private link. She finds and reads mail, sees where events overlap, and prepares answers and events. Each one shows as a card in the chat, where you send it, change it or say no. Passwords stay encrypted on your server and never reach the AI model. What she reads does go to the model.
- **Your clock:** she knows when each message was sent, in the time zone of the device you used last. "Tomorrow at nine" means your nine.
- **Library:** ask for a report, a dashboard, slides or a diagram, and it stands in the Library, where you can have it changed, bring the version before back, save it or share it. A tracker is a list that you both keep: habits, spending, workouts, things to do. You tick and add rows in the app, she adds what you mention in a chat, and it draws totals, goals and a chart. A page can show a tracker and is then always up to date. Files in her workspace stand there too.
- **Sharing:** only you can open the Library. A link for others is made when you press Share, or when you say yes to her question. It works for up to 30 days, and you can end it at any time.
- **Reminders and jobs:** ask in your own words. A reminder for a set time also comes in your quiet hours. A job that finds nothing worth telling stays silent. Under Activity, Planned, you start with a morning brief, check-ins, a look at tomorrow or a weekly review, change what they say and when, pause them, or run one now. A plan can also wait for mail from someone or about something, or for a call to its own secret address from another service (`POST /hooks/…`). What such a call sends can come from anyone, so she works on it without your memory, files and accounts.
- **Playbooks:** under Nyx you see how she does things your way. Write one, show her in a chat, or open a `SKILL.md` from another assistant. When she wants to change one, you see the difference and decide.
- **Helpers:** a scout, an editor, a coach or your own idea, each with a job, a chat, a daily limit and only the tools you give it. Her rules hold for them too.
- **Projects:** a job with several steps goes on in the background, one step at a time. A step counts as done only with proof. When she is stuck, you find her question under Activity and answer it there.
- **Her tools:** she sees about 30 everyday tools and looks up the others when she needs them. That costs less than half as much per message, and she picks the right one more easily.

### Leaving and coming back

An answer belongs to Nyx, not to the page. Close the app, change to another device or restart the server, and the answer goes on. Any signed-in device can join it from the start: `POST /api/messages` starts a turn, `GET /api/runs/stream?id=…` follows it, and a browser that loses its connection goes on from the last event. A message that is sent twice with the same `clientKey` is answered once.

After a crash, a step that had already started is never started again. She is told that it may or may not have finished, and checks first.

### Who can talk to her

Only the accounts you list, on every chat app. An empty list lets nobody in. In rooms that other people can read she has no access to your memory, files or tools. See [deploy/vps/README.md](deploy/vps/README.md#6-omnichannel--native-web-push).

### Try her without a model key

`node packages/llm/tests/support/deepseek-standin.ts --queue /tmp/nyx-queue` starts a stand-in for the DeepSeek API on port 4010. Point Nyx at it with `DEEPSEEK_BASE_URL=http://127.0.0.1:4010/v1` and `DEEPSEEK_API_KEY=standin-key`. Each request appears as `000.request.json`, and she answers with what you write to `000.reply.json`, for example `{"content":"Hello"}`. The tests use the same stand-in with scripted replies.

Home PC GPU + Skydive Co-Pilot Daemon (runs on your local Windows/macOS/Linux PC):

```bash
# Option A: Generate a single-use 6-digit pairing code in Skydive Live UI, then pair:
node deploy/vps/pc-agent/sovereign-pc-bridge.mjs \
  --vps-url https://agent.example.com --pair-code 123456 --enable-skydive --hud-port 21435

# Or cache credentials via the CLI (0600 ~/.nyx-os/pc-pair.json):
node packages/cli/dist/bin.js pair https://agent.example.com 123456
```

## License

MIT — Copyright (c) 2026 establishmyass
