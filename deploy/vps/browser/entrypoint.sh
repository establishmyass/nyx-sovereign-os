#!/usr/bin/env bash
set -euo pipefail

export DISPLAY=:99
PROFILE_DIR="${BROWSER_PROFILE_DIR:-/data/browser-profile}"
RESOLUTION="${BROWSER_RESOLUTION:-1440x900x24}"
CDP_PORT="${BROWSER_CDP_PORT:-9222}"
CHROMIUM_PORT=9223
NOVNC_PORT="${BROWSER_NOVNC_PORT:-6080}"

mkdir -p "$PROFILE_DIR"

# After a crash or an update these say that the screen and the profile are still in use by a container that is gone.
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99 "$PROFILE_DIR"/Singleton*

Xvfb "$DISPLAY" -screen 0 "$RESOLUTION" -nolisten tcp &
XVFB_PID=$!

# Wait briefly for Xvfb socket before launching VNC and Chromium.
for _ in $(seq 1 20); do
  if [ -e /tmp/.X11-unix/X99 ]; then
    break
  fi
  sleep 0.25
done

if [ -n "${VNC_PASSWORD:-}" ]; then
  mkdir -p "$HOME/.vnc"
  x11vnc -storepasswd "$VNC_PASSWORD" "$HOME/.vnc/passwd" >/dev/null
  VNC_AUTH_ARGS=(-rfbauth "$HOME/.vnc/passwd")
else
  VNC_AUTH_ARGS=(-nopw)
fi

x11vnc -display "$DISPLAY" -forever -shared -localhost -rfbport 5900 "${VNC_AUTH_ARGS[@]}" &
VNC_PID=$!

websockify --web=/usr/share/novnc/ "0.0.0.0:${NOVNC_PORT}" 127.0.0.1:5900 &
NOVNC_PID=$!

# Chromium takes commands only from its own computer, so this passes them on to the internal network.
socat "TCP-LISTEN:${CDP_PORT},fork,reuseaddr" "TCP:127.0.0.1:${CHROMIUM_PORT}" &
CDP_PID=$!

SANDBOX_ARGS=()
if ! unshare --user true 2>/dev/null; then
  if [ "${BROWSER_ALLOW_NO_SANDBOX:-false}" != "true" ]; then
    echo "This server doesn't let Chromium lock its pages in, so the browser stays off. Nyx works without it." >&2
    echo "Allow user namespaces on the server, or set BROWSER_ALLOW_NO_SANDBOX=true in .env to go without that protection." >&2
    exec sleep infinity
  fi
  SANDBOX_ARGS=(--no-sandbox)
fi

chromium "${SANDBOX_ARGS[@]}" \
  --user-data-dir="$PROFILE_DIR" \
  --no-first-run \
  --no-default-browser-check \
  --disable-dev-shm-usage \
  --disable-gpu \
  --remote-debugging-port="$CHROMIUM_PORT" \
  about:blank &
CHROME_PID=$!

cleanup() {
  kill "$CHROME_PID" "$CDP_PID" "$NOVNC_PID" "$VNC_PID" "$XVFB_PID" 2>/dev/null || true
}
trap cleanup TERM INT EXIT

wait -n "$CHROME_PID" "$CDP_PID" "$NOVNC_PID" "$VNC_PID" "$XVFB_PID"
