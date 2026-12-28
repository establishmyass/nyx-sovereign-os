# How she is built

The Nyx server is a Node.js program written in TypeScript across 21 packages. Optional sidecars handle specific jobs, such as routing outbound traffic in `sidecars/egress`. The server uses Node's built-in modules and Nyx's own packages at runtime. Each pull request runs `pnpm run verify:pure` to check server dependencies and imports. The four root development dependencies are TypeScript, Vitest, oxlint and Node's types.

Nyx stores data in SQLite files through `node:sqlite` and memories in files the owner can read. The available tools depend on the deployment, enabled abilities and plugins. For example, setting `NYX_SERVER_CARE_SOCKET` registers `server_look` and `server_change` on a server. Changes require a signed approval from an owner's device.

## The packages

| Package | What it does |
| --- | --- |
| `kernel` | Starts and connects the services. The encrypted store for keys (AES-256-GCM), settings, the tool registry, her abilities and their switches, the slots, the web server with live events, limits on wrong sign-ins, the versions of what changes, and backups. |
| `slots` | The contracts: what a service for web search, a reader of pages, a way to mail, a host of models, a coding agent, a way to pay, a voice or a driver for a computer has to do. |
| `adapters` | What fills the slots, one small file for each service. Only `cli` knows that it exists. |
| `auth` | The owner's password, authenticator app and recovery codes, and a separate key for every device. |
| `llm` | Speaks with AI providers in the protocols of Anthropic, Google and OpenAI (`/responses` for OpenAI and xAI, `/chat/completions` for everybody else), with 26 presets and your own. Lists models live, repeats failed calls, and moves to another model before the first word. What a provider seals in an answer, such as its reasoning or a signature, goes back to it unchanged while the turn goes on, and to nobody else (`drivers/provider-parts.ts`). A key never follows a redirect. |
| `router` | Chooses a model and an effort for each kind of work, writes down what became of each run and learns from it, counts what it costs, and keeps the daily limit when the owner set one. |
| `memory` | What she knows, as files that people can read, with Git behind them and an index for full text, vectors and relations: since when something is true, who of the family knows it, and how far to trust it. Also what she learned about working with the owner, her names and the faces. Every change can be taken back. |
| `agent` | The conversation itself: the loop of thinking and using tools, chats, runs that outlive a connection, plans, goals that she works on by herself (`src/goals`, with a limit for each), helpers, skills and pages. Reads PDF, Word, Excel and PowerPoint files, the web, Git and SQLite. |
| `browser` | A real Chromium that she sees and uses with mouse and keyboard, and the owner's logins for websites. |
| `workspace` | Where she runs programs and keeps files: a folder, or a container of her own behind a door. |
| `coding` | Gives work in a project to a coding agent such as Claude Code, on a copy, and brings the result back as a branch. |
| `payments` | The ledger for payments, and the rules that every way to pay has to keep. |
| `computer` | The guard between her and a driver for a whole computer. |
| `voice` | Turns speech into text and back, with a provider or a program of the owner. |
| `sentinel` | Decides which steps need a yes. Blocks dangerous commands, marks text from outside, watches for private data on its way out, and keeps a log whose entries are chained by SHA-256. |
| `forge` | Mailboxes, calendars (CalDAV), drafts that wait for a yes, plugins (MCP servers), the owner's account at X, and services with a key. |
| `channels` | Telegram, Discord, Slack, WhatsApp, Feishu, QQ (through a OneBot server), SMS (through Twilio) and mail, and signed calls from GitHub and other services. |
| `pulse` | Alerts, quiet hours and a look at the server's own health. |
| `mesh` | The owner's other computers: pairing with six digits, and commands over SSH. |
| `web` | The app, its API and alerts by Web Push. |
| `cli` | The command `nyx`: set up, start, ask, back up, restore and check. It puts all the others together. |

Two apps stand beside the packages, and both show the same pages from the owner's server. `apps/desktop` is a window for Linux, Windows and macOS, with a tray icon, a shortcut and alerts, and it holds the drivers that let her use that computer. It is the only part that uses Electron. `apps/android` is an app in Java with one library, `androidx.webkit`. It keeps a line to the server for alerts, so that none passes Google.

## The app

`packages/web/app` holds plain HTML, CSS and JavaScript modules. The server sends the files as they are, under a strict content security policy: scripts and styles only from herself, and no connection to anywhere else. Types are checked through JSDoc comments.

