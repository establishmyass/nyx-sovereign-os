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
<img src="docs/pictures/question.png" width="30%" alt="Nyx asks before she runs a command, with the buttons Approve and Deny">
</p>

Nyx is a personal AI assistant that you run yourself. You talk with her in an app on your phone or computer. She remembers what matters to you, looks things up, takes care of mail, plans and lists, and works on longer jobs while you do something else. Before she does anything that reaches beyond her, she shows you the exact step and waits for your yes.

She thinks with an AI model from a provider that you choose, such as DeepSeek, OpenAI, Anthropic or Google, with your own key. Everything else lives on your server.

## Install

You need a server with Ubuntu or Debian, and one API key from an AI provider. Sign in to the server with SSH and paste this:

```bash
curl -fsSL https://raw.githubusercontent.com/establishmyass/nyx-sovereign-os/main/install.sh | bash
```

It installs what she needs, asks a few questions, and ends with a link. Open the link, choose a password and add your authenticator app. **The same line updates her later** and keeps everything that she knows.

Then open her address on your phone and choose **Settings, Install the app**. With a domain of your own you reach her from everywhere. More ways to run her, on your own computer or with Docker, are in the [guide](docs/guide.md#install).

## What she does

- **Chats:** she answers as she writes, shows each step she takes, and names the pages she read. You can also call her and talk.
- **Remembers:** what you tell her stays, and comes to her mind when it fits. You can read, change and delete all of it, or bring your memories along from another assistant.
- **Plans:** a morning brief, a weekly review, or anything that you want done at a time or when a certain mail comes.
- **Mail and calendar:** she reads them when it helps you and prepares answers and events. You send them.
- **Library:** reports, dashboards, slides and trackers that you keep together, such as habits or spending.
- **Helpers:** a scout, an editor, a coach or your own idea. Each has a face, a job, a chat and a daily limit.
- **Projects:** jobs with many steps go on in the background, and she asks when she is stuck.
- **Everywhere:** in the app, on Telegram, Discord, Slack, WhatsApp and Feishu, and as a [desktop app](apps/desktop/README.md).

The app speaks English and Chinese.

<p align="center"><img src="docs/pictures/desktop.png" width="92%" alt="Nyx on a computer, with the menu at the side"></p>

## Your privacy

- **Your server:** chats, memory, files and keys stay there. There is no Nyx cloud, no account with us, and nothing is counted or sent home.
- **The AI model:** what you write, and what she looks up for you, goes to the provider whose model she uses. That is the one place it goes by itself. With a computer that has a strong graphics card you can use a model at home instead.
- **She asks first:** commands, files outside her workspace, messages to other people, new tools and devices in your home wait for your yes. For each kind of step you choose always, ask or never.
- **Your sign-in:** every device needs your password and a code from your phone. You can remove a device at any time.
- **Only you:** in chat apps she answers only the accounts that you allow. In rooms with other people she has no access to your memory, files or tools.
- **Your copies:** she backs herself up every night, and you can save an encrypted copy of everything.

No software is free of mistakes, and an AI model can be wrong. Look at what she shows you before you say yes, and set a daily spending limit in the settings.

## More

- [Guide](docs/guide.md): every part of the app, chat apps, voice, backups and troubleshooting
- [Running her on a server](deploy/vps/README.md): Docker, addresses, updates and operations
- [How she is built](docs/architecture.md): the 16 packages, for people who read code. They use no outside packages when they run.
- [Report a problem](https://github.com/establishmyass/nyx-sovereign-os/issues)

[MIT license](LICENSE)
