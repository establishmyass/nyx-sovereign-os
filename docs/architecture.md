<a id="how-she-is-built"></a>

# Nyx architecture

The Nyx server is a Node.js program written in TypeScript across 21 packages. At runtime it uses Node built-ins and Nyx packages. Optional sidecars perform separate jobs such as outbound routing in `sidecars/egress`. Each pull request runs `pnpm run verify:pure` to check server dependencies and imports. The four root development dependencies are TypeScript, Vitest, oxlint and Node's types.

Nyx uses `node:sqlite` for persistent state and human-readable files for memory. Clients connect to the owner's server. The deployment, enabled capabilities, connected services and permissions determine which tools are available to each request.

## The packages

| Package | Responsibilities |
| --- | --- |
| `kernel` | Starts and connects services. Provides Vault v3 (`AES-256-GCM` with per-write `HKDF-SHA512` subkeys and `scrypt` 128 MiB KDF), structured personal vault (`PersonalVault` for encrypted cards and contact profiles), settings, tools, capabilities, slots, HTTP and live events, sign-in rate limits, versions and backups. |
| `slots` | Defines contracts for search, page readers, mail, coding agents, voice, payments and computer drivers. |
| `adapters` | Implements the contracts for individual providers. The CLI registers the implementations at startup. |
| `auth` | Verifies the owner's password, authenticator and recovery codes. Issues separate credentials for each signed-in device. |
| `llm` | Handles Anthropic, Google and OpenAI protocols plus official subscription CLI plan drivers (`drivers/cli-plan.ts`, wired by `packages/cli/src/cli-plans.ts`). Uses `/responses` for OpenAI and xAI and `/chat/completions` for compatible providers. Supports 29 presets (including `claude-plan`, `codex-plan`, `antigravity-plan`), custom endpoints, live discovery, retries and fallback before the first output. Provider-specific reasoning blocks and signatures return unchanged to the same provider within a turn (`drivers/provider-parts.ts`). Keys never follow redirects. |
| `router` | Selects models and reasoning effort by task, tracks outcomes, adapts routing, accounts for cost and enforces optional daily limits. |
| `memory` | Stores facts, preferences, learned instructions, names and avatars. Maintains file history, full-text and vector search, time-bounded relations, audience and confidence. |
| `agent` | Coordinates chat, durable runs, schedules, goals (`src/goals`), bots, skills, `vault_info` lookup and generated pages. Includes readers for PDF, Word, Excel, PowerPoint, web content, Git and SQLite. |
| `browser` | Controls Chromium, handles site credentials, blind-autofills saved payment cards (`fill_card`) and contact profiles (`fill_profile`), and supports owner takeover. |
| `workspace` | Provides file and program access through a local directory or an isolated worker. |
| `coding` | Runs coding agents on a project copy and imports results as a Git branch. |
| `payments` | Maintains the payment ledger, spending limits and approval rules for payment providers. |
| `computer` | Restricts desktop observation and actions to the authorized device, apps, time and screen state. |
| `voice` | Selects speech providers and handles transcription and synthesis. |
| `sentinel` | Evaluates permissions, blocks dangerous commands, marks external content, checks outgoing private data and writes a SHA-256-chained audit log. |
| `forge` | Handles mailboxes, CalDAV calendars, drafts, MCP plugins, X and services requiring API keys. |
| `channels` | Connects Telegram, Discord, Slack, WhatsApp, Feishu, QQ via OneBot, Twilio SMS, email, GitHub and other signed webhooks. |
| `pulse` | Manages alerts, quiet hours and server health checks. |
| `mesh` | Pairs devices with six-digit codes and handles separately configured SSH and device commands. |
| `web` | Serves the web app, authenticated API and Web Push. |
| `cli` | Composes the server and implements `nyx` commands for setup, startup, chat, diagnostics, backup and recovery. |

The native clients display the same pages served by Nyx. `apps/desktop` uses Electron on Linux, Windows and macOS for the application window, tray, global shortcut, alerts and desktop drivers. Electron is confined to this client. `apps/android` uses Java and `androidx.webkit`. Its notification connection runs directly to the Nyx server.

## Deployment

