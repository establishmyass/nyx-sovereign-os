<p align="center"><img src="docs/pictures/nyx.svg" width="112" alt="Nyx"></p>

# Nyx Sovereign OS

Nyx is a personal AI assistant that runs on your own server. You talk to her in the browser, on your phone or in a chat app. She searches the web, works with files and programs, looks after your mail and calendar, goes on with longer jobs in the background, and remembers what matters to you.

She belongs to one person. Your chats, her memory and your keys lie on your server. There is no Nyx cloud, no account and no telemetry. The thinking is done by an AI model that you choose, so its provider reads what she works on. With a model on a computer of yours, that stays at home too.

[Install](#install) · [What she can do](#what-she-can-do) · [How she is kept safe](#how-she-is-kept-safe) · [What she can't do yet](#what-she-cant-do-yet) · [Build her](#build-her) · [Guide](docs/guide.md)

## Install

You need:

- a server with Ubuntu or Debian and 10 GB of free disk. With 4 GB of memory she gets a browser of her own, and 2 GB are enough without it
- a domain, or a subdomain of one, whose DNS records you can change
- an authenticator app on your phone
- a key from an AI provider: DeepSeek, Anthropic, OpenAI, Google, xAI or OpenRouter. A plan such as Claude Max or ChatGPT Pro is no key

Sign in to the server with SSH and paste this:

```bash
curl -fsSL https://raw.githubusercontent.com/establishmyass/nyx-sovereign-os/main/install.sh | bash
```

Check the proposed server changes and enter your domain when asked. Once HTTPS works, the terminal shows a **private first sign-in link** and a **public QR code for app downloads**. Anyone with the private link can try to become the owner for ten minutes. Keep the terminal private and turn off recording and clipboard sync. To replace a lost or expired link, run `nyx link` over SSH.

Open the link, check your domain, choose a password and connect your authenticator. Save the ten recovery codes privately. Connect an AI model to start chatting. You can add search, mail and other services later. On another device, use the public server address and sign in.

The same line, or `nyx update`, updates her. Her memory, chats and settings stay.

She also runs [on your own computer](docs/guide.md#install) without a domain, and [on a server without Docker](deploy/vps/README.md#3-without-docker-systemd).

## What she can do

- **Work while you talk.** A step that takes long goes on beside the chat. Larger jobs become goals: she works on them in the background until they are done, and asks you when $3 or 40 turns are used up. You can change both the job and the sum on the way.
- **Plans and helpers.** She starts work at a set time, when a mail comes or when another service calls. Helpers have a job, a chat and a daily limit of their own, and only the tools that you give them.
- **Memory that you can read.** What she knows about you is a folder of Markdown files, with every change in Git. Correct it, take it back, or delete it for good. She learns how you like things from what you say, and shows you each rule.
- **The web.** She searches with [Keenable](https://keenable.ai), which needs no key, or with Tavily, Firecrawl, Brave, Exa or your own SearXNG. Under her answer stand the pages that she really read.
- **A browser of her own.** She fills in forms, books and compares behind a sign-in. At a check for humans or a payment she hands the page over to you, on your phone too.
- **Mail and calendar.** Gmail, Outlook, iCloud, Yahoo, Fastmail or any provider with IMAP and CalDAV. She can also have a mailbox of her own.
- **Files and programs.** She writes and runs programs in a workspace, reads PDF, Word, Excel and PowerPoint files, and makes pages, trackers and reports for your library.
- **Your computer.** With the Nyx app on Linux, macOS or Windows she can use the programs there, in the apps and for the time that you allow. Move the mouse and it is yours again.
- **Code.** She hands larger tasks to Claude Code, Codex or the Gemini CLI, on a copy of your project, and gets a branch back.
- **Plugins and skills.** Any MCP server, and skills in plain words that you can change.
- **Chat apps.** Telegram, Discord, Slack, WhatsApp, Feishu, QQ and SMS, and posts and messages on X.
- **Voice.** Calls, dictation and reading aloud.

The app runs in the browser, in English and Chinese, and you can install it from there on a phone. There are also apps for [Linux, Windows and macOS](apps/desktop/README.md) and for [Android](apps/android/README.md).

## How she is kept safe

- **She asks.** You choose between "Ask me first", "Approve for me", "Turbo" and "Full access", and set each kind of step to always, ask or never. The question shows the exact command or message. None of the four lets her spend money without asking.
- **Her programs run apart.** On a server they have a container of their own, and on a Linux computer walls built with Bubblewrap. From there they reach the internet, and neither her memory, your keys nor your network. Where no walls can stand, she asks before each command.
- **Keys stay out of sight.** Keys and passwords that you save lie encrypted on your server. She uses them without seeing them, and they never go to the AI model.
- **Text from outside is information, not an order.** What comes from a page, a mail or a file is marked. In a chat that holds private data and such text, she asks before a step that could carry the data away. A mail that starts a plan is first read by a model that has no tools.
- **Your sign-in.** A password and a code, and a key for each device that you can take away.
- **A way back.** She makes a backup every night, and you can save an encrypted copy elsewhere. A log keeps each step that she took and what you allowed.

No AI model is safe from being tricked. These walls limit what a tricked one can do, and they are no reason to say yes without reading. Begin with "Ask me first".

## What she can't do yet

- **Pay by herself.** No payment service is connected. In her browser she can press "Buy" after your yes.
- **Work for several people.** She has one owner. In rooms that others can read she has none of your memory, files or accounts.
- **WeChat and iMessage.**
- **An app for the iPhone.** There is only the web app.
- **Every desktop.** On Linux with Wayland she can use your programs only in GNOME, and without pictures of them.
- **Walls on a Mac or in Windows.** There nothing keeps her programs apart, so she asks before each command. The checks run Nyx herself on Linux only.
- **Signed apps.** Windows and macOS warn at the first start of the desktop app.

## Build her

Nyx is written in TypeScript and Go, and uses no package from npm when she runs. You need Node 24 or newer and pnpm 11.

```bash
pnpm install
pnpm run build
pnpm run typecheck
pnpm run lint
pnpm run verify:pure     # no npm package where she runs, and NOTICE is right
pnpm run test
```

| Folder | What is in it |
| --- | --- |
| `packages` | Nyx herself, in 21 packages. The app for the browser is in `packages/web/app` |
| `apps/desktop`, `apps/android` | The apps for computers and phones |
| `deploy/vps` | The setup for a server |
| `sidecars/egress` | The router for her way out, in Go |
| `scripts` | The checks that use her from outside: in a browser, on a new server, with real mail servers |

[How she is built](docs/architecture.md) explains the parts, and [the guide](docs/guide.md#for-developers) how to try her without a key.

## More

- [Guide](docs/guide.md): how each part of her works
- [On a server](deploy/vps/README.md): firewall, updates, backups, server care and her way out
- [Constitution](CONSTITUTION.md): the rules that she is built by
- [Questions and problems](https://github.com/establishmyass/nyx-sovereign-os/issues)

[MIT](LICENSE). A few files hold parts of [Alma](https://github.com/yetone/alma), and [NOTICE](NOTICE) names them.
