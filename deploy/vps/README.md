# Nyx on a server

Nyx runs on any server with Ubuntu or Debian. 2 processors and 4 GB of memory are a good size, with a browser of her own. 1 processor and 1 GB are enough without it, in the small setup with `systemd`. She needs no graphics card.

## 1. One line

You need a domain, or a subdomain of one, whose DNS records you can change. Sign in to a server with Ubuntu or Debian, and paste this:

```sh
curl -fsSL https://raw.githubusercontent.com/establishmyass/nyx-sovereign-os/main/install.sh | bash
```

Without `curl`, run `apt-get update && apt-get install -y curl` first. The line works as root, and as a user who may use `sudo`. It installs `age` for encrypted server backups.

1. **Check the server changes.** Leave 10 GB free. The installer checks ports, installs Docker if needed, builds the app in `/opt/nyx` and offers firewall protection. Keep this terminal private and turn off recording and clipboard sync.
2. **Give her a domain.** The installer takes `NYX_DOMAIN` or asks for the name and shows the DNS record you need. Updates keep the current domain. The first HTTPS certificate can take a minute. If the check fails, verify DNS and ports 80 and 443 at your provider, then run `nyx link`.
3. **Open your private link.** Anyone with this link can try to become the owner for ten minutes. Verify the domain, choose a password, connect an authenticator app and privately save your ten recovery codes. Connect a model to start chatting. If you cannot protect the link, use `nyx link --revoke` and `nyx setup password` in a private terminal.
4. **Scan the public QR code to get an app.** This opens `https://your-domain/download`. Copy the public address into the app, then sign in. You can also do step 3 inside the app by checking the server domain and pasting the private link in the first sign-in form.

**Later:** `nyx setup` goes on where you stopped, or shows what is set up. `nyx setup model` opens a single part: `domain`, `password`, `model`, `search`, `autonomy`, `mail` or `plugins`. She rests while you change something. `nyx link` shows her address again, or says what is still missing.

**Without a domain** nobody on the internet gets to her, not even to the sign-in page. Set one with `nyx setup domain`, and her web ports open. She gets the certificate by herself, and only for that domain.

**Without a terminal**, review the host changes above, then set `NYX_DOMAIN=nyx.example.com NYX_YES=1` before `bash` in the line. This approves installation and firewall setup. Unattended runs only show the public address. Afterwards, use `nyx link` in a private SSH terminal to get your first sign-in link.

**The same line again**, or `nyx update`, makes a backup, gets her newest version and starts it. Her memory, chats and settings stay, and it asks nothing again. After a restart of the server she comes back by herself.

A server that was set up before December 25, 2026 needs the line itself once. Until then, `nyx update` there says that files were changed by hand, even if you changed none.

**The firewall:** `nyx firewall` shows what the internet can reach on the server.

- **What stays open:** SSH, on the port that you really use, over IPv4 and IPv6. Ports 80 and 443 are open only while she has a domain, and the server opens and closes them by itself.
- **How it is turned on:** the setup and every update look whether `ufw` guards the server. If it doesn't, they say what will change, let SSH in first, and then turn it on. An update asks before that. Rules of yours stay, and so does a firewall that is already on. If you say no, updates stop asking. `nyx firewall on` and `nyx firewall off` change it later.
- **Other programs on the server:** if some can be reached from outside, it lists them and asks whether to close them. Without a terminal to ask in, they stay open.
- **Docker goes past ufw.** Ports that a container publishes are open to the internet whatever `ufw` says. That is why Nyx publishes hers only when she needs them. `nyx firewall` lists the ports of your other containers too, but only their own settings can close them, for example `127.0.0.1:8080:80` in place of `8080:80`.
- **What it can't see:** a firewall that your provider has in front of the server. With a domain, ports 80 and 443 have to be open there too.
- **What it leaves alone:** servers with `firewalld`, or with iptables rules of their own (`netfilter-persistent`).

**Her way out:** everything that Nyx opens goes out with the address of your server. If you have a proxy, such as a static residential one, she can use it for the sites that you pick. It is off until you turn it on:

