# shellcheck shell=bash
# Lets Nyx look after the server that she runs on. sovereignctl loads this file.
#
# It is off until the owner turns it on here, on the server. Then a small program with a fixed list of actions
# (server-care/helper.py) runs beside Docker, and her container gets the one folder with its socket. She still has no
# rights on the server, no Docker socket and no command line there. Each change needs a yes that a device of the owner
# signs, and "nyx server-care device" shows the code that connects such a device.

CARE_STATE=/var/lib/nyx-server-care
CARE_LOG=/var/log/nyx-server-care.log
CARE_LOOKS=/var/log/nyx-server-care-looks.log
CARE_UNIT=/etc/systemd/system/nyx-server-care.service
CARE_PROGRAM="$SCRIPT_DIR/server-care/helper.py"
# The user inside her container, as the Dockerfile sets it.
CARE_USER=10001

care_is_on() { [ "$(read_env NYX_SERVER_CARE_DOOR)" = "$CARE_STATE/door" ]; }
care() { /usr/bin/python3 -I "$CARE_PROGRAM" "$@"; }

care_unit() {
  cat <<UNIT
[Unit]
Description=Looks after this server for Nyx, with the owner's yes
After=docker.service

[Service]
ExecStart=/usr/bin/python3 -I "$(unit_argument "$CARE_PROGRAM")" serve
Restart=always
RestartSec=2
# It only looks and checks. What changes the server runs as a job of its own, after a yes.
ProtectSystem=strict
ReadWritePaths=$CARE_STATE /var/log
ProtectHome=read-only
PrivateTmp=true
NoNewPrivileges=true
RestrictAddressFamilies=AF_UNIX AF_NETLINK
RestrictNamespaces=true
LockPersonality=true
MemoryMax=512M
CPUQuota=100%
TasksMax=128

[Install]
WantedBy=multi-user.target
UNIT
}

# Put the program in place, or its newer version after an update.
care_start() (
  local new
  care_files_are_safe || return 1
  umask 077
  mkdir -p "$CARE_STATE/door"
  chown root:root "$CARE_STATE"
  chmod 700 "$CARE_STATE"
  chown "root:$CARE_USER" "$CARE_STATE/door"
  chmod 750 "$CARE_STATE/door"
  /usr/bin/python3 -I -c '
import json, sys
folder, branch, uid = sys.argv[1:]
json.dump(dict(dir=folder, branch=branch, uid=int(uid), container="sovereign-agent"), sys.stdout)
' "$(cd "$SCRIPT_DIR/../.." && pwd -P)" "${NYX_BRANCH:-main}" "$CARE_USER" >"$CARE_STATE/config.json.new"
  mv "$CARE_STATE/config.json.new" "$CARE_STATE/config.json"
  new="$(care_unit)"
  if [ "$new" != "$(cat "$CARE_UNIT" 2>/dev/null)" ]; then
    printf '%s\n' "$new" >"$CARE_UNIT"
    chmod 644 "$CARE_UNIT"
    systemctl daemon-reload
  fi
  systemctl enable -q nyx-server-care.service
  systemctl restart nyx-server-care.service
)

# Whoever may change these files would be root through the program.
care_files_are_safe() {
  local open folder
  folder="$(cd "$SCRIPT_DIR/../.." && pwd -P)" || return 1
  open="$(find "$folder" \( -type l -o ! -user root -o -perm -002 -o \( -perm -020 ! -group root \) \) -print -quit)" || return 1
  while [ -z "$open" ] && [ "$folder" != / ]; do
    folder="$(dirname "$folder")"
    open="$(find "$folder" -maxdepth 0 \( ! -user root -o \( -perm -002 ! -perm -1000 \) -o \( -perm -020 ! -group root \) \) -print)" || return 1
  done
  [ -n "$open" ] || return 0
  echo "$open is a link or can be changed by others than root, so I didn't turn it on. The one line setup puts her code in the right place." >&2
  return 1
}

care_code() {
  echo
  echo "Now connect the phone or computer that may say yes, within 15 minutes:"
  echo "  1. Open Nyx there and sign in."
  echo "  2. Go to Settings, then Her server, and type this code:"
  echo
  echo "       $(care code)"
  echo
  echo "Give this code to nobody. Another device needs a new one: $ME server-care device"
}

