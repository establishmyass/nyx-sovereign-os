#!/usr/bin/env bash
#
# Sets up Nyx on your own server, with Ubuntu or Debian:
#
#   curl -fsSL https://raw.githubusercontent.com/establishmyass/nyx-sovereign-os/main/install.sh | bash
#
# All VPS installs use rootless Podman under a dedicated account. Existing legacy Docker
# installations are automatically backed up and upgraded in-place to rootless Podman.
# First sign-in and model configuration happen in the app.
# Optional overrides before bash: NYX_DIR (/opt/nyx), NYX_REPO, NYX_BRANCH (main),
# NYX_BROWSER=no, NYX_DOMAIN, NYX_YES=1 (unattended, run nyx link privately afterwards).
# Set NO_COLOR=1 to use a plain terminal.

# Everything is in functions, so that a download that breaks off in the middle does nothing.

nyx_say() { printf '%s\n' "$*"; }
nyx_tui() {
  [ -t 1 ] && nyx_has_terminal && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != dumb ] &&
    [ "${NYX_YES:-}" != 1 ] && [ "${NYX_KEEP_FIREWALL:-}" != 1 ] &&
    [ "$(stty size </dev/tty 2>/dev/null | awk '{print $2+0}')" -ge 58 ]
}

nyx_panel() {
  local step="$1" index=1 name
  if ! nyx_tui; then printf '\n[%s/5] %s\n' "$step" "$2"; return 0; fi
  # Keep firewall warnings and recovery instructions visible at the end.
  if [ "$step" != 5 ]; then printf '\033[2J\033[H'; fi
  printf '\n  \033[1;96mNYX\033[0m   SERVER SETUP                               %s/5\n\n  ' "$step"
  for name in Review Runtime Domain Launch Connect; do
    if [ "$index" -lt "$step" ]; then printf '\033[32m✓ %-9s' "$name"
    elif [ "$index" = "$step" ]; then printf '\033[1;96m● %-9s' "$name"
    else printf '\033[90m○ %-9s' "$name"; fi
    index=$((index+1))
  done
  printf '\033[0m\n  ───────────────────────────────────────────────────────\n\n  \033[1m%s\033[0m\n\n' "$2"
}

# Never wrap setup or link. Only keep the private package/build log on failure.
nyx_progress() (
  local title="$1" log child start="$SECONDS" elapsed=0 i=0 frames='|/-\'
  shift
  if ! nyx_tui; then "$@"; exit $?; fi
  umask 077
  log="$(mktemp /var/tmp/nyx-install.XXXXXXXX)" || exit 1
  (umask 022; set -e; "$@") </dev/null >"$log" 2>&1 &
  child=$!
  trap 'kill "$child" 2>/dev/null || true; exit 130' INT TERM HUP
  while kill -0 "$child" 2>/dev/null; do
    elapsed=$((SECONDS-start))
    printf '\r  \033[96m%s\033[0m  %-32s %02d:%02d' "${frames:i%4:1}" "$title" "$((elapsed/60))" "$((elapsed%60))"
    i=$((i+1))
    sleep 0.25
  done
  if wait "$child"; then
    printf '\r  \033[32m✓\033[0m  %-32s %02d:%02d\n' "$title" "$((elapsed/60))" "$((elapsed%60))"
    rm -f -- "$log"
  else
    printf '\r  \033[31m×\033[0m  %s failed. Private log at %s\n' "$title" "$log" >&2
    exit 1
  fi
)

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

