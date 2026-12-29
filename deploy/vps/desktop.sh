# shellcheck shell=bash
# The desktop on this server: a container with a screen, an editor, an office and her files, and without a network.
# sovereignctl loads this file. It is off until the owner turns it on.

# Which parts of docker-compose.yml are on, as the owner wrote them down.
parts() { printf '%s' "${COMPOSE_PROFILES:-$(read_env COMPOSE_PROFILES)}" | tr -d '" '; }
has_part() { case ",$(parts)," in *,"$1",*) ;; *) return 1 ;; esac; }

# set_part <name> on|off: change only this one, and keep the others.
set_part() {
  local left
  left="$(parts | tr ',' '\n' | grep -vx "$1" | grep . | paste -sd, - || true)"
  if [ "$2" = on ]; then left="${left:+$left,}$1"; fi
  export COMPOSE_PROFILES="$left"
  set_env COMPOSE_PROFILES "$left"
}

desktop() {
  local before names
  [ -f "$ENV_FILE" ] || { echo "Set Nyx up first." >&2; return 1; }
  before="$(parts)"
  case "${1:-}" in
    on)
      echo "Building it. It has a whole office in it, so this takes a few minutes…"
      set_part desktop on
      if ! compose build --quiet desktop || ! compose up -d --no-deps desktop; then
        if ! [[ ",$before," == *,desktop,* ]]; then
          compose --profile desktop rm -fs desktop || echo "Could not remove the desktop. Check $ME status immediately." >&2
        fi
        COMPOSE_PROFILES="$before"
        set_env COMPOSE_PROFILES "$before"
        echo "It doesn't start, so it stays as it was." >&2
        return 1
      fi
      echo "Server desktop is on. Open Settings → Computers to enable access. Turn it off at any time with: $ME desktop off"
      ;;
    off)
      compose --profile desktop rm -fs desktop || {
        echo "Could not disable the desktop. Check $ME status." >&2
        return 1
      }
      set_part desktop off
      echo "Server desktop is off. Your workspace and app settings are preserved."
      ;;
    '')
      if ! has_part desktop; then
        echo "Server desktop is off. It needs about 1.5 GB of free memory and 2 GB of disk. Turn it on with: $ME desktop on"
      elif names="$(engine ps --format '{{.Names}}')" && grep -qx sovereign-desktop <<<"$names"; then
        echo "Server desktop is on. Open Settings → Computers to view it."
      else
        echo "Server desktop should be on, but it doesn't run. This shows why: $ME logs desktop" >&2
        return 1
      fi
      ;;
    *)
      echo "Usage: $ME desktop [on|off]" >&2
      return 2
      ;;
  esac
}

# Keep the browser profile volume when disabling this service. Only the Unix socket is shared.
browser() {
  local before names
  [ -f "$ENV_FILE" ] || { echo "Set Nyx up first." >&2; return 1; }
  before="$(parts)"
  case "${1:-}" in
    on)
      echo "Starting the isolated browser. A 4 GB server is recommended."
      # Use the same compose overlays as the server, including the egress router when enabled.
      set_part browser on
      if ! compose build --quiet browser-vault ||
         ! compose up -d --wait --wait-timeout 90 browser-vault ||
         { egress_is_on && ! egress_is_closed; }; then
        # Stop and remove it if it was off or the network is unsafe. A stopped
        # container with an automatic restart policy can return after reboot.
        if ! [[ ",$before," == *,browser,* ]] || { egress_is_on && ! egress_is_closed; }; then
          if ! compose --profile browser rm -fs browser-vault; then
            echo "Could not remove the browser. Check $ME status immediately." >&2
          fi
        fi
        COMPOSE_PROFILES="$before"
        set_env COMPOSE_PROFILES "$before"
        echo "Browser startup failed. Check network isolation and user namespace support before retrying." >&2
        return 1
      fi
      echo "Browser ready. Open Settings → Browser."
      ;;
    off)
      compose --profile browser rm -fs browser-vault || return 1
      set_part browser off
      echo "Browser off. Your browser profile is preserved."
      ;;
    '')
      if ! has_part browser; then
        echo "Browser off. Run $ME browser on to enable it."
      elif names="$(engine ps --format '{{.Names}}')" && grep -qx sovereign-browser-vault <<<"$names"; then
        echo "Browser container running. Open Settings → Browser."
      else
        echo "Browser unavailable. Check $ME logs browser-vault." >&2
        return 1
      fi
      ;;
    *)
      echo "Usage: $ME browser [on|off]" >&2
      return 2
      ;;
  esac
}
