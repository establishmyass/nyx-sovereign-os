<div align="center">

<img src="docs/pictures/nyx.svg" width="112" alt="Nyx, a black cat in front of a golden moon">

# Nyx

Your own assistant, on your own server.

[Install](#install) · [What she does](#what-she-does) · [Privacy](#your-privacy) · [Guide](docs/guide.md) · [How she is built](docs/architecture.md)

</div>

<p align="center">
<img src="docs/pictures/home.png" width="30%" alt="The home screen, with Nyx, her helpers and the last chats">
&nbsp;
<img src="docs/pictures/chat.png" width="30%" alt="A chat with an answer about a birthday present">
&nbsp;
<img src="docs/pictures/question.png" width="30%" alt="Nyx wrote an answer to a mail and waits, with the buttons Send, Change and Don't send">
</p>

Nyx is a personal AI assistant that you run yourself. You talk with her in an app on your phone or computer. She remembers what matters to you, looks things up, takes care of mail, plans and lists, and works on longer jobs while you do something else. Before she writes to anyone, or changes something outside her own workspace, she shows you the exact step and waits for your yes.

She uses an AI model from a provider that you choose, such as DeepSeek, OpenAI, Anthropic or Google, with your own key. Everything she knows and keeps is on your server.

## Install

You need:

- **A server** with Ubuntu or Debian, at best with 4 GB of memory, and 10 GB of free disk
- **An API key** from an AI provider
- **A domain,** if you want her on your phone

Sign in to the server with SSH and paste this:

```bash
curl -fsSL https://raw.githubusercontent.com/establishmyass/nyx-sovereign-os/main/install.sh | bash
```

It builds her, and then offers the parts that she can use, one after the other: an AI model, web search, a Telegram bot, your mail and calendar, skills, plugins, what else she can do, whether she asks before she writes to others, and an address for your phone. For each it says what it is for and where to get it, and tries it for real where there is something to try. Enter leaves a part out. It ends with a link. Open it, choose a password and add your authenticator app. **The same line updates her later** and keeps everything that she knows.

**What you left out** waits in the app, with the same steps. **Settings, What works** shows what is connected, when it was tried and what is missing.

**On your phone:** she needs a domain that leads to your server. The app shows how, and a code to scan with the phone. Without a domain you reach her only from a computer, through SSH. The installer shows you the line for it.

More ways to run her, on your own computer or with Docker, are in the [guide](docs/guide.md#install).

## What she does

- **Chats:** she answers as she writes, shows each step she takes, and names the pages she read. You can also call her and talk.
- **Remembers:** she keeps what you tell her and uses it when it matters. You can read, change and delete all of it, or import what another assistant knows about you.
- **Plans:** a morning brief, a weekly review, or anything that you want done at a time or when a certain mail comes.
- **Mail and calendar:** she reads them when it helps you and prepares answers and events. You send them.
- **Uses websites:** she fills in forms, books and signs in with a browser of her own, and hands the page to your phone when it needs you. That takes a server with 4 GB of memory.
- **Library:** reports, dashboards, slides and trackers that you keep together, such as habits or spending.
- **Helpers:** a scout that looks things up, an editor for your texts, a coach for your habits, or your own idea. Each has a face, a job, a chat and a daily limit.
- **Goals:** you say what you want to have in the end, and she works on it in the background until it is there. She asks when she needs you, and stops at a limit of money.
- **Code:** she works on your projects herself, and gives larger tasks to Claude Code, Codex or the Gemini CLI, with your own plan or key. They get a copy of one project and nothing else of yours.
- **Your services and your way of working:** plugins connect her to Notion, GitHub, Todoist, Linear, Zapier and others. Skills tell her how you want a kind of job done. You pick them, and nothing is on before.
- **Everywhere:** in the app, on Telegram, Discord, Slack, WhatsApp and Feishu, and as a [desktop app](apps/desktop/README.md) that you put on your computer by hand for now.

The app speaks English and Chinese.

<p align="center"><img src="docs/pictures/desktop.png" width="92%" alt="Nyx on a computer, with the menu at the side"></p>

## Your privacy

- **Your server:** chats, memory, files and keys stay there. There is no Nyx cloud, no account with us and no tracking.
- **What leaves it:** what you write, and what she reads for you, goes to the provider of her AI model. Web searches go to a search service, chat apps see the messages that you send there, and calls use a speech service or your browser's. For most of these you can use a program of your own instead, such as an AI model on your computer at home.
- **A room of her own:** on a server she runs programs and keeps files in a container apart from your memory and keys, so she can work there without asking. Her browser has another one. She never sees the passwords that you save for websites.
- **She asks first:** messages to other people, everything that costs money, new tools, changes on your server and devices in your home wait for your yes. For each kind of step you choose always, ask or never.
- **Your sign-in:** every device needs your password and a code from your phone. You can remove a device at any time.
- **Only you:** in chat apps she answers only the accounts that you allow. In rooms with other people she has no access to your memory, files or tools.
- **Your copies:** she backs herself up every night, and you can save an encrypted copy of everything.

No software is free of mistakes, and an AI model can be wrong. Look at what she shows you before you say yes, and set a daily spending limit in the settings.

## More

- [Guide](docs/guide.md): every part of the app, chat apps, voice, backups and troubleshooting
- [Running her on a server](deploy/vps/README.md): Docker, addresses, updates and operations
- [How she is built](docs/architecture.md): the packages, for people who read code. They use no outside packages when they run.
- [Report a problem](https://github.com/establishmyass/nyx-sovereign-os/issues)

[MIT license](LICENSE)