nyx_runtime() {
  local env_file="$NYX_DIR/deploy/vps/.env" current
  NYX_MIGRATE_DOCKER=no
  if [ -n "${NYX_ENGINE:-}" ] && [ "$NYX_ENGINE" != podman ]; then
    nyx_stop "Nyx uses rootless Podman. Remove NYX_ENGINE=$NYX_ENGINE to continue with Podman."
  fi
  if [ -e "$env_file" ]; then
    current="$(sed -n 's/^NYX_ENGINE=//p' "$env_file")"
    current="${current:-docker}"
    case "$current" in
      podman)
        NYX_ENGINE=podman
        NYX_LABEL='Rootless Podman'
        ;;
      docker)
        NYX_ENGINE=podman
        NYX_MIGRATE_DOCKER=yes
        NYX_LABEL='Rootless Podman (upgrading from Docker)'
        ;;
      *) nyx_stop 'Unknown container engine. Check NYX_ENGINE.' ;;
    esac
  else
    NYX_ENGINE=podman
    NYX_LABEL='Rootless Podman'
  fi
}

nyx_check_podman_host() {
  [ -d /run/systemd/system ] && [ -f /sys/fs/cgroup/cgroup.controllers ] ||
    nyx_stop 'Rootless Podman needs a full VPS with systemd and cgroup v2.'
  local path
  path="$(realpath -m "$NYX_DIR")"
  case "$path/" in
    /root/*|/var/lib/nyx-podman/*)
      nyx_stop "The root-owned source needs to be readable by the service account. Use NYX_DIR=/opt/nyx."
      ;;
  esac
}

nyx_install_podman() {
  if ! command -v podman >/dev/null || ! command -v newuidmap >/dev/null || ! command -v newgidmap >/dev/null ||
     ! /usr/bin/python3 -I -c 'import yaml' 2>/dev/null || ! command -v slirp4netns >/dev/null ||
     ! dpkg-query -W -f='${db:Status-Status}\n' netavark aardvark-dns dbus-user-session catatonit iptables iproute2 crun 2>/dev/null | grep -c '^installed$' | grep -qx 7; then
    nyx_apt update
    nyx_apt install --no-remove -y podman uidmap slirp4netns fuse-overlayfs netavark aardvark-dns \
      dbus-user-session libpam-systemd catatonit python3-yaml crun iproute2 iptables
  fi
  local version
  version="$(dpkg-query -W -f='${Version}' podman)"
  if dpkg --compare-versions "${version#*:}" lt 5; then
    # Podman 4 masks /var/lib inside the rootless network namespace when
    # this mount point is missing, hiding the service account's networks
    # even under Netavark (podman-container-tools/podman#22227).
    [ -d /var/lib/cni ] || mkdir -m 0755 /var/lib/cni
  elif ! command -v pasta >/dev/null; then
    # Podman 5 defaults to pasta. Minimal hosts often skip recommended packages.
    nyx_apt update
    nyx_apt install --no-remove -y passt
  fi
}

# Caddy needs these ports. Another web server would prevent startup, with a message that is hard to read.
nyx_check_ports() {
  local port program names
  command -v ss >/dev/null 2>&1 || return 0
  if [ -f "$NYX_DIR/deploy/vps/.env" ]; then
    if [ "${NYX_MIGRATE_DOCKER:-no}" = yes ]; then
      if command -v docker >/dev/null 2>&1 && names="$(docker ps --format '{{.Names}}' 2>/dev/null)" && grep -qx sovereign-caddy <<<"$names"; then return 0; fi
    elif systemctl is-active -q nyx-web.socket; then return 0; fi
  fi
  for port in 80 443 3080; do
    program="$(ss -Hltnp "sport = :$port" 2>/dev/null | awk 'NR==1 { print }')"
    if [ -n "$program" ]; then
      nyx_stop "Another program already uses port $port of this server: $(printf '%s' "$program" | sed -n 's/.*users:(("\([^"]*\)".*/\1/p' | grep . || echo 'an unknown one'). Stop it, and run this again."
    fi
  done
}