care_on() {
  if [ ! -d /run/systemd/system ]; then
    echo "This needs a server that runs systemd." >&2
    return 1
  fi
  [ -f "$ENV_FILE" ] || { echo "Set Nyx up first." >&2; return 1; }
  care_files_are_safe || return 1
  if ! care_is_on; then
    cat <<'WORDS'

Server care lets you ask Nyx about this server and have her look after it.

  She can look, without asking you:
    load, memory, disk, waiting updates, services, containers, logs, the firewall, and who signed in with SSH

  She can do this, and only after your yes to each step:
    install updates, restart a service or her own containers, clean up the disk, update herself, make a backup,
    restart the server at a time that you pick

  She can't run commands here. Settings of SSH, the firewall, users and keys she can never change.

What it means for you:
  - Your yes counts only from a phone or computer that you connect with a code from here. No mail, page or other text
    can say yes for you, and neither can the AI model.
  - Somebody who takes over Nyx herself could use this list the next time you open her app, but no more than the list.
  - What she looks at goes to the company of the AI model that you chose. Logs of your programs can hold names,
    addresses, and now and then a secret that she doesn't recognize.
  - A yes to updates trusts the places that this server gets its programs from, and for Nyx her code on GitHub.
  - The program behind this runs as root on this server. It is small and strict, but a mistake in it would weigh more
    than one in Nyx, who is locked in.
  - Every change and every look is written down here. Read it with: nyx server-care log

WORDS
    if [ "${1:-}" != --yes ]; then
      if ! has_terminal; then
        echo "Nobody is here to answer. Turn it on yourself, or add --yes." >&2
        return 1
      fi
      ask_yes "Turn it on?" || { echo "Nothing was changed."; return 0; }
    fi
  fi
  if ! command -v python3 >/dev/null 2>&1 || ! command -v openssl >/dev/null 2>&1; then
    echo "Installing Python…"
    DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 -qq update >/dev/null </dev/null || true
    DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 -qq install -y --no-install-recommends python3 openssl >/dev/null </dev/null
  fi
  care_start
  if ! care_is_on; then
    set_env NYX_SERVER_CARE_DOOR "$CARE_STATE/door"
    care note "The owner turned server care on."
    echo "Starting her again, so that she can use it…"
    start_her >/dev/null
  fi
  echo "Server care is on. Turn it off at any time with: $ME server-care off"
  care_code
}

care_off() {
  local was_on=false
  if care_is_on; then was_on=true; fi
  systemctl stop nyx-care-reboot.timer nyx-care-reboot.service 2>/dev/null || true
  systemctl disable -q --now nyx-server-care.service 2>/dev/null || true
  rm -f "$CARE_UNIT"
  systemctl daemon-reload
  if [ "$was_on" = true ]; then
    care note "The owner turned server care off."
    set_env NYX_SERVER_CARE_DOOR ./server-care/closed
    compose up -d --no-deps sovereign || echo "Nyx couldn't be started again. Try: $ME start" >&2
  fi
  # The connected devices, open steps and codes. A step that runs now is brought to its end.
  rm -rf /var/lib/nyx-server-care
  echo "Server care is off, and no device can say yes any more. What happened stays in $CARE_LOG"
}

care_status() {
  if ! care_is_on; then
    echo "Server care is off. Nyx can't see or change anything on this server. Turn it on with: $ME server-care on"
    return 0
  fi
  if systemctl is-active -q nyx-server-care.service; then
    echo "Server care is on. Turn it off with: $ME server-care off"
  else
    echo "Server care is on, but its program doesn't run. This says why: journalctl -u nyx-server-care"
  fi
  echo "These devices can say yes to changes:"
  if [ -n "$(care devices)" ]; then care devices; else echo "  none yet. Connect one with: $ME server-care device"; fi
  echo "The last things that happened:"
  tail -n 8 "$CARE_LOG" 2>/dev/null | sed 's/^/  /'
}

server_care() {
  local command="${1:-status}"
  if [ "$(id -u)" -ne 0 ]; then
    echo "This needs the rights of root: sudo $ME server-care $command" >&2
    return 1
  fi
  if [[ "$command" =~ ^(device|devices|remove-device)$ ]] && ! care_is_on; then
    echo "Server care is off. Turn it on first with: $ME server-care on" >&2
    return 1
  fi
  case "$command" in
    on) care_on "${2:-}" ;;
    off) care_off ;;
    status) care_status ;;
    log)
      echo "Changes, yeses and devices, in $CARE_LOG"
      tail -n 100 "$CARE_LOG" 2>/dev/null | sed 's/^/  /'
      echo "What she looked at, in $CARE_LOOKS"
      tail -n 30 "$CARE_LOOKS" 2>/dev/null | sed 's/^/  /'
      ;;
    device) care_code ;;
    devices) care devices ;;
    remove-device) care remove-device "${2:-}" ;;
    *)
      echo "Usage: $ME server-care [on|off|status|log|device|devices|remove-device <id>]" >&2
      return 2
      ;;
  esac
}
