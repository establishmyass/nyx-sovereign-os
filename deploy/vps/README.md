# Nyx on a server

## 1. One line

Use a full Ubuntu or Debian VPS with systemd, cgroup v2, user namespaces, at least 10 GB of free space and a domain you control. Allow 4 GB of RAM for Chromium or 2 GB without it. No GPU is required. Use a private SSH session with root or sudo access. Disable terminal recording and clipboard sync before you start.

```sh
curl -fsSL https://raw.githubusercontent.com/establishmyass/nyx-sovereign-os/main/install.sh | bash
```

If needed, install curl with `sudo apt-get update && sudo apt-get install -y curl` first. The terminal shows a step-by-step guide with progress for long operations. Set `NO_COLOR=1` before `bash` for plain text.

1. **Review the changes.** Check the reported OS, RAM, engine and browser selection. Confirm before the installer makes changes.
2. **Prepare the runtime.** The installer checks ports, downloads the code to `/opt/nyx`, installs host packages including `age` for backups and builds the containers. A failed interactive build leaves a private diagnostic log at the path shown.
3. **Connect a domain.** Point DNS at the VPS. Enter only the hostname when prompted. You can also set `NYX_DOMAIN` before `bash`. Updates keep your existing domain.
4. **Check network access.** Review the firewall summary and keep a second SSH connection available. Open TCP 80 and 443 at your provider. HTTPS may need a minute. For a failed check, verify DNS and firewall settings and run `nyx link`.
5. **Connect to Nyx.** The first link is private and expires after ten minutes. Anyone with it can attempt to become the owner. The QR is public and contains only `https://your-domain/download`. Verify the domain in the browser or paste the private link into the app. Set a password, connect your authenticator and save the ten recovery codes privately. Connect an AI model to start chatting. Add other services later.

Run `nyx link` to replace an expired link, or `nyx link --revoke` to invalidate one. If the terminal cannot safely display a link, use `nyx setup password` in a trusted terminal. For unattended setup, review the changes first, then set `NYX_DOMAIN=nyx.example.com NYX_YES=1` before `bash`. This approves installation and firewall setup and prints only the public address. Afterwards, run `nyx link` in a private SSH session.

### Local installation time

After the first complete reply in the app or web client, `nyx doctor` shows **Installation to first app reply** and whether the interval exceeded ten minutes. On a fresh one-line install, the timer begins when the downloaded script starts running. It includes the sudo prompt, server preparation, image build, domain setup and the time you spend signing in and choosing a model. It ends when Nyx completes the reply on the server. The initial script download and the time to display the answer on your device are outside the interval.

The timer is automatic. It never submits a test prompt or uploads data. Two clock readings in `$NYX_HOME/.install-timing.json` are replaced by the elapsed milliseconds after the first reply. This private file contains no conversation, account, domain, model or request details. Updates and repeated installs on the same data volume keep the result. The line is absent until a reply completes, on older installs, or when the clocks disagree, for example after a VPS reboot. A server process restart on the same boot keeps the timer running.

### Runtime and firewall

- A fresh install uses **rootless Podman**. A dedicated account, `nyx-podman`, runs builds and containers with subordinate UID and GID ranges and a persistent systemd user manager. The source checkout and `.env` remain root-owned. The account can read container settings and data, so protect it as a privileged application identity. No engine socket is required or exposed to a container.
- Host administration still requires root. Systemd passes the three sockets from `nyx-web.socket` to unprivileged Caddy without lowering the system-wide privileged port threshold. TCP 3080 stays on loopback. TCP 80 and 443 listen publicly only with a configured domain. The installer also sets up a path watcher for domain changes.
- `nyx firewall` shows local firewall status and listeners. The installer preserves SSH on its current ports and existing ufw rules. If ufw is off, installation offers to enable it and lets you decide whether to keep other programs accessible. Without a terminal, existing listeners stay accessible. Existing firewalld and independently managed persistent iptables setups require manual review. Legacy Docker-published ports may bypass ufw.
- `nyx firewall on` and `nyx firewall off` affect the host firewall. Only turn it off if you have an alternative. Provider firewalls must be managed separately.

