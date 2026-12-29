# shellcheck shell=bash
# Root runs package, firewall and systemd administration only. The account running
# builds and containers has no login, no sudo and no container service socket.
nyx_rootless() (
  local uid
  uid="$(id -u nyx-podman)" || exit 1
  [[ "$uid" =~ ^[1-9][0-9]*$ ]] || exit 1
  cd /var/lib/nyx-podman || exit 1
  exec /usr/sbin/runuser -u nyx-podman -- /usr/bin/env -i HOME=/var/lib/nyx-podman \
    USER=nyx-podman LOGNAME=nyx-podman PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" "$@"
)

# The single subordinate range allocated by useradd maps container IDs 1..65536.
nyx_mapped_id() {
  awk -F: -v uid="$2" '$1 == "nyx-podman" { n++; if ($2 >= 65536 && $3 >= 65536) mapped=$2+uid-1 }
    END { if (n != 1 || !mapped) exit 1; printf "%.0f\n", mapped }' "/etc/$1"
}

podman_prepare() {
  local uid config
  if [ ! -d /run/systemd/system ] || [ ! -f /sys/fs/cgroup/cgroup.controllers ]; then
    echo 'Rootless Podman needs systemd and cgroup v2. Use a full Ubuntu or Debian VPS.' >&2
    return 1
  fi
  if ! id nyx-podman >/dev/null 2>&1; then
    [ ! -e /var/lib/nyx-podman ] || { echo 'Existing /var/lib/nyx-podman has no matching account.' >&2; return 1; }
    useradd --create-home --home-dir /var/lib/nyx-podman --user-group --shell /usr/sbin/nologin \
      --comment 'Nyx rootless containers' nyx-podman
  fi
  uid="$(id -u nyx-podman)"
  if [[ ! "$uid" =~ ^[1-9][0-9]*$ ]] ||
     [ "$(getent passwd nyx-podman | cut -d: -f5-7)" != 'Nyx rootless containers:/var/lib/nyx-podman:/usr/sbin/nologin' ] ||
     [ "$(id -Gn nyx-podman)" != nyx-podman ] ||
     [ -L /var/lib/nyx-podman ] || [ "$(stat -c %u /var/lib/nyx-podman)" != "$uid" ]; then
    echo 'The existing nyx-podman account is not a dedicated Nyx service account. Stopping.' >&2
    return 1
  fi
  if ! nyx_mapped_id subuid 10001 >/dev/null || ! nyx_mapped_id subgid 10001 >/dev/null; then
    echo 'Allocate one range of at least 65536 subordinate IDs to nyx-podman in /etc/subuid and /etc/subgid.' >&2
    return 1
  fi
  nyx_rootless chmod 700 .
  # Delegate limits to this account only. Default user managers on some
  # distributions do not receive the CPU controller.
  local dropin="/etc/systemd/system/user@$uid.service.d"
  install -d -m 755 "$dropin"
  printf '[Service]\nDelegate=cpu memory pids\n' > "$dropin/nyx.conf"
  systemctl daemon-reload
  loginctl enable-linger nyx-podman
  systemctl start "user@$uid.service"
  # Debian 12 ships Podman 4.3 where containers-common defaults to CNI unless
  # netavark is selected explicitly. Pin netavark for the dedicated account only.
  nyx_rootless /usr/bin/python3 -I - <<'PY'
from pathlib import Path
cfg = Path.home() / '.config/containers/containers.conf'
if not cfg.exists():
    cfg.parent.mkdir(parents=True, exist_ok=True)
    cfg.write_text('[network]\nnetwork_backend = "netavark"\n')
PY
  # All containers except Caddy are restarted by the dedicated user manager.
  # Caddy inherits its exact three listening sockets from nyx-web.socket.
  config="$(nyx_rootless podman info --format json | /usr/bin/python3 -I -c '
import json,sys
host=json.load(sys.stdin)["host"]
print(str(host["security"]["rootless"]).lower(), host["networkBackend"], host["cgroupVersion"])' )" || return 1
  [ "$config" = 'true netavark v2' ] || {
    echo "Expected rootless Podman with Netavark and cgroup v2. Detected $config." >&2
    return 1
  }
  # Netavark < 1.9 leaves rootless bridge MACs unpinned after reboot; pin them as
  # soon as podman-restart restores containers, before socket-activated Caddy joins.
  nyx_rootless /usr/bin/python3 -I - "$SCRIPT_DIR/podman.py" <<'PY'
from pathlib import Path
import sys
path = sys.argv[1].replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%').replace('$', '$$')
dropin = Path.home() / '.config/systemd/user/podman-restart.service.d'
dropin.mkdir(parents=True, exist_ok=True)
(dropin / 'nyx.conf').write_text(f'[Service]\nExecStartPost=-/usr/bin/python3 -I "{path}" pin-bridges\n')
PY
  nyx_rootless systemctl --user daemon-reload
  nyx_rootless systemctl --user enable podman-restart.service
  # Stop all rootless containers before user@uid.service, dbus, and logind tear down.
  # On Podman 4.3 (Debian 12), killing container scopes directly causes conmon to
  # respawn --restart=always containers in a loop until the 90s shutdown timeout.
  local stop_unit=/etc/systemd/system/nyx-containers.service stop_tmp
  stop_tmp="$(mktemp /etc/systemd/system/.nyx-containers.XXXXXX)"
  cat > "$stop_tmp" <<EOF
[Unit]
Description=Stop Nyx rootless containers cleanly on shutdown
Requires=user@$uid.service
After=user@$uid.service dbus.service dbus-broker.service systemd-logind.service
Before=nyx-web.service

[Service]
Type=oneshot
RemainAfterExit=yes
User=nyx-podman
Group=nyx-podman
Environment=HOME=/var/lib/nyx-podman PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin XDG_RUNTIME_DIR=/run/user/$uid DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$uid/bus
ExecStart=/usr/bin/true
ExecStop=-/usr/bin/podman stop -t 10 --all

[Install]
WantedBy=multi-user.target
EOF
  chmod 0644 "$stop_tmp"
  mv -f "$stop_tmp" "$stop_unit"
  systemctl daemon-reload
  systemctl -q enable --now nyx-containers.service
  if ! nyx_rootless test -r "$SCRIPT_DIR/../../package.json" ||
     ! nyx_rootless test -r "$SCRIPT_DIR/Caddyfile.podman" ||
     ! nyx_rootless test -r "$SCRIPT_DIR/browser/seccomp.json" ||
     ! nyx_rootless test -x "$SCRIPT_DIR/server-care/closed"; then
    echo 'The nyx-podman account must read the public source and runtime files. Use the one-line installer under /opt/nyx.' >&2
    return 1
  fi
  if nyx_rootless test -w "$SCRIPT_DIR" || nyx_rootless test -w "$SCRIPT_DIR/sovereignctl" ||
     nyx_rootless test -r "$SCRIPT_DIR/.env"; then
    echo 'Keep the source tree root-owned and .env private (mode 600). Stopping.' >&2
    return 1
  fi
}

podman_compose() {
  local router=no
  if egress_is_on; then router=yes; fi
  /usr/bin/python3 -I "$SCRIPT_DIR/podman.py" "$router" "$@"
}
