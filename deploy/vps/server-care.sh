# shellcheck shell=bash
# Optional host management, enabled from a trusted terminal. Only the app
# gets a bind mount for the helper socket. Every change requires a paired
# device signature. No engine socket or host shell is exposed.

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
Description=Nyx server management with signed approvals
After=network.target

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
  local new gid=10001 account=0
  care_files_are_safe || return 1
  umask 077
  mkdir -p "$CARE_STATE/door"
  if [ "$RUNTIME" = podman ]; then
    # Allow the engine to traverse only to the mount point. The private
    # config, job files and pairing state remain root-only.
    CARE_USER="$(nyx_mapped_id subuid 10001)"
    gid="$(nyx_mapped_id subgid 10001)"
    account="$(id -u nyx-podman)"
    chown root:nyx-podman "$CARE_STATE"
    chmod 710 "$CARE_STATE"
    chmod 751 "$CARE_STATE/door"
  else
    chown root:root "$CARE_STATE"
    chmod 700 "$CARE_STATE"
    chmod 750 "$CARE_STATE/door"
  fi
  chown "root:$gid" "$CARE_STATE/door"
  /usr/bin/python3 -I -c '
import json, sys
folder, branch, uid, gid, runtime, account = sys.argv[1:]
json.dump(dict(dir=folder, branch=branch, uid=int(uid), gid=int(gid), runtime=runtime, account=int(account), container="sovereign-agent"), sys.stdout)
' "$(cd "$SCRIPT_DIR/../.." && pwd -P)" "${NYX_BRANCH:-main}" "$CARE_USER" "$gid" "$RUNTIME" "$account" >"$CARE_STATE/config.json.new"
  mv "$CARE_STATE/config.json.new" "$CARE_STATE/config.json"
  new="$(care_unit)"
  if [ "$new" != "$(cat "$CARE_UNIT" 2>/dev/null)" ]; then
    printf '%s\n' "$new" >"$CARE_UNIT"
    chmod 644 "$CARE_UNIT"
    systemctl daemon-reload
  fi
  systemctl enable -q nyx-server-care.service
  systemctl restart nyx-server-care.service
  for _ in {1..30}; do
    if [ -S "$CARE_STATE/door/care.sock" ] && systemctl is-active -q nyx-server-care.service; then exit 0; fi
    sleep 0.2
  done
  echo "Server management failed to start. Check journalctl -u nyx-server-care." >&2
  exit 1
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
  echo "$open is a link or can be changed by others than root, so I didn't turn it on. Use the one-line installer to install root-owned code." >&2
  return 1
}

care_code() {
  local code
  code="$(care code)" || return 1
  [ -n "$code" ] || return 1
  echo
  echo "Pair a device within 15 minutes"
  echo "  1. Sign in on your phone or computer."
  echo "  2. Open Settings → Server and enter this one-time code."
  echo
  echo "       $code"
  echo
  echo "Keep this code private. Request a replacement with $ME server-care device."
}

# An initial pairing that fails its end-to-end probe must not leave an
# enabled root service or a live mount. Never revoke existing devices here.
care_cancel_setup() {
  echo "Server management setup did not complete. Disabling the new service." >&2
  systemctl disable -q --now nyx-server-care.service 2>/dev/null || {
    if systemctl is-active -q nyx-server-care.service; then
      echo "Could not stop nyx-server-care.service. Disable it manually." >&2
    fi
  }
  if care_is_on; then
    set_env NYX_SERVER_CARE_DOOR ./server-care/closed
    compose up -d --no-deps sovereign || echo "Check $ME status and run $ME start." >&2
  fi
}

care_on() (
  if [ ! -d /run/systemd/system ]; then
    echo "This needs a server that runs systemd." >&2
    return 1
  fi
  [ -f "$ENV_FILE" ] || { echo "Set Nyx up first." >&2; return 1; }
  care_files_are_safe || return 1
  if ! care_is_on; then
    cat <<'WORDS'

  NYX   ·   SERVER MANAGEMENT

  Read without confirmation
    Resource usage, updates, services, containers, logs, firewall
    status and SSH sign-ins. Your model provider may see private
    data in these results, including secrets missed by redaction.

  Require approval on a paired device for every change
    Install updates, restart services or Nyx containers, reclaim
    disk space, update Nyx, create a backup or schedule a reboot.

  This enables a restricted root service. It provides no shell,
  no engine socket and no access to change SSH, users or firewall
  rules. An approved update trusts the package and code sources.
  A compromised app could misrepresent an approval request.

  Audit access with nyx server-care log. Disable with nyx server-care off.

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
  if ! care_is_on; then trap care_cancel_setup EXIT; fi
  care_start
  if ! care_is_on; then
    set_env NYX_SERVER_CARE_DOOR "$CARE_STATE/door"
    care note "The owner turned server care on."
    echo "Connecting Nyx to the server management service…"
  fi
  if ! compose up -d --no-deps sovereign || ! wait_for_her ||
     ! compose exec -T sovereign node -e '
       const s = require("node:net").connect("/run/nyx-server-care/care.sock")
       s.setTimeout(15000, () => process.exit(1))
       let reply = ""
       s.on("connect", () => s.end(JSON.stringify({do:"status"})+"\n"))
       s.on("data", data => reply += data)
       s.on("error", () => process.exit(1))
       s.on("end", () => { try { process.exit(JSON.parse(reply).ok ? 0 : 1) } catch { process.exit(1) } })
     ' </dev/null; then
    echo "Could not verify the management socket. Check journalctl -u nyx-server-care, then retry $ME server-care on or disable with $ME server-care off." >&2
    return 1
  fi
  care_code
  trap - EXIT
  echo "Server care is on. Turn it off at any time with: $ME server-care off"
)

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
  echo "Server care is off, and device authorizations have been revoked. What happened stays in $CARE_LOG"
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
  echo "Devices authorized to approve changes:"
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
      echo "Read operations in $CARE_LOOKS"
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