- `main.js` switches between the screens. `parts.js` has the few pieces that every screen is made of: the bar, groups, rows, switches and choices.
- `app.css` has all colors and sizes at the top. Gold is only for Nyx and for what waits for the owner.
- `face-drawing.js` draws the characters: twelve shapes in twelve colors, and what they can wear. The picture of her mark is `docs/pictures/nyx.svg`, and `scripts/generate-brand-assets.py` makes the icons of the web app and the desktop app from it. `face-mood.js` decides what a face shows by itself, from what she does, how it ended, the hour and her mood, and reads what a hand on it means. Two rules hold: no words describe her, and nobody chooses a state for her. Screen readers get the state as a label.
- `zh.js` has the Chinese words. English is the key, so a missing entry shows in English. A check in `scripts/check-screens` fails when a screen still has some.
- `sw.js` keeps the app and the last chats on the device, and sends what was written without a connection.

## How she knows what she can do

Every package that brings an ability, such as mail, the browser or plans, says so in one place: its name, what it is for, which tools belong to it, and whether it starts off (`offerAbility` in `packages/kernel/src/abilities.ts`). The app shows the same list with switches under Settings, What she can do. An ability that is off is gone for her, tools and all. She only knows that it exists, so she can say when it would help. What the owner connects something for, or used before it started off, is on.

Each tool says in its description what it is good for. A tool that needs something connected also has `missing`, which says what isn't there and how the owner changes that. `ToolRegistry` asks it before anything else, so nobody is asked for a yes to a step that can't work. `tool_search` without a query shows everything by ability, with what is connected, what is missing and what is off (`packages/agent/src/abilities.ts`).

**Which tools she sees** (`tool-router.ts`): fourteen that nearly every job needs, in a fixed order, so that the provider can keep the start of every request. For every other ability one line stands in the prompt, and `tool_search` with its name brings its tools. To spare her that step, three things bring them by themselves: a message that is about the ability (`words` in its declaration), a skill, rule or plan that names a tool, and a tool or plugin that she just added. What she got once stays for the conversation. Calling a tool that she wasn't shown runs it when the arguments fit. Otherwise she reads how it works and calls it again.

**One tool in front of several steps:** `memory_recall`, `memory_remember`, `memory_forget` and `fs_read` each stand for several steps that were tools of their own. `stepOf` says which step a call means, and from there on everything goes by the name of that step: the shield, the log, the rules of the owner and the short list of a helper. So the four are only a shorter way to say the same, and the names from before still work.

## What she reads of a long conversation

The conversation keeps numbered messages, calls and results. At each step, `packages/agent/src/turn/conversation.ts` assembles the context using the rules in `packages/agent/src/context.ts`.

- **Notes stand beside each other,** each in the place of the messages from one number to another (`packages/agent/src/context-notes.ts`). Only when the notes themselves get too long are the oldest folded into one, which names all their parts.
- **She decides herself.** From 70% on, one line at the end of what she reads says how full it is and which part is the largest that could go. `context_fold` puts it aside with a note of hers. It refuses a part that would cost more than it brings, because everything behind it is read again for the full price.
- **The limit is the safety net.** When it is reached, room is made in one step down to 40%: long results and arguments of calls are cut first, then the model takes notes on the oldest part, and that also within one long turn. A call always stays with its result. Where something is cut stands the number that still has all of it.
- **She can open everything.** `memory_recall` finds messages by their words, the best match first, and opens one by its number, whole or in parts. It reaches the owner's chats and what belongs to the same work: the turns of a goal, the runs of a plan, the helpers of a chat. A helper with only some tools reaches its own work alone. The shield marks text from outside again when it is opened.
- **The beginning stays the same,** so that the provider's cache holds: what was cut stays cut in the same way, also after a restart, and the steps of a skill that fits stand beside the message and not in the system prompt.
- **How much fits** depends on the model: its window, how much history helps it, how its tokens count and how its cache is marked (`packages/llm/src/profile.ts`).

`packages/cli/tests/long-job.spec.ts` plays a job of 200 messages and measures how much is read again for the full price.

## Which model does the work

The router (`packages/router`) chooses a model and an effort, which is how long it thinks, for each kind of work: a chat, a helper, a goal, the second look at a goal, a second try, a plan, her own small questions, and pictures (`work.ts`).