```bash
nyx egress on            # asks for your proxy, and closes every other way out
nyx egress               # what goes where, and which address a site sees
nyx egress off           # as before
nyx egress reset         # begins again when the router can't read its settings
```

More about it is in [1b](#1b-her-way-out).

**Server care:** Nyx runs locked in and can't see or change the server itself. If you want her to look after it, turn that on. It is off until you do.

```sh
nyx server-care on       # says what it means, asks you, and shows a code
nyx server-care off      # takes it away again, with all connected devices
nyx server-care log      # what she looked at, what was changed, and which device said yes
```

Then open Settings, Her server in the app on your phone or computer, and type the code. Section 1a says what she can do and what the risk is.

**Backups:** she makes one every night and keeps the last seven in her own storage. In case the server itself breaks, save a copy to your phone or computer under Settings, Backups. The download link works for one hour on the device that requested it. For server maintenance backups, keep the [server recovery key](#server-recovery) separately. `nyx restore <file>` brings a copy back, also on a new server, and asks for its passphrase. `nyx restore` alone lists her nights, and `nyx restore <name>` goes back to one.

**Memory:** with less than about 4 GB she starts without a browser of her own. She can still search and read the web. The setup decides that once, by the memory that the server has then. You can change it at any time in `/opt/nyx/deploy/vps/.env`:

- **On,** for example after an upgrade of the server: `COMPOSE_PROFILES=browser`, then `nyx build && nyx start`.
- **Off:** `COMPOSE_PROFILES=`, then `nyx start`. The sites where she was signed in stay in its storage for the next time.

**The command `nyx`** on the server is `sovereignctl` below, so `nyx help`, `nyx link`, `nyx logs`, `nyx backup` and the others work from every folder.

**Take her off the server:** `nyx server-care off`, `nyx stop` and `systemctl disable --now nyx-web-ports.path`, then delete `/opt/nyx`, `/usr/local/bin/nyx` and `/etc/systemd/system/nyx-web-ports.*`. The firewall stays on. Her data stays in Docker until you delete it with `docker volume rm sovereign_sovereign_data sovereign_workspace sovereign_workspace_state sovereign_browser_profile`, and then it is gone for good.

GitHub pastes this line into a new Ubuntu 26.04 and 24.04 and a new Debian 13 and 12 for every pull request, with wrong answers, a domain with a test certificate, a password with a code, a restart and an update (`scripts/check-one-line`). It also looks from outside at what is open: with SSH on another port, with firewall rules of your own, and after an update from the last version without a firewall. On each of them she also looks after the server: updates, a restart of a service and of the server, and an update of herself, with a yes signed like in the app, and with tries to do it without one. Nothing there tests a real domain with a real certificate, or a real DeepSeek key.

### 1a. Server care

**What you can ask her:** how the server is, and she looks at its load, memory, disk, waiting updates, services, containers, logs, firewall, and who signed in with SSH. That needs no question.

**What she can do, after your yes to each step:**

| Step | What happens |
| --- | --- |
| Install updates | What `apt` offers from the sources that the server already uses. The list is part of the question, and nothing is removed. |
| Restart a service | One that runs now, such as `nginx`. |
| Restart her own containers | Herself, her workspace, her browser or her web server. |
| Clean up the disk | Downloaded packages, system logs older than 30 days, Docker images without a name, and old build files. No data, volumes or backups. |
| Update herself | `nyx update`, for exactly the version in the question, with a backup first. |
| Make a backup | `nyx backup`. |
| Restart the server | Now, or at a time within 7 days. She can call it off again. |

**What she can't do:** run commands on the server. SSH, the firewall, users and keys she can never change, and services that decide who gets in, such as `ssh`, `ufw`, `tailscaled` or `docker`, she can't restart either.

**How a yes works:** a small program on the server (`server-care/helper.py`) does these steps, and nothing else. It writes the text of the question itself. Your device signs exactly this text with a key that can't be copied out of the browser, and the program checks that before it starts. A yes counts for one step, once, for five minutes. A chat app or the lock screen can only say no. `nyx server-care device` shows a code for another device, `nyx server-care devices` lists them, and `nyx server-care remove-device <id>` takes one away. Signing out in the app forgets the key too.

**What the risk is:**

- **A mail or web page that tricks her** can make her ask you for something. The question then says that she read outside content. It can't say yes for you, so read before you do.
- **Somebody who takes over Nyx herself**, and not only tricks her, also controls the page where you say yes. They could misuse the steps above the next time you open the app. They still get no command line on the server.
- **Logs** go to the company of your AI model when she reads them. Known kinds of passwords and keys are hidden, others may not be.
- **An update** trusts the sources of the server's packages, and for Nyx her code on GitHub. A restart always has a small risk that the server doesn't come back, so keep the console of your provider at hand.
- **The program runs as root.** It is short, takes only the steps above and no commands, and only her container reaches it, through one socket. But a mistake in it would weigh more than one in Nyx.

It needs `systemd` and the Docker setup, and works on Ubuntu and Debian. It stays on after updates and restarts. Raw logs of SSH, firewalls and other protected services stay on the server. Use the SSH sign-in summary for access history. The log is `/var/log/nyx-server-care.log`, with what she looked at beside it in `/var/log/nyx-server-care-looks.log`. It stays when you turn server care off.

### 1b. Her way out

With `nyx egress on`, a small router (`sidecars/egress`, written in Go) stands between Nyx and the internet. She, the programs in her workspace and her browser move into networks that lead nowhere but to it. It sends each site the way that your rules say: directly, through a proxy of yours, or not at all. You change the rules in the app, under **Settings, Her way out**.

- **When a proxy is down, what belongs to it stands still.** It never goes out another way. Nyx tells you, and goes on when the proxy is back. The other sites are not affected.
- **When the router itself is down or its settings can't be read, nothing goes out at all.** A site that no rule names stays closed too. The usual last rule sends everything else directly.
- **Proxies:** HTTP, HTTPS and SOCKS5, with or without a password. Paste the line that your provider shows. The proxy looks up the names of its sites, so your server doesn't even ask for them.
- **Rules:** single sites with everything below them, the AI services, her browser, the programs in her workspace, and all the rest. The first one that fits counts, in this order. A network such as `203.0.113.0/24` works too, also for the names that lead there directly. Where a proxy opens a name, only the proxy knows the address.
- **The password of a proxy** stands only in the router's own volume (`egress_settings`). Nyx, her programs and the AI model never see it, and it is in no backup. After a move to a new server, add the proxy again.
- **What it doesn't cover:** the server's own updates, the certificate for your domain, and Docker's builds. A model that runs on the server itself or in your own network is reached directly.
- **What it is not:** a disguise. Limits that a provider or a site sets on place, connection or plan still count. And a program that wants to deceive can hide the site that it means, for example behind a large hoster's shared address, so it is a wall against accidents and leaks, not against a program that works against you.

Programs find the router through the usual variables (`HTTPS_PROXY` and so on), and `ssh` through its settings. A program that knows neither gets no connection. It needs Docker 28 and Docker Compose 2.24.4 or newer.

**Going back to an older version of Nyx** ends it, because that version knows nothing of the router. Everything goes out directly again then.

## 2. By hand (Docker Compose)

```sh
git clone https://github.com/establishmyass/nyx-sovereign-os.git
cd nyx-sovereign-os/deploy/vps
cp .env.example .env
chmod 600 .env
# Fill in SOVEREIGN_DOMAIN in .env
./install.sh --mode docker
./sovereignctl setup password
./sovereignctl doctor
./sovereignctl status
```

Manual Docker and systemd installs use a trusted terminal to create the owner. Sign in and connect your model in the app. The private first sign-in link is available only on fresh one-line installations.

The domain has to lead to your server, and ports 80 and 443 have to be open. Caddy then gets the certificate by itself. Run as root, `start` looks after the firewall as in section 1. With `SOVEREIGN_DOMAIN=localhost` these two ports answer on the server itself only.

GitHub starts this setup for every pull request and uses it: sign-in, her workspace, pages in her browser and ways out of both, pairing a computer, a crash, an update and a backup (`scripts/check-server.mjs`).

### Server recovery

`nyx backup` and updates of a running server make encrypted maintenance archives in `deploy/vps/backups`. Manual Docker installs need `age` and `age-keygen` on the host. On Debian or Ubuntu run `sudo apt-get install age`. If the tools are missing the backup stops before pausing Nyx.

- **Save the key separately.** The first backup creates `/root/.config/nyx/server.agekey` for a one-line install, including when you use `sudo`. A manual non-root `./sovereignctl backup` uses `~/.config/nyx/server.agekey` instead. Use the same account for maintenance. Store an offline copy of this key apart from the encrypted files. Losing the key means losing access to every archive it protects. An administrator with access to both can read the full archive.
- **Keep the original.** The key directory has mode `700` and the file has mode `600`. Docker never receives this key. The public recipient is recorded in `backups/.age-recipient`. If the key is missing or changed, new backups stop. Put the original key back before continuing.
- **Recover on a fresh server.** Install Nyx and place the original key in the path above, with the same permissions, before the first maintenance backup. Keep any key already there safe. Run `nyx restore /path/to/your-copy.tar.gz.age`, then `nyx start`. Only restore archives you trust. Restore verifies the encrypted stream and checks the archive before stopping Nyx. Leave room for a temporary encrypted copy and the extracted data alongside the current data. If interrupted during the final file moves, keep the hidden `.restore-*` directory inside the data volume until you have recovered the original files.
- **Review old copies.** Maintenance archives are private files (mode `600`). They remain until you move or remove them. The command warns once there are more than seven, and also warns about any older unencrypted `.tar.gz` copies. The first update from an older version may still create one with its previous backup command. These contain keys and private data. Move them to secure storage. They remain restorable with `nyx restore`.

**App and nightly copies** use `.nyxbak`, separate from maintenance archives. The app asks for a passphrase for an exported copy. Copies written by 4.1.0 use format v3. Use this build or a newer compatible build to restore them. The reader still accepts v1 and v2. Keep an older copy for a rollback. Restore needs temporary space for a private copy of the encrypted archive as well as the restored data. The limits are 1 million entries, 256 GiB of file contents, and 512 MiB of JSON for legacy v1.

**Update:** `git pull`, then `./install.sh --mode docker` again. Make a backup first with `./sovereignctl backup`.

**Her browser** is the container `sovereign-browser-vault`, with a real Chromium. `COMPOSE_PROFILES=browser` in `.env` turns it on, and an empty one turns it off, as in section 1 under Memory.

- **What keeps it apart:** a seccomp allowlist for 64-bit Linux (amd64 and arm64), Chromium’s own sandbox and a network of its own, from where she reaches only the internet, as in her workspace. It listens at no port. Only the app gets to it, through a socket.
- **What it needs:** about 2 GB of memory, so a server with 4 GB, and user namespaces to lock every website in. Most servers have them. Where something is missing, the browser stays off and its log says so: `./sovereignctl logs browser-vault`.
- **How you see it:** in the app, under Settings, Her browser. The page at `/browser-live` and its password are gone. `VNC_PASSWORD` and `BROWSER_RESOLUTION` in an older `.env` do nothing any more. Where she was signed in, she stays signed in.
- **Another size of its screen:** `BROWSER_SIZE=1600x900` in `.env`.
- **Its language and time zone:** `NYX_BROWSER_LOCALE=de_DE` and `NYX_BROWSER_TIMEZONE=Europe/Berlin` in `.env`. Without them it speaks English, and has the time zone in `TZ`.
- **What Chromium sends by itself:** it asks Google for its own security lists, and at each start whether somebody is signed in there. Everything else of this kind that it lets one turn off is off (`browser/policies.json`).
- **Through a proxy:** `NYX_BROWSER_PROXY=socks5://host:port` in `.env`, for one without a password. Pages don't learn the server's address past it. When a proxy needs a password, or nothing may go out without it, use `nyx egress on` instead (section 1b).

**Her desktop** is the container `sovereign-desktop`: a screen of her own with a text editor, LibreOffice Writer and Calc, and her files. It is off. `nyx desktop on` builds and starts it, `nyx desktop off` takes it away again, and `nyx desktop` says how it stands.

- **How she uses it:** in the app, open **Connections, Her desktop** and press **Let her use it**. She asks you each time which programs she may use there and for how long, as on a computer of yours. You watch her in the app, and a press on the picture gives you mouse and keyboard.
- **What keeps it apart:** it has no network at all, not even to the internet. Only the app gets to it, through a socket. Its programs run without any rights, and can write only into her workspace and into their own settings. They do reach everything in her workspace.
- **What it needs:** about 500 MB of memory while she works in it, 1.5 GB at most, and 1.2 GB of disk. `NYX_DESKTOP_MEMORY=2g` in `.env` allows more, and `NYX_DESKTOP_SIZE=1600x900` makes the screen larger.

**Her workspace** is the container `sovereign-workspace`. She runs programs there and keeps files. Unless you chose "Ask me first", she does it without asking.

- **What keeps it apart:** it holds none of her memory, keys or sign-ins, and has a network of its own. The programs of plugins run there too, each as a user of its own, with only the key that you gave it. From there she reaches the internet, but not the server, the other containers, your home network or the keys that a hosting company keeps for a server. It tries this itself at every start. If something gets through, `./sovereignctl logs workspace` says what, and she asks before each command again.
- Python and Node packages stay in her own home. System package installation is off by default. To permit specific Debian packages across all workspace users, set `NYX_WORKSPACE_PACKAGES=poppler-utils,ffmpeg` in `deploy/vps/.env` and recreate the workspace container. This also controls which prior installs may be restored. Packages and their dependencies are shared by all plugins. Recreate the container after removing an entry to drop its existing installation.
- **What it may use:** a third of the server's memory, at least 700 MB. Set `NYX_WORKSPACE_MEMORY=2g` in `.env` for another amount. When a program needs more, or fills the disk, it is stopped, and Nyx goes on.
- **Your own server at home:** from her workspace she can't open other computers in your network. Give her the address in a chat instead. Where the server's user may sign in over SSH, she adds the computer and runs commands there.

**A program on the server itself**, such as a local model, is `http://host.docker.internal:<port>` for her. The firewall lets her containers reach the ports that `.env` names like this. For another one, run `ufw allow from 172.16.0.0/12 to any port <port> proto tcp`.

**Tailscale**, as another way to reach the server: set `TAILSCALE_AUTHKEY` and `COMPOSE_PROFILES=browser,tailnet` in `.env`, then `./sovereignctl start`.

## 3. Without Docker (`systemd`)

```sh
sudo ./install.sh --mode systemd
sudo systemctl stop sovereign    # she rests while you set her up
sudo -u sovereign NYX_HOME=/var/lib/sovereign node /opt/sovereign/packages/cli/dist/bin.js setup password
sudo systemctl start sovereign
```

It needs Node 24 or newer in `/usr/local/bin` or `/usr/bin`, and pnpm for the build. Nyx then answers on `127.0.0.1:3080`. Put a web server with https in front of it for your phone, and set `NYX_PUBLIC_URL=https://<your-domain>` in `/etc/sovereign/sovereign.env`. Her browser, her desktop and the router for her way out aren't part of this way. Run the same command again to update.

Install the package `bubblewrap` too. With it she builds walls around her programs, as the [guide](../../docs/guide.md#what-she-asks-before-doing) says. Without it, she asks before each command. The service itself runs as the user `sovereign`, who has no rights, and can write only into `/var/lib/sovereign`.

## 4. The app

Open `https://<your-domain>/` and sign in (see section 4a). The app has four screens: Home, Helpers, Memory and Connections. The gear opens the settings.

The public download page uses an optional copy of `SHA256SUMS.txt` fetched from the official GitHub release matching the server version during installation or update. It shows the source, checksums and publisher signing status for listed packages. If GitHub is unavailable or your platform has no package, use the web app. On iPhone you can add it to your Home Screen from Safari's Share menu.

- **On Android:** open it in Chrome, go to Settings, and press Install the app. Then turn on alerts there, so that she can ask you on the lock screen. A short question can be answered on the alert itself. A long one opens the app, because you should see the whole step first.
- **Without a connection:** the chats you opened last stay readable on the device. Messages you write are kept and sent later. Signing out, or removing the device, deletes that copy the next time the app reaches the server.
- **Share to Nyx:** once installed, she appears in Android's share menu for text, pictures and documents.
- **For developers:** the app is plain HTML, CSS and JavaScript in `packages/web/app`, with no build step. The server allows no code from anywhere else, and a changed file makes every phone load the new version.

### 4a. Sign-in

- **First sign-in** on a fresh one-line installation uses the private terminal link. Opening it removes the fragment from the address bar. Confirm the domain to continue. On the same phone, use **Show setup key** and enter it manually in your authenticator. Keep recovery codes away from the phone.
- **Lost or expired link.** Run `nyx link` to replace it, or `nyx link --revoke` to cancel it. A container restart also cancels it. Only the first completed sign-in creates the owner. The public QR code, downloads and server address alone cannot do that.
- **After an upgrade, reset or restore**, an existing owner signs in as usual. If no owner exists, use `nyx setup password` in a trusted terminal. Backups do not restore pending links.
- **Every device has its own key.** Signing in needs the password and a code. The device then stays signed in until you remove it, or until it hasn't been used for 90 days.
- **Lost phone.** Sign in with your password and a recovery code. List signed-in devices with `nyx auth devices` and revoke the missing one with `nyx auth remove-device <id>`. If locked out, `nyx auth reset --yes` clears the sign-in and all sessions while keeping memory and files. Afterwards run `nyx setup password` in a private server terminal.
- **Guessing is slowed down:** 10 wrong tries per address, or 5 wrong codes with the right password from anywhere, mean a 15 minute wait. Nyx tells you about every new device, and about anyone who has your password but no code.
- **Behind another proxy than the bundled Caddy:** signing in works as it is. Set `NYX_TRUST_PROXY=true` only if nothing but that proxy can reach port 3080. Then she sees the addresses of visitors and not that of the proxy, and her cookie is only sent over https. Otherwise a visitor could fake their address.

**Coming from an earlier version:** Caddy no longer asks for a password of its own, because Nyx does it now. `SOVEREIGN_ADMIN_USER` and `SOVEREIGN_ADMIN_PASSWORD_HASH` can go. Old share links stop working. Legacy `NYX_AUTH_TOKEN` and setup links no longer work.

## 5. Models: API keys

Models use **API keys only**. `DEEPSEEK_API_KEY` alone is enough: she then runs on DeepSeek Flash, and takes DeepSeek V4 Pro for hard work and when Flash doesn't answer. If you set a daily limit in the app or the setup, every call counts against it, apart from those to your own computer and to plans that come with a key and a flat rate, such as Kimi Code or the GLM Coding Plan.

A personal plan, such as Claude Max or ChatGPT Pro, doesn't work here. The companies allow it only inside their own programs. Settings from an earlier version, such as `NYX_ALLOW_PLAN_SIGN_IN` or `ANTHROPIC_OAUTH_TOKEN`, do nothing any more and can go.

## 6. A model at home

The server itself runs no models. One on a computer of yours, for example with Ollama or LM Studio, works as soon as the server reaches that computer, for example over Tailscale. In the app, open **Settings, AI model, All providers and models**, and add its address there.

## 7. Chat apps and alerts

**Nyx answers only you.** Every chat app has a list of your own account ids, and an empty list lets nobody in:
`TELEGRAM_ALLOWED_USER_IDS`, `DISCORD_ALLOWED_USER_IDS`, `SLACK_ALLOWED_USER_IDS`, `FEISHU_ALLOWED_USER_IDS`, `WHATSAPP_ALLOWED_PHONES`, `QQ_ALLOWED_USER_IDS`, `SMS_ALLOWED_PHONES`.
The app does all of this under **Connections, Chat apps**, and what you choose there goes before the settings here.
If you don't know your id, write to her once and open **Connections** in the app, which shows who got no answer.
What a stranger writes is not saved, apart from texts to her phone number, which are kept for a week because codes come that way.

**Rooms are different from private chats.** In a group, channel or thread that other people can read, Nyx has none of your
memory, files or accounts, remembers nothing from there, and can only search and read the web. Approvals are never sent to a group.

- **Telegram**: Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_USER_IDS`. She asks Telegram for what is new, so she needs no public address. Whether you can answer her questions there is a switch under Connections, off for new connections.
- **Feishu (Lark)**: Set `FEISHU_WEBHOOK_URL` (+ optional `FEISHU_WEBHOOK_SECRET`), or `FEISHU_APP_ID` + `FEISHU_APP_SECRET` (+ `/webhooks/feishu`, or the long connection, which needs no public address: choose "receive events through persistent connection" in the developer console). For Lark, set `FEISHU_API_URL=https://open.larksuite.com`.
  - `/webhooks/feishu` is reachable from the internet and its messages reach the agent, so it **requires** `FEISHU_VERIFICATION_TOKEN`. Without it, every request gets HTTP 401. Copy the Verification Token from your app's event subscription settings in the Feishu developer console, restart Nyx OS, and then save the request URL in the console, because its challenge is checked with the same token.
  - Leave the console's Encrypt Key empty. Encrypted event payloads are not supported.
- **Discord**: Set `DISCORD_BOT_TOKEN` and `DISCORD_ALLOWED_USER_IDS`. She answers direct messages, and in a channel when somebody on the list mentions her. It needs no public address. `DISCORD_WEBHOOK_URL` alone is enough for alerts.
- **Slack**: Set `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET` and `SLACK_ALLOWED_USER_IDS`. Slack calls `/webhooks/slack`, and she checks its signature.
- **WhatsApp**: Set `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN` and `WHATSAPP_ALLOWED_PHONES`. Meta's Cloud API calls `/webhooks/whatsapp`, and she checks its signature.
- **QQ**: Set `ONEBOT_URL` (such as `ws://napcat:3001`), `ONEBOT_ACCESS_TOKEN` and `QQ_ALLOWED_USER_IDS`. She opens the WebSocket of your OneBot v11 server.
- **SMS (Twilio)**: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER` and `SMS_ALLOWED_PHONES`, and in `SMS_PEOPLE` others that she may text. `/webhooks/sms` checks Twilio's signature against `NYX_PUBLIC_URL` or your domain. The form in the app also tells Twilio the address; here you do that yourself.
- **Alerts in the browser**: Switch on **Alerts on this device** in the settings. The maker of the browser passes them on, as for every website, encrypted so that only your device can read them. The Android app gets its alerts straight from your server.
- **GitHub and other services**: `/webhooks/github` with `GITHUB_WEBHOOK_SECRET`, and `POST /nyx/webhooks/inbound` with `SOVEREIGN_INBOUND_SECRET`. She checks the signature of each call.

## 8. Operations

```sh
./sovereignctl backup                  # encrypt the server copy and save the recovery key separately
./sovereignctl restore file.tar.gz.age # verify and restore the server copy
./sovereignctl start                   # start Nyx after a restore
./sovereignctl logs workspace          # what happened in her workspace
./sovereignctl logs browser-vault      # why her browser is off, or when it started again
./sovereignctl logs desktop            # the same for her desktop
./sovereignctl logs sovereign          # what she writes down herself
./sovereignctl setup                   # her domain, your password, and what she can use
./sovereignctl auth status             # devices and recovery codes
curl -fsS http://127.0.0.1:3080/api/health
```
