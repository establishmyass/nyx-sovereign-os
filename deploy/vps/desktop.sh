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
  local before
  [ -f "$ENV_FILE" ] || { echo "Set Nyx up first." >&2; return 1; }
  before="$(parts)"
  case "${1:-}" in
    on)
      echo "Building it. It has a whole office in it, so this takes a few minutes…"
      set_part desktop on
      if ! compose build --quiet desktop || ! compose up -d --no-deps desktop; then
        COMPOSE_PROFILES="$before"
        set_env COMPOSE_PROFILES "$before"
        echo "It doesn't start, so it stays as it was." >&2
        return 1
      fi
      echo "Her desktop is on. Open the app, Connections, Your computers, and let her use it. Turn it off at any time with: $ME desktop off"
      ;;
    off)
      compose --profile desktop rm -fs desktop >/dev/null 2>&1 || true
      set_part desktop off
      echo "Her desktop is off. Her files are where they were, and what its programs remember is kept for the next time."
      ;;
    '')
      if ! has_part desktop; then
        echo "Her desktop is off. It needs about 1.5 GB of free memory and 2 GB of disk. Turn it on with: $ME desktop on"
      elif docker ps --format '{{.Names}}' | grep -qx sovereign-desktop; then
        echo "Her desktop is on. You see it in the app, under Connections, Your computers."
      else
        echo "Her desktop should be on, but it doesn't run. This shows why: $ME logs desktop" >&2
        return 1
      fi
      ;;
    *)
      echo "Usage: $ME desktop [on|off]" >&2
      return 2
      ;;
  esac
}