- **First connection.** Web, app and terminal setup run a short test before saving a model key. A fresh installation uses the tested model for every role, with no fallback. Web and app setup let the owner enter a model ID. The optional terminal wizard tests the selected provider's fast model on first use. Rotating the current provider's key keeps the owner's routes and reasoning effort. When switching providers, the wizard carries over an existing Fast, Mixed or Best strategy if possible.
- **Model pairs.** Mixed uses the fast model for routine work and the stronger model for demanding tasks and second attempts. Fast and Best choose one for all roles. The router refreshes available models daily, keeps the previous list if a provider is unavailable, and consults `packages/llm/src/catalog.ts` when it has no live list. Manually pinned models stay fixed.
- **Costs.** With an active spending limit, the router reserves the full input window and capped output before sending a paid request. Usage reports settle the reservation. The estimate accounts for prompt tokens, cache reads and writes, and output. Missing write prices default to 1.25 times the input rate. The provider's invoice can differ due to discounts, regional pricing, extended storage and other add-ons.
- **Long prompts.** Count every input token, including cache reads and writes. The tier applies to the entire request. For the catalogued [OpenAI GPT-6 models](https://developers.openai.com/api/docs/pricing?context-length=long&latest-pricing-expanded=true), above 272,000 tokens input and cache rates double and output costs 1.5 times as much. [Grok 4.3, 4.6 and 4.7](https://docs.grok.com/developers/pricing) double their rates starting at 200,000 tokens. [Claude Haiku 5.5](https://platform.claude.com/docs/en/about-claude/pricing) charges five times the base rates above 100,000 tokens. See [Google AI Studio](https://aistudio.google.com/docs/pricing) for Gemini rates. The Web connection screen shows the standard input and output rates and the threshold where available.
- **Google transcription.** When Gemini handles audio, `NYX_GEMINI_STT_MODEL` takes precedence over a Gemini model selected by `SOVEREIGN_STT_MODEL`. With neither setting, Nyx chooses [Gemini 3.5 Flash-Lite](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite) when the provider lists it, keeping Gemini 3.8 Flash as the existing default otherwise. A recording stays with the selected provider.
- **What became of it** is written down for every run (`run-book.ts`): what it cost, whether the second look was content, and whether the owner went on, asked again or corrected her.
- **From 40 judged runs on she learns** (`learning.ts`). The usual choice stays until its own runs speak against it. For a goal, another model or effort may take over when it is 90% sure that it does the work well at least eight times out of ten. Of those the cheapest one is taken, and when none is good enough, the strongest. In a chat silence proves little, so there only the strong model may step in. Older runs count less and less.
- **Trying something cheaper** happens in one of eight runs at most, only for goals, and never where the words speak of money, messages or a deadline. The owner can switch the learning off.
- **In one conversation the choice stays,** because another model would have to read all of it again for the full price.

## Slots: where a better one next month fits in

For some things the best service changes every few months. Each of them has a slot: a small contract in `packages/slots`, and any number of makers that keep to it in `packages/adapters`.

| Slot | What a maker does | Makers now |
| --- | --- | --- |
| `search` | Finds pages for a question | Keenable (also without a key), SearXNG, Brave, Tavily, Exa, Firecrawl, and DuckDuckGo when nothing else answers |
| `reader` | Reads a page that a plain request can't, because a program in it writes the text or the site turns servers away | Keenable (also without a key), Firecrawl, Tavily |
| `mail-ways` | Opens mailboxes and hands mails over | IMAP with SMTP |
| `coding-agents` | Works on a task in a project, over the Agent Client Protocol | Claude Code, Codex, Gemini CLI |
| `voice` | Turns speech into text, and text into speech | Programs that speak Wyoming, servers with OpenAI's speech addresses, OpenAI, Gemini |
| `payments` | Makes an offer, pays it once, and says what became of it | None yet |
| `computer` | Shows the screen of a computer as text and pictures, and does one step on it | The owner's own computers, with the Nyx app, and the desktop on her server |

The slot asks the makers one after the other, in the owner's order, and only those that have what they need. When one fails, the next one is asked, and she hears why the first brought nothing.

**To add one,** write a file that exports a maker and put it into the list in `packages/adapters/src/index.ts`. Its key then shows up in the setup, in the app and in `vault_status` by itself. What keeps the owner safe stays outside of the slots. A maker gets its own key and one way out, which has a time limit and never takes the key to another computer. It doesn't decide whether a step needs a yes. A page goes to a reader only when anybody may know its address, so no private link from a mail does. And a way to mail has to say for sure that a mail didn't go out, or she takes it for sent.

A tool of a new ability says what it `touches`: text of strangers, private data, other people, money, devices, or what lasts. The shield goes by that and by the rules for its name, and the strictest one counts. For money she asks every time, also with "Always".

The slot for payments is empty for now. Everything around it is there and tested with stand-ins, and as long as no maker is connected, she has no such tool and the app shows nothing of it.

- **Payments** (`packages/payments`): first an offer, which costs nothing, then the payment. The owner's yes counts for one offer, with the site, the sum in all and the purpose, and the question is written from the ledger and not from her words. Each payment is tried once. When the answer gets lost, it counts as spent until the maker says otherwise, and she looks again by herself. There is a limit for one payment and one for 24 hours, and without limits nothing can be paid. The ledger only grows, and no card number gets into it. When more money left than was agreed, everything stops until the owner looks.
- **Computer** (`packages/computer`): the owner says yes to one computer, to the apps and to the time, each time. A step names the screen that she saw last, so nothing happens on one that she hasn't read. It goes only to an app that was allowed, and of any other app she sees only the name. She never writes into a field for a password, also not by keys. What sends, signs in or costs money asks again, and so does whatever could be anything: a point in a picture, "OK", or Enter. The owner can take mouse and keyboard at any moment. What was under way then counts for nothing, and she sees nothing until they say that they are done.

  The computer opens one WebSocket to the server (`/nyx/computer`, on her own port), signed in with the key that it got for the six digits, so nothing on it listens. What the two say is written down in `packages/slots/computer-protocol.json`, and both sides test against that file. The computer trusts the server with nothing that keeps the owner safe: its own part (`apps/desktop/src/computer/desk.js`) holds the list of apps, the time and the state of the screen once more. There the owner's mouse or keyboard takes over at once, Escape twice within 600 ms ends the session and her answer, and so do a lost line, the end of the time and, on macOS and Windows, a locked screen. Electron doesn't hear of a locked screen on Linux. There the lock lies over everything, and the hand that opens it is the owner's. A picture shows only the windows of allowed apps, with fields for passwords as black as everything else, and after the first one only what changed.

  The desktop on her server (`deploy/vps/desktop`) is a container with a virtual screen and the same part for Linux in plain Node. It has no network, so here the server dials: `packages/adapters/src/computer/server-desktop.ts` opens the line through a socket that only the two containers share, and speaks the same messages over it. The owner's hand in the app goes to the screen on a line of its own (`linux/owner.js`), so `desk.js` takes it for what it is, and it wins at once. It runs as the user of her workspace, because it shows the same files.

## Coding agents

An agent such as Claude Code is the program of its maker. It runs in her workspace like the program of a plugin does, as a user of its own, so it can't get to her files there, her memory or any key (`packages/coding`). For its own provider it gets a token and an address in there. The app opened that address from its side (`door/inward.ts`), puts the owner's key in the place of the token, and sends it on to this provider alone (`key-door.ts`). When the job ends, the token counts for nothing. She speaks with it over the Agent Client Protocol, with a small client of her own (`packages/adapters/src/coding/acp.ts`).

- **A copy goes in, a branch comes out** (`parcel.ts`). The project travels as a Git bundle with one commit, which holds the files as they are now and nothing of the history. What Git ignores stays behind, and so do `.env` files and files that hold keys by their name. A project whose own Git settings start programs isn't handed over at all. The result comes back as a bundle too, and becomes the branch `agent/…`. Nothing in the project changes until she or the owner merges it. What a merge would replace without a word, such as an ignored `.env`, isn't in the branch, and a branch that somebody went on with is left alone.
- **Permissions.** Nyx handles ACP permission requests only during the active prompt and only for its session. The client rejects explicit paths outside the copy. A file action still needs approval because the client cannot verify a symlink target in the other process. Commands go through the owner's rules. The workspace enforces process isolation independently of what the agent reports over ACP.
- **The owner's yes** is needed once for each agent and project, because its company gets to read the project. It counts for the folder itself, and not for one that a link leads to.
- **Limits.** A job normally gets half an hour and can run for up to three hours. A paid job has a $5 token budget shared across continuations. Each paid job gets its own workspace identity. A short-lived token lets it use standard text inference on listed Anthropic Messages, OpenAI Responses and Gemini generateContent routes. The proxy refuses unpriced operations, hosted tools and requests that cannot fit. An expensive model can exceed this limit even if the prompt is short because the proxy reserves the entire input window.
- **Receipts.** SQLite reserves each request in microdollars before the provider gets the key. Parallel requests share the same balance. Only complete usage from the provider settles that request. A dropped connection, interrupted stream or invalid receipt keeps the reservation across restarts and blocks continuation. The CLI's own cost reports cannot release funds. This budget covers catalogued token charges. Nyx blocks key-based jobs for goals and while a hard daily limit applies because the job ledger is separate.
- **Plans** such as Claude Max stay inside the company's own program. The sign-in happens there, and Nyx neither sees nor keeps it.

## How one answer comes about

Every message goes through the same five phases, each in a file of its own under `packages/agent/src/turn`. They hand one `Turn` from one to the next, and nothing else remembers what is going on.

1. **Prepare** finds the chat, the model, what she knows about the subject and the files that came with the message, and writes the message down.
2. **Request** puts together what the model gets to read, shortens an old conversation, and decides whether this is the last step.
3. **Stream** reads the answer while it comes in and passes it on to every screen that is open.
4. **Finish** writes the answer down, runs the steps in it at the same time, and says whether there is another round.
5. **After** learns from the conversation once the answer is out, so nobody waits for that.

`live-runs.ts` stands around them: one turn at a time in each chat, a list of who reads along, and a run that goes on after a restart where it stopped.

**The chat never blocks** (`beside.ts`). What the owner writes while she works begins a run of its own, and the turn at work takes it up before its next request to the model. A step that takes more than a few seconds then, or that waits for a yes, gets the answer "not done yet" and goes on beside the conversation. What becomes of it is written down as a step of its own, so no call is ever without its result. She can look how far such a step is, pass words on to the helper in it, or take it back (`step_change`). An answer can stand while a step is still open: then the run stays, and only the answer is done. After a restart the open steps are found again in the conversation.

**News** that nobody asked for just now, such as the result of a goal, stands in the chat as a message of hers. It is never written between a step and its result, and the model reads it as information from the background and not as the owner's words.

- **A model that is stuck** (`guards.ts`): a call whose arguments repeat one piece without end, a thought that goes round in circles, and the same call with the same result again and again. The answer is stopped where that is seen, the model hears why, and after a few times the owner does.
- **The time limit** (`clock.ts`) counts only her own work, two hours for one answer. While she waits for a yes, her own or a helper's, the clock stands still.
- **Keys in what she reads** (`packages/kernel/src/hidden-secrets.ts`): a token in a file or in what a program prints is replaced by a sign before a model, the database or a log sees it. She can write the sign into a command or a file of her workspace. The shield judges the step with the real key, and the owner sees the sign.

A few files here come from Alma. `NOTICE` names each one, and `pnpm run verify:pure` checks that the list is right.

## How she works on a goal

A goal is what the owner wants to have in the end, in their words. There is no list of steps that she has to follow: she works in turns, and each turn is a new conversation that begins with the goal, her own notes and what happened since. So a long job never fills a conversation, and a restart costs at most one turn.

The model does the work, and `packages/agent/src/goals/work.ts` decides in code how it goes on:

- **She ends a turn with `goal_update`:** more to do, waiting until a time, stuck, or done. Without that she is asked once.
- **Done** counts only after a second look by a new conversation. It can only read, and sees what the last steps really answered. Its very last line says met, not yet or impossible, so a page that it quotes can't say it. After three times not yet, the owner decides.
- **File receipts.** After a positive review, `packages/agent/src/goals/evidence.ts` checks up to 24 workspace files. The worker in `packages/cli/src/goal-work.ts` reads each nonempty file up to 32 MiB and records its path, size and SHA-256. Missing or unverifiable files pause delivery. A checked link serves only bytes that match the recorded hash. The receipt contains no copy of the file.
- **Limits.** Each goal tracks spending, including its helpers, and turns. Reaching a limit pauses work. The owner changes the limit and resumes the goal in separate actions. Both check the current revision. A new limit must cover spent and reserved funds and turns already started. Reaching the daily cap prevents new paid turns.
- **Going in circles:** the results of the steps are compared with all earlier ones of this goal. Three turns in a row without anything new, and the owner is asked, whatever she says about them.
- **Broken off:** after an error the next try comes after one minute and then after five. The third one goes to the owner. When a restart cuts a turn off, the next turn hears which steps it did, and which one may or may not have worked. What the shield knew about their text goes along, also after a power cut.
- **The owner's word goes first:** what they say reaches the turn at work before its next step. What came too late for that begins the next turn, even when this one ends with "done" or "waiting".
- **Side by side:** three goals have a turn at the same time. One that waits for a yes, for up to a day, doesn't count.
- **Home again:** a goal knows the chat where it began. Its result and what it needs from the owner stand there, and what ended in the last day stands in her prompt.
- **For somebody else:** work that a helper does in the background is a goal too, with the job, the limit and the tools of that helper, and never more tools than whoever sent it has.

Everything that happens to a goal is a line in `goal_events`, and the database refuses to change or delete one. Only a message of the owner can start a goal, answer for them or give it more money, so no page that she reads in the background or in a plan can. In a chat that holds text from outside, a goal, a repeating plan or other work in the background waits for a yes, unless its words are the owner's own. What the shield knows about outside text goes with the goal from turn to turn.

Helpers have no roles. What a helper is stands in its job, in words. A turn of a helper gets the same prompt parts as one of hers, but each part knows who reads: pinned memories are picked by the job, and what the owner told one helper stays with that one. Who hands work on, and through how many hands it went, is counted along the runs and never taken from what a model says. A plan keeps the tools of whoever made or changed it. The only thing to choose from a list is how well it thinks (`packages/agent/src/thinking.ts`), and the owner decides which model that means.

Projects from an earlier version are taken over as goals, with their steps as notes. Their old file stays as it is, apart from a note that one ended, so going back to that version loses nothing.

## Her memory is a folder of files

Every memory, rule, promise and relation is a Markdown file in `memory` in her home folder, with a few lines about it at the top. The files count. `state/memory.sqlite` is an index of them for full text (FTS5), vectors and relations, and `nyx memory rebuild` makes it again.

```
memory/preference/likes-tea.mem_3f2a91bc12.md     what she knows, by kind
memory/earlier/…                                  what another one took the place of
memory/rules/…  promises/…  relations/…
memory/bots/scout/…  teams/editor+primary/…       what only some of the family know
```

- **Files and index** (`packages/memory/src/files.ts`): for each thing the index also knows what both said when they were last the same. If the file is different from that, somebody changed it by hand, and the index follows. If the row is, the program stopped before the file was written, or an older Nyx changed it, and the file follows. So a stop at any moment loses nothing. A file without the lines at the top becomes a new memory. One with a key in it is left alone, and the app says so. An old memory that can't stand in a file, because it holds a key or tries to give her orders, stays in the database, and the app names it.
- **The first start after the update** writes the files from the database, reads each of them again, and compares. Until all of them are right, the database counts.
- **History** (`history.ts`): each change is a commit, written with `git fast-import`, which runs no hook. The repository has no remote, its settings are written anew at each start, and Git gets neither the settings of the user nor any key (`packages/workspace/src/private-git.ts`). The messages of the commits never hold words of a memory. A repository that Git can't read any more is put aside, the app says where, and a new one begins. At the next deletion for good it goes. Without Git everything else works.
- **Addresses:** `nyx://preference/mem_…` names one thing, and `nyx://preference` a folder. `memory_recall` answers a search with one line for each hit. With the address she gets a short look, and all of it with `full`.
- **Who knows it:** without another word, everybody in the family. `private:<helper>` and `team:<a>+<b>` keep a thing from the others, in their prompts, searches and changes. A rule that the owner tells a helper is for that one alone. The owner sees all of it.
- **What a new memory may contradict** comes back with the answer of `memory_remember`, so that she replaces the old one in the same turn. A relation that is true again is a new one, and the earlier time stays.
- **Search by meaning** needs a service that the owner chooses under Memory. Without that choice nothing is sent anywhere, whatever keys are saved, and she compares words.

## How a change is taken back

Every change of a memory, a rule or a skill writes a line into the table `versions` (`packages/kernel/src/versions.ts`), in the same step as the change itself: what it says now, who did it, and in which chat. The database refuses to change such a line or to delete it. Only its text can be emptied.

- **Bringing one back** is a new change with the old words, so nothing gets lost by going back either.
- **Changed elsewhere,** by hand in a `SKILL.md` or a file of her memory, or by another version of Nyx: at the start, and before every change, what stands there is compared with the last version and noted as `found`. The first start after an update notes everything in this way.
- **Deleted things** are out of her reach at once: no search in her memory, no prompt and no tool shows them. A memory takes the older ones with it whose place it had taken. The owner can bring them back for 30 days. Then the text is emptied in every version and wiped from the file of the database, and the history in Git is written anew without it: a new repository takes the place of the old one, which is deleted. The owner can do that at once too, also for a single version. If Git doesn't work just then, she says so, and does it at the next start. The chat in which something was said keeps its words, and so does a backup from before.
- **The other files of a skill's folder** wait in the database meanwhile, not in a folder that her file tools could read.
- **She herself** sees and takes back only what she did since the owner's last change (`memory_history`, `skill_history`). In a chat with text from outside she asks first, with the words in the question.
- **At night** only memories with the very same words are put together, and of those only one that nobody but her ever wrote goes. Nothing is thrown away because it seems old or similar.

A skill is a folder with a `SKILL.md`. She sees the name and the description of each one, and reads the steps when a job needs them. A change that she wants to one that is there waits for the owner. After the daily look back, a second question to the model may turn a longer job that went well into the offer of one new skill. It is a question of its own because her steps can hold words from a page or a mail, and those must not stand beside the question that makes rules. The offer waits like a change does, with every word of it on the screen. It comes at most once a week, and after a no she keeps still for a month.

## How a step gets its yes

A tool call passes through `sentinel` before it runs. The rules put it into one of the groups that stand under Settings, Permissions. For "ask", the run stops and is saved. The question goes to the app and as an alert. The chat app where the owner wrote, and Telegram, get a notice with a link; Telegram can answer only where the owner switched that on. The step runs only if what the owner saw is exactly what would run, and only once.

Changes on the server itself go one step further. `deploy/vps/server-care/helper.py` runs there as root, with a fixed list of steps and one socket that only her container has. It writes the question itself, and checks a signature over it that only a device of the owner can make. `sentinel` just carries both.

**A plugin can't change its words in silence** (`packages/forge/src/mcp-pinning.ts`). What the owner accepted of it is kept with its SHA-256: the name, the description and the arguments of each tool. When the plugin offers something else, she goes on with the old words, the owner gets an alert, and the new ones wait until they are accepted.

Text from mail, web pages, files and other services is marked as information. A plan that starts from an outside call runs without the owner's memory, files and accounts. Mail that starts a plan is read by a question of its own to a model without tools (`packages/agent/src/mail-reader.ts`). It fills in fixed fields, and only those and the id of the mail reach her. A call from outside isn't read this way: what a service sends has no fixed form, and she has nothing there that it could misuse.

## The chat apps

A message from any of the seven apps is brought into one form (`packages/channels/src/chat.ts`), and only then anybody looks at it. Telegram has a bridge of its own, because it can show buttons and answers that grow.

- **How they reach her:** she asks Telegram for what is new, and keeps a line open to Discord, Feishu and the owner's OneBot server for QQ (`live-connection.ts`). A lost one comes back by itself, more slowly after each failure. Slack, WhatsApp, Twilio, and Feishu if the owner wants it so, call her under `/webhooks/…`, and each call has to be signed or carry the token that was agreed.
- **Who gets an answer:** only the accounts on the owner's list (`access.ts`). An empty list lets nobody in, and files are fetched only after the sender was let in.
- **Rooms:** where others can read, she has none of the owner's memory, files or accounts, can only search and read the web, and remembers nothing from there.
- **Long answers** go out in pieces that each app takes, with code still readable in each one (`pieces.ts`).
- **Texts by SMS from strangers,** such as codes, are kept for a week. She can read them and does nothing that they say.

## Her workspace

On a server her programs run in a container of their own (`deploy/vps/workspace`, `packages/workspace`). What must never leave isn't in there: none of her memory, keys or sign-ins, and no Docker. So she needs no question for what happens inside.

- **The door:** the two containers share a folder with two sockets. The app calls through them and is never called. It takes every answer for text from a stranger, limits its size and time, and follows no link in it.
- **The keeper** (`door/keeper.ts`) is the only program there with rights. It starts the worker as user 10003, installs only Debian packages listed by the server owner in `NYX_WORKSPACE_PACKAGES` (empty by default, shared between plugin users), and stops her programs when they use up the disk or start without end.
- **The network:** `close-network` closes the way to every private address before anything of hers starts, and then the right to change that is given away for good. `try-network` tries as her user whether it holds. Only then does the app stop asking.
- **Plugins:** the program of a plugin is somebody else's, so it runs there too, each as a user of its own (20001 through 59999, also used for isolated paid coding tasks, never reassigned) with a folder of its own (`door/programs.ts`). The app speaks with it over a line through the keeper, and the program ends when the app lets go of the line. Its folder isn't in a backup, like all that is installed there. A plugin that needs the owner's own network runs in the app's container when the owner says so (`isBesideHer`), and can then read her memory and keys.
- **What still asks:** `sentinel` reads each command, and the scripts that it runs, for what hands something to others (`way-out.ts`), and for a copy of the owner's private words on its way out (`private-words.ts`). A program can hide that from it. So a file in the workspace, such as an attachment that she saved, is only as safe as the programs that she runs there.

`scripts/break-out.py` tries to get out of it in every pull request.

On a Linux computer without that container, `packages/workspace/src/walls` builds walls with Bubblewrap around the same worker. The app plays the keeper itself and speaks with the worker over the same two sockets, so everything above holds there too.

- **What is there:** the programs of the system, the few files of `/etc` that they need, her folder, a home for what she installs (`programs` beside her memory), and the folders that the owner opened. Everything else isn't forbidden but missing. Keys go to the program that builds the walls through a stream of its own, and stand in no list of programs.
- **The network** is an empty one. Two addresses on it lead to sockets of the app: a proxy (`net.ts`) that opens the internet and no private address, none of this computer and none of Nyx herself, and the door for keys.
- **It is tried** at each start (`try-out.ts`). Only then does the app stop asking. A workspace that holds her memory, her program or the owner's whole home gets no walls, because what stands in there runs or counts later outside of them.
- **Without walls** the groups for commands and files never go above "Ask" (`needsWalls` in `default-policy.ts`), a yes counts for one step only, and no tool opens the place where Nyx keeps her memory and keys.

## Her way out

`sidecars/egress` is a router in Go, about 2,200 lines and without any package. It is off until the owner runs `nyx egress on`. Then `docker-compose.egress.yml` moves the containers of the app, the workspace and the browser into networks that lead nowhere but to it.

- **Doors:** the router has an address of its own in the network of each container, so it knows who asks without believing anybody. The app has two: one for what the owner set up, which may be a model at home, and a strict one for every address that a model, a page or a mail named.
- **Rules** (`rules.go`): the first that fits counts, and what none names stays closed. A name for a proxy goes to that proxy as a name, so nobody here asks where it is. Settings that can't be read close everything.
- **No second way:** `open` in `router.go` is the only place that decides, for lines, plain pages and the looks in between. When a proxy is down, the program gets an error with the reason, and the owner an alert. New rules close the open lines that would go elsewhere now.
- **The name inside** (`door.go`): the router reads the start of each line. A program that asks for one site and means another, or for a bare number, goes the way of the site that it means, or not at all.
- **What a door holds back:** a door has 256 lines at once and short headers, so one container can't take the router's memory. A line that nobody reads any more ends after five minutes. A program doesn't reach a proxy itself, by whatever name or number.
- **The app's side** (`packages/kernel/src/way-out.ts`): `fetch` and WebSockets take the owner's door through the variables that Node reads. `guardedFetch` and mail ask for their lines themselves.
- **The check** (`scripts/check-way-out.mjs`) runs on GitHub with the real containers. It pulls the plug of the proxy, then of the router, and tries from each container to get past.

## Her browser

For pages that need more than reading she has a real Chromium. On a server it runs in a container of its own (`deploy/vps/browser`, `packages/browser`), as a user without rights, and Chromium's own walls stand around every page.

- **The line:** `door/keeper.ts` starts a screen and Chromium there, and passes on what the app says, in the DevTools protocol. It goes through a socket in a folder that only the app shares, and from there through a pipe. Nothing listens at a port, so no page can get at the controls.
- **How she sees a page:** as text, with a number at everything that can be pressed or filled, also inside frames. She presses with a real mouse and types with real keys. A picture comes only when she asks for one. Each chat has tabs of its own, in windows of their own, and all share the sign-ins. Which chat has which tab stands in the settings, so a chat finds its page again after a restart of Nyx.
- **What asks:** the tool reads the words on the button. Whether it sends something, opens an account or costs money (`effects.ts`) decides the group under Settings, Permissions. When she says that a step does more, that counts too, and never the other way round. Money is outside of every preset and of "Allow for 30 minutes", and so is every page where one gives an app or a device access to an account. `sentinel` also asks before words from the owner's own data go to a site that they didn't name, also when they come in pieces or from the clipboard. It can tell a copy, and no words that say the same in another way.
- **What runs is what was asked about.** Steps of one chat run one after the other. Right before each single press the page is read again: another tab, site or button, other words on it or another sum, and the press doesn't happen.
- **Why she never sees a password:** it lies sealed in the vault, and she knows only for which site there is one. `sign_in` puts it into the page itself, past her, and only with https, on the site that it was saved for, with no frame of another site around it. For any other page the owner has to say yes, with both names in the question. When a page shows a password later, in a field, in its text or in its address, she reads only that one stands there, and gets no picture. That counts for one that the owner typed by hand, too. The six digits of an authenticator app and passwords for new accounts are made in the same way.
- **At a check for humans** she doesn't try to pass for one. With `hand_over` the run waits, the owner gets the page on their own screen, in its size, and nothing of what they do there is written down. Other chats go on in their own tabs meanwhile. A restart of Nyx keeps the question and the page. Then she goes on.
- **What sites see** is an honest Chromium on Linux (`door/start.ts`). A made-up identity would contradict itself in a worker or a frame. Language and time zone are given where Chromium reads them, so that headers, pages and workers say the same. WebRTC never sends past a proxy (`deploy/vps/browser/policies.json`).
- **The network:** the same `close-network` as in her workspace, tried in the same way at every start. From there only the internet can be reached. Chromium asks the container for names and no service of its own. If a wall is missing, the browser stays off.
- **Files** come and go through the same door, between the browser and her workspace. PDFs are downloaded, because she reads them better there.
- **The profile** with the sites' own cookies stays in the volume `browser_profile`, through updates too. When Chromium can't read it, it starts with a new one and leaves the old one where it is. It isn't part of a backup, and the saved logins are.

`scripts/check-browser` uses it on pages that are hard for programs, with a real Chrome, and `scripts/check-server.mjs` tries the container.

## Checks

`packages/cli/tests/outside` starts the finished program and uses it only from outside: the web page's API, the chat apps, a stand-in for the AI model, and a restart in the middle. These tests know nothing of how she is built, so they hold any two versions against each other: `NYX_OUTSIDE_BIN` names another build to test, and `NYX_OLD_BIN` an older one for the tests of an update and the way back.

`.github/workflows/ci.yml` runs type checks, lint, tests, upgrade and rollback checks, mail and browser tests, deployment checks, one-line installation on four systems, and desktop builds for Linux, Windows and macOS. `android.yml` tests the app on virtual phones. `screens.yml` captures phone and desktop views using a test model.

A maintainer starts `release.yml` manually on the current tip of `main`. It checks CI and screenshot results for that commit, checks the Android push workflow when present, and runs fresh desktop and Android builds. The Android jobs test one APK on Android 10, 13, 16 and 17 with disposable keys. A separate runner re-signs its unchanged contents under the `android-release` environment. Android 10–16 use RSA-4096. Android 17 verifies both P-384 and ML-DSA-87 using v3.2, with two rotation proofs from the same RSA certificate. [Publisher keys and verification](../apps/android/README.md#publisher-keys) covers setup and upgrades. The release job uses the root package version to create the tag and publish the verified artifacts.