# nyx_take_version <commit>: go on to this version of the source. What the owner changed by hand stays, and where the new
# version needs the same file, this fails and changes nothing.
nyx_take_version() {
  local files control=deploy/vps/sovereignctl
  # Some servers lost the right to run this file, and their owners gave it back by hand. That is no change of its words.
  if git -C "$NYX_DIR" -c core.fileMode=false diff --quiet HEAD -- "$control"; then git -C "$NYX_DIR" checkout -q HEAD -- "$control"; fi
  if ! git -C "$NYX_DIR" merge-base --is-ancestor HEAD "$1"; then
    # Commit IDs were written anew once, on December 24, 2026. That gave every commit a new number, but its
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
    nyx_step "Check for updates"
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
    nyx_step "Download the source"
    git clone -q --branch "$NYX_BRANCH" "$NYX_REPO" "$NYX_DIR"
  fi
}

# Pin the verified, encrypted snapshot made by the previous program. A stopped container still has data.
nyx_checkpoint() {
  local control="$1" volumes output directory
  if [ "${NYX_MIGRATE_DOCKER:-no}" = yes ] || [ "$NYX_ENGINE" = docker ]; then
    volumes="$(docker volume ls --format '{{.Name}}')" || nyx_stop "Unable to check Docker data volumes. Update cancelled."
    if ! grep -qx sovereign_sovereign_data <<<"$volumes"; then return 0; fi
  else
    if bash "$control" has-data; then :
    elif [ "$?" = 1 ]; then return 0
    else nyx_stop "Unable to check the rootless Podman volume. Update cancelled."
    fi
  fi
  [ -n "$prev_commit" ] || nyx_stop "Cannot identify the installed revision. Update cancelled."
  nyx_step "Making a backup first"
  output="$(bash "$control" backup)" || nyx_stop "Cannot create the pre-update backup."
  printf '%s\n' "$output"
  backup_file="$(printf '%s\n' "$output" | sed -n 's/^Backup created: //p')"
  directory="$(cd "$(dirname "$control")" && pwd -P)/backups"
  if [[ "$backup_file" != "$directory"/sovereign-backup-*.tar.gz.age ]] ||
     [[ "$backup_file" == *[[:cntrl:]]* ]] || [ "$(dirname "$backup_file")" != "$directory" ] ||
     [ -L "$directory" ] || [ ! -f "$backup_file" ] || [ -L "$backup_file" ] || [ ! -s "$backup_file" ] ||
     [ "$(stat -c %u:%a:%h -- "$backup_file")" != "$EUID:600:1" ]; then
    nyx_stop "Missing or unsafe encrypted update snapshot. No code was changed."
  fi
  backup_sha="$(sha256sum <"$backup_file")" || nyx_stop "Could not verify the update snapshot."
  backup_sha="${backup_sha%% *}"
}

