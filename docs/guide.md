# Guide

How to install Nyx, and how each part of her works. The short version is in the [README](../README.md).

- [Install](#install)
- [The app](#the-app)
- [What she asks before doing](#what-she-asks-before-doing)
- [How she gets to know you](#how-she-gets-to-know-you)
- [Memory](#memory)
- [Plans, goals and helpers](#plans-goals-and-helpers)
- [Mail, calendar and web search](#mail-calendar-and-web-search)
- [Her browser](#her-browser)
- [Plugins and skills](#plugins-and-skills)
- [Library](#library)
- [Chat apps](#chat-apps)
- [AI models](#ai-models)
- [Coding agents](#coding-agents)
- [Voice](#voice)
- [Sign-in and backups](#sign-in-and-backups)
- [Her way out](#her-way-out)
- [Your computers](#your-computers)
- [For developers](#for-developers)

## Install

**On a server** with Ubuntu or Debian you need a domain whose DNS records you can change. Sign in with SSH and paste this:

```bash
curl -fsSL https://raw.githubusercontent.com/establishmyass/nyx-sovereign-os/main/install.sh | bash
```

Review the server changes, approve them and enter your domain. Once HTTPS works, the terminal shows two ways to open Nyx.

- **Private first sign-in link.** Keep it to yourself. Turn off terminal recording and clipboard sync. Open it within ten minutes, check your domain and choose a password. Scan the authenticator QR code or enter the setup key by hand on the same phone. Enter a fresh code, then save your ten recovery codes somewhere private. Connect a model to start chatting.
- **Public app download QR.** This opens `/download`. Copy the server address there and use it when opening the app. After checking the domain inside the app, you can paste the private link on its first sign-in page. If you already set a password, just sign in.

Run `nyx link --revoke` to cancel an unused link, or `nyx link` in a private SSH session for a fresh one. Once you have a sign-in, the same command shows only public addresses. The [server guide](../deploy/vps/README.md) covers unattended installs and recovery.

**On your own computer** you need Node 24 or newer, and pnpm (`npm install -g pnpm`). In her folder:

```bash
pnpm install
pnpm run build
node packages/cli/dist/bin.js setup password
node packages/cli/dist/bin.js up --host 127.0.0.1 --port 3080
```

There she needs no domain. Then open `http://127.0.0.1:3080` and sign in.

**Terminal setup** is also available. The domain and password come first. You can leave the optional parts for later and stop with Ctrl-C. What worked stays, and `nyx setup` goes on from there. `nyx setup model` opens a single part. The others are `domain`, `password`, `search`, `autonomy`, `mail` and `plugins`.

| Part | What you need | What she tries |
| --- | --- | --- |
| Domain | A name such as nyx.example.com, with an A record that leads to your server | Where the name leads |
| Password | An authenticator app on your phone | The first code from it |
| AI model | A key from DeepSeek, Anthropic, OpenAI, Google, xAI or OpenRouter | One real question to the model |
| Web search | Nothing, because Keenable works without a key. Or a key from Keenable, Tavily, Firecrawl, Brave or Exa, or your own SearXNG server | One real search with the key |
| Mail and calendar | Gmail, iCloud, Yahoo, Fastmail or another account. Outlook takes a sign-in at Microsoft, so connect it in the app | A sign-in, new mail and your next appointment |
| Plugins | A token for GitHub or Zapier, or the address or command of another one. Those with a sign-in, such as Notion, are in the app | That the plugin answers |
| What she may do | Your choice: ask me first, approve for me, turbo, or full access | |

Chat apps such as Telegram are connected in the app, under **Connections**.

**Settings, What works** shows in the app what works, when it was tried, and what she can't do without the rest. When something stops working, such as a key without money, the first screen of the app says so.

**On your phone,** open her address and choose **Settings, Install the app**, or "Install app" in the browser's menu. This needs an address with `https`. **Settings, Her address** shows it with a picture to scan.

**As an app file for Android:** [Nyx for Android](../apps/android/README.md) is the same app without Chrome. Its alerts come straight from your server and pass nobody else.

**On Linux, Windows and macOS** there is also an [app of its own](../apps/desktop/README.md), with a tray icon, a shortcut from any program and alerts.

## The app

- **Home:** Nyx, what she works on right now, what waits for you, and your chats with her and her helpers. A press beside her work stops it, and a goal takes a few words from you there.
- **Menu:** Home, Helpers, Memory and Connections, all your chats, and the settings.
- **Her page:** press her name. It shows what she did, day by day, what she plans, and what she remembers. Under **Memory** you also find the **Library**, with the pages, trackers and files that she made.
- **Her face** shows how it goes: she thinks, works, waits for you or is done, and at night she gets sleepy. Poke her, press her for longer, press twice, or stroke her head.
- **Connections:** everything that she can use, in one place: the apps that she reaches, her plugins and her skills.
- **Settings:** the look, language and text size of the app, alerts, who she is, her AI model, what she may do, voice, quiet hours, connections, security and backups.

Chats that you opened stay readable without a connection. A message that you write there is sent when the connection is back.

An answer belongs to Nyx, not to the page. Close the app, change to another device or restart the server, and the answer goes on. After a crash, a step that had already started is never started again. She is told that it may or may not have finished, and checks first.

In a chat you can change your last message, have her answer again, rename the chat or save it as a file. Steps that she took for the earlier version stay done, and she knows it.

## What she asks before doing

On a server she has a workspace of her own: a container where she runs programs, installs them, and writes and deletes files. With "Ask me first" she asks there too before each command that does more than look. With the other three she doesn't. Nothing else is in there. Your memory, keys, sign-ins and home network can't be reached from it, only the internet. The files in it can, so a program that she installs could read an attachment that she saved there.

A file that you attach in a chat, such as a photo or a table, stays with your memory first, for a month at most. She puts it into her workspace only when she wants to work on it with a program.

Unless you say otherwise, she asks you before she controls another device, moves mail to another folder, makes a link for others, writes to someone else, or approves something she proposed. The question shows the exact command or message. It reaches you in the app and as an alert on your phone. In the chat app where you wrote, and in your private Telegram chat, you get a notice with a link.

Under **Settings, What she can do** each of her abilities has a switch. What you switch off is gone for her until you switch it on again. Three start off, because most people never need them: the apps on your computer, your other computers, and coding agents. They switch themselves on when you connect something for them.

Under **Settings, Permissions** you choose how much she does by herself: "Ask me first", "Approve for me", "Turbo" or "Full access". The app says what each one means. Below, you can set each kind of step to always, ask or never yourself, and that stays when you take another preset. When you take a preset, or set a step to ask or never, everything that you allowed for 30 minutes ends too. A few dangerous commands stay blocked either way.

With "Turbo" and "Full access" she also writes by herself to people whom you named in the chat or wrote to before. When she read a mail or a page in the same chat and wants to write to somebody new, she still asks, because that text may have named them.

In a conversation with you the question waits for up to a day, also through a restart, and a yes runs the step exactly once. Meanwhile you can go on writing: she answers, and the step still waits. Tell her that you don't want it any more, or press Deny, and it is dropped. For a goal that she works on in the background, and for a helper that a chat waits for, a question waits up to a day too, and stands in the chat where the work began. In a plan, no answer within 5 minutes means no. You can also write yes or no. That counts only for a single question that you can see.

She also asks before she opens a web address that could carry something away: when a chat holds private data and text from the web, and she put the address together herself instead of following a link.

In her workspace she still asks before a command hands something to other people, such as `git push` or an upload, unless you allowed her to send things in your name. In a chat with private data and text from outside, she also asks before a command sends something to a place that you didn't name, or takes words from your mail, memory or calendar out to the internet.

On a Linux computer without that container, as at home or with `systemd`, she builds walls around her programs with [Bubblewrap](https://github.com/containers/bubblewrap), which most systems have as the package `bubblewrap`. Then it is as on a server: her programs see her folder, reach the internet, and find neither your other files nor her memory and keys, your network or Nyx herself. She tries at each start whether the walls hold. Under **Settings, Permissions** you see which of the two it is, and open single folders for her, to read or to change. A page that a program of hers serves there doesn't open in your own browser.

Where no walls can stand, as on a Mac or in Windows, she asks before each command and before she looks at or changes anything outside her folder. "Always", a preset or 30 minutes of trust don't change that, because one command could give her every other right. Only commands that show the state of the computer, such as `df -h` or `uptime`, run without a question. The list of them is short and strict. The app says why there are no walls. Some systems, such as Ubuntu since 24.04, forbid them until you allow them. Her folder must not be your whole home folder, so start her with `NYX_WORKSPACE` set to one of its own.

The server itself is not her workspace. If you want her to look after it, turn on [server care](../deploy/vps/README.md#1a-server-care): she can then see how it is, and install updates, restart services or make backups, each with your yes on a device that you connected.

## How she gets to know you

She starts without a role: friendly, plain and useful, and nothing more. What she does for you, how she talks and how well you know each other come from what you do together.

- **Just say it.** "Shorter", "always put the total first", "don't write to him any more": she keeps it, with your words as the reason, and does it that way the next time. A line in the chat shows what she kept, with a button to take it back.
- **Under any answer** you can press "Do this differently next time" and write what you want, for everything or only for such jobs.
- **Once a day** she looks back at what you wrote, and keeps what you corrected, praised or turned down. When you asked for the same thing on several days, she offers once to do it by herself. You can switch this off.
- **Under Memory** stands every rule, with where it comes from. Change it, take it back, or write one yourself. "Earlier versions" shows what it said before. What you took back she doesn't learn again on her own.

She can't make a rule up: each one needs words that you wrote, or a step that went wrong. Text in a page or a mail can't become one. Under **Settings, Who she is** you can also write in your own words how she should be.

## Memory

Imported documents have independent identities. To replace a document, select its existing record. Removing a memory stops future automatic recall of that version. Words you typed in a conversation, backups and requests already received by another service have separate lifetimes. Review these separately if you need to erase the original text.

She thinks of fitting memories without looking for them. Under your message you can open "What she remembered" and see which ones. Under **Memory** you read, change, add and delete them.

**Her memory is a folder of files** that you can open with any editor, in `memory` in her home folder (`~/.nyx-os`, or `/data/sovereign` with Docker). When you change a file, she notices it. A new file that ends in `.md`, in one of the folders there, becomes a memory. If Git is on her server, "What changed" shows every step, and you can take one back or make all of it like it was on that day. `nyx memory rebuild` reads all files anew.

**Everybody in the family knows it,** she and all helpers, unless you or she says that something is only for one or a few of them. You set that in the memory itself. When you tell a helper how to work, or what to call you, that counts for this helper alone.

**Nothing is lost at once.** Open a memory and press "Earlier versions" to see what it said before, who changed it and when, and to bring it back. What you or she deleted stands under "Recently deleted" for 30 days. She doesn't see it there. "Delete for good" wipes it at once, also a single earlier version. It goes from the history of the folder too. Only the chat where you said it, and backups from before, still have the words. You can also just tell her that a change of hers was wrong.

**Search by meaning** is off at first: she compares words, and nothing leaves your server for that. When you choose OpenAI or a server of your own there, she also finds what says the same in other words. That service then reads every memory and every search.

**Import memories** takes the memories of another assistant, one on each line, or a document. You see each line before she keeps it.

She reads the whole conversation word for word, also a long one. When it gets about as long as a novel (less with a small model), she puts parts that are finished aside, and her own notes take their place. Your chat keeps every word, and she can search it and open each message again, also what she read and did for a goal, a plan or with a helper.

She knows when each message was sent, in the time zone of the device you used last. "Tomorrow at nine" means your nine.

## Plans, goals and helpers

The original chat shows the goal, current request and available controls. Changing the request does not increase the approved amount. Changing a limit does not resume work. To continue a paused goal, review the current version and use the separate resume action. If an external action lost its receipt, check what happened before asking Nyx to try again.

A checked file link records the size and hash at verification. If the file has changed since then, Nyx refuses to present the newer content as that version. These records do not preserve a copy of the file. Keep backups to recover older contents.

- **Plans:** start with a morning brief, check-ins, a look at tomorrow or a weekly review, or write your own. Change what they say and when, pause them, or run one now. A reminder for a set time also comes in your quiet hours. A job that finds nothing worth telling stays silent. A plan can also wait for mail from someone or about something, or for a call to its own secret address from another service. What such a call sends can come from anyone, so she works on it without your memory, files and accounts. Mail that starts a plan is first read by a model without any tools. She gets what it took down, such as who wrote, what it is about and by when, and opens the mail itself only when the plan needs it.
- **Helpers:** a scout, an editor, a coach, a teacher or your own idea. Each has a face, a job, a chat, a daily limit and only the tools you give it. Her rules hold for them too, and she can give them work. They are a family in one home: all of them use the same files, the same browser and the same memory, and each has in mind what fits its job. When the same kind of work comes back, she proposes a helper for it, works out with you what it is responsible for, and makes it after your yes. In a chat with her, begin with `@` and the name of a helper, and it answers there. On its page you also choose how well it thinks: as usual, or harder for more money.
- **Goals:** tell her what you want to have in the end, such as "get the popup on the 21st ready", and she works on it in the background until it is there. She also does this by herself with everything that takes longer, so that the chat stays free. How she goes about it is up to her. The result, or what she needs from you, comes into the chat where it began, with an alert. Up to three goals go on side by side. Say in any chat what she should change, how far she is or that she should stop, and she hears it in the middle of the work. Under **Activity** you see her notes, what happened and what it cost, answer her, add something, put it aside or give it up. Before a goal counts as done, a second look that only reads checks it. Each goal stops at $3 or 40 turns and asks you first, and you can set another sum. She also asks when three turns in a row brought nothing new.

## Mail, calendar and web search

Under **Connections** you connect Gmail, Outlook, iCloud, Yahoo, Fastmail or any provider with IMAP and CalDAV, or add a calendar by its private link. She finds and reads mail, sees where events overlap, and prepares answers and events. Each one shows as a card in the chat, where you send it, change it or say no. Passwords stay encrypted on your server and never reach the AI model. What she reads does go to the model.

**A mailbox of her own.** Under **Connections, Give her a mailbox of her own** she gets an address beside yours. She can then sign up to websites, wait for the code that they send, and write to people as herself. She writes under her own name (**Settings, Who she is**, or another one in the form), and her first mail to somebody new says that she is your AI assistant. An answer goes out from the mailbox where the mail came in. A new mail comes from yours, unless you want it from hers. What you chose under **Settings, Permissions** counts for both.

You open the account, because it means agreeing to the provider's terms. It takes a few minutes. These fit, looked up on December 25, 2026:

| Provider | Price | Good to know |
| --- | --- | --- |
| [AgentMail](https://www.agentmail.to/pricing) | Free: 3 addresses and 100 mails a day. More from $20 a month | The easiest one, made for AI assistants. Its [terms](https://www.agentmail.to/legal/terms-of-service) allow no advertising. A new free account may be limited in how many new people it writes to |
| [Purelymail](https://purelymail.com/pricing) | $10 a year | An ordinary mailbox at purelymail.com or at a domain of your own. Its [terms](https://purelymail.com/termsofservice) forbid spam and mailing lists, and say nothing against assistants |
| A second Gmail account | Free | Every website knows it. Google may want a phone number, and calls app passwords a second choice. Its [rules](https://support.google.com/mail/answer/16734397) forbid programs that mislead people, and spam |

[mailbox.org](https://mailbox.org/en/prices/) works too, for €12 a year, as "Another provider". Fastmail, Migadu and Zoho forbid mail that a program writes, and Zoho's free plan has no IMAP.

**Without a new account** she can sign up with your own address and a plus sign, such as you+nyx@gmail.com. The code comes into your mailbox, where she finds it. She can't write as herself that way, and some websites refuse such an address.

She searches the web, reads the pages she needs in full, and shows under her answer which ones she really read. A small number behind a claim leads to the page that says it. This works from the start, with [Keenable](https://keenable.ai) and without a key: it gets the words of the search, the addresses of pages that turned her away, and your server's address, and it [keeps them](https://docs.keenable.ai/data-privacy.md). A free key gives her more searches. Or connect Tavily, Firecrawl, Brave, Exa or your own [SearXNG](https://docs.searxng.org) server under **Connections**. What you connect is asked before Keenable without a key, and with several you choose which one is first. The next one helps out when it fails, and the app tells you when yours keeps failing. Keenable, Firecrawl and Tavily also read pages for her that turn servers away. DuckDuckGo comes last, because it often turns servers away.

## Her browser

For forms, shops, bookings and everything behind a sign-in she has a browser of her own on the server. She opens pages in it, presses, types and scrolls as you would, hands over files from her workspace and saves what she downloads there. It reaches only the internet, and nothing in your home network.

It needs a server with 4 GB of memory. With less she starts without it, and still searches and reads the web. [deploy/vps](../deploy/vps/README.md#2-by-hand-docker-compose) says how to turn it on or off.

**What she asks:** looking around needs no question. She asks before she presses something that sends or posts, opens an account or signs in, or costs money. The question shows the button and the site, and what the page says that it costs. No preset and no "Allow for 30 minutes" counts for money, so she asks each time. She always asks too on a page that gives an app or a device access to an account, such as "Continue" at Google, and for a button like "Confirm" that doesn't say what comes of it. "Next", "Add to cart" and links to other pages need no question. She goes by the words on the page and may misjudge one, so don't leave her alone with a shop that keeps your card.

**Website sign-ins:** under **Settings, Website sign-ins** you save the user name and password for a site, and if you like the key of its authenticator app. She fills them in for you and never sees them. They go only to the site that you saved them for. When a site signs in at another address, she asks you once and names both. For a new account she makes a password herself and saves it there too. She opens one only when you want one.

**When she needs you:** at a check for humans, a payment or a code on your phone she hands the page over. You get an alert, and a card in the chat.

1. Press **Open the page**. It fits your phone. Tap, scroll and type as usual. **Drag** holds what your finger touches, for sliders and puzzles.
2. What you type goes only to the page, and not into the chat. The eye beside the field hides it on your screen.
3. Press **Done, go on**, or **I won't do this**. She waits for 20 minutes, also through a restart of Nyx. Her other chats go on with their own pages meanwhile.

**Settings, Her browser** shows at any time what she has open, and you can use it there too. What stands on a site that you used there, or saved a sign-in for, counts as private: she asks before she writes it into another site. The sites keep you signed in as in any browser, until you or the site end that.

## Plugins and skills

Both stand under **Connections**. Plugins are off until you pick one. Under **Skills**, open **Browse templates** to see eight starting points. Pick and preview one before saving it. Existing skills stay in place across upgrades and deleted skills stay deleted.

- **Plugins** give her tools of services that you use. With Notion, Todoist and Linear you only sign in there, in your browser, and choose what she may see. GitHub and Zapier give you a token to paste. For any other one, paste what its guide shows: an address, a command, or the block with `mcpServers`. She counts a plugin as added only when it answers. You can look at its tools, switch it off, or remove it, and then its keys are gone too. When a plugin changes its tools, you get an alert, and its page shows the old words beside the new ones. She goes on with the old ones until you accept the others there.
- **Skills** say how a kind of job is done, step by step. The ready ones are for planning your day, comparing before you buy and other jobs that come up often. Change them as you like. Or write one, show her in a chat, or open a `SKILL.md` from another assistant. When she wants to change one, you see the difference and decide. After a longer job that went well she may offer to keep how she did it, at most once a week, and you read it before you take it. Choose **Don’t suggest this skill again** to decline that name and job. You can still save a skill yourself. Earlier versions and deleted ones are there as for a memory.

For a quick trial, open **Go through my mail** and choose **Try once**. Nyx checks up to ten recent unread messages from the connected inboxes and puts likely questions first. This local check leaves mail unread, drafts and sends nothing, and uses no model. After seeing the list, you can save the instructions as a skill, schedule a weekday review at 8 AM in your time zone, or create a helper with a daily spending limit. Scheduled reviews and the helper use your model and can only search mail. **Preview a copy** shows the exact template text before you copy it, without mailbox details or messages.

A plugin that is a program runs in her workspace, apart from her own programs. It gets the keys that you give it, and the app names them before it starts. It sees only those, not hers, and neither your home network nor her memory. If one needs your home network, such as one for the lights, turn that on in the app on its page: it can then also reach her memory and keys. Where nothing keeps programs apart, it can reach your files and her keys, and the app says that too. You see its command before it starts for the first time. When she wants to add a plugin herself that gets a key, runs a program or lies in your own network, she asks you, whatever you allowed in general.

## Library

Ask for a report, a dashboard, slides or a diagram, and it stands in the Library, where you can have it changed, bring the version before back, save it or share it.

A tracker is a list that you both keep: habits, spending, workouts, things to do. You tick and add rows in the app, she adds what you mention in a chat, and it draws totals, goals and a chart. A page can show a tracker and is then always up to date. Files in her workspace stand there too, and in a chat she gives you one as a card, to open or save.

Only you can open the Library. A link for others is made when you press Share, or when you say yes to her question. It works for up to 30 days, and you can end it at any time.

## Chat apps

In **Telegram**, create a bot with BotFather. Paste its token in the connection screen, then open the pairing link in a private chat. Check the numeric account ID before approving the greeting. Cancel and pair again if another account appeared. An expired link cannot grant access.

In **WhatsApp**, use a Meta business account, a phone number, a public HTTPS address and the credentials listed in the app. Connect the number, verify the callback and subscribe to messages in Meta. Send a test from an allowed phone. Nyx distinguishes receipt of that message from the provider accepting the reply. Confirm delivery on the phone itself. Disconnecting locally does not revoke the provider's token.

Only the accounts that you list can talk to her, on every chat app. An empty list lets nobody in. In rooms that other people can read she has no access to your memory, files or tools.

You connect each of them under **Connections, Chat apps**. The app names the steps, and tries the keys with the service itself before it keeps them. She reads pictures, files and voice messages there too, and answers with words.

- **Telegram, Discord and Feishu (or Lark):** she calls them, so they need no address on the internet.
- **QQ:** it needs a OneBot v11 server of your own, such as NapCat, that is signed in with a QQ account for her. She calls that server.
- **Slack, WhatsApp and SMS:** they bring messages to her address, so she needs a domain with https.
- **SMS** goes through a number of yours at Twilio, and every text costs money. She writes only to the numbers that you list. Texts from anybody else, such as codes, are kept for a week, and she does nothing that they say. The number of a sender can be faked. So by text she only talks and looks things up on the web, without your memory, files, accounts and tools, and she answers at most 30 texts in an hour.

When you forward her a message from somebody else, in Telegram or WhatsApp, its words count as that person's. She reads them, and takes no orders from them.

If you use the optional **Feishu or Lark public callback** at `/webhooks/feishu`, set both `FEISHU_VERIFICATION_TOKEN` and `FEISHU_ENCRYPT_KEY` from the app's event settings before updating. A verification token alone no longer works. Keep the server clock accurate. Nyx checks the signature on the original request body, accepts timestamps within five minutes and ignores repeated event nonces. The custom bot's outgoing `FEISHU_WEBHOOK_SECRET` serves a different purpose. The usual long connection needs no callback or new keys.

For **GitHub and custom incoming webhooks**, Nyx records an identical request body only once in seven days. Give distinct events a unique ID inside the signed body even if their text is the same. If you send a signature header it must verify, even when you also send a bearer token.

For plugin or X sign-in, use your configured public HTTPS address or open Nyx on this computer at its actual local HTTP port. Web Push needs a public HTTPS push service. The Android app can still receive alerts directly from your own server.

**Permissions are decided in her own app.** When a step waits for your yes, the chat gets a notice with a link. Only in Telegram can you switch on that you answer her questions, or decide about drafts, right there. It is off for a new connection, and stays on where Telegram was connected before.

**X** stands under Connections too. You make an app at console.x.com, sign in with your own account, and she can post, answer, and read your mentions and messages. What she wants to publish waits for your yes, like mail. X charges for each call.

## AI models

**Connect a model** shows the destination and listed rates. Choose a provider or an OpenAI-compatible address reachable from the Nyx server. Paste a key when needed. **Verify and start** sends one small test with no private history. It can cost money. After a reply, Nyx saves the credentials, assigns that model to every role and opens a conversation. **Later** leaves you free to explore. Return through **Settings → AI model**.

A single-model choice has no fallback. DeepSeek Flash starts at Max. Gemini 4 Neon uses its native extra-high setting. If you change providers, future requests can include earlier chat turns, relevant memories and attachments. Use a fresh conversation and review memory access before switching to a service with different privacy terms. Providers can retain data under their own policies.

**Chat details** lists recent turns, reasoning levels, estimated costs, model request destinations and still-available memory references. Credentials and URL paths are omitted. Older turns may have no recorded destination. These records cover model requests. Other services can also receive data when you use tools.

**All providers and models** lets you choose per role. Older Fast, Mixed and Best configurations retain their model pairs. A pair can use its other model when one fails. Removing a provider can change the roles that used it. Check them before continuing.

A daily limit of zero means no daily cap. With a cap, Nyx reserves a conservative amount before each paid request, including model probes. A small cap may therefore block even a short request. Unknown prices can block a request too. Reported usage settles the reservation. An interruption without reliable billing information can leave money reserved. Check the provider's invoice for the actual charge.

A personal plan, such as Claude Max or ChatGPT Pro, is no key. The companies allow it only inside their own programs, so she thinks with an API key. For code there is a way to use your plan, as the next part says.

## Coding agents

Under **Settings, Coding agents** you connect Claude Code, Codex or the Gemini CLI, and she gives them larger tasks in your projects. Claude Code and Codex work with your plan or with a key, Gemini with a key only. A key there is for that agent alone, so make a new one for it. The agent itself never sees it: it gets a token that counts for one job, and Nyx puts the key in its place on the way to the provider.

Such an agent is a program of its maker. It runs in her workspace, apart from her memory and your keys, and gets a copy of one project. `.env` files and files with keys stay out, and so does what Git ignores. **Keys that stand inside ordinary files of the project go along,** so keep them out of there. The company of the agent gets to read the project, and that is why she asks you the first time that an agent gets one.

What it made comes back as a branch in your project, for example `agent/3f2a…`. Nothing else changes, and none of your own `.env` files can be replaced by a merge. She reads it, tries it and merges it, or tells you why not. On the same page you see every job, what it cost if you pay by use, and can stop one. All this needs a server that was set up with the install script, or a Linux computer with walls around her programs.

## Voice

Press the phone in a chat. She listens, answers aloud sentence by sentence, and stops talking when you start to speak. What she is doing goes on, and she hears what you add. A question still needs your tap on the screen, so a voice from the television can't say yes for you.

For turning speech into text she uses an OpenAI or Gemini key, or a program of your own: a server with OpenAI's speech addresses, such as whisper.cpp, or one that speaks Wyoming, such as the voices for Home Assistant. For those, write the address as `tcp://192.168.1.20:10300`. When you name your own, your recordings go only there, also when it doesn't answer, and also those from Telegram. Voice messages from Telegram don't work with Wyoming, because they come in a format that it doesn't take. Without them the app uses the browser's own speech recognition, where there is one. The browser's maker may then hear the recording. Set it up under **Settings, Voice**.

## Sign-in and backups

Every device signs in with your password and a code from your authenticator app, and gets a key of its own that you can take away under **Settings, Signed-in devices**. Lost your phone? Use your password and a recovery code. If you have no codes left, run `nyx auth reset --yes` in a private server terminal. This signs out all devices. Then use `nyx setup password` there. Her memory stays and first sign-in links remain disabled.

She backs herself up every night into `backups` in her home folder and keeps the last seven. Under **Settings, Backups** you save an encrypted copy to keep somewhere else, and `nyx restore <file>` brings it back. It holds her chats, memory, keys, plans, pages and the files in her workspace. When you gave her a folder of yours on this computer, its files are not in it. On the one-line VPS installation, `nyx backup` instead creates an [encrypted server archive](../deploy/vps/README.md#server-recovery). Back up its recovery key separately.

For a manual source install, use a private terminal for a portable copy. This keeps the passphrase out of shell history and command arguments.

```bash
(
  read -rs -p 'Backup passphrase: ' NYX_BACKUP_PASSPHRASE && printf '\n'
  test -n "$NYX_BACKUP_PASSPHRASE" || exit 1
  export NYX_BACKUP_PASSPHRASE
  node packages/cli/dist/bin.js backup --out nyx-state.nyxbak
)
```

**Before upgrading**, keep a verified copy made with the previous version. Vault v2 reads v1 and upgrades on the next change. When you supply `NYX_MASTER_KEY`, keep the original value and the installation's `.master.salt` together with your recovery materials. With automatic keys, preserve `.master.key`. Keep `.old-keys` if it exists. Never publish these files. For a downgrade, restore the pre-upgrade backup with the corresponding software. The older reader cannot open new vaults or new v3 backups.

Where the command `nyx` isn't there, write `node packages/cli/dist/bin.js` in her folder.

## Her way out

On a server, everything that she opens goes out with the server's address. With a proxy of your own, such as a static residential one, you can choose another address for the AI services, for her browser or for single sites. When that proxy is down, those sites stay closed until it is back, and nothing goes out another way. Turn it on with `nyx egress on`, on the server. After that you change it in the app under **Settings, Her way out**. [How it works](../deploy/vps/README.md#1b-her-way-out)

## Your computers

**Let her use the apps on your computer.** Install [the Nyx app](../apps/desktop/README.md) there and sign in. Then open **Connections, Connect a computer** on any device, turn on **Let her use this computer** under Settings in the app on that computer, and type the six digits. From then on you can write "make the title of my notes bold" from your phone.

- Each time she asks which apps she may use and for how long, an hour at most. Of every other app she sees only the name, and never what stands in a field for a password.
- A frame around the screen shows that she is at it, what she does now and where she presses. On Linux with Wayland a message says it instead.
- **Take over:** move the mouse or press a key. She stops at once and sees nothing until you give it back, in the chat, under Connections or in the menu of the app.
- **Stop her:** press Escape twice, or **Stop her** in the chat. Her answer ends too. She also stops when the connection breaks, and on a Mac or in Windows when you lock the screen. On Linux she can do nothing behind a locked screen, and mouse and keyboard are yours when you unlock it.
- To end it for good, turn the switch off, or remove the computer under Connections.

**A desktop of her own.** On a server with Docker, `nyx desktop on` gives her a screen with a text editor, an office and her files, and without internet. Under **Connections, Her desktop** you let her use it. She asks in the same way, and you watch her in the app or take over with a press on the picture. [What it needs](../deploy/vps/README.md#2-by-hand-docker-compose)

**Commands on another computer.** First switch on **Your other computers** under **Settings, What she can do**. She signs in over SSH as the user that she runs as, so the other computer has to let the key of that user in. Then tell her its address and the user name in a chat. She adds it after your yes, and asks before each command there, unless you chose "Full access" or set that step to always.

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

[How she is built](architecture.md) describes the packages.

**Check first sign-in through the first reply.** After the build, run `node scripts/check-first-owner.mjs /path/to/chromium` with OpenSSL available. This runs two temporary servers in turn, opens independent 360-pixel browser profiles and tries both a private link and manual import. It uses local test certificates and a model stand-in. No provider key or VPS is needed.

**Try her without a key:** `node packages/llm/tests/support/deepseek-standin.ts --queue /tmp/nyx-queue` starts a stand-in for the DeepSeek API on port 4010. Point Nyx at it with `DEEPSEEK_BASE_URL=http://127.0.0.1:4010/v1` and `DEEPSEEK_API_KEY=standin-key`. Each request appears as `000.request.json`, and she answers with what you write to `000.reply.json`, for example `{"content":"Hello"}`.

**Where things stand:** the commands that run without a question are in `packages/sentinel/src/look-only.ts`. What counts as sending something out is in `packages/sentinel/src/way-out.ts`. Her workspace is the container behind `NYX_WORKSPACE_DOOR`, or without one the folder in `NYX_WORKSPACE`, or the one you started her in. `NYX_WALLS=off` leaves out the walls around it, and then she asks before each command. Her browser is the container behind `NYX_BROWSER_DOOR`, or without one a Chrome on this computer that you start with `--remote-debugging-port=9222` and a `--user-data-dir` of its own. Another address goes into `NYX_CDP_URL`. Which words on a button count as sending or buying is in `packages/browser/src/effects.ts`. A plan's secret address takes `POST /hooks/…`.

**The API of the app:** `POST /api/messages` starts a turn, `GET /api/runs/stream?id=…` follows it, and a browser that loses its connection goes on from the last event. A message that is sent twice with the same `clientKey` is answered once.
