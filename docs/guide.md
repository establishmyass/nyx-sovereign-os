# Guide

Install Nyx, connect a model and start a conversation. Add other services when you need them. For the short version, see the [README](../README.md).

- [Install](#install)
- [The app](#the-app)
- [Permissions and approvals](#permissions-and-approvals)
- [Server management](#server-management)
- [Personalization](#personalization)
- [Memory](#memory)
- [Plans, goals and bots](#plans-goals-and-bots)
- [Mail, calendar and web search](#mail-calendar-and-web-search)
- [Browser](#browser)
- [Plugins and skills](#plugins-and-skills)
- [Library](#library)
- [Chat apps](#chat-apps)
- [AI models](#ai-models)
- [Coding agents](#coding-agents)
- [Voice](#voice)
- [Sign-in and backups](#sign-in-and-backups)
- [Network and proxies](#network-and-proxies)
- [Your computers](#your-computers)
- [For developers](#for-developers)

## Install

### On a VPS

Use a full Debian or Ubuntu VPS with systemd, cgroup v2, user namespaces, 10 GB of free disk space and a domain you control. Allow 4 GB of RAM for Chromium or 2 GB without it. Point the domain at the VPS and open TCP ports 80 and 443 at the hosting provider. Keep SSH available. Use a private interactive SSH session with root or sudo access. Disable terminal recording and clipboard sync before starting.

```bash
curl -fsSL https://raw.githubusercontent.com/establishmyass/nyx-sovereign-os/main/install.sh | bash
```

1. Review the terminal guide. It shows the detected system, memory, container engine and browser choice. Confirm the proposed changes. Check the firewall prompts carefully if this VPS already hosts other services.
2. Enter the hostname, for example `nyx.example.com`. The installer builds the services and checks DNS and HTTPS. If a build fails, use the private log path shown in the terminal. For an HTTPS failure check the DNS records and firewall, then run `nyx link`.
3. Choose how to open Nyx. The **public QR code** opens `https://your-domain/download` for the Android APK and desktop downloads. Copy the server address to the app. On Linux use the AppImage, mark it executable and launch it. For web access, open the private link directly in a browser.
4. The **private first sign-in link** expires in ten minutes. Anyone with it can try to become the owner. In the app, verify the domain and paste the link only into **Private link** on the first sign-in page. Set a password, scan the authenticator QR code or enter the setup key, then provide a fresh code. Store the ten recovery codes privately.
5. Open **Connect a model**. Select a provider and model, enter a key if needed and choose **Verify and start**. The test sends a small request and can incur a charge. Once it succeeds, start chatting. You can skip this step and return through **Settings → AI model**.

Use `nyx link --revoke` to invalidate an unused link. Run `nyx link` in a private terminal to replace an expired link. After owner setup, that command shows only public addresses. If a terminal cannot display the link safely, run `nyx setup password`. The [server guide](../deploy/vps/README.md) covers unattended installations and recovery.

Fresh installations use **rootless Podman** under a dedicated `nyx-podman` account. Installing packages, configuring host ports and managing the firewall still require administrative access. If the one-line installer detects an existing legacy Docker installation of Nyx, it automatically takes a verified encrypted backup, migrates your volumes and settings in-place to rootless Podman, rolls back cleanly to Docker on startup failure, and cleans up legacy Nyx Docker resources after health verification. For the first upgrade from 4.2, follow the [5.0 migration instructions](5.0.md#before-switching-from-42). For later updates, run `nyx update` or repeat the one-line command. To remove Nyx cleanly, run `nyx uninstall` or the [one-line uninstaller](../deploy/vps/README.md#uninstall). Do not edit `NYX_ENGINE` by hand — changing it without migrating selects an empty data store.

### On your own computer

For a source install, use Node 24 or newer and pnpm (`npm install -g pnpm`). In the repository folder, run the following commands.

```bash
pnpm install
pnpm run build
node packages/cli/dist/bin.js setup password
node packages/cli/dist/bin.js up --host 127.0.0.1 --port 3080
```

Open `http://127.0.0.1:3080` on that computer. A domain is optional for loopback access. In a source install, substitute `node packages/cli/dist/bin.js` for `nyx` when using app commands. The VPS maintenance commands require the server installation.

### Optional terminal setup

Run `nyx setup` to configure a server from a trusted terminal. Ctrl-C stops setup and preserves completed steps. Run `nyx setup` again to continue, or select one step, such as `nyx setup model`.

| Step | What to supply | What Nyx checks |
| --- | --- | --- |
| `domain` | A hostname pointing at the server | DNS |
| `password` | Password and authenticator app | First one-time code |
| `model` | A key for DeepSeek, Anthropic, OpenAI, Google, xAI or OpenRouter | A real model request |
| `search` | Optional provider key or SearXNG server | A search |
| `mail` | Mail and calendar account, with Outlook sign-in available in the app | Sign-in, new mail and next event |
| `plugins` | Plugin token, address or command | Connection to the plugin |
| `autonomy` | Approval preset | Your choice of permissions |

## The app

- Open **Nyx** for the main conversation. To start a different kind of work, describe the bot you want. For example, “Create a bot named Atlas to plan walking routes using public web search.” The **+** button starts an editable request to Nyx. Review the proposed job, tools and any requested daily limit before approving it. Select **Open bot** in the reply to continue with the new bot.
- Select a **bot** to open its one ongoing conversation. Switching devices, using voice or reopening the app continues the same conversation. Use **Conversation options → History** to review earlier records from before the upgrade. They stay separate from the current context. Search can also find older messages.
- Open **Activity** to check ongoing work and answer pending requests. Use **Memory** for saved facts and **Library** for generated pages, trackers and files. **Connections** manages external services.
- On a phone, tap the attachment button and select **File manager** for a document or **Photos or camera** for an image. Review the attachment before sending.
- Open **Settings** and search by name or select a category. On a phone, use **Jump to section**. **Back** returns to your last section or search results. Use **Close settings** to leave all settings pages at once. For model and service checks, use **What works**.
- Open the profile at the top of Settings to edit the name, avatar and instructions. Under **General**, change language, appearance, text size, alerts, voice and quiet hours.

Offline reading keeps a local plaintext copy of recent conversation text. On a shared computer, turn this off under **Settings → Permissions and security**.

**Pending messages.** New messages waiting for delivery are encrypted on this device. If your session expires, sign in again on the same device, review the draft, then choose **Try again** or **Remove**. A draft waiting more than 15 minutes also needs review. Check for a result before retrying a message that has no receipt. Explicitly signing out deletes pending messages on this device. Clearing browser data also removes them. The server protects the key and can unlock it after sign-in.

**Continuing work.** Ordinary chat runs continue on the server if the app closes or you change devices. After an interruption, Nyx flags uncertain steps for review. Check whether an external action completed before repeating it. Editing a message or regenerating a reply cannot undo earlier actions.

**Settings → Server address** shows the public URL and a QR code. For an installable web app, open that HTTPS address on the phone and choose **Settings → Install the app** or your browser's installation option. The [Android app](../apps/android/README.md) receives generic reminders directly from your server. Open the signed-in app to review an action. The [desktop app](../apps/desktop/README.md) adds a tray icon, shortcut, notifications and optional computer control.

<a id="what-she-asks-before-doing"></a>

## Permissions and approvals

**Settings → Capabilities** determines which tools a model can see. Computer control, commands on other computers and coding agents start disabled and can be enabled during connection. **Settings → Permissions** determines which actions require approval. Read the preset description before choosing **Ask me first**, **Approve for me**, **Turbo** or **Full access**.

- **Ask me first** also asks before ordinary workspace file edits. A custom command rule can change that behavior. Separate restrictions still apply to Git metadata, external paths and dangerous commands.
- Choose a rule for each action category. Individual rules override the preset until you select the first option again. Each payment requires approval unless payments are blocked altogether. Changing the preset or tightening a category clears temporary trust. Some dangerous commands stay blocked under every preset.
- Under Turbo and Full access, Nyx can send messages to recipients you named or previously contacted. After reading outside content, Nyx can still request confirmation for a new recipient, a URL assembled from private information or a command that transmits private data.
- Check the destination, command, message and requested scope on the approval card. Deny an unwanted step. In a chat, a typed yes or no applies only to one visible question. Voice input cannot approve a request. **Settings → Log** shows previous actions and approvals.
- Ordinary private chat and background goal approvals can wait up to a day. Scheduled plans expire unanswered requests after five minutes. Computer and server actions have additional limits.

### Workspace access

The server runs programs in a separate workspace container. Workspace programs can read files saved there and use permitted network destinations. A chat attachment stays with the app data for up to a month before expiration. If Nyx copies it into the workspace for processing, that copy has a separate lifetime. Review workspace files before running third-party programs.

On Linux without a workspace container, Nyx tests [Bubblewrap](https://github.com/containers/bubblewrap) isolation at startup. Check **Settings → Permissions** for isolation status and any folders shared for reading or writing. Give `NYX_WORKSPACE` a dedicated directory. Avoid using your entire home directory.

When isolation is unavailable, Nyx asks before running commands or accessing files outside the workspace. A narrow list of status commands such as `df -h` or `uptime` can run directly. A command you approve can use the operating-system permissions of the account running Nyx.

## Server management

The VPS has separate controls from the workspace and paired desktops. This optional feature requires a containerized installation with systemd.

1. In a private SSH session run `nyx server-care on`. Read the access summary and confirm. This enables a restricted root service for host maintenance.
2. On the device you want to authorize, open **Settings → Server**. If necessary, select **Refresh status**. Select **Connect this device** and enter the one-time code within 15 minutes. Run `nyx server-care device` for another code.
3. Select **Check server status** to see system load, memory, disks, updates, failed services and containers. Ask Nyx in chat for a specific task, such as checking pending updates or creating a backup.
4. Review the exact change on an authorized device. Each approval expires after five minutes. Chat apps can only decline these actions. A notification opens the app for review.

The service supports selected updates, restarts, cleanup, backups and reboot scheduling. It cannot run arbitrary host commands or change SSH, users, keys or firewall rules. Inspect the audit log with `nyx server-care log`. Use `nyx server-care devices` and `nyx server-care remove-device <id>` to review or revoke devices. Run `nyx server-care off` to disable management and revoke all devices. See [server care](../deploy/vps/README.md#1a-server-care) for exact permissions and risks.

<a id="how-she-gets-to-know-you"></a>

## Personalization

Use the profile at the top of Settings to write general instructions. For example, ask Nyx to put the total at the top of an expense report. To correct one response, choose **Do this differently next time** and describe when the change should apply.

Nyx can learn from explicit corrections and propose improvements after a tool fails. Daily review can identify repeated requests and suggest an automation. Open **Memory** to inspect the source of a preference, edit it or take it back. Mark a decision for review in 90 days. It stops applying when it expires.

To test a suggested lesson, review or edit the locally pre-filled example where it should apply and another where it should stay out. **Check examples** runs a local keyword check. It makes no model requests and saves neither example. It checks when the lesson applies. You judge the quality of the advice.

**Try on one task** adds the suggestion to the next matching private request to that bot within seven days. An interrupted request can consume the trial. Check the result before choosing **Use for 90 days**, or opt into **Auto-adopt clean style lessons** in Memory if you want verified non-privilege style lessons from clean sessions to activate automatically for 90 days after a clean trial. **Dismiss** leaves the lesson off. You can take an adopted lesson back at any time. Existing permissions apply throughout.

## Memory

Open **Memory** to inspect, edit, add or remove facts. Check which bots have access before sharing sensitive details. New memories stay with the bot that recorded them. App imports and new entries default to the main bot. Older shared records remain shared. Replacing a shared document also shares its new content, so choose a separate copy to keep it private. Use **Import memories** to review a list or document before saving. To replace a document, select its existing record.

- **Files.** The `memory` folder is under the Nyx data directory, usually `~/.nyx-os` or `/data/sovereign` inside a server container. Nyx detects edits and new Markdown files in its memory folders. With Git available, **What changed** shows file history. Run `nyx memory rebuild` to reread the files.
- **History.** **Earlier versions** shows changes to a record. **Recently deleted** retains removed items for 30 days without automatic recall. **Delete for good** removes the selected version from managed history. Original chats, backups, external files and requests already received by providers have separate lifetimes.
- **Search.** Keyword search runs locally by default. Enabling **Search by meaning** shares indexed memories and search text with the selected embedding service. Choose a self-hosted service if needed.
- **Conversation context.** Nyx can condense older parts of long conversations into notes and retrieve earlier messages when needed. The time zone follows the device most recently used. Check **Settings → Quiet hours** if scheduled events appear at the wrong time.

<a id="plans-goals-and-helpers"></a>

## Plans, goals and bots

**Plans** run on a schedule, on matching mail or when a service calls a private webhook. You can edit, pause or run them manually. Reminders can arrive during quiet hours. Treat a webhook address like a secret. Nyx processes webhook input without access to private memory, files or accounts. A model without tools extracts relevant details from incoming mail before a plan decides whether to open the message.

**Bots** have their own name, avatar, instructions, conversation and tool choices. Daily spending limits are optional. Retain or remove an existing limit in bot settings. Open **Settings → Bots** to manage them. Type `@` and a bot name at the beginning of a message to bring a bot into a conversation. Each bot has its own library entries, browser profile and conversation history. As the owner you can search all of them. The default tool set for a new bot includes web research, private library and memory. File access and full tool access open the shared workspace. Existing tool grants remain in effect. A handoff sends the supplied task and context to another bot and brings the answer back.

Goal, schedule and draft tools show each bot its own work. Switching bots or mentioning a different bot changes whose work is available to the model. You can still review work across bots in the app. Older drafts without a recorded bot stay available for your own review. Granting two bots access to the same email service can still give both access to the underlying mailbox.

**Background task** appears when you type in a bot. Choose it for a self-contained request and send. To limit the cost of AI calls for this task, open **Task options** (⋯) and enter a USD amount before sending. Leave it blank for no task cap. The task has its own working context. Include the details it needs in the message. You can keep talking in the same bot while the task runs. Open its progress card to add instructions, pause, or stop it. **Follow up** sends a correction to the current foreground run. Attachments, edits and paired-computer requests use the ordinary conversation.

**Goals** keep longer tasks running in the background. The original conversation shows progress, questions and results. Use **Activity** to redirect, pause or stop work and inspect costs. Nyx can run up to three goals concurrently. Nyx tracks usage without assigning a dollar amount. Work pauses after 40 turns or three turns without progress. A daily spending limit you set still applies. A separate read-only check reviews a result before completion.

To remove an existing task cap, open **Activity → Limit**, clear the dollar amount and save. Existing limits from earlier versions remain in place until changed. Changing a request does not raise the approved amount. Changing the spending limit leaves a paused goal paused. Review the current version before resuming. If an external action lost its receipt, check what happened before asking for another attempt.

If a supported Sent search (Gmail, Outlook, Yahoo or AgentMail) finds no copy yet, Activity shows when Nyx will check again. There are up to two further read-only checks. No message is sent during a check. A local acceptance record or a copy in Sent cannot prove the recipient received the email.

If the home screen says **Paused for review**, open the review to see the latest state. Check the destination and any pending drafts before deciding. Missing confirmation can also mean that the service completed the operation but the reply never arrived. Open **Review interrupted steps** and choose the outcome. The default keeps the goal paused. If all steps took effect, continue without repeating them. For a single eligible SMTP submission or schedule creation, confirm it did not take effect only after checking. That authorizes one identical retry under current permissions. A note alone cannot authorize a retry. Review any flagged duplicate draft in the app. Telegram approval shortcuts are unavailable for those drafts.

A verified file link records its size and hash. If the file changes, Nyx declines to present the new content as the verified version. Keep backups if you need the original contents.

## Mail, calendar and web search

Under **Settings → Email and calendar**, connect Gmail, Outlook, iCloud, Yahoo, Fastmail or another IMAP or CalDAV provider. You can also add a calendar using its private link. Nyx can read mail, check scheduling conflicts and prepare drafts. Review each draft in chat before sending it. Credentials stay encrypted on the server. Messages and events used for a task can reach the chat model.

Choose **Add a dedicated mailbox** for a separate address to receive verification codes and send email. Create the account yourself and review the provider's current terms, pricing and automation limits. Options include [AgentMail](https://www.agentmail.to/pricing) ([terms](https://www.agentmail.to/legal/terms-of-service)), [Purelymail](https://purelymail.com/pricing) ([terms](https://purelymail.com/termsofservice)), a separate Gmail account ([rules](https://support.google.com/mail/answer/16734397)) or [mailbox.org](https://mailbox.org/en/prices/).

Nyx replies from the receiving mailbox. Specify the sending account for new mail when you want to use the dedicated mailbox. Permission settings apply to both. For incoming codes alone, providers that support aliases may accept addresses such as `you+nyx@gmail.com`. Some websites reject aliases.

**Web search** works without a key through [Keenable](https://keenable.ai). The provider can receive search terms, URLs that require help loading and the server's IP address. Read its [data policy](https://docs.keenable.ai/data-privacy.md). Under **Connections**, you can add a key or choose Tavily, Firecrawl, Brave, Exa or your own [SearXNG](https://docs.searxng.org) service. Set the preferred provider and review fallbacks. If a provider fails, another may receive the query. Open the source links under an answer to check the referenced pages.

<a id="her-browser"></a>

## Browser

Use **Settings → Browser → Open a website** for forms, shopping and sites that need a sign-in. This opens the browser on the Nyx server. Uploads come from the workspace and downloads go there. To open a specific Bot’s profile, select the Bot and open **Browser**, or use **Settings → Bots → Open browser**. The browser settings button opens the selected Bot’s **Website sign-ins** and **Browser proxy**.

The main Bot keeps the original profile after an upgrade. Each other Bot starts with an empty profile. Its persistent cookies, site data and saved logins survive normal restarts and renaming. Sites decide when sessions expire and can require another sign-in. A replacement Bot with the same name gets a new profile. Removing a Bot does not securely erase stored data. Before removal, sign out of sites, remove saved credentials and revoke active sessions with the providers if necessary.

A VPS below about 4 GB of RAM normally starts without Chromium. Run `nyx browser on` over SSH to enable it, then check `nyx logs browser-vault` if opening a website fails. Run `nyx browser off` to stop the service while retaining the profile. See [browser and workspace isolation](../deploy/vps/README.md#browser-desktop-and-workspace).

- **Approvals.** Review the domain, button and price before confirming a purchase. Payments require a fresh decision. Posting, sign-ins, account creation, access grants and ambiguous confirmation buttons can also prompt for review. Labels can be misleading. Check the page yourself when the outcome matters.
- **Website sign-ins.** Store a username, password and optional authenticator secret under **Settings → Website sign-ins**. Nyx fills these for the saved site. If a sign-in redirects to a different site, check both domains before approving.
- **Cards and contact profiles (Vault v3).** Store payment cards and named contact/shipping/billing profiles under **Settings → Cards and profiles**. Full card numbers and CVCs stay encrypted in Vault v3 and are never returned over HTTP or shown to AI models. Bots can list available cards/profiles or read non-secret contact details via `vault_info`, autofill shipping/contact forms on HTTPS pages (`fill_profile`), and blind-fill payment forms and secure payment iframes (`fill_card`) without auto-submitting.
- **Take over.** For a verification challenge or a step requiring your input, press **Open the page** on the chat card. Tap, scroll or use **Drag**. Type sensitive values into the website's field. Choose **Done, go on** to continue, or **I won't do this** to decline. The request can wait up to 20 minutes.

Information from sites you used or saved sign-ins for is treated as private. Review requests to move it to another site. Sign out on the site to close a session.

## Plugins and skills

Open **Settings → Plugins** to connect a service or **Settings → Skills** for reusable instructions. Both are also available in **Connections**.

**Plugins** provide tools. Sign in with the provider for Notion, Todoist or Linear, or paste a token for GitHub or Zapier. For a custom plugin, supply the service address, command or configuration containing `mcpServers`. Nyx checks the connection before saving it. Inspect the tools and permissions. When a plugin changes its tools, review the differences before accepting. You can disable a plugin or remove its saved credentials.

Command-based plugins run in the workspace when isolated. They receive the keys you assign. Review the command, credentials and network access before starting. A plugin with home-network access or without isolation may reach private services, files or credentials that are otherwise inaccessible.

**Skills** describe how to complete a task. Choose **Browse templates**, preview the instructions and save only what you need. You can write your own instructions or import a `SKILL.md`. Review proposed changes before accepting them. Earlier versions and deleted skills can be restored. Upgrades preserve existing skills and leave deleted templates removed.

To test email review, choose **Go through my mail → Try once**. This local check examines up to ten recent unread messages and lists likely questions first. It leaves mail unread and uses no model. You can then save the skill, schedule a weekday review at 8 AM in your time zone, or create a bot with an optional daily limit. The scheduled review and bot use a model with mail search. **Preview a copy** shows the template without private messages or mailbox details.

## Library

Open **Library** to review reports, dashboards, slides, diagrams and workspace files. Ask for changes, restore an earlier version or save a copy. A tracker stores rows for recurring information such as expenses or workouts. Update it in the app or in a conversation. Pages linked to a tracker can display changing totals and charts.

The library is private. To share an item, press **Share** or approve a sharing request. Anyone with the resulting link can open that item until the link expires or you revoke it. Links last up to 30 days.

## Chat apps

Under **Connections → Chat apps**, choose the service, complete its checks and review the allowed accounts. An empty allowlist blocks all senders. In shared rooms Nyx has no access to your private memory, files or tools. Forwarded Telegram and WhatsApp messages count as outside content.

- **Telegram** uses a bot created with BotFather. Paste its token in the connection screen, then open the pairing link in a private chat. Check the numeric account ID before approving the greeting. If the wrong account appears, cancel and pair again. An expired link cannot grant access.
- **WhatsApp** requires a Meta business account, phone number, public HTTPS address and the credentials listed in the app. Connect the number, verify the callback and subscribe to messages in Meta. Send a test from an allowed phone. Check actual delivery on that phone, since the provider may accept a reply before delivering it. Revoke any unused token at the provider after disconnecting locally.
- **Telegram, Discord and Feishu or Lark** normally use outbound connections. **QQ** requires your own OneBot v11 server, such as NapCat, signed in to the appropriate account.
- **Slack, WhatsApp and SMS** use incoming HTTPS callbacks. For SMS, Twilio charges for messages. Because sender numbers can be spoofed, SMS is limited to conversation and web lookup without private accounts, files or memory. Nyx replies only to approved numbers, at most 30 times per hour. Other incoming texts, including verification codes, are retained for a week without triggering instructions.

Review approvals in Nyx. Chat apps receive notices with a link. Telegram offers optional review of eligible approvals and drafts inside the private chat. This starts disabled for new connections. Review existing Telegram settings after an upgrade. Device-bound server changes require a separate confirmation on an authorized device.

**X** also appears under Connections. Create an app at `console.x.com` and sign in to read mentions and messages or prepare posts and replies. Check the provider's API charges. For X and plugin sign-in, use the configured public HTTPS address or the local HTTP address and port on the server machine.

### Webhooks

The optional **Feishu or Lark public callback** at `/webhooks/feishu` requires both `FEISHU_VERIFICATION_TOKEN` and `FEISHU_ENCRYPT_KEY` from the app's event settings. Keep the server clock accurate. Nyx checks the signature on the original body, accepts timestamps within five minutes and ignores repeated event nonces. The outgoing custom bot secret `FEISHU_WEBHOOK_SECRET` is separate. The usual long connection needs no callback keys.

For **GitHub and custom incoming webhooks**, Nyx records an identical body only once in seven days. Give distinct events a unique ID inside the signed body even when the text is identical. A supplied signature header must verify even if a bearer token is also present.

## AI models

In **Connect a model**, choose **Providers** for a listed service or **Custom API** for your own server or gateway. Enter the model ID and a key if required. **Verify and start** sends a short test without chat history or memories. It can cost money. After a reply, Nyx saves the credentials, assigns that model to every role and opens a conversation. During setup you can choose **Later** and return through **Settings → AI model**.

For a custom service, select the protocol it accepts, **OpenAI Chat Completions**, **Anthropic Messages** or **Google Gemini**. Use a base URL that the Nyx server can reach, such as `https://gateway.example/v1` or `https://gateway.example/v1beta`. Enter the key in **API key**. Nyx requires HTTPS for keys outside the server's loopback interface. Switching between a listed provider and a custom API clears the key field.

To add a second service without changing existing assignments, open **Settings → Custom API provider** and leave **Save only, keep current models** selected. You can leave the model ID blank if the service lists its available models. **Verify and save** tests the service and opens **All providers and models**. Select a task to assign the new model, or choose **Use for all work** before verification to switch every role.

A single-model choice has no fallback. DeepSeek Flash starts at Max. Gemini 4 Neon uses its native extra-high setting. If you change providers, future requests can include earlier chat turns, relevant memories and attachments. Use a fresh conversation and review memory access before switching to a service with different privacy terms. Providers can retain data under their own policies.

To lock an existing installation to one model, open **All providers and models → One model for everything** and select it again. This covers pictures and background inference. Confirm **No fallback** on the work rows. Transcription, voice services, search, coding agents and plugins use separate connections. For stricter limits on model requests, set the allowed origins in **Privacy center**.

Changing a role or replacing a provider address or key can stop pending retries and unfinished turns. Review any completed actions before continuing. A request that has already left your server cannot be recalled.

**Usage and memory** lists recent turns, reasoning levels, estimated costs, model request destinations and still-available memory references. Credentials and URL paths are omitted. Older turns may have no recorded destination. These records cover model requests. Other services can also receive data when you use tools.

**All providers and models** lets you choose per role. Older Fast, Mixed and Best configurations retain their model pairs. A pair can use its other model when one fails. Removing a provider can change the roles that used it. Check them before continuing.

A daily limit of zero means no daily cap. With a cap, Nyx reserves a conservative amount before each paid request, including model probes. A small cap may therefore block even a short request. Unknown prices can block a request too. Reported usage settles the reservation. An interruption without reliable billing information can leave money reserved. Check the provider's invoice for the actual charge.

Use an API key for direct provider calls, **or** connect an official CLI subscription plan under **Settings → AI model → Subscription plans** (`Claude Plan`, `ChatGPT / Codex Plan`, or `Google / Antigravity Plan`, $0 API billing). On an isolated VPS, subscription plan backends reuse the official CLI sign-in from **Settings → Coding agents** inside the workspace; on local non-isolated machines, Nyx also auto-detects existing local `claude`, `codex`, or `agy` CLI logins (override paths with `NYX_CLAUDE_CLI`, `NYX_CODEX_CLI`, `NYX_AGY_CLI`, or disable local detection with `NYX_DISABLE_LOCAL_CLI_PLANS=1`).

## Coding agents

Open **Settings → Coding agents** and select Claude Code, Codex, Antigravity or FreeHand. Sign in with a supported [Claude account](https://code.claude.com/docs/en/cli-reference), [ChatGPT account](https://developers.openai.com/codex/auth/) or [Google account](https://antigravity.google/docs/install/). Complete sign-in on the provider’s page. The first launch downloads the tool in the workspace. Antigravity requires Linux x64 or arm64 and access to `storage.googleapis.com`. FreeHand runs over ACP with a metered Anthropic API key using `freehand` or `uvx` inside the isolated workspace.

For pay-as-you-go use, create a dedicated API key for the agent. Nyx gives the agent a single-job token and substitutes the provider key when forwarding supported model requests. Nyx meters requests and requires a known price and verifiable usage. No per-job dollar cap applies by default. Set `NYX_CODING_JOB_BUDGET_USD` to cap a paid job and its continuations. Paid jobs cannot start under a shared spending limit that the coding proxy cannot enforce. Existing Gemini CLI keys stay with that tool. To switch, connect Antigravity separately.

On a VPS with the network router enabled, finish any active sign-in or job, then open **Settings → Coding agents → your agent → Network and proxies**. Choose a saved proxy or add one. The selection applies to new connections from sign-in and ACP processes launched by Nyx in the workspace, and to their metered provider requests. Each client determines whether it honors standard proxy variables. [Claude Code documents its proxy support](https://code.claude.com/docs/en/network-config). Independently opened desktop apps keep their own network settings.

The agent receives a copy of one project in an isolated workspace. Ignored files, `.env` files and known key files are excluded. **Secrets embedded in ordinary project files can still reach the provider.** Check the project before approving access. This workflow requires the VPS workspace or Linux isolation.

Work returns as a branch such as `agent/3f2a…`. Nyx can review, test and merge it. Open the coding agents page to review a job, inspect usage or stop it.

## Voice

In **Settings → Voice**, configure speech output and transcription separately. The Nyx server must be able to reach both services. On a VPS, `localhost` refers to the server process's own network environment. Keep private services on a trusted network.

- **Speech output** sends the text of spoken replies and read-aloud requests to your chosen service. Leave the address blank to use your saved OpenAI service, or enter an OpenAI-compatible base URL such as `http://192.168.1.20:8880/v1` for a local Kokoro server. Enter the model and voice ID offered by that server (for example `kokoro` and `af_heart`). Wyoming services such as Piper use a TCP address like `tcp://192.168.1.20:10200`. Press **Preview voice** to test playback.
- **Transcription** sends recordings to a compatible speech service such as Whisper or Wyoming (`tcp://192.168.1.20:10300` for example). With a custom address, failed requests stay with that provider. The chat model receives the transcript. Wyoming accepts WAV recordings from the app and cannot transcribe Telegram voice messages. Leave the address blank to use a saved OpenAI or Gemini key. When neither is available the app can use browser recognition, which may share audio with the browser vendor.
- **Playback on this device** controls speed and the optional **Offline backup**. It defaults to off. If speech output fails, the app shows text and uses a device voice only if you explicitly selected one.

For a service that requires a key, use HTTPS or loopback HTTP and enter the key separately. Changing the address clears its saved key. On upgrade, enter a dedicated key here if your speech service previously used `SOVEREIGN_PC_LLM_API_KEY`. Direct speech services may bill outside the model router's spending limit. Built-in Gemini transcription goes through the router.

Tap the phone in a chat. The microphone stays active during playback. Speaking interrupts the audio while work continues. With a transcription service, Nyx waits for about 640 ms of quiet before sending each recording. Replies play sentence by sentence, with progressive MP3 playback where supported. This uses separate transcription, chat and synthesis steps. Approval requests still require a tap.

To direct a call to one computer, choose a connected device in **Settings → Computers** and tap **Start voice task**. That call can use only the selected computer. Confirm the requested apps and time on screen. Use **Take over** or **Stop session** in the call to regain control. **Hang up** ends the call. Work you already approved can continue and its controls remain in the chat.

For speech-to-speech conversation, set up a [direct call](realtime.md) in **Settings → Voice → Direct call service**. When you tap the phone, choose **Voice task** to stay with your bot or **Direct call** to talk separately. The latter sends your device IP, audio and any approved images directly to the displayed service. Its billing and data policies apply. It has no chat history or tools. In a supported desktop browser, the desktop app or the Android app, use **Preview screen** to check what will be shared before sending one image, a one-minute series or continuous change-detected updates. Leaving the tab or hiding the app ends the call.

## Sign-in and backups

Each device signs in with a password and authenticator code. To revoke a session, use **Settings → Signed-in devices**. If you lose access to the authenticator, sign in with a recovery code. With no codes left, use a private server terminal to run `nyx auth reset --yes` followed by `nyx setup password`. Reset signs out all devices and preserves memory. First sign-in links stay disabled.

**Settings → Backups** exports an encrypted `.nyxbak` copy protected by a passphrase. Nyx also keeps the last seven nightly copies under `backups` in the data directory. Backups include chats, memory, keys, plans, pages and workspace files. Back up external folders separately.

On a one-line VPS installation, `nyx backup` creates a separate [encrypted server archive](../deploy/vps/README.md#server-recovery) for maintenance. Keep the recovery key offline apart from the archive. For a migration, plan to reconfigure host settings, browser sessions, proxy credentials and approval devices.

For a manual source install, use a private terminal for a portable copy. This keeps the passphrase out of shell history and command arguments.

```bash
(
  read -rs -p 'Backup passphrase: ' NYX_BACKUP_PASSPHRASE && printf '\n'
  test -n "$NYX_BACKUP_PASSPHRASE" || exit 1
  export NYX_BACKUP_PASSPHRASE
  node packages/cli/dist/bin.js backup --out nyx-state.nyxbak
)
```

**Before upgrading**, keep a verified copy made with the previous version. Vault v3 (`AES-256-GCM` with per-write `HKDF-SHA512` subkeys and `scrypt` 128 MiB KDF) reads v1 and v2 vaults and upgrades on the next change. When you supply `NYX_MASTER_KEY`, keep the original value and the installation's `.master.salt` together with your recovery materials. With automatic keys, preserve `.master.key`. Keep `.old-keys` if it exists. Never publish these files. For a downgrade, restore the pre-upgrade backup with the corresponding software. Older releases cannot open Vault v3 or new v3 backups.

<a id="her-way-out"></a>

## Network and proxies

Traffic normally leaves through the server's public address. To configure a proxy, run `nyx egress on` in a private SSH terminal. Select HTTP, HTTPS or SOCKS5, then enter the host or IP, port, optional username, password and routing scope separately. Username and password entry is hidden. You can also select direct access and add rules later.

Open **Settings → Network and proxies** to route AI services, browser or workspace traffic, domains and IP ranges. Choose a proxy, direct access or a block. Check the catch-all rule, which usually permits direct access. If a selected proxy fails, traffic assigned to that proxy stays blocked.

To leave the server and default model routes unchanged on a fresh rootless Podman installation, select **0** in the initial proxy prompt. In **Settings → Network and proxies**, open a Bot under **Bot browsers** or a program under **Coding agents**. Choose a saved proxy or **Add a proxy and use it here**. A name shared by several targets refers to the same proxy. Use distinct names to edit endpoints independently. Selecting **Use default rules** clears that assignment.

You can ask a Bot with browser permission to use a saved proxy by name. Check the Bot and name in the confirmation. For a new proxy, ask for the private setup link. Enter credentials in the form and keep them out of chat. Switching a browser’s route closes its windows. Search, `web_fetch` and other tools keep their own rules. Choose **May use → Browser only** to restrict a Bot’s tool selection to the browser.

Run `nyx egress` to inspect routes and test public addresses. `nyx egress off` keeps saved settings and restores direct access for unassigned traffic. Dedicated routes stay paused until the router is available. If a route update was interrupted, review it and confirm the displayed route or choose another. Proxy credentials are stored separately from backups. Host updates, image builds, certificates and local model services fall outside these rules. See [network and proxies](../deploy/vps/README.md#1b-network-and-proxies) for limits and recovery.

## Your computers

**Use apps on your computer.** Install [the desktop app](../apps/desktop/README.md#pair-a-computer) and sign in to the same server as your phone. On your phone open **Settings → Computers → Connect a computer**. Keep the code visible and choose **Enter pairing code** in the same settings on the computer. Enter the six digits and confirm in the desktop client. You can also choose **Connect this computer** there to pair directly.

- After the computer connects, select it on your phone. Choose **Start a task** for an editable draft, **Choose an app** to restrict that request to one app, or **Start voice task** for a call.
- Check the computer or app above the message field. Replacing the suggested text keeps the selection. Use **Clear computer selection** to return to a regular message. If you remove and pair the computer again, select it again before sending.
- Approve the apps and duration for each new session, up to an hour. After approval, Nyx can bring the selected app to the foreground. Repeating the same request for the same computer, apps and purpose in that conversation reuses the remaining time. Sensitive steps can still require confirmation.
- A frame or a desktop notification shows when control is active. Move the mouse or press a key to take over. Choose **Resume control** when ready.
- Press Escape twice at the computer or choose **Stop session** in chat to stop immediately. The session also ends if the connection breaks.
- To end all computer sessions and block new ones, open **Settings → Permissions** and choose **Never** for computer and device control. To remove the pairing, choose **Disconnect this computer** locally or **Remove** on your phone.

**Linux requirements.** Unlock the system keyring and install `at-spi2-core`. X11 requires a window manager, XTEST and XInput 2. GNOME on Wayland supports keyboard and accessibility actions only. Mouse input and screenshots are unavailable there. If Nyx cannot detect local input for immediate takeover, computer control stays off. See [desktop setup and permissions](../apps/desktop/README.md#pair-a-computer) for platform details.

**Server desktop.** Run `nyx desktop on` to start an isolated desktop with workspace files, an editor and office tools. It has no internet. Under **Settings → Computers → Server desktop**, select **Open desktop** to view it or **Enable computer use** to allow tasks. Each task still requires approval.

For browser-only tasks, use the [server browser](#browser).

**Commands on another computer.** Desktop pairing grants no SSH access. For command execution, enable **Your other computers** under **Settings → Capabilities**. The target must accept the SSH key of the account running Nyx. Give Nyx the hostname and username in a private chat. Review the request to register the device and the permission policy for remote commands.

## For developers

### External API versions

The following settings can go in Nyx's `.env` file. Restart Nyx after changing them.

- The direct Notion connector uses `2026-03-11` so searches still include page properties. Set `NOTION_API_VERSION=2026-12-01` for [title-only search results](https://developers.notion.com/reference/post-search), then use `read_page` for details. You can also pin `2022-06-28` or `2025-09-03` for an existing integration while the provider accepts it. Recent versions return data sources in search results. The Notion MCP plugin has its own version policy.
- WhatsApp uses Graph `v26.0` for checking the phone number, sending messages and looking up media. Set `WHATSAPP_GRAPH_VERSION` to `v22.0`, `v23.0`, `v24.0`, `v25.0` or `v26.0` if your app needs a specific version. Check [Meta's support dates](https://developers.facebook.com/docs/graph-api/changelog/versions/) before pinning an earlier one.
- MCP plugins negotiate the [2025-11-25 handshake](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle) or an earlier revision. Use a server that supports `initialize`. Servers that only speak the [2026-07-28 protocol](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning) require a different client.

### Local development

```bash
pnpm install
pnpm run verify:pure && pnpm run lint && pnpm run typecheck && pnpm run build && pnpm test
```

The [architecture guide](architecture.md) describes the packages.

**Check first sign-in through the first reply.** After the build, run `node scripts/check-first-owner.mjs /path/to/chromium` with OpenSSL available. This runs two temporary servers in turn, opens independent 360-pixel browser profiles and tries both a private link and manual import. It uses local test certificates and a model stand-in. No provider key or VPS is needed.

**Try Nyx without a key.** Run `node packages/llm/tests/support/deepseek-standin.ts --queue /tmp/nyx-queue` to start a local DeepSeek API stand-in on port 4010. Point Nyx at it with `DEEPSEEK_BASE_URL=http://127.0.0.1:4010/v1` and `DEEPSEEK_API_KEY=standin-key`. Each request appears as a numbered file such as `000.request.json`. Write a response such as `{"content":"Hello"}` to `000.reply.json`. Use test data since the queue contains request content.

**Permissions.** See `packages/sentinel/src/look-only.ts` for commands that can run directly, `packages/sentinel/src/way-out.ts` for outgoing data checks and `packages/browser/src/effects.ts` for browser actions.

**Workspace and browser.** `NYX_WORKSPACE_DOOR` connects to the workspace container. For a local workspace set `NYX_WORKSPACE` to a dedicated folder. Without it, Nyx uses the current directory. `NYX_WALLS=off` disables local workspace isolation and forces review of most commands. `NYX_BROWSER_DOOR` connects to the browser container. For local development, run Chrome with a dedicated `--user-data-dir` and `--remote-debugging-port=9222` on loopback. Use `NYX_CDP_URL` to override the endpoint. Keep this debugging port private.

**App API.** `POST /api/messages` starts a turn. `GET /api/runs/stream?id=…` follows it and can resume after the last event. Sending the same `clientKey` twice joins the original run. A scheduled plan's private webhook accepts `POST /hooks/…`.