# Never let older code start against partially migrated data or newer private Bot files.
nyx_rollback() {
  local control="$1" prev_commit="$2" backup_file="$3" restore_data="$4"
  nyx_step "The new version didn't start, so going back to the previous one"
  if [ "${NYX_MIGRATE_DOCKER:-no}" = yes ]; then
    bash "$control" rollback-docker-migration || nyx_stop "Could not roll back the Docker-to-Podman migration. Original Docker volumes remain intact."
    if [ -n "$prev_commit" ] && [ "$prev_commit" != "$(git -C "$NYX_DIR" rev-parse HEAD 2>/dev/null || true)" ]; then
      git -C "$NYX_DIR" reset -q --keep "$prev_commit" || nyx_stop "Could not go back to the previous code in $NYX_DIR."
    fi
    bash "$control" build || nyx_stop "Could not rebuild the previous Docker version."
    NYX_YES="${NYX_YES:-}" bash "$control" start || nyx_stop "The previous Docker version did not start either. Look at 'nyx logs'."
    nyx_stop "The Podman migration failed, so Nyx returned to the previous Docker setup. Look at 'nyx logs' for why."
  fi
  if [ "$restore_data" = yes ]; then
    if [ ! -f "$backup_file" ] || [ -L "$backup_file" ] || ! [[ "${backup_sha:-}" =~ ^[a-f0-9]{64}$ ]] ||
       [ "$(sha256sum <"$backup_file")" != "$backup_sha  -" ]; then
      nyx_stop "The original update snapshot is missing or changed. No older program was started."
    fi
    # Only the new maintenance tool knows how to isolate data created after the snapshot.
    bash "$control" restore-update "$backup_file" "$backup_sha" || nyx_stop "Rollback stopped before switching versions. Keep both encrypted backups and check nyx logs."
  fi
  git -C "$NYX_DIR" reset -q --keep "$prev_commit" || nyx_stop "Could not go back to the previous code in $NYX_DIR."
  bash "$control" build || nyx_stop "Could not rebuild the previous version."
  NYX_YES="${NYX_YES:-}" bash "$control" start || nyx_stop "The previous version did not start either. Look at 'nyx logs'."
  nyx_stop "The update failed, so Nyx returned to the previous version. Look at 'nyx logs' for why."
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
  # The domain comes from setup. Keep the placeholder local.
  nyx_set "$new_file" SOVEREIGN_DOMAIN http://localhost:8443
  nyx_set "$new_file" NYX_PUBLIC_URL http://localhost:3080
  nyx_set "$new_file" COMPOSE_PROFILES "$NYX_PROFILES"
  nyx_set "$new_file" NYX_ENGINE "$NYX_ENGINE"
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

# A private, optional measurement. Cross-check wall time with Linux uptime so a clock jump
# or VPS reboot cannot turn an interrupted installation into an artificially fast result.
nyx_install_clock() {
  local wall up
  wall="$(/usr/bin/date +%s%3N 2>/dev/null)" || return 0
  read -r up _ 2>/dev/null </proc/uptime || return 0
  if [[ "$wall" =~ ^[1-9][0-9]{12}$ && "$up" =~ ^[0-9]{1,10}\.[0-9]{2}$ ]]; then
    printf '%s:%s' "$wall" "${up/./}0"
  fi
}

nyx_main() {
  set -euo pipefail
  # The public entry point takes no arguments. Only the sudo continuation receives this
  # positional value. Never import a start time from the user's environment.
  local install_clock
  if [ "$#" -eq 0 ]; then install_clock="$(nyx_install_clock)"; else install_clock="$1"; fi
  NYX_DIR="${NYX_DIR:-/opt/nyx}"
  NYX_REPO="${NYX_REPO:-https://github.com/establishmyass/nyx-sovereign-os.git}"
  NYX_BRANCH="${NYX_BRANCH:-main}"

  # Supported VPS hosts
  [ "$(uname -s)" = Linux ] && [ -r /etc/os-release ] || nyx_stop "This sets up a server with Ubuntu or Debian. For other computers see the README."
  NYX_OS="$(. /etc/os-release && echo "${ID:-}")"
  NYX_OS_CODENAME="$(. /etc/os-release && echo "${UBUNTU_CODENAME:-${VERSION_CODENAME:-}}")"
  case "$NYX_OS" in
    ubuntu | debian) ;;
    *) nyx_stop "This server runs '$NYX_OS'. The one-line setup supports Ubuntu and Debian with rootless Podman. See deploy/vps/README.md for manual setups." ;;
  esac
  if [ "$(id -u)" -ne 0 ]; then
    command -v sudo >/dev/null 2>&1 || nyx_stop "This needs the rights of root. Sign in as root, and run it again."
    # The script has finished loading. Give sudo the controlling terminal
    # instead of curl's pipe. sudo-rs can otherwise start stty and the
    # prompts in a background process group (Ubuntu LP #2150073).
    if nyx_has_terminal; then exec </dev/tty; fi
    exec sudo NYX_ENGINE="${NYX_ENGINE:-}" NO_COLOR="${NO_COLOR:-}" NYX_DIR="$NYX_DIR" NYX_REPO="$NYX_REPO" NYX_BRANCH="$NYX_BRANCH" NYX_BROWSER="${NYX_BROWSER:-}" NYX_YES="${NYX_YES:-}" NYX_DOMAIN="${NYX_DOMAIN:-}" SSH_CONNECTION="${SSH_CONNECTION:-}" \
      bash -c "$(declare -f nyx_tui nyx_panel nyx_progress nyx_runtime nyx_check_podman_host nyx_install_podman nyx_say nyx_step nyx_stop nyx_has_terminal nyx_ask_yes nyx_apt nyx_check_ports nyx_take_version nyx_get_code nyx_checkpoint nyx_rollback nyx_set nyx_make_env nyx_make_command nyx_install_clock nyx_main); nyx_main \"\$1\"" nyx "$install_clock"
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

  nyx_runtime
  nyx_check_podman_host
  if [ "$is_new" = true ]; then
    nyx_panel 1 'Set up Nyx on this server'
    local browser=Enabled
    if [ "$memory_mb" -lt 3500 ]; then NYX_PROFILES=; fi
    if [ -z "$NYX_PROFILES" ]; then browser='Off · nyx browser on to enable'; fi
    printf '  %-14s %s\n' System "$NYX_OS · $memory_mb MB RAM" Runtime "$NYX_LABEL" Source "$NYX_DIR" Browser "$browser"
    nyx_say ''
    nyx_say '  Creates the unprivileged nyx-podman account.'
    nyx_say '  systemd listens on 80 and 443 once a domain is set.'
    nyx_say '  Installs packages, encrypted backup tools and nyx.'
    nyx_say '  Downloads app checksums from GitHub if available.'
    nyx_say '  Enables ufw if off. Keeps SSH and existing rules.'
    nyx_say ''
    nyx_say '  Have your domain ready. Turn off terminal recording.'
    nyx_say '  The final screen includes a private sign-in link.'
    nyx_say ''
    if [ "$memory_mb" -lt 1400 ]; then nyx_say "With less than 1.5 GB the build may run out of memory."; fi
    if [ "$disk_mb" -lt 10000 ]; then nyx_stop "Only $disk_mb MB are free on /var. Make room for 10 GB, then try again."; fi
    if [ -z "${NYX_DOMAIN:-}" ] && ! nyx_has_terminal; then nyx_stop "Set NYX_DOMAIN to your own domain before installing without a terminal."; fi
  elif [ "$NYX_MIGRATE_DOCKER" = yes ]; then
    nyx_panel 1 'Upgrade Nyx from Docker to Rootless Podman'
    nyx_say '  Migrates your Docker data, browser profile, certificates and settings to Rootless Podman.'
    nyx_say '  Creates an encrypted backup first. Unrelated Docker containers and images stay untouched.'
    nyx_say '  If ufw is off, you can choose to enable it.'
  else
    nyx_panel 1 'Update Nyx'
    nyx_say "  Keeping $NYX_LABEL, data, chats and settings."
    nyx_say '  If ufw is off, you can choose to enable it.'
  fi
  nyx_ask_yes "Go on?" || nyx_stop "Stopped. Nothing was changed."

  nyx_panel 2 'Prepare the server and build Nyx'
  if ! command -v git >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1 || ! command -v age >/dev/null 2>&1 || ! command -v age-keygen >/dev/null 2>&1 || [ ! -e /etc/ssl/certs/ca-certificates.crt ]; then
    nyx_step "Installing git, curl and age"
    nyx_apt update
    nyx_apt install --no-remove -y git curl ca-certificates age
  fi
  nyx_progress 'Install Podman and dependencies' nyx_install_podman
  nyx_check_ports

  # Pre-update recovery
  # Always run with bash: a lost file mode once locked servers out of their own update.
  local control="$NYX_DIR/deploy/vps/sovereignctl"
  local prev_commit='' backup_file='' backup_sha=''
  if [ "$is_new" = false ] && [ -d "$NYX_DIR/.git" ]; then
    prev_commit="$(git -C "$NYX_DIR" rev-parse HEAD 2>/dev/null || true)"
  fi
  if [ "$is_new" = false ]; then
    nyx_checkpoint "$control"
  fi
  umask 022
  nyx_get_code
  bash "$control" provision-podman
  if [ "$NYX_MIGRATE_DOCKER" = yes ]; then
    nyx_progress 'Migrate Docker data to Podman' bash "$control" migrate-from-docker
  fi
  nyx_make_env
  nyx_make_command
  # An optional local listing. A phone opening /download makes no third-party request.
  local release="$NYX_DIR/deploy/vps/.release" version sums
  version="$(sed -n 's/^  "version": "\([0-9.]*\)",$/v\1/p' "$NYX_DIR/package.json")"
  if [ ! -L "$release" ] && [ "$NYX_REPO" = https://github.com/establishmyass/nyx-sovereign-os.git ] && [[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    # Only the reviewed preview tag can replace the normal version. Never interpolate an arbitrary ref in a URL.
    if [ -f "$NYX_DIR/deploy/vps/RELEASE_TAG" ]; then
      case "$version:$(<"$NYX_DIR/deploy/vps/RELEASE_TAG")" in
        v5.0.0:5.0-dev-testing) version=5.0-dev-testing ;;
        v5.1.0:5.1-dev-testing) version=5.1-dev-testing ;;
      esac
    fi
    if sums="$(curl -fsL --proto '=https' --proto-redir '=https' --max-time 12 --max-filesize 8000 "https://github.com/establishmyass/nyx-sovereign-os/releases/download/$version/SHA256SUMS.txt")"; then
      printf '%s\n%s\n' "$version" "$sums" >"$release"
      chmod 644 "$release"
    elif [ -f "$release" ] && [ "$(head -n1 "$release")" != "$version" ]; then
      : >"$release"
    fi
  fi
  nyx_say '  Building images usually takes 2–10 minutes.'
  if ! nyx_progress 'Build containers' bash "$control" build; then
    if [ "$is_new" = false ] && { [ "$NYX_MIGRATE_DOCKER" = yes ] || { [ -n "$prev_commit" ] && [ "$prev_commit" != "$(git -C "$NYX_DIR" rev-parse HEAD 2>/dev/null || true)" ]; }; }; then
      nyx_rollback "$control" "$prev_commit" "$backup_file" no
    fi
    nyx_stop "The build failed."
  fi

  # Keep an existing address. Only a fresh data volume can enable a first sign-in link.
  if ! bash "$control" has-domain; then
    nyx_panel 3 "Connect your domain"
    # A failed first build may already have written .env. The setup command checks the data volume itself.
    if [ -n "${NYX_DOMAIN:-}" ]; then
      bash "$control" setup --before-start --first-install "--install-clock=$install_clock" domain "$NYX_DOMAIN" </dev/null || nyx_stop "Set a valid domain with: nyx setup domain"
    elif nyx_has_terminal; then
      bash "$control" setup --before-start --first-install "--install-clock=$install_clock" domain </dev/tty || nyx_stop "To finish later, run: nyx setup domain"
    fi
  fi

  nyx_panel 4 "Start Nyx and check network access"
  if [ "$is_new" = true ] || [ "${NYX_YES:-}" = 1 ]; then export NYX_FIREWALL_AGREED=1; fi
  if ! NYX_YES="${NYX_YES:-}" bash "$control" start; then
    if [ "$is_new" = false ] && { [ "$NYX_MIGRATE_DOCKER" = yes ] || { [ -n "$prev_commit" ] && [ "$prev_commit" != "$(git -C "$NYX_DIR" rev-parse HEAD 2>/dev/null || true)" ]; }; }; then
      nyx_rollback "$control" "$prev_commit" "$backup_file" yes
    fi
    nyx_stop "Nyx did not start. This shows why: nyx logs"
  fi
  if [ "$NYX_MIGRATE_DOCKER" = yes ]; then
    bash "$control" cleanup-docker-migration || true
  fi
  nyx_panel 5 "Connect to Nyx"
  if [ -t 1 ] && nyx_has_terminal && [ "${NYX_YES:-}" != 1 ] && [ "${NYX_KEEP_FIREWALL:-}" != 1 ]; then
    bash "$control" link </dev/tty
  else
    bash "$control" link </dev/null
  fi
}

nyx_main