### Updates and migration

Run `nyx update` or repeat the one-line command. **For the first upgrade from 4.2, use the current one-line command.** A local `nyx update` executes the installer already on your machine. The current installer checks for the data volume even if the app has stopped. It makes an encrypted [maintenance backup](#server-recovery) with the installed version and records the file's SHA-256 before changing the checkout. Keep the recovery key separately. Pause changes during the update.

If startup fails after migration, the installer checks the pinned archive, stops writers and keeps a second encrypted copy of the newer state. It restores the pre-update data and workspace before restarting the earlier revision. The older app sees only the state at the first snapshot. Later changes belong to the second archive and require the newer version on a separate installation. If verification or recovery fails, the installer stops before running older code on migrated data. Check disk space and keep both archives.

**Never point 4.2 at a 5.0 data directory.** Version 4.2 cannot decrypt Vault v3 or the new sealed library files and lacks the new per-Bot access controls. For a manual downgrade, use the earlier version with its own pre-upgrade snapshot on an isolated installation. Keep the upgraded volumes private. Browser profiles, routing credentials and server-management pairing have separate recovery procedures.

The one-line installer uses **rootless Podman** (`NYX_ENGINE=podman`) for every VPS installation. If it detects an existing legacy Docker installation (including unmarked `.env` files), it automatically migrates the server in-place to rootless Podman:

#### Automatic migration from Docker to rootless Podman

1. Before changing anything, the installer takes a verified encrypted `age` backup (`deploy/vps/backups/sovereign-backup-*.tar.gz.age`) using the existing Docker runtime and checks systemd / cgroup v2 support.
2. It installs rootless Podman, creates the unprivileged `nyx-podman` account, gracefully stops and removes only Nyx's legacy Docker containers, streams all Nyx persistent volumes (`sovereign_data`, `workspace`, `workspace_state`, `browser_profile`, `desktop_settings`, `caddy_data`, `caddy_config`, `egress_settings`, `tailscale_state`) directly into rootless Podman with numeric UID/GID preservation and file-count verification, and updates `.env` to `NYX_ENGINE=podman`.
3. If building or starting the Podman stack fails, the installer automatically stops Podman, cleans up the partial migrated volumes, restores `NYX_ENGINE=docker`, and restarts your untouched original Docker volumes.
4. Only after the Podman server passes `/api/health`, the installer removes the legacy Nyx-only Docker volumes, networks, and project images. Unrelated Docker containers, volumes, images, and the `docker` package itself are never touched.

### Common operations

| Need | Command |
| --- | --- |
| Show services, firewall and diagnostics | `nyx status`, `nyx doctor` |
| Resume setup or change one item | `nyx setup`, `nyx setup domain`, `nyx setup model` |
| Enable or disable Chromium | `nyx browser on`, `nyx browser off` |
| Enable or disable the server desktop | `nyx desktop on`, `nyx desktop off` |
| Stop and start the stack, preserving data | `nyx stop`, `nyx start` |
| Read logs | `nyx logs`, `nyx logs browser-vault` |

Servers below about 4 GB start without Chromium. Set `NYX_BROWSER=no` before `bash` to skip it explicitly. Disabling it preserves the browser profile. The [container details](#2-by-hand-docker-compose) describe the browser sandbox, desktop and workspace.

### Uninstall

Run the standalone one-line uninstaller over SSH (works for intact Podman/Docker installs, partial installs, and standalone systemd installs):

```sh
curl -fsSL https://raw.githubusercontent.com/establishmyass/nyx-sovereign-os/main/uninstall.sh | bash
```

You can also run `nyx uninstall` locally in an interactive terminal on the VPS. For intact `/opt/nyx` installations, it checks `/opt/nyx`, lists its resources and requires a typed confirmation. Enter cancels. Finish any updates or maintenance first.

| Choice | Direct command | Confirmation | What remains |
| --- | --- | --- | --- |
| 1 | `nyx uninstall purge` | `PURGE` | No new backup. Deletes the local recovery key, which may also be needed by older encrypted backups. |
| 2 | `nyx uninstall backup` | `BACKUP` | One verified encrypted snapshot in a new private directory under `/var/backups/nyx-*` and the separate key at `/root/.config/nyx/server.agekey`. |

Both modes delete **everything in /opt/nyx**, including older backups and local changes. They remove Nyx containers, volumes, host units, server management state and logs, and the command. The dedicated `nyx-podman` account and its entire home are removed. Legacy Docker installations remove only identified project resources and project image tags. Shared packages, Docker build cache, unrelated images, SSH access and copies outside the installation are preserved.

For choice 2, allow disk space for the snapshot. On backup failure the script stops before deleting data and attempts to restart previously active services. Check `nyx status`. Store the snapshot and recovery key separately off the VPS. Check the files with `sha256sum -c SHA256SUMS` in the snapshot directory. Follow [server recovery](#server-recovery) with the `sovereign-backup-*.tar.gz.age` file to restore application data and workspace. The encrypted `config.tgz.age` and optional `volumes.tgz.age` contain the deployment configuration and auxiliary storage such as browser profiles. These require separate manual recovery. Server management pairings must be recreated.

### 1a. Server care

Server management is off by default. Enable it over SSH with `nyx server-care on`. Read the access summary and confirm. The command checks the service and socket before showing the one-time code. Within 15 minutes, sign in on the device you want to authorize and enter the code under **Settings → Server**. Run `nyx server-care device` to get a new code, `nyx server-care devices` to list devices, and `nyx server-care remove-device <id>` to revoke one.

| Access | Scope |
| --- | --- |
| Read without a separate approval | Resource usage, packages, services, containers, selected logs, firewall status and an SSH sign-in summary |
| Approve each change on a paired device | Install listed package updates, restart eligible services or Nyx containers, clean unused files, update Nyx to the reviewed commit, back up, or schedule a reboot |
| Unavailable | Arbitrary host shell access, modifying users, keys, SSH or firewall rules, or restarting protected services |

A restricted **root service** checks the caller’s host UID and container cgroup over a Unix socket. It creates each approval request, then verifies a one-time signature over the action from a paired device. Approvals expire in five minutes. A chat app can only decline. Lock screens only show a reminder. Inspect the action before approving. A compromised app could misrepresent a request. Logs read through a model may contain secrets missed by redaction. An update trusts the configured package and source repositories. Keep the provider console available for recovery.

Run `nyx server-care log` to inspect the audit trail and `nyx server-care off` to disable management and revoke devices. Audit logs remain at `/var/log/nyx-server-care.log` and `/var/log/nyx-server-care-looks.log`. This feature requires systemd and a containerized installation.

<a id="1b-her-way-out"></a>

### 1b. Network and proxies

Run `nyx egress on`. The terminal asks separately for protocol, host or IP, port, optional username, password and routing scope. Username and password input is hidden. The router supports HTTP, HTTPS and SOCKS5. On a fresh install choose **0** to keep default traffic direct, then assign proxies under **Settings → Network and proxies**. Rootless Podman supports per-Bot browsers and per-coding-agent routes. These use dedicated ports on the private router only. Do not publish these ports on the host. Upgrade the app, browser vault and router together. Legacy Docker deployments lack the pinned Podman bridge rule for dedicated ports.

- Nyx, the workspace and Chromium use separate internal networks. The router sends traffic directly, through the selected proxy or blocks it. If the selected proxy fails, traffic assigned to it stays blocked. A missing router or unreadable settings block routed traffic. Review the catch-all rule, which normally allows direct access.
- Choose rules for a domain and its subdomains, IP network, AI services, browser, workspace and other traffic. A proxy resolves the destination name on its side. Proxy credentials stay in the router volume outside backups. Programs must support proxy settings to use the router.
- Routing excludes host updates, image builds, certificate issuance and local model services. It cannot guarantee the identity of a site on shared infrastructure. Provider restrictions still apply.
- `nyx egress` displays routes and tests public addresses. `nyx egress off` keeps proxy settings. Dedicated routes pause, and unassigned traffic returns to direct access. `nyx egress reset` is for unreadable settings. A downgrade to a release without routing support restores direct access.
- Rootless deployments use internal Netavark bridges. Legacy Docker requires Docker 28 and Compose 2.24.4 or later.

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

GitHub starts this setup for every pull request and uses it: sign-in, workspace and browser isolation, pairing a computer, a crash, an update and a backup (`scripts/check-server.mjs`).

### Server recovery

`nyx backup` and updates of an existing data volume make encrypted maintenance archives in `deploy/vps/backups`. Manual Docker installs need `age` and `age-keygen` on the host. On Debian or Ubuntu run `sudo apt-get install age`. If the tools are missing the backup stops before pausing Nyx.

- **Save the key separately.** The first backup creates `/root/.config/nyx/server.agekey` for a one-line install, including when you use `sudo`. A manual non-root `./sovereignctl backup` uses `~/.config/nyx/server.agekey` instead. Use the same account for maintenance. Store an offline copy of this key apart from the encrypted files. Losing the key means losing access to every archive it protects. An administrator with access to both can read the full archive.
- **Keep the original.** The key directory has mode `700` and the file has mode `600`. The key stays outside the containers. The public recipient is recorded in `backups/.age-recipient`. If the key is missing or changed, new backups stop. Put the original key back before continuing.
- **Recover on a fresh server.** Install Nyx and place the original key in the path above, with the same permissions, before the first maintenance backup. Keep any key already there safe. Run `nyx restore /path/to/your-copy.tar.gz.age`, then `nyx start`. Only restore archives you trust. Restore verifies the encrypted stream and checks the archive before stopping Nyx. Leave room for a temporary encrypted copy and the extracted data alongside the current data. If interrupted during the final file moves, keep the hidden `.restore-*` directory inside the data volume until you have recovered the original files.
- **Reconnect devices after recovery.** On this version, restoring a server, app or nightly backup clears signed-in devices, registered computers and stored pairing keys before the server accepts connections. Sign in again, pair each trusted computer again and re-add any required SSH targets. Review manually supplied shared secrets and SSH keys separately. Older versions may keep device access from a snapshot.
- **Review old copies.** Maintenance archives are private files (mode `600`). They remain until you move or remove them. The command warns once there are more than seven, and also warns about any older unencrypted `.tar.gz` copies. The first update from an older version may still create one with its previous backup command. These contain keys and private data. Move them to secure storage. They remain restorable with `nyx restore`.

**App and nightly copies** use `.nyxbak`, separate from maintenance archives. The app asks for a passphrase for an exported copy. Copies written by 4.1 and later use format v3. Use this build or a newer compatible build to restore them. The reader still accepts v1 and v2. Keep an older copy for a rollback. Restore needs temporary space for a private copy of the encrypted archive as well as the restored data. The limits are 1 million entries, 256 GiB of file contents, and 512 MiB of JSON for legacy v1.

**Update:** `git pull`, then `./install.sh --mode docker` again. Make a backup first with `./sovereignctl backup`.

### Browser, desktop and workspace

**Browser** runs Chromium in `sovereign-browser-vault` with a seccomp allowlist for 64-bit Linux (amd64 and arm64), a sandbox and a dedicated network. Only the app connects to its Unix socket. The browser uses about 2 GB of RAM and needs user namespaces. Run `nyx browser on` and open **Settings → Browser**. If startup fails, inspect `nyx logs browser-vault`. Keep the sandbox enabled.

Each Bot has a persistent Chromium profile on the `browser_profile` volume. The main Bot retains the pre-upgrade profile. Each additional running browser consumes memory. Set `NYX_BROWSER_MAX_PROCESSES` in `.env` to limit simultaneous browser processes (default 4, range 1–8). Idle profiles close after about 15 minutes. Persistent site data stays on disk. Sites can expire sessions or require login again.

- Set `BROWSER_SIZE=1600x900`, `NYX_BROWSER_LOCALE=de_DE` or `NYX_BROWSER_TIMEZONE=Europe/Berlin` in `.env` to customize Chromium. The defaults use English and the timezone in `TZ`.
- Chromium contacts Google for security lists and sign-in checks. See `browser/policies.json`.
- `NYX_BROWSER_PROXY=socks5://host:port` selects a browser proxy without credentials. For authentication or enforced routing, use `nyx egress on`.

**Server desktop** runs LibreOffice and a text editor in `sovereign-desktop`. Run `nyx desktop on`, then open **Settings → Computers** to authorize applications and set a time limit. View or take over the desktop from the app. This container has no network. It shares workspace files under the workspace user and keeps separate desktop settings. Budget 1.5 GB of RAM and 2 GB of disk. Set `NYX_DESKTOP_MEMORY=2g` or `NYX_DESKTOP_SIZE=1600x900` to change the limits or display size.

**Workspace** runs programs in `sovereign-workspace`. The app data volume stays separate. Each plugin has its own user and receives only the key you provide. The startup check tests isolation from the host, other containers, private networks and cloud metadata. Inspect `nyx logs workspace` if commands unexpectedly require approval.

- Python and Node packages stay in the workspace home. System package installation is off by default. To permit specific Debian packages across workspace users, set `NYX_WORKSPACE_PACKAGES=poppler-utils,ffmpeg` in `deploy/vps/.env` and recreate the workspace. This also controls which prior installs may be restored. Packages and their dependencies are shared by plugins. Recreate the container after removing an entry to drop its existing installation.
- The workspace memory limit defaults to a third of host RAM, bounded between 700 MB and 8 GB. Override with `NYX_WORKSPACE_MEMORY=2g`.

**Local models and services** need an address reachable from the app container. Legacy Docker installs can use `http://host.docker.internal:<port>`. Podman host reachability depends on the host network configuration. Nyx does not open local model ports on rootless hosts. Keep these services private.

**Tailscale**. The experimental `tailnet` container has no verified route to the control plane on the isolated networks. Leave it disabled. Use a separately managed host VPN if you need private access.

## 3. Without Docker (`systemd`)

```sh
sudo ./install.sh --mode systemd
sudo systemctl stop sovereign    # pause the service for setup
sudo -u sovereign NYX_HOME=/var/lib/sovereign node /opt/sovereign/packages/cli/dist/bin.js setup password
sudo systemctl start sovereign
```

It needs Node 24 or newer in `/usr/local/bin` or `/usr/bin`, and pnpm for the build. Nyx then answers on `127.0.0.1:3080`. Put a web server with https in front of it for your phone, and set `NYX_PUBLIC_URL=https://<your-domain>` in `/etc/sovereign/sovereign.env`. The standalone service omits Chromium, the server desktop and the routing service. Run the same command again to update.

Install the package `bubblewrap` too. It isolates programs. Without isolation, every command requires approval. The service itself runs as the user `sovereign`, who has no rights, and can write only into `/var/lib/sovereign`.

## 4. The app

Open `https://<your-domain>/` and sign in (see section 4a). Choose a bot from the sidebar. Open settings with the gear icon.

The public download page uses an optional copy of `SHA256SUMS.txt` fetched from the official GitHub release matching the server version during installation or update. It shows the source, checksums and publisher signing status for listed packages. If GitHub is unavailable or your platform has no package, use the web app. On iPhone you can add it to your Home Screen from Safari's Share menu.

- **On Android:** open it in Chrome, go to Settings, and press Install the app. Notifications show a generic reminder. Tap it, sign in if needed and review the request in the app.
- **Without a connection:** when offline reading is enabled, recent conversations remain readable on the device. Messages you write are kept and sent later. Signing out, or removing the device, deletes that copy the next time the app reaches the server.
- **Share to Nyx:** once installed, Nyx appears in Android's share menu for text, pictures and documents.
- **For developers:** the app is plain HTML, CSS and JavaScript in `packages/web/app`, with no build step. The server allows no code from anywhere else, and a changed file makes every phone load the new version.

### 4a. Sign-in

- **First sign-in** on a fresh one-line installation uses the private terminal link. Opening it removes the fragment from the address bar. Confirm the domain to continue. On the same phone, use **Show setup key** and enter it manually in your authenticator. Keep recovery codes away from the phone.
- **Lost or expired link.** Run `nyx link` to replace it, or `nyx link --revoke` to cancel it. A container restart also cancels it. Only the first completed sign-in creates the owner. The public QR code, downloads and server address alone cannot do that.
- **After an upgrade, reset or restore**, an existing owner signs in as usual. If no owner exists, use `nyx setup password` in a trusted terminal. Backups do not restore pending links.
- **Every device has its own key.** Signing in needs the password and a code. The device then stays signed in until you remove it, or until it hasn't been used for 90 days.
- **Lost phone.** Sign in with your password and a recovery code. List signed-in devices with `nyx auth devices` and revoke the missing one with `nyx auth remove-device <id>`. If locked out, `nyx auth reset --yes` clears the sign-in and all sessions while keeping memory and files. Afterwards run `nyx setup password` in a private server terminal.
- **Guessing is slowed down:** 10 wrong tries per address, or 5 wrong codes with the right password from anywhere, mean a 15 minute wait. Nyx tells you about every new device, and about anyone who has your password but no code.
- **Behind another proxy than the bundled Caddy:** signing in works as it is. Set `NYX_TRUST_PROXY=true` only if nothing but that proxy can reach port 3080. Nyx then sees the original visitor address and sends the cookie only over HTTPS. Otherwise a visitor could fake their address.

**Coming from an earlier version:** Caddy no longer asks for a password of its own, because Nyx does it now. `SOVEREIGN_ADMIN_USER` and `SOVEREIGN_ADMIN_PASSWORD_HASH` can go. Old share links stop working. Legacy `NYX_AUTH_TOKEN` and setup links no longer work.

## 5. Models: API keys and subscription CLI plans

Nyx supports both **API keys** and **official CLI subscription plans**. `DEEPSEEK_API_KEY` alone is enough to start with DeepSeek Flash. If you set a daily limit in the app or the setup, every paid API call counts against it, apart from calls to your own computer, flat-rate API plans (such as Kimi Code or GLM Coding Plan), and official CLI subscription plans.

To use an existing Claude, ChatGPT/Codex or Google/Antigravity subscription at $0 API cost, sign in through the provider's official CLI under **Settings → Coding agents** (or auto-detected local CLIs on non-isolated machines), then select `Claude Plan`, `ChatGPT / Codex Plan` or `Google / Antigravity Plan` under **Settings → AI model → Subscription plans**. Legacy token-scraping variables from earlier versions (`NYX_ALLOW_PLAN_SIGN_IN`, `ANTHROPIC_OAUTH_TOKEN`) are not used and can be removed.

## 6. A model at home

The server itself runs no models. One on a computer of yours, for example with Ollama or LM Studio, works as soon as the server reaches that computer, for example over Tailscale. In the app, open **Settings, AI model, All providers and models**, and add its address there.

## 7. Chat apps and alerts

**Nyx answers only you.** Every chat app has a list of your own account ids, and an empty list lets nobody in:
`TELEGRAM_ALLOWED_USER_IDS`, `DISCORD_ALLOWED_USER_IDS`, `SLACK_ALLOWED_USER_IDS`, `FEISHU_ALLOWED_USER_IDS`, `WHATSAPP_ALLOWED_PHONES`, `QQ_ALLOWED_USER_IDS`, `SMS_ALLOWED_PHONES`.
The app does all of this under **Connections, Chat apps**, and what you choose there goes before the settings here.
If you don't know your id, write to Nyx once and open **Connections** in the app, which shows who got no answer.
What a stranger writes is not saved, apart from SMS messages to the configured phone number, which are kept for a week because codes come that way.

**Rooms are different from private chats.** In a group, channel or thread that other people can read, Nyx has none of your
memory, files or accounts, remembers nothing from there, and can only search and read the web. Approvals are never sent to a group.

- **Telegram**: Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_USER_IDS`. Nyx polls Telegram without a public endpoint. Whether you can answer approval requests there is a switch under Connections, off for new connections.
- **Feishu (Lark)**: Set `FEISHU_WEBHOOK_URL` (+ optional `FEISHU_WEBHOOK_SECRET`), or `FEISHU_APP_ID` + `FEISHU_APP_SECRET` (+ `/webhooks/feishu`, or the long connection, which needs no public address: choose "receive events through persistent connection" in the developer console). For Lark, set `FEISHU_API_URL=https://open.larksuite.com`.
  - `/webhooks/feishu` is reachable from the internet and its messages reach the agent, so it **requires both** `FEISHU_VERIFICATION_TOKEN` and `FEISHU_ENCRYPT_KEY`. Without both, every request gets HTTP 401. Copy the Verification Token and Encrypt Key from your app's event subscription settings in the Feishu developer console, restart Nyx OS, and then save the request URL in the console.
  - Nyx verifies signatures on the raw request body, decrypts `payload.encrypt`, checks timestamp skew (five minutes) and ignores replayed event nonces. The usual persistent long connection needs neither callback key.
- **Discord**: Set `DISCORD_BOT_TOKEN` and `DISCORD_ALLOWED_USER_IDS`. Nyx answers direct messages, and in a channel when somebody on the list mentions Nyx. It needs no public address. `DISCORD_WEBHOOK_URL` alone is enough for alerts.
- **Slack**: Set `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET` and `SLACK_ALLOWED_USER_IDS`. Slack calls `/webhooks/slack`, and Nyx checks its signature.
- **WhatsApp**: Set `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN` and `WHATSAPP_ALLOWED_PHONES`. Meta's Cloud API calls `/webhooks/whatsapp`, and Nyx checks its signature.
- **QQ**: Set `ONEBOT_URL` (such as `ws://napcat:3001`), `ONEBOT_ACCESS_TOKEN` and `QQ_ALLOWED_USER_IDS`. Nyx opens the WebSocket of your OneBot v11 server.
- **SMS (Twilio)**: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER` and `SMS_ALLOWED_PHONES`, and in `SMS_PEOPLE` others that Nyx may text. `/webhooks/sms` checks Twilio's signature against `NYX_PUBLIC_URL` or your domain. The form in the app also tells Twilio the address; here you do that yourself.
- **Alerts in the browser**: Switch on **Alerts on this device** in the settings. The maker of the browser passes them on, as for every website, encrypted so that only your device can read them. The Android app gets its alerts straight from your server.
- **GitHub and other services**: `/webhooks/github` with `GITHUB_WEBHOOK_SECRET`, and `POST /nyx/webhooks/inbound` with `SOVEREIGN_INBOUND_SECRET`. Nyx checks the signature of each call.

## 8. Operations

```sh
./sovereignctl backup                  # encrypt the server copy and save the recovery key separately
./sovereignctl restore file.tar.gz.age # verify and restore the server copy
./sovereignctl start                   # start Nyx after a restore
./sovereignctl logs workspace          # workspace events
./sovereignctl logs browser-vault      # browser diagnostics
./sovereignctl logs desktop            # desktop diagnostics
./sovereignctl logs sovereign          # application logs
./sovereignctl setup                   # domain, password and services
./sovereignctl auth status             # devices and recovery codes
curl -fsS http://127.0.0.1:3080/api/health
```
