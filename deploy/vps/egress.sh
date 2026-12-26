# shellcheck shell=bash
# The way out: a router that everything of Nyx goes through to reach the internet. sovereignctl loads this file.
#
# It is off until the owner turns it on. Then docker-compose.egress.yml comes on top of docker-compose.yml: Nyx, her
# workspace and her browser leave the networks that lead to the internet, and only the router is left. It sends each
# site directly or through a proxy of the owner's, and when a proxy is down, what belongs to it stands still.

# While the owner turns it on, only this program knows it, so that a stop in the middle leaves everything as it was.
egress_is_on() { [ "${WAY_OUT_BEGINS:-}" = 1 ] || [ "$(read_env NYX_WAY_OUT)" = on ]; }
router() { compose exec -T egress /nyx-egress "$@"; }

# is_at_least <version> <version>
is_at_least() { [ "$(printf '%s\n' "$1" "$2" | sort -V | head -n 1)" = "$2" ]; }

# Docker 28 is the first that closes a network also to the server itself, and only a newer Compose can replace networks.
docker_is_new_enough() {
  local engine compose
  engine="$(docker version --format '{{.Server.Version}}' 2>/dev/null || echo 0)"
  compose="$(docker compose version --short 2>/dev/null | tr -d v || echo 0)"
  if is_at_least "$engine" 28.0.0 && is_at_least "${compose%%[-+]*}" 2.24.4; then return 0; fi
  echo "This needs Docker 28 and Docker Compose 2.24.4 or newer. This server has $engine and $compose. Update Docker, then run this again." >&2
  return 1
}

# Start only the router. Settings that it can't read stay as they are, and then nothing goes out.
egress_start() { compose up -d --wait --wait-timeout 60 egress >/dev/null; }

# Whether really nobody of hers is left in a network that leads out. Docker knows, and the setting only says what is wanted.
egress_is_closed() {
  local name network networks
  for name in sovereign-agent sovereign-workspace sovereign-browser-vault; do
    networks="$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' "$name" 2>/dev/null)" || continue
    for network in $networks; do
      case "$network" in *_egress_front | *_egress_app | *_egress_workspace | *_egress_browser) ;; *) return 1 ;; esac
    done
  done
}

# Whether the router has settings that it can't read. It never puts them aside by itself, because that would open every way.
egress_is_stuck() { case "$(router show)" in 'Nothing goes out'*) ;; *) return 1 ;; esac; }

ask_proxy() {
  local line choice what
  cat >/dev/tty <<'WORDS'

If you have a proxy, paste the line that your provider shows. It looks like one of these:
  host:port:user:password     user:password@host:port     socks5://user:password@host:port
It doesn't show while you paste it, and only the router keeps it. Without a proxy, press Enter. You can add one in the
app later, under Settings, Her way out.

WORDS
  while true; do
    printf 'Proxy: ' >/dev/tty
    read -rs line </dev/tty || return 0
    echo >/dev/tty
    [ -n "$line" ] || return 0
    printf '\nWhat goes through it?\n  1. The AI services that she uses\n  2. Those, and everything that she opens in her browser\n  3. Everything, also mail, chat apps and alerts\n' >/dev/tty
    what=''
    while [ -z "$what" ]; do
      printf 'A number from 1 to 3: ' >/dev/tty
      read -r choice </dev/tty || return 0
      case "$choice" in 1) what=ai ;; 2) what=browser ;; 3) what=all ;; esac
    done
    if printf '%s\n' "$line" | router begin "$what"; then return 0; fi
    echo "Try it again, or press Enter to go on without it." >/dev/tty
  done
}

egress_on() {
  [ -f "$ENV_FILE" ] || { echo "Set Nyx up first." >&2; return 1; }
  docker_is_new_enough || return 1
  WAY_OUT_BEGINS=1
  echo "Building the router. This takes a minute or two…"
  if ! compose build --quiet egress || ! egress_start || ! router begin; then
    echo "The router doesn't start, so nothing was changed." >&2
    return 1
  fi
  if has_terminal && [ -z "$(router ways)" ] && ! egress_is_stuck; then ask_proxy; fi
  set_env NYX_WAY_OUT on
  echo "Starting her again, so that everything goes through it…"
  start_her
  if ! egress_is_closed; then
    echo "Something of hers is still in a network that leads out, so the way out is NOT closed. Run this again: $ME egress on" >&2
    return 1
  fi
  echo "The way out is on. Turn it off at any time with: $ME egress off"
  egress_show
}

egress_off() {
  if egress_is_on; then
    set_env NYX_WAY_OUT off
    echo "Starting her again without it…"
    start_her
    docker rm -f sovereign-egress >/dev/null 2>&1 || true
    docker network rm sovereign_egress_front sovereign_egress_out sovereign_egress_app sovereign_egress_workspace sovereign_egress_browser >/dev/null 2>&1 || true
  fi
  echo "The way out is off. Everything goes out directly, with the address of this server. Your proxies are kept for the next time."
}

# Only for settings that the router can't read. They stay beside the new ones, and nothing goes out in between.
egress_reset() {
  if ! egress_is_on; then echo "The way out is off, so there is nothing to begin again." >&2; return 1; fi
  if ! egress_is_stuck; then echo "The settings are fine. Change them in the app, under Settings, Her way out." >&2; return 1; fi
  router reset || return 1
  egress_on
}

egress_show() {
  local seen way
  if ! egress_is_on; then
    echo "The way out is off. Everything goes out directly, with the address of this server. Turn it on with: $ME egress on"
    return 0
  fi
  if ! egress_is_closed; then echo "Something of hers is in a network that leads out, so the way out is NOT closed. Run this: $ME egress on"; fi
  router show || return 1
  echo
  echo "What a site sees:"
  for way in direct $(router ways); do
    if seen="$(router try "$way" 2>&1)"; then echo "  $way: $seen"; else echo "  $way: $seen"; fi
  done
}

egress() {
  case "${1:-}" in
    on) egress_on ;;
    off) egress_off ;;
    reset) egress_reset ;;
    '') egress_show ;;
    *)
      echo "Usage: $ME egress [on|off|reset]" >&2
      return 2
      ;;
  esac
}
