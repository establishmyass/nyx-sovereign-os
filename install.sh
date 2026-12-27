#!/usr/bin/env bash
#
# Sets up Nyx on your own server, with Ubuntu or Debian:
#
#   curl -fsSL https://raw.githubusercontent.com/establishmyass/nyx-sovereign-os/main/install.sh | bash
#
# You need a domain whose DNS records you can change. It installs Docker and age if missing, gets her code into /opt/nyx and
# builds her. Then it asks only for the domain. First sign-in and the AI model are set in the app. Run this again
# at any time to update her. Her memory,
# chats and settings stay.
#
# For special cases, set these before "bash": NYX_DIR (/opt/nyx), NYX_REPO, NYX_BRANCH (main), NYX_BROWSER=no (leaves
# out her own browser), NYX_YES=1 (doesn't ask before it starts), NYX_DOMAIN (her domain, where nobody can be asked. The
# owner still needs a private terminal: run "nyx link" afterwards).

# Everything is in functions, so that a download that breaks off in the middle does nothing.

nyx_say() { printf '%s\n' "$*"; }
nyx_step() { printf '\n==> %s\n' "$*"; }
nyx_stop() {
  printf '\n%s\n' "$*" >&2
  exit 1
}

# The script itself may come through a pipe, so answers come from the terminal.
nyx_has_terminal() { (: </dev/tty) 2>/dev/null; }

nyx_ask_yes() {
  local answer
  if [ "${NYX_YES:-}" = 1 ] || { [ "${NYX_KEEP_FIREWALL:-}" = 1 ] && [ -n "${NYX_COMMIT:-}" ]; }; then return 0; fi
  nyx_has_terminal || nyx_stop "Run this in a terminal, or set NYX_YES=1 to agree to the changes shown above."
  while true; do
    printf '%s [Y/n] ' "$1" >/dev/tty
    read -r answer </dev/tty || return 1
    case "${answer,,}" in
      '' | y | yes) return 0 ;;
      n | no) return 1 ;;
      *) printf 'Please type y or n.\n' >/dev/tty ;;
    esac
  done
}

nyx_apt() {
  # A new server often still updates itself, so wait for that instead of failing.
  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 -qq "$@" >/dev/null </dev/null
}

nyx_install_docker() {
  if command -v docker >/dev/null 2>&1; then
    if ! docker compose version >/dev/null 2>&1; then
      nyx_stop "Docker is here, but not its Compose part (version 2). Install it, for example with 'apt-get install docker-compose-plugin' or 'apt-get install docker-compose-v2', and run this again."
    fi
  else
    nyx_step "Installing Docker"
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL "https://download.docker.com/linux/$NYX_OS/gpg" -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc
    printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/%s %s stable\n' \
      "$(dpkg --print-architecture)" "$NYX_OS" "$NYX_OS_CODENAME" >/etc/apt/sources.list.d/docker.list
    nyx_apt update
    nyx_apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  fi
  # Nyx comes back by herself after a restart of the server, as long as Docker does.
  if [ -d /run/systemd/system ]; then systemctl enable --now docker >/dev/null 2>&1 || true; fi
  docker info >/dev/null 2>&1 || nyx_stop "Docker is installed but doesn't run. Look at 'systemctl status docker', and run this again."
}

