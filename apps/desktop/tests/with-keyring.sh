#!/usr/bin/env bash
# The installed Linux app pairs a computer. Give each run a separate, disposable Secret Service.
set -euo pipefail
home="$(mktemp -d)"
trap 'rm -rf -- "$home"' EXIT
export HOME="$home" XDG_DATA_HOME="$home/data" XDG_CONFIG_HOME="$home/config"
export XDG_RUNTIME_DIR="$home/run" XDG_CURRENT_DESKTOP=GNOME
unset GNOME_KEYRING_CONTROL GNOME_KEYRING_PID
mkdir -m 700 "$XDG_RUNTIME_DIR" "$XDG_DATA_HOME" "$XDG_CONFIG_HOME"
dbus-run-session -- bash -euo pipefail -c '
  head -c 32 /dev/urandom | base64 | gnome-keyring-daemon --unlock --components=secrets >/dev/null
  printf ready | timeout 15 secret-tool store --label="Nyx CI" nyx ci
  test "$(timeout 15 secret-tool lookup nyx ci)" = ready
  exec "$@"
' bash "$@"