The [VPS installer](../deploy/vps/README.md#1-one-line) separates host administration from application privileges. In an interactive terminal it shows the planned changes, prepares the runtime, connects a domain and checks HTTPS. The public download QR code contains only the `/download` URL. The separate private link allows initial owner setup for ten minutes. Password, authenticator, recovery codes and model setup continue in the app.

- **Rootless Podman.** All one-line installations use `NYX_ENGINE=podman`. A dedicated `nyx-podman` account runs builds and containers using subordinate UID/GID ranges, cgroup v2 and a persistent systemd user manager. The checkout and `.env` remain root-owned. The runtime account can access container settings and data. Protect it accordingly.
- **Host services.** Administrative access is still needed for system packages, account creation, firewall changes and systemd units. `nyx-web.socket` passes sockets to unprivileged Caddy. TCP 3080 stays on loopback. TCP 80 and 443 listen publicly only when a domain is configured. This preserves the host's privileged port threshold. The containers receive no engine socket.
- **Service definitions.** `deploy/vps/podman.sh` prepares the account and pins `netavark`. `deploy/vps/podman.py` reads `docker-compose.yml` and the optional `docker-compose.egress.yml` overlay, validates bridge and DNS properties and invokes Podman under the dedicated account. It reads settings without sourcing `.env` as shell code.
- **Automatic migration & uninstall.** When the one-line installer detects an existing legacy Docker installation, `deploy/vps/migrate-podman.sh` backs up the server first, stops Nyx's Docker containers, streams persistent volumes into rootless Podman with numeric UID/GID preservation and rolls back automatically if startup fails. The standalone root `uninstall.sh` (and `nyx uninstall`) cleanly removes Podman, legacy Docker, partial or standalone systemd installations. See [updates and migration](../deploy/vps/README.md#updates-and-migration) and [standalone systemd deployment](../deploy/vps/README.md#3-without-docker-systemd).
- **Recovery.** Updates to a running VPS create an encrypted maintenance archive. Recovery requires the matching `age` identity stored outside the containers. App exports and nightly copies use the separate `.nyxbak` format. Browser profiles, proxy credentials, host settings and approval-device pairing require separate handling. See [server recovery](../deploy/vps/README.md#server-recovery).

## The app

`packages/web/app` contains HTML, CSS and JavaScript modules served directly. JSDoc supplies types for static checks. The content security policy restricts scripts, styles, connections, workers and forms to the same origin, permits local data and blob URLs for images and media, and prevents framing the app.

- `main.js` handles navigation. `parts.js` supplies the shared header, groups, rows, switches and selectors. Settings has searchable categories and visible back and close controls.
- `menu.js` lists bots. The root opens `app-main`. Choosing `/?bot=<id>` always opens `app-with-<id>--main`, regardless of recent activity or device. The plus button drafts a creation request in Nyx. After approval, `teammate_manage` adds the bot to the same catalog served by `/api/home`. The optional manual editor lives under `/bots`. Legacy `/helpers` URLs redirect there with their query parameters intact.
- History is scoped to a bot. Previous app threads open as read-only records and stay out of the active context. Old notification URLs, background tasks and external channels keep their original session IDs. Deleting a bot retires its ID so another bot with the same name cannot inherit the conversation.
- **Compatibility.** The app calls persistent agents **Bots**. Existing helper IDs, teammate records, `helperId`, `teammateId`, `app-with-<id>--…` session IDs and tool names such as `teammate_manage` retain their meaning. Display terminology does not change memory audiences or grant permissions.
- `app.css` defines shared colors and dimensions. Gold highlights Nyx and pending requests. `face-drawing.js` renders twelve shapes, twelve colors and accessories. `scripts/generate-brand-assets.py` creates web and desktop icons from `docs/pictures/nyx.svg`. `face-mood.js` derives avatar state from activity, outcomes, time and interaction. Screen readers receive a state label.
- `zh.js` maps English strings to Chinese. Missing translations fall back to English. `scripts/check-screens` checks for untranslated text in covered views.
- `sw.js` caches the app shell. Disabling offline reading removes the local reading copy. New pending messages use browser AES-GCM in a separate IndexedDB store. The device keeps a non-exportable working key while signed in. The server vault wraps that key for the owner. The server can unwrap it, so this protects local storage without providing end-to-end encryption. A disconnected device learns of revocation on reconnect.
- On expiry, the app clears reading copies and the working key. Encrypted drafts remain locked until a signed-in page recovers the key. A new sign-in always requires review. Explicit sign-out also removes pending messages. The page and worker share a send queue, using Web Locks where supported. Only a matching kind of receipt acknowledges delivery. The server binds the request ID to the original payload and rejects conflicts with HTTP 409.
- A named SSE ping keeps the read stream observable. On return from sleep the client reopens stale streams using the last event position. Reopening a stream never starts another turn.

<a id="how-she-knows-what-she-can-do"></a>

## Capabilities and tool discovery

Packages declare capabilities through `offerAbility` in `packages/kernel/src/abilities.ts`. Each declaration describes the capability, its tools, matching keywords (`words`) and default state. **Settings → Capabilities** uses the same registry. Disabled tools are unavailable to the model, which can still report that a capability exists. Connecting a service can enable the corresponding capability. Existing usage informs defaults on upgrade.

A tool's `missing` callback reports prerequisites and possible remedies. `ToolRegistry` checks availability before requesting approval. A blank `tool_search` lists capabilities, available services, missing prerequisites and disabled tools (`packages/agent/src/abilities.ts`).

The default [tool router](../packages/agent/src/tool-router.ts) keeps only `tool_search` in unrestricted chat. A direct reference, a matching skill, a narrow topic hint or a file attachment can make specific schemas available immediately. The model decides whether to act. A chat with an explicit small allowlist or no search permission receives its authorized schemas directly. Selection happens after filtering, and approvals still apply at execution. The maximum number of discovered names is 40 per conversation. Searches return four hits by default and support `limit` (1–25) and `offset`. Use the returned `nextOffset` to continue. A search by exact name takes precedence over a category.

A turn starts with a short history of successful calls, capped at eight names from the two preceding user requests. Speculative matches expire at the turn boundary. This is a bounded follow-up heuristic, so a recent tool can still appear after an unrelated question. Schema order stays stable across reordered calls to preserve provider prefix caching. Background goals keep their progress tool, and a conversation with notes keeps its folding tool.

The prompt lists up to four skill hints and four enabled MCP server names. A local, file-stamped metadata index supports skill matching and paginated `skill_list` queries. Matching instructions accompany the request. Explicit reads, boot-time version tracking and the management UI can still read full skill files. Forge restores enabled tool definitions locally. A search does not invoke the matching plugin. After five idle minutes, Forge drops the cached HTTP client or stops the managed stdio child. The timer starts after the last concurrent call finishes. Disabling a service still evicts its client immediately. See [5.1 notes](5.1.md).

`memory_recall`, `memory_remember`, `memory_forget` and `fs_read` each combine several operations. `stepOf` resolves the underlying operation before permission checks, logging and bot allowlist enforcement. Older names still work.

### On-demand acceptance

The [constitution](../CONSTITUTION.md#small-core-capabilities-on-demand) sets these targets. Record failures, especially on task switches and interrupted calls, alongside successful runs.

- **Unrelated conversation.** Compare `你好` and `Hello` on a clean installation, with 100 unrelated skills and 25 MCP servers offering eight tools each, and again with a larger catalog. Measure the extra input at each size. Keep hints bounded independently of catalog size. After indexing, neither greeting should read skill bodies, include unused schemas, start plugin processes or contact those services.
- **Useful hints.** Compare discovery alone, a short hint (name, purpose and a usable handle or safe path), and directly providing the relevant schema. Use the same model, permissions and task in each run. Include ambiguous requests and similar tools. A hint should help the model choose correctly or avoid a lookup. Check that a handle can actually be resolved and that metadata stays within the bot's scope. Showing a hint must not start a service.
- **Bounded discovery.** With 200 plugin tools, a category search with `limit: 1` should return at most one match and a way to continue. Count both the result text and the next request's tool schemas. Do not list the remaining names. A specific match outside the first page must still be discoverable by purpose in Chinese and English.
- **Task lifetime.** Keep a needed capability through follow-ups to that task. Unrelated work in the same bot should start clean. Stop or revocation must prevent new actions under the old grant. Release idle clients without interrupting another authorized task. Keep user controls available even when no optional tool is loaded.
- **End-to-end check.** Compare completion, wrong tool choices, time to first useful action, total time, discovery calls, retries, cached and uncached tokens, cost per successful task and permission prompts. Test both cold starts and follow-ups. Evaluate the trade-off separately for each model and kind of task.

<a id="what-she-reads-of-a-long-conversation"></a>

## Conversation context

The conversation stores numbered messages, calls and results. At each step, `packages/agent/src/turn/conversation.ts` assembles context using the rules in `packages/agent/src/context.ts`.

- **Notes.** Each note replaces a specific interval of messages in the model context (`packages/agent/src/context-notes.ts`). When notes themselves become too long, older ones merge into a summary that identifies the contributing intervals.
- **Voluntary compaction.** At 70% capacity the prompt reports context usage and the largest removable section. The model can call `context_fold` with a note. Nyx rejects folds that would cost more in cache invalidation than they save.
- **Automatic compaction.** At the limit Nyx targets 40% utilization. It first truncates large results and call arguments, then summarizes older messages, even within one long turn. Calls stay paired with their results. Truncation markers identify the original messages.
- **Recall.** `memory_recall` ranks matching messages and retrieves complete messages or ranges by number. Access can cover related chats, goal turns, plan runs and delegated work. A bot can retrieve its own conversation history. Giving it all tools does not grant access to private conversations belonging to Nyx or another bot. Sentinel restores external-content markings on retrieval.
- **Cache stability.** Truncation choices persist across restarts. Matched skill instructions accompany the relevant message to keep the system prompt stable.
- **Model profiles.** `packages/llm/src/profile.ts` defines context windows, useful history, token counting and cache markers by model.

`packages/cli/tests/long-job.spec.ts` simulates a 200-message task and measures how much input is processed again at full price.

<a id="which-model-does-the-work"></a>

## Model routing

The router (`packages/router`) uses `work.ts` to classify tasks for model and reasoning-effort selection. Work types include conversations, delegated tasks, goals, goal reviews, retries, plans, internal queries and image tasks.

- **First connection.** Web, app and terminal setup run a short test before saving a model key. A fresh installation uses the tested model for every role, with no fallback. Web and app setup let the owner enter a model ID. The optional terminal wizard tests the selected provider's fast model on first use. Rotating the current provider's key keeps the owner's routes and reasoning effort. When switching providers, the wizard carries over an existing Fast, Mixed or Best strategy if possible.
- **Model pairs.** Mixed uses the fast model for routine work and the stronger model for demanding tasks and second attempts. Fast and Best choose one for all roles. The router refreshes available models daily, keeps the previous list if a provider is unavailable, and consults `packages/llm/src/catalog.ts` when it has no live list. Manually pinned models stay fixed.
- **Costs.** With an active spending limit, the router reserves the full input window and capped output before sending a paid request. Usage reports settle the reservation. The estimate accounts for prompt tokens, cache reads and writes, and output. Missing write prices default to 1.25 times the input rate. The provider's invoice can differ due to discounts, regional pricing, extended storage and other add-ons.
- **Long prompts.** Count every input token, including cache reads and writes. The tier applies to the entire request. For the catalogued [OpenAI GPT-6 models](https://developers.openai.com/api/docs/pricing?context-length=long&latest-pricing-expanded=true), above 272,000 tokens input and cache rates double and output costs 1.5 times as much. [Grok 4.3, 4.6 and 4.7](https://docs.grok.com/developers/pricing) double their rates starting at 200,000 tokens. [Claude Haiku 5.5](https://platform.claude.com/docs/en/about-claude/pricing) charges five times the base rates above 100,000 tokens. See [Google AI Studio](https://aistudio.google.com/docs/pricing) for Gemini rates. The Web connection screen shows the standard input and output rates and the threshold where available.
- **Google transcription.** When Gemini handles audio, `NYX_GEMINI_STT_MODEL` takes precedence over a Gemini model selected by `SOVEREIGN_STT_MODEL`. With neither setting, Nyx chooses [Gemini 3.5 Flash-Lite](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite) when the provider lists it, keeping Gemini 3.8 Flash as the existing default otherwise. A recording stays with the selected provider.
- **Run records.** `run-book.ts` records model choice, costs and outcomes, including review verdicts, retries and owner corrections.
- **Adaptive selection.** `learning.ts` starts evaluating alternatives after 40 judged runs for eligible choices. Evidence loses weight with age. The usual route remains eligible until its results give reason to change. Alternatives must reach 90% confidence of an 80% success rate. The router chooses the lowest estimated cost among eligible candidates, falling back to the strongest route when none qualifies.
- **Exploration.** For goals the router compares models and effort levels. Chats compare the usual and strongest choices. Eligible requests have a one-in-eight sampling probability for a potentially cheaper alternative. Requests involving money, messages or deadlines are excluded. Owners can disable learning. Explicit effort settings and pinned choices constrain routing.
- **Conversation stability.** Keeping the same choice within a conversation preserves cached input. A provider change can require reading earlier context again at full price.

<a id="slots-where-a-better-one-next-month-fits-in"></a>

## Service slots and adapters

A slot defines a provider contract in `packages/slots`. Implementations, called makers in code, live in `packages/adapters`.

| Slot | Contract | Implementations |
| --- | --- | --- |
| `search` | Find pages for a query | Keenable including keyless access, SearXNG, Brave, Tavily, Exa, Firecrawl and DuckDuckGo as a last resort |
| `reader` | Retrieve public pages requiring rendering or alternate access | Keenable including keyless access, Firecrawl and Tavily |
| `mail-ways` | Read and send mail | IMAP and SMTP |
| `coding-agents` | Execute project tasks through the Agent Client Protocol (ACP) | Claude Code, Codex, Antigravity and FreeHand |
| `voice` | Transcribe recordings or synthesize audio | Wyoming, OpenAI-compatible servers, OpenAI and Gemini transcription |
| `payments` | Quote, pay once and resolve status | No production adapter |
| `computer` | Return screen text or images and execute one action | Paired desktop clients and the isolated server desktop |

Nyx launches the [Claude Code adapter](https://github.com/agentclientprotocol/claude-agent-acp), [Codex adapter](https://github.com/agentclientprotocol/codex-acp/blob/main/readme-dev.md), [Antigravity's native ACP server](https://antigravity.google/docs/ide/extensions/acp/) or [Microsoft FreeHand](https://github.com/microsoft/FreeHand) (`freehand --provider anthropic ... acp`, falling back to `uvx --from freehand-ai==0.2.1`) in the workspace. Antigravity runs `agy acp --process-per-session` with a pinned Linux x64 or arm64 archive verified against the SHA-256 recorded from [Homebrew](https://formulae.brew.sh/api/cask/antigravity-cli.json). A pre-existing `CODING_GEMINI_KEY` registers the legacy Gemini CLI separately at startup.

When an adapter requires a permission mode, Nyx checks [ACP session configuration options](https://agentclientprotocol.com/protocol/session-config-options) before sending the task. If the agent only reports the older `modes` field, Nyx uses `session/set_mode` when needed.

An assigned coding route uses the agent ID for both sign-in and ACP jobs, including jobs with a dedicated workspace user. The child process receives the internal router address in the upper- and lower-case HTTP proxy variables. Upstream proxy credentials stay at the router. Metered provider calls use the same route from the app through the coding key broker. Client support for proxy variables varies. These settings do not configure separately launched desktop applications.

Slots supporting fallback try configured, eligible providers in the owner's order and report failures. Private data and actions have additional constraints. A reader receives only public URLs. A private link extracted from email must stay out of external readers. An uncertain mail delivery counts as sent unless the adapter can establish failure. A custom speech endpoint receives its own requests exclusively.

To add an implementation, export a maker and register it in `packages/adapters/src/index.ts`. Declared keys appear in setup, the app and `vault_status`. Use the credential and time-bounded transport provided for the service. Keep provider secrets scoped to their destination. The adapter cannot grant approval.

A tool declares what it `touches`, including external text, private data, other people, money, devices or persistent changes. Sentinel combines these declarations with named rules and applies the strictest requirement. Monetary actions require individual approval even when the general policy says always allow.

### Payments

The payment slot remains empty until an implementation is connected. The related UI and tool stay hidden. Tests exercise `packages/payments` with stand-ins.

A free quote precedes a payment. The ledger supplies the site, total amount and purpose for a one-off approval. Each payment is attempted once. An ambiguous outcome counts as spent until the adapter resolves it through a status check. Both per-payment and rolling 24-hour limits are required. The append-only ledger excludes card numbers. An overcharge suspends further payments pending review.

### Voice

`packages/voice` selects transcription and synthesis independently. `packages/web/src/voice-routes.ts` provides authenticated settings and audio endpoints. The app shows service, model and voice configuration plus key-presence flags. The key fields are write-only.

- **Provider selection.** With no custom address, transcription can use saved OpenAI or Gemini credentials. When neither is available, the app can use browser speech recognition, which may send recordings to its vendor. Default synthesis uses the configured OpenAI service. Self-hosted alternatives include OpenAI-compatible Whisper or Kokoro endpoints and Wyoming services such as Piper. Wyoming transcription expects a compatible WAV recording. Telegram's compressed voice messages require another transcription adapter.
- **Credential boundaries.** A custom endpoint receives only its dedicated `NYX_STT_API_KEY` or `NYX_TTS_API_KEY` bound to the exact address by the corresponding `_URL` setting. Address changes invalidate the old binding. Speech requests no longer inherit `SOVEREIGN_PC_LLM_API_KEY`. The app accepts dedicated keys only with HTTPS or loopback HTTP. Plain HTTP and Wyoming TCP require local addresses. The OpenAI-compatible adapter rejects redirects and limits transcript and audio response sizes to 1 MiB and 16 MiB respectively.
- **Data flow.** `mic.js` captures 16 kHz audio with echo cancellation and noise suppression. During calls, voice detection uses a higher threshold while audio plays and waits about 640 ms of silence before submitting a WAV segment to `/api/voice/transcribe`. The chat model receives the transcript. Gemini transcription uses the model request pipeline. Direct speech endpoints may charge separately.
- **Playback.** `voice-call.js` follows the run's event stream and submits complete sentences to `speaker.js`. Only the current sentence and the next one may be in flight. `/api/voice/speak` streams binary audio for `Accept: audio/*` and preserves the older JSON response for other clients. Supported browsers use Media Source Extensions for progressive MP3 playback. Other formats play as buffered audio.
- **Interruption.** Capture continues during playback. Speaking stops the audio and cancels queued synthesis. Disconnecting the response cancels the upstream request. Generation counters discard late transcripts and replies. The underlying task and its approvals remain active. The call uses separate transcription, chat and synthesis stages. Spoken input cannot approve actions. Approval details remain on screen.
- **Device fallback.** The offline backup is off by default. After a service failure the app can use an explicitly selected local voice. Android checks that the requested voice is installed, usable offline and actually selected by the engine before speaking. Without a usable backup the app shows text.
- **[Direct calls](realtime.md).** The optional `VoiceMaker.negotiate` adapter handles OpenAI-compatible WebRTC signaling. `realtime-routes.ts` checks authentication, explicit consent, configuration revision and spending limits. The service receives a dedicated key tied to its exact URL. The client sends media straight to the service outside chat routing. A separate local preview and explicit grant control screen images. Provider data-channel events can update captions and playback state only. Clients stop on navigation, backgrounding, failed access checks and timeout.

### Computer control

Desktop control spans `packages/computer`, the provider adapter and the local driver. A paired machine, an SSH destination and a device authorized for VPS maintenance have separate permissions.

1. **Pairing.** `packages/mesh` issues a single-use six-digit code, normally valid for ten minutes. A separate receipt lets the owner check or cancel pairing without resending the code. The desktop checks secure key storage before pairing. It initiates one authenticated WebSocket to `/nyx/computer` with its device key. The desktop needs no listening port. Revocation closes the connection. Both endpoints test their messages against `packages/slots/computer-protocol.json`.
2. **Targeted calls.** Selecting **Start voice task** passes a device ID through one-use session storage. The call checks `/api/computers`. The server checks pairing, capability, availability and session ownership on every spoken request. A targeted request allows only the `computer` tool and carries a server-supplied `toolTarget`. Calls with different targets cannot merge with one another or with unscoped work. The tool filters device listings and checks the target before approval and again before execution. These runs do not replay after restart. A normal text task starts as an editable draft.
3. **Approval.** The owner approves one machine, an app allowlist and a maximum duration of one hour. The computer guard verifies the most recently observed screen before acting. Outside the approved apps, the model receives only the app name. Password fields reject automated input. Sending, signing in, purchasing and ambiguous actions such as an unlabeled coordinate, OK or Enter can require another approval.
4. **Local enforcement.** `apps/desktop/src/computer/desk.js` independently enforces the app list, expiry and screen state. Local input or **Take over** invalidates pending actions and suspends observation until the owner returns control. Escape twice within 600 ms or **Stop session** ends control. The in-call controls remain available during voice playback. Disconnects and expiration also end control. Hanging up ends voice capture and playback. Already approved work can continue with controls in chat.
5. **Platform limits.** Windows and macOS also handle screen-lock events. Electron lacks the same lock event on Linux. X11 needs a window manager, XTEST and XInput 2. GNOME Wayland supports keyboard and accessibility actions without mouse input or screenshots. Control stays unavailable if the driver cannot detect owner input for takeover. Where screenshots are supported, the driver masks unapproved windows and secret fields and can return only changed regions. Starting a call does not capture a screenshot.

The optional server desktop in `deploy/vps/desktop` runs the Linux driver under plain Node in a network-isolated container. `packages/adapters/src/computer/server-desktop.ts` initiates the same protocol over a private socket shared with the app. The separate owner input path in `linux/owner.js` lets `desk.js` recognize owner input and immediately suspend automation. The desktop runs as the workspace user and shares workspace files.

## Coding agents

`packages/coding` runs provider programs in the isolated workspace. A coding agent receives a project copy. Key-based jobs also receive a short-lived token. The app opens a channel through `door/inward.ts`. The proxy in `key-door.ts` substitutes the owner's key only for the approved provider and invalidates the token at job completion. Nyx uses the Agent Client Protocol (ACP) through `packages/adapters/src/coding/acp.ts`.

- **Project transfer.** `parcel.ts` creates a single-commit Git bundle of the current project. It excludes history, ignored files, `.env` files and recognized key filenames. Secrets embedded in ordinary files can still travel with the project. Git settings that execute programs prevent transfer. The returned bundle becomes an `agent/…` branch. The original project changes only after a merge. Import protects ignored paths and avoids overwriting branches that have advanced.
- **Permissions.** Nyx handles ACP permission requests only during the active prompt and only for its session. The client rejects explicit paths outside the copy. A file action still needs approval because the client cannot verify a symlink target in the other process. Commands go through the owner's rules. The workspace enforces process isolation independently of what the agent reports over ACP.
- **Project access.** Each agent requires owner approval for the specific project directory because its provider can read the transferred files. A symbolic link to a different directory requires a separate decision.
- **Limits.** A job normally gets half an hour and can run for up to three hours. Paid jobs have no implicit dollar cap. An optional positive `codingJobBudgetUsd` or `NYX_CODING_JOB_BUDGET_USD` cap applies across continuations. Each paid job gets its own workspace identity. A short-lived token lets it use standard text inference on listed Anthropic Messages, OpenAI Responses and Gemini generateContent routes. The proxy refuses unpriced operations, hosted tools and requests that cannot fit. An expensive model can exceed this limit even if the prompt is short because the proxy reserves the entire input window.
- **Receipts.** SQLite reserves each request in microdollars before the provider gets the key. Where a cap applies, parallel requests share the same balance. Only complete usage from the provider settles that request. A dropped connection, interrupted stream or invalid receipt keeps the reservation across restarts and blocks continuation. The CLI's own cost reports cannot release funds. Metering covers catalogued token charges. Nyx blocks key-based jobs whenever the separate job ledger cannot enforce an active shared limit, including a capped goal or a hard daily limit.
- **Plan sign-in.** Subscription plans such as Claude, ChatGPT/Codex and Google/Antigravity use the provider's official CLI authentication flow. Nyx does not extract or store OAuth tokens; `packages/cli/src/cli-plans.ts` can also invoke those authenticated official CLIs as general model routing backends (`claude-plan`, `codex-plan`, `antigravity-plan`).

<a id="how-one-answer-comes-about"></a>

## Turn execution

Each message passes through five phases in `packages/agent/src/turn`. The phases share a `Turn` object.

1. **Prepare** selects the conversation and route, identifies relevant memory and attachments, and saves the message.
2. **Request** assembles model input, compacts history if needed and determines whether this is the last step.
3. **Stream** publishes model output to connected clients as it arrives.
4. **Finish** records the response, runs independent tool calls concurrently, serializes operations that require it and decides whether another round is needed.
5. **After** handles learning once the answer is available.

`live-runs.ts` manages one active turn per conversation, event subscribers, queued requests and recovery for durable runs. Reconnecting clients resume after their last event. The server can finish a response after clients disconnect.

**Concurrent work.** Each new owner message starts a run. Before the next model request the active turn can absorb compatible queued messages (`beside.ts`). A slow step or pending approval can continue in the background while the conversation receives a pending result. Completion arrives as a separate step, keeping each call paired with its initial result. `step_change` reports progress, sends instructions to delegated work or cancels the step. A run can remain active after delivering an answer. On restart, the conversation identifies outstanding steps for recovery.

**Background events.** Goal results and other updates enter the conversation as assistant messages outside call/result pairs. The model receives them as background information distinct from the owner's instructions.

- **Loop detection.** `guards.ts` detects repetitive argument streams, repeated reasoning and identical calls with unchanged results. Nyx interrupts the loop, provides feedback to the model and surfaces persistent failures to the owner.
- **Time accounting.** `clock.ts` allows two hours of work per answer by default. Time waiting for an approval in this run or a delegated run is excluded.
- **Secret handling.** `packages/kernel/src/hidden-secrets.ts` substitutes opaque references for recognized secrets in files and program output before storage, logging or model use. Supported tools can resolve references for workspace commands or files. Sentinel evaluates the resolved action. Owner-facing text retains the reference.

`NOTICE` lists files derived from Alma. `pnpm run verify:pure` checks the list.

<a id="how-she-works-on-a-goal"></a>

## Goals and delegation

A goal records the desired outcome in the owner's words. Each work turn starts a new conversation with the goal, notes and recent events. This bounds conversation growth and limits restart recovery to the interrupted turn. The model chooses the next actions. `packages/agent/src/goals/work.ts` enforces the lifecycle.

- **Status.** A turn ends with `goal_update` reporting more work, waiting until a specified time, a blocker or completion. A missing update triggers one reminder.
- **Review.** A separate read-only conversation checks the actual tool results. Only the final verdict line determines whether the goal is met, needs more work or is impossible. Quoted material cannot supply the verdict from an earlier line. Three unsuccessful reviews return the decision to the owner.
- **File receipts.** After a positive review, `packages/agent/src/goals/evidence.ts` checks up to 24 workspace files. The worker in `packages/cli/src/goal-work.ts` reads each nonempty file up to 32 MiB and records its path, size and SHA-256. Missing or unverifiable files pause delivery. A checked link serves only bytes that match the recorded hash. The receipt contains no copy of the file.
- **Interrupted file changes.** Goal turns bind a workspace-relative path, an operation digest and the expected file digests before and after each `fs_write` or `fs_edit` to the durable assistant row and call index. The workspace rechecks a pinned destination before replacement. The private SQLite journal stores no copy of the text. Local and container workspaces use the same checks. An older workspace service that lacks the preparation protocol cannot apply the operation.
- **Resuming a change.** The next worker checks its current file access and the actual bytes before sending another model request. An exact result is carried into the receipt. The guard suppresses a replay while the interrupted work is being resumed. A surviving original can be retried if there is no evidence of a successful write. A missing proof, a conflicting edit or revoked read permission can pause the goal. Evidence survives an interruption during read-only review. The final check compares the latest trusted digest with the actual output, including names absent from the initial request. Shell commands, arbitrary external programs and ordinary chat tools are outside this file journal.
- **Limits.** Each goal tracks usage, including delegated runs, and turns. A missing monetary limit is stored as zero. Only a positive, explicit limit enables task-level cost reservations. Uncapped tasks still respect configured daily limits. The 40-turn checkpoint and progress checks apply independently. Reaching a limit pauses work. The owner changes the limit and resumes the goal in separate actions. Both check the current revision. A new limit must cover spent and reserved funds and turns already started. Reaching the daily cap prevents new paid turns.
- **Progress.** Nyx compares tool results with earlier results across the goal. Three consecutive turns without new evidence trigger owner review regardless of the model's progress report.
- **Recovery.** Failures retry after one minute and then five minutes. A third failure reaches the owner. After a restart the next turn receives completed steps, any uncertain action and the previous external-content markings.
- **Schedule creation.** A goal records its local plan and a receipt in one SQLite transaction. The receipt binds the session, assistant row, call offset, bot, arguments and saved plan including permissions. Recovery checks the original call and unchanged row before continuing and blocks repeated schedule creation in that goal. Edits, runs and deletions invalidate the receipt. A matching title or a plan from an older version is insufficient.
- **Missing receipts.** Check the destination and any pending drafts in Activity. Leaving the outcome uncertain keeps the goal paused. A note or a legacy `checked` request cannot authorize another attempt. Confirming all interrupted steps took effect lets the goal continue with those tools protected against replay. This decision comes from the owner and does not create a provider receipt.
- **One retry.** When exactly one interrupted operation is eligible, the owner can confirm it did not take effect and authorize one identical attempt under current permissions. This covers schedule creation and SMTP submissions with the original sender binding. SQLite records the claim before dispatch, including across restarts. A schedule needs a matching stored plan. A draft waiting for approval and a missing SMTP acknowledgment both leave the goal unverified. The guard covers the reviewed tool in that goal and groups the mail, calendar, connector and draft entry points together. It cannot identify equivalent effects in arbitrary scripts or in a different goal.
- **Owner input.** New instructions reach active work before its next step. A message arriving too late starts another turn even if the preceding turn reported completion or a wait.
- **Concurrency.** Up to three goals run concurrently. Waiting for approval, for up to a day, releases a work slot.
- **Delivery.** Results and questions return to the originating chat. Recent completions from the previous day also appear in the prompt.
- **Delegation.** Background work delegated to a bot becomes a goal carrying its instructions, limits and tool restrictions. Its tool access cannot exceed the delegating run's authority.

The append-only `goal_events` table records lifecycle events. Database rules reject edits and deletion. Starting a goal, answering a request or increasing a budget requires owner authority. An external page or a scheduled plan cannot grant it. In a chat containing outside content, new goals, recurring plans and other background work require confirmation unless the instructions match the owner's own words. Sentinel markings persist across goal turns.

A bot's job is defined by written instructions. Each prompt component knows the identity of the reader. This scopes pinned memories and preferences to the appropriate bot. Parent runs determine delegation identity and handoff depth. Plans retain the tool restrictions of their creator or editor. `packages/agent/src/thinking.ts` maps the usual and strong choices to model roles configured by the owner.

Older projects migrate to goals with their steps preserved as notes. The original file remains available for rollback, apart from a completion marker.

<a id="her-memory-is-a-folder-of-files"></a>

## Memory files and indexing

Nyx stores memories, rules, promises and relations as Markdown files with metadata under the data directory's `memory` folder. The files are authoritative after migration. `state/memory.sqlite` indexes full text (FTS5), vectors and relations. `nyx memory rebuild` reconstructs the index.

```text
memory/preference/likes-tea.mem_3f2a91bc12.md     preference record
memory/earlier/…                                  superseded versions
memory/rules/…  promises/…  relations/…
memory/bots/scout/…  teams/editor+primary/…       restricted audiences
```

- **Reconciliation.** `packages/memory/src/files.ts` records the last synchronized content. A manual file change updates the index. A changed database row can indicate an interrupted write or an older installation, so Nyx updates the file. A file without metadata becomes a new memory. Detected credentials prevent import. Legacy records containing secrets or unsafe instructions stay in the database and appear in the app's migration report.
- **Migration.** On the first upgrade from database-only storage, Nyx writes the files, rereads them and compares the results. The database remains authoritative until verification succeeds.
- **Git history.** `history.ts` commits changes with `git fast-import` without running hooks. The private repository has no remote. Startup regenerates its configuration. `packages/workspace/src/private-git.ts` isolates Git from user settings and keys. Commit messages exclude memory text. An unreadable repository is set aside and its location reported. Nyx creates a new repository and removes the old one at the next permanent deletion. Memory still works without Git.
- **Addresses.** `nyx://preference/mem_…` identifies a record and `nyx://preference` identifies a folder. `memory_recall` returns one line per search result, a preview for an address, or the complete record with `full`.
- **Audience.** New conversational facts, preferences, promises, relations and lessons belong to one bot. App additions and imports default to `private:primary`. Records marked `shared` and unscoped legacy files keep their audience. The owner sees all records. Shared document replacement needs an explicit acknowledgment. A model must request approval before writing a fact to another bot. Search and direct message reads enforce the conversation boundary for the main bot as well as other bots.
- **Evidence and expiry.** The runtime marks tool failures and denials separately. A proposed lesson needs matching text from a failed step in the same conversation. Decisions expire after 90 days by default. Prompt construction, recall and references in older conversations check validity at use time.
- **Lesson trials.** A proposal stays inactive while the owner checks one matching and one nonmatching example locally (Nyx pre-fills editable local drafts without any model call). Owner approval at the current revision arms it for seven days. One matching private request to the same bot claims the trial. Cancellation, interruption, failed tools and missing or truncated answers leave the suggestion off and require a new owner decision to retry. Only a completed answer linked to the original rule revision counts as a use. The owner can inspect that specific answer on demand before enabling the lesson for 90 days; an opt-in, default-off setting can also auto-adopt clean single-bot non-privilege style lessons after a clean trial with zero failed tools and zero outside text in either the source or trial session. Editing or deleting the answer invalidates that proof. Trial context is unavailable to later model requests, including in the original chat. Trials grant no capabilities. Replaying a file or restoring an old revision cannot authorize another use.
- **Library.** Pages and trackers record their creating bot. Older items belong to the main bot. Tool previews, prompts, list, read, update and share operations use the runtime identity. Pages can embed trackers from their own bot. Owner routes retain access to the entire library. File tools still use a shared workspace, so a new bot receives no file or shell tools by default.
- **Conflicts.** `memory_remember` returns possible contradictions so the model can supersede stale entries during the same turn. A relation that becomes true again receives a new validity interval, preserving the earlier one.
- **Semantic search.** Keyword matching runs locally by default. Vector indexing and queries go to a service only after the owner explicitly enables it under Memory.

<a id="how-a-change-is-taken-back"></a>

## Versioning and deletion

A change to a memory, rule or skill writes a `versions` record in the same transaction (`packages/kernel/src/versions.ts`). It records the content, actor and conversation. The database prevents modification or removal of version records apart from clearing their text.

- **Restore.** Restoring an older version creates a new version using its previous content.
- **External edits.** At startup and before each change, Nyx compares current content with the latest version. Manual edits to memory and `SKILL.md`, changes from older software and initially imported records appear as `found`.
- **Deletion.** Removed items leave searches, prompts and model-facing tools immediately. Removing a memory includes the superseded records behind it. The owner can restore deleted items for 30 days. Expiry or permanent deletion clears version text, erases the database content and rebuilds Git history without the deleted material. A single version can also be purged. A Git failure triggers a warning and a retry at startup. Original conversations and earlier backups have separate retention.
- **Skill assets.** Files accompanying a deleted skill stay in the database during the recovery window, outside workspace file access.
- **Model-initiated rollback.** `memory_history` and `skill_history` expose only model changes since the owner's last edit for automatic rollback. External content in a chat requires confirmation with the affected text shown.
- **Deduplication.** Nightly cleanup merges exact duplicates only. Only a duplicate written entirely by Nyx can be removed automatically. Age and similarity alone do not qualify an entry.

Each skill directory contains a `SKILL.md`. The prompt lists names and descriptions. The model loads instructions when relevant. Changes to an existing skill require approval. After daily review, a separate model request can propose turning a successful longer task into a skill. This separates untrusted tool output from rule generation. The owner sees the full proposal before saving it. Suggestions are limited to once a week, with a one-month pause after rejection.

<a id="how-a-step-gets-its-yes"></a>

## Permissions and approvals

Before tool execution, `sentinel` maps the operation to a category under **Settings → Permissions**. An ask decision suspends the step and records the request. The app receives the approval card and an alert. The originating chat channel and Telegram can receive a link. Only explicitly enabled Telegram reviews can decide eligible actions there. Approval applies to the exact reviewed operation once.

**Host maintenance.** Configuring `NYX_SERVER_CARE_SOCKET` registers `server_look` and `server_change`. `nyx server-care on` enables the restricted root service in `deploy/vps/server-care/helper.py`. The service verifies the caller's host UID and container cgroup over a Unix socket shared with the app. The owner pairs an approval device through **Settings → Server** using a 15-minute code. The service constructs each request from a fixed list of maintenance actions and verifies a one-time device signature within five minutes. Sentinel transports the request and response. Chat channels can decline only. Device notifications open the authenticated app. This feature provides no arbitrary host shell. See [server care](../deploy/vps/README.md#1a-server-care).

**Plugin definitions.** `packages/forge/src/mcp-pinning.ts` stores the accepted name, description and argument schema of each MCP tool with a SHA-256 digest and classifies tools deterministically (`classifyMcpTouches`) for financial, crypto/DeFi and messaging risk. A changed definition triggers an alert and forces re-approval before high-risk drifted schemas can run.

**External input.** Nyx marks text from mail, websites, files and services as external information, warns on email display-name spoofing and caps outbound drafts created in tainted sessions. Webhook-triggered plans run without private memory, files or accounts. Mail-triggered plans first use a separate model request without tools (`packages/agent/src/mail-reader.ts`). Only structured fields and the message ID reach the plan. Webhook payloads have no fixed schema and remain subject to the restricted execution context.

<a id="the-chat-apps"></a>

## Chat channels

`packages/channels/src/chat.ts` normalizes messages from seven chat platforms. Telegram has a dedicated bridge for interactive buttons and streaming replies.

- **Transport.** Telegram uses polling. Discord, Feishu and the owner's QQ OneBot server use persistent connections with progressively delayed reconnects (`live-connection.ts`). Slack, WhatsApp, Twilio and optional Feishu callbacks use authenticated `/webhooks/…` requests. The optional Feishu callback requires both verification token and encryption key.
- **Access.** `access.ts` accepts only explicitly allowed senders. An empty allowlist blocks everyone. Attachment retrieval starts after sender validation.
- **Shared rooms.** Only web search and page reading are available. Private memory, files and accounts are excluded. Shared messages do not create personal memories.
- **Delivery.** `pieces.ts` splits long responses at channel-specific limits while preserving code formatting.
- **SMS.** Texts from unrecognized numbers, including verification codes, are retained for one week. They are treated as data and cannot issue instructions.

<a id="her-workspace"></a>

## Workspace isolation

On a VPS, `deploy/vps/workspace` and `packages/workspace` run programs in a dedicated container. The app data volume, vault, site credentials and container engine socket stay outside it. Isolation and per-action permissions are separate controls.

- **Transport.** The app and worker share a directory with two Unix sockets. The app initiates requests, treats responses as untrusted, enforces size and time limits and avoids following links from the worker.
- **Keeper.** `door/keeper.ts` retains the privileges needed inside the container. It launches the worker as UID 10003, limits runaway processes and disk use, and installs only Debian packages listed by the owner in `NYX_WORKSPACE_PACKAGES`. The allowlist defaults to empty. Installed system packages are shared among workspace users.
- **Network.** `close-network` blocks private destinations before starting untrusted programs and drops authority to change the rules. `try-network` tests isolation as the worker. The app relies on isolation only after these checks pass.
- **Plugins.** `door/programs.ts` assigns separate users and directories to plugin programs. UIDs 20001 through 59999 also cover isolated paid coding jobs and are never reassigned. Programs communicate through the keeper and exit on disconnection. Plugin directories and installed programs are excluded from backups. Explicit local-network mode (`isBesideHer` in stored configuration) runs a plugin in the app container, where it could access memory and credentials.
- **Data leaving the workspace.** Sentinel inspects commands and scripts for actions affecting others (`way-out.ts`) and private information (`private-words.ts`). Inspection cannot reliably detect all behavior inside programs. An attachment copied to the workspace is readable by programs with access to that location.

`scripts/break-out.py` checks workspace isolation in CI.

### Local Linux isolation

Without the workspace container, `packages/workspace/src/walls` uses Bubblewrap around the same worker. The app performs the keeper's role over the same two sockets.

- The mount namespace exposes system programs, required `/etc` files, the workspace directory, a program home under `programs` beside memory and explicitly shared folders. Credentials needed during setup use a dedicated stream to keep them out of process arguments.
- The separate network namespace exposes two destinations backed by app sockets. A proxy in `net.ts` allows public destinations while excluding private networks, the host and Nyx. A separate endpoint handles keys.
- Startup checks in `try-out.ts` verify isolation. A workspace containing memory, Nyx itself or the owner's entire home is ineligible because its files can affect execution outside the isolated environment.
- Without verified isolation, `needsWalls` in `default-policy.ts` limits affected command and file categories to Ask or stricter. An approval covers a single step. The app's data directory remains excluded from file tools. Approved programs can use the privileges of the account running Nyx.

<a id="her-way-out"></a>

## Outbound routing

`sidecars/egress` is a Go router using the standard library. Routing is optional. `nyx egress on` prompts separately for proxy protocol, host, port, credentials and scope. The overlay in `docker-compose.egress.yml` defines separate internal networks for the app, workspace and browser. Rootless Podman uses Netavark bridges. Older Docker deployments require Docker 28 and Compose 2.24.4 or later for routing.

- **Scoped traffic.** The app derives an opaque routing key from the workload type and stable Bot or coding agent ID. `/binding` on the private control socket selects the upstream by name. A profile receives a permanent listener in the range 18100–18999 on its private bridge. Workspace routes also have a matching app listener for metered requests. The router retains the high-water mark on reset, so a volume supports 900 allocations. Listener numbers select routes and do not authenticate untrusted code on the same bridge. No profile can override a block rule. A pending change is recorded before committing so an interrupted update cannot silently enable direct access.
- **Origin.** The router identifies the source by its network listener. The app has one listener for owner-configured destinations, which may include a local service, and a strict listener for addresses supplied by models, pages or mail.
- **Policy.** `rules.go` selects the first matching rule. An unmatched request is blocked. A configured catch-all rule usually permits direct access. Unreadable settings block routed traffic. Proxy destinations are resolved by the selected proxy.
- **Failures.** `open` in `router.go` applies the same routing policy to connections, HTTP requests and follow-up checks. Proxy failure returns an error and alerts the owner. Traffic assigned to the failed proxy remains blocked. New rules close active connections whose routes would change.
- **Destination checks.** `door.go` compares the requested destination with the name visible at the beginning of the connection. It rejects inconsistent routing and ambiguous names. These checks cannot prove a website's identity on shared infrastructure.
- **Limits.** Each listener accepts up to 256 concurrent connections with bounded headers. Idle connections close after five minutes. Client programs cannot address the configured proxies directly.
- **Clients.** `packages/kernel/src/way-out.ts` configures Node proxy variables for `fetch` and WebSockets. `guardedFetch` and mail explicitly request connections. Programs must support proxy settings. Host updates, image builds, certificate issuance and local model services fall outside the routed internet policy.
- **Storage and testing.** Proxy credentials live in the router volume outside backups. `scripts/check-way-out.mjs` checks routing in real containers under normal conditions, proxy outages and router outages. See [network and proxies](../deploy/vps/README.md#1b-network-and-proxies).

<a id="her-browser"></a>

## Browser isolation

For interactive websites, `packages/browser` controls Chromium. On the VPS it runs as an unprivileged user in `deploy/vps/browser` with its own sandbox, a dedicated network and a seccomp allowlist on supported 64-bit Linux architectures. A low-memory installation can omit Chromium. `nyx browser on` enables the service. **Settings → Browser** opens the live view.

- **Control channel.** `door/keeper.ts` starts the display and Chromium. The Chrome DevTools Protocol travels through a private Unix socket shared with the app and then a pipe. The browser container exposes no debugging port to websites.
- **Observation.** The model receives a text representation with numbered controls, including controls inside frames. Actions use mouse and keyboard events. Screenshots require explicit requests. Every Bot has a separate Chromium process, X display, clipboard, persistent profile, login index and file staging directory. Tab ownership is also recorded per profile. The old default profile belongs to the main Bot alone. Profile selection uses the server’s task identity, including delegated work. All profiles share one container, UID and network namespace. Owner-authorized files in the workspace remain subject to the normal workspace permissions. A raw single CDP endpoint cannot provide Bot isolation and rejects secondary profiles.
- **Action classification.** `effects.ts` examines button text for sending, account access, payments and crypto/DeFi wallet/swap/sign actions. A model declaration can raise the required protection. Payments and account grants require approval regardless of presets or temporary trust. Sentinel checks copies of private text leaving for an unrequested destination, including fragments or clipboard content. This matching cannot reliably recognize paraphrases.
- **Revalidation.** Actions within a conversation run sequentially. Immediately before a click the browser checks the tab, site, control, text and price again. A mismatch cancels the action.
- **Credentials & personal vault.** Vault v3 (`AES-256-GCM` with per-write `HKDF-SHA512` subkeys) stores encrypted site logins, payment cards (`CARD_*`) and contact/shipping profiles (`PROFILE_*`, managed by `PersonalVault`). `vault_info` lets Bots inspect saved entries and non-secret contact details without ever revealing passwords, TOTP keys, full card numbers or CVCs; third-party plugins are blocked from resolving `CARD`/`PROFILE`/`VAULT` keys. `sign_in` injects logins into matching HTTPS pages, `fill_profile` autofills contact/shipping forms, and `fill_card` blind-fills HTTPS payment forms and secure payment iframes without auto-submitting. Known passwords and card numbers are redacted from text, fields and screenshots.
- **Takeover.** `hand_over` pauses the run for verification or another manual action. The app displays a page sized for the owner's screen. Input during takeover stays out of the conversation. Other chats can continue in their tabs. A server restart preserves the pending request and page for resumption.
- **Site identity.** `door/start.ts` configures Chromium's actual Linux environment, language and time zone consistently across headers, pages and workers. `deploy/vps/browser/policies.json` restricts WebRTC paths that could bypass the proxy.
- **Network checks.** The browser uses the workspace's `close-network` protection and startup probes. It uses the container's resolver. A failed isolation check keeps the browser disabled.
- **Files and persistence.** Browser transfers use the private channel to the workspace. Nyx downloads PDFs for document processing. The `browser_profile` volume preserves cookies across updates. If Chromium cannot open it, a fresh profile starts and the old one remains available. Backups include saved site credentials and exclude the browser profile.

`scripts/check-browser` drives a real Chrome instance through complex pages. `scripts/check-server.mjs` tests the container deployment.

## Checks

`packages/cli/tests/outside` exercises the built program through the web API, chat channels, a stand-in model and mid-task restarts. `NYX_OUTSIDE_BIN` selects another build. `NYX_OLD_BIN` supplies the previous build for upgrade and rollback testing.

`.github/workflows/ci.yml` runs type checks, lint, tests, upgrade and rollback checks, mail and browser tests, deployment checks, Podman installer tests and one-line installation checks across four systems. It calls `desktop.yml` for Linux and Windows. The macOS workflow has a narrow exception for a main-branch push changing only release orchestration. `android.yml` tests virtual devices. `screens.yml` captures phone and desktop views with a model stand-in. Browser scenarios cover interrupted speech playback and an approved voice task on a simulated paired computer.

A maintainer dispatches `release.yml` manually on the current tip of `main`. It verifies successful CI and screenshot runs for that commit and checks the Android push workflow when present. It starts fresh desktop and Android builds. The `include_macos` input controls macOS testing and publication for that release.

The Android jobs test one APK on Android 10, 13, 16 and 17 with disposable keys. A separate runner re-signs unchanged contents under the `android-release` environment. Android 10–16 use RSA-4096. Android 17 verifies both P-384 and ML-DSA-87 using v3.2, with two rotation proofs from the same RSA certificate. [Publisher keys and verification](../apps/android/README.md#publisher-keys) covers setup and upgrades. The release job uses the root package version to create the tag and publish verified artifacts.