# Caddy needs these ports. Another web server would keep her from starting, with a message that is hard to read.
nyx_check_ports() {
  local port program
  command -v ss >/dev/null 2>&1 || return 0
  if docker ps --format '{{.Names}}' | grep -qx sovereign-caddy; then return 0; fi
  for port in 80 443 3080; do
    program="$(ss -Hltnp "sport = :$port" 2>/dev/null | head -n 1)"
    if [ -n "$program" ]; then
      nyx_stop "Another program already uses port $port of this server: $(printf '%s' "$program" | sed -n 's/.*users:(("\([^"]*\)".*/\1/p' | grep . || echo 'an unknown one'). Stop it, and run this again."
    fi
  done
}

# nyx_take_version <commit>: go on to this version of her code. What the owner changed by hand stays, and where the new
# version needs the same file, this fails and changes nothing.
nyx_take_version() {
  local files control=deploy/vps/sovereignctl
  # Some servers lost the right to run this file, and their owners gave it back by hand. That is no change of its words.
  if git -C "$NYX_DIR" -c core.fileMode=false diff --quiet HEAD -- "$control"; then git -C "$NYX_DIR" checkout -q HEAD -- "$control"; fi
  if ! git -C "$NYX_DIR" merge-base --is-ancestor HEAD "$1"; then
    # The names in her history were written anew once, on December 24, 2026. That gave every commit a new number, but its
    # files are the same. So a server from before is known by the files of its commit.
    files="$(git -C "$NYX_DIR" rev-parse 'HEAD^{tree}')" || return 1
    case "$(git -C "$NYX_DIR" log --format=%T "$1")" in
      *"$files"*)
        git -C "$NYX_DIR" reset -q --keep "$1"
        return
        ;;
    esac
  fi
  git -C "$NYX_DIR" merge -q --ff-only "$1"
}

nyx_get_code() {
  if [ -d "$NYX_DIR/.git" ]; then
    nyx_step "Getting her newest version"
    git -C "$NYX_DIR" fetch -q origin "$NYX_BRANCH"
    # Server care names the version that the owner said yes to.
    if [ -n "${NYX_COMMIT:-}" ] && [ "$(git -C "$NYX_DIR" rev-parse FETCH_HEAD)" != "$NYX_COMMIT" ]; then
      nyx_stop "There is an even newer version since your yes, so nothing was changed. Ask for the update again."
    fi
    nyx_take_version "${NYX_COMMIT:-FETCH_HEAD}" || nyx_stop "Files in $NYX_DIR were changed by hand, so the update would lose something. Look at 'git -C $NYX_DIR status'."
  else
    if [ -e "$NYX_DIR" ] && [ -n "$(ls -A "$NYX_DIR")" ]; then
      nyx_stop "$NYX_DIR exists and holds something else. Choose another folder with NYX_DIR=/another/folder."
    fi
    nyx_step "Getting her code"
    git clone -q --branch "$NYX_BRANCH" "$NYX_REPO" "$NYX_DIR"
  fi
}

# nyx_rollback <control> <prev_commit> <backup_file> <restore_data>: go back to the previous version when an update fails.
nyx_rollback() {
  local control="$1" prev_commit="$2" backup_file="$3" restore_data="$4"
  nyx_step "The new version didn't start, so going back to the previous one"
  git -C "$NYX_DIR" reset -q --hard "$prev_commit" || nyx_stop "Could not go back to the previous code in $NYX_DIR."
  if [ "$restore_data" = yes ] && [ -n "$backup_file" ] && [ -f "$backup_file" ]; then
    bash "$control" restore "$backup_file" || nyx_stop "Could not restore the backup from $backup_file."
  fi
  bash "$control" build || nyx_stop "Could not rebuild the previous version."
  NYX_YES="${NYX_YES:-}" bash "$control" start || nyx_stop "The previous version did not start either. Look at 'nyx logs'."
  nyx_stop "The update failed, so Nyx went back to her previous version. Look at 'nyx logs' for why."
}

nyx_set() {
  # nyx_set <file> <name> <value>: change one line of .env, or add it.
  if grep -q "^$2=" "$1"; then
    sed -i "s|^$2=.*|$2=$3|" "$1"
  else
    printf '%s=%s\n' "$2" "$3" >>"$1"
  fi
}

nyx_make_env() {
  local env_file="$NYX_DIR/deploy/vps/.env" new_file
  if [ -f "$env_file" ]; then return 0; fi
  # Finish it under another name first, so that a stop in the middle leaves no half-filled file.
  new_file="$env_file.new"
  (umask 077 && cp "$NYX_DIR/deploy/vps/.env.example" "$new_file")
  chmod 600 "$new_file"
  # Her domain comes from the questions or the app. This one leads nowhere, because Docker doesn't open its port.
  nyx_set "$new_file" SOVEREIGN_DOMAIN http://localhost:8443
  nyx_set "$new_file" NYX_PUBLIC_URL http://localhost:3080
  nyx_set "$new_file" COMPOSE_PROFILES "$NYX_PROFILES"
  mv "$new_file" "$env_file"
}

nyx_make_command() {
  local command_file=/usr/local/bin/nyx control
  if [ -L "$command_file" ] || { [ -e "$command_file" ] && ! grep -q 'deploy/vps/sovereignctl' "$command_file"; }; then
    nyx_say "$command_file is another program, so I left it alone. Use $NYX_DIR/deploy/vps/sovereignctl instead of 'nyx'."
    return 0
  fi
  # %q quotes one Bash word. Keep the absolute path even when the installer used a relative directory.
  control="$(cd -- "$NYX_DIR" && pwd -P)/deploy/vps/sovereignctl"
  printf '#!/bin/bash\n# Looks after Nyx on this server. "nyx help" shows what it can do.\n[ "$(id -u)" -eq 0 ] || exec sudo SSH_CONNECTION="$SSH_CONNECTION" "$0" "$@"\nexec bash %q "$@"\n' "$control" >"$command_file"
  chmod 755 "$command_file"
}

nyx_main() {
  set -euo pipefail
  NYX_DIR="${NYX_DIR:-/opt/nyx}"
  NYX_REPO="${NYX_REPO:-https://github.com/establishmyass/nyx-sovereign-os.git}"
  NYX_BRANCH="${NYX_BRANCH:-main}"

  # ── Can she live here? ──
  [ "$(uname -s)" = Linux ] && [ -r /etc/os-release ] || nyx_stop "This sets up a server with Ubuntu or Debian. For other computers see the README."
  NYX_OS="$(. /etc/os-release && echo "${ID:-}")"
  NYX_OS_CODENAME="$(. /etc/os-release && echo "${UBUNTU_CODENAME:-${VERSION_CODENAME:-}}")"
  case "$NYX_OS" in
    ubuntu | debian) ;;
    *) nyx_stop "This server runs '$NYX_OS'. The setup knows Ubuntu and Debian only. With Docker installed, the steps in deploy/vps/README.md work here too." ;;
  esac
  if [ "$(id -u)" -ne 0 ]; then
    command -v sudo >/dev/null 2>&1 || nyx_stop "This needs the rights of root. Sign in as root, and run it again."
    exec sudo NYX_DIR="$NYX_DIR" NYX_REPO="$NYX_REPO" NYX_BRANCH="$NYX_BRANCH" NYX_BROWSER="${NYX_BROWSER:-}" NYX_YES="${NYX_YES:-}" NYX_DOMAIN="${NYX_DOMAIN:-}" SSH_CONNECTION="${SSH_CONNECTION:-}" \
      bash -c "$(declare -f nyx_say nyx_step nyx_stop nyx_has_terminal nyx_ask_yes nyx_apt nyx_install_docker nyx_check_ports nyx_take_version nyx_get_code nyx_rollback nyx_set nyx_make_env nyx_make_command nyx_main); nyx_main"
  fi

  if [ -n "${NYX_DOMAIN:-}" ] && ! [[ "$NYX_DOMAIN" =~ ^[A-Za-z0-9][A-Za-z0-9-]*(\.[A-Za-z0-9-]+)*\.[A-Za-z0-9-]*[A-Za-z][A-Za-z0-9-]*$ ]]; then
    nyx_stop "NYX_DOMAIN has to be a name like nyx.example.com, and not '$NYX_DOMAIN'."
  fi

  if [[ "$NYX_DIR" == *[[:cntrl:]]* ]]; then nyx_stop "Use an installation directory without control characters."; fi
  local memory_mb disk_mb is_new=true
  memory_mb=$(($(awk '/^MemTotal:/ { print $2 }' /proc/meminfo) / 1024))
  disk_mb=$(($(df -Pk /var | awk 'NR == 2 { print $4 }') / 1024))
  NYX_PROFILES=browser
  if [ "${NYX_BROWSER:-}" = no ]; then NYX_PROFILES=; fi
  if [ -f "$NYX_DIR/deploy/vps/.env" ]; then is_new=false; fi

  if [ "$is_new" = true ]; then
    nyx_say "This sets up Nyx on this server, in three steps:"
    nyx_say "  1. Say yes below, and wait a few minutes while she is built."
    nyx_say "  2. Set your domain here. Keep this terminal private and turn off recording."
    nyx_say "  3. Open your private link to choose a password, set up an authenticator app and connect a model."
    nyx_say "You need a domain whose DNS records you can change, such as nyx.example.com."
    nyx_say ""
    nyx_say "What changes on this server:"
    nyx_say "  - Docker and age for encrypted recovery copies, if missing"
    nyx_say "  - her code in $NYX_DIR, and her data in Docker's own storage"
    nyx_say "  - the command 'nyx', to look after her"
    nyx_say "  - the public list of app checksums from GitHub Releases, if available"
    nyx_say "  - the firewall of this server (ufw), if it is off: from outside only SSH stays open, and her web address once"
    nyx_say "    she has a domain. The port that you use for SSH now is let in first, and rules of yours stay."
    if [ -n "$NYX_PROFILES" ] && [ "$memory_mb" -lt 3500 ]; then
      NYX_PROFILES=
      nyx_say ""
      nyx_say "This server has $memory_mb MB of memory. That is too little for a browser of her own, so she starts without one."
      nyx_say "She can still search and read the web. With 4 GB she gets the browser too."
    fi
    if [ "$memory_mb" -lt 1400 ]; then nyx_say "With less than 1.5 GB the build may run out of memory."; fi
    if [ "$disk_mb" -lt 10000 ]; then nyx_stop "Only $disk_mb MB are free on /var. Make room for 10 GB, then try again."; fi
    if [ -z "${NYX_DOMAIN:-}" ] && ! nyx_has_terminal; then nyx_stop "Set NYX_DOMAIN to your own domain before installing without a terminal."; fi
    nyx_say "If interrupted, run the same line again. For a fresh private link, run nyx link."
    nyx_say ""
  else
    nyx_say "Nyx is already here. This updates her, and keeps her memory, chats and settings."
    nyx_say "If the firewall of this server is off, it then asks before it turns that on."
  fi
  nyx_ask_yes "Go on?" || nyx_stop "Stopped. Nothing was changed."

  # ── What she needs ──
  if ! command -v git >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1 || ! command -v age >/dev/null 2>&1 || ! command -v age-keygen >/dev/null 2>&1 || [ ! -e /etc/ssl/certs/ca-certificates.crt ]; then
    nyx_step "Installing git, curl and age"
    nyx_apt update
    nyx_apt install -y git curl ca-certificates age
  fi
  nyx_install_docker
  nyx_check_ports

  # ── Her ──
  # Always run with bash: a lost file mode once locked servers out of their own update.
  local control="$NYX_DIR/deploy/vps/sovereignctl"
  local prev_commit='' backup_file='' backup_out=''
  if [ "$is_new" = false ] && [ -d "$NYX_DIR/.git" ]; then
    prev_commit="$(git -C "$NYX_DIR" rev-parse HEAD 2>/dev/null || true)"
  fi
  if [ "$is_new" = false ] && docker ps --format '{{.Names}}' | grep -qx sovereign-agent; then
    nyx_step "Making a backup first"
    backup_out="$(bash "$control" backup)"
    printf '%s\n' "$backup_out"
    backup_file="$(printf '%s\n' "$backup_out" | sed -n 's/^Backup created: //p' | tail -n 1)"
    if [[ "$backup_file" == "$NYX_DIR/deploy/vps/backups/"*.tar.gz ]] && [ -f "$backup_file" ] && [ ! -L "$backup_file" ]; then
      chmod 600 -- "$backup_file"
      nyx_say "The previous version made an unencrypted rollback copy. Store it privately after the update."
    fi
  fi
  nyx_get_code
  nyx_make_env
  nyx_make_command
  # An optional local listing. A phone opening /download makes no third-party request.
  local release="$NYX_DIR/deploy/vps/.release" version sums
  version="$(sed -n 's/^  "version": "\([0-9.]*\)",$/v\1/p' "$NYX_DIR/package.json")"
  if [ ! -L "$release" ] && [ "$NYX_REPO" = https://github.com/establishmyass/nyx-sovereign-os.git ] && [[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    if sums="$(curl -fsL --proto '=https' --proto-redir '=https' --max-time 12 --max-filesize 8000 "https://github.com/establishmyass/nyx-sovereign-os/releases/download/$version/SHA256SUMS.txt")"; then
      printf '%s\n%s\n' "$version" "$sums" >"$release"
      chmod 644 "$release"
    elif [ -f "$release" ] && [ "$(head -n1 "$release")" != "$version" ]; then
      : >"$release"
    fi
  fi
  nyx_step "Building her. This is the longest step, about 2 to 10 minutes"
  if ! bash "$control" build; then
    if [ "$is_new" = false ] && [ -n "$prev_commit" ] && [ "$prev_commit" != "$(git -C "$NYX_DIR" rev-parse HEAD 2>/dev/null || true)" ]; then
      nyx_rollback "$control" "$prev_commit" "$backup_file" no
    fi
    nyx_stop "The build failed."
  fi

  # Keep an existing address. Only a fresh data volume can enable a first sign-in link.
  if ! bash "$control" has-domain; then
    # A failed first build may already have written .env. The setup command checks the data volume itself.
    if [ -n "${NYX_DOMAIN:-}" ]; then
      bash "$control" setup --before-start --first-install domain "$NYX_DOMAIN" </dev/null || nyx_stop "Set a valid domain with: nyx setup domain"
    elif nyx_has_terminal; then
      bash "$control" setup --before-start --first-install domain </dev/tty || nyx_stop "To finish later, run: nyx setup domain"
    fi
  fi

  nyx_step "Starting Nyx"
  if [ "$is_new" = true ] || [ "${NYX_YES:-}" = 1 ]; then export NYX_FIREWALL_AGREED=1; fi
  if ! NYX_YES="${NYX_YES:-}" bash "$control" start; then
    if [ "$is_new" = false ] && [ -n "$prev_commit" ] && [ "$prev_commit" != "$(git -C "$NYX_DIR" rev-parse HEAD 2>/dev/null || true)" ]; then
      nyx_rollback "$control" "$prev_commit" "$backup_file" yes
    fi
    nyx_stop "Nyx did not start. This shows why: nyx logs"
  fi
  if [ -t 1 ] && nyx_has_terminal && [ "${NYX_YES:-}" != 1 ] && [ "${NYX_KEEP_FIREWALL:-}" != 1 ]; then
    bash "$control" link </dev/tty
  else
    bash "$control" link </dev/null
  fi
}

nyx_main
