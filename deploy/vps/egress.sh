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
  # The native rootless runner verifies internal Netavark bridges before use.
  [ "${RUNTIME:-docker}" != podman ] || return 0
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
    if [ "$name" = sovereign-browser-vault ] && ! has_part browser && ! engine inspect "$name" >/dev/null 2>&1; then continue; fi
    networks="$(engine inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' "$name" 2>/dev/null)" || return 1
    [ -n "$networks" ] || return 1
    for network in $networks; do
      case "$network" in *_egress_front | *_egress_app | *_egress_workspace | *_egress_browser) ;; *) return 1 ;; esac
    done
  done
}

# Whether the router has settings that it can't read. It never puts them aside by itself, because that would open every way.
egress_is_stuck() { case "$(router show)" in 'Nothing goes out'*) ;; *) return 1 ;; esac; }

# A password only travels from the terminal to the router over stdin.
ask_proxy() (
  set +x
  local host port user password choice kind what confirm
  local bold='' dim='' reset=''
  if [[ ${TERM:-dumb} != dumb && -z ${NO_COLOR+x} ]]; then
    bold=$'\033[1;36m' dim=$'\033[2m' reset=$'\033[0m'
  fi
  exec </dev/tty >/dev/tty
  printf '\n%s  Nyx   /   Network and proxies%s\n' "$bold" "$reset"
  printf '  1  HTTP       2  HTTPS       3  SOCKS5\n  0  Direct access (configure later in Settings)\n'
  while true; do
    printf '\n%s  1 / 3   Connection%s\n' "$bold" "$reset"
    read -r -p '  Protocol [1-3, 0 to skip]  ' choice || return 1
    case "$choice" in
      0) return 0 ;; 1) kind=http ;; 2) kind=https ;; 3) kind=socks5 ;;
      *) echo '  Choose 1, 2, 3 or 0.'; continue ;;
    esac
    read -r -p '  Host or IP                 ' host || return 1
    if [[ ! "$host" =~ ^[A-Za-z0-9.:-]+$ ]]; then echo '  Enter a host only, without credentials or a scheme.'; continue; fi
    while true; do
      read -r -p '  Port                       ' port || return 1
      if [[ "$port" =~ ^[0-9]{1,5}$ ]] && (( 10#$port >= 1 && 10#$port <= 65535 )); then break; fi
      echo '  Port must be between 1 and 65535.'
    done
    printf '\n%s  2 / 3   Authentication%s\n' "$bold" "$reset"
    IFS= read -rs -p '  Username (hidden, optional) ' user || return 1
    printf '\n'
    password=''
    if [[ -n "$user" ]]; then
      IFS= read -rs -p '  Password (hidden)           ' password || return 1
      printf '\n'
    fi
    printf '\n%s  3 / 3   Routing%s\n' "$bold" "$reset"
    echo '  1  AI services     2  AI and browser     3  All traffic'
    while true; do
      read -r -p '  Route [1-3]                ' choice || return 1
      case "$choice" in 1) what=ai; break ;; 2) what=browser; break ;; 3) what=all; break ;; esac
    done
    printf '  %s%s • %s • port %s%s\n' "$dim" "$kind" "$host" "$port" "$reset"
    read -r -p '  Save [y], edit [e] or cancel [q]? ' confirm || return 1
    case "$confirm" in
      [yY]) if printf '%s\n' "$kind" "$host" "$port" "$user" "$password" | router begin "$what" --fields; then return 0; fi
            echo '  Could not save the proxy. Check the fields and try again.' ;;
      [eE]) continue ;;
      *) echo '  Cancelled. Routing was not enabled.'; return 1 ;;
    esac
  done
)

egress_on() {
  [ -f "$ENV_FILE" ] || { echo "Set Nyx up first." >&2; return 1; }
  docker_is_new_enough || return 1
  # If setup is cancelled before activation, remove only a newly created
  # router container. Its private volume remains available for a retry.
  if [ "${RUNTIME:-docker}" = podman ] && ! egress_is_on; then
    trap 'engine rm -f --ignore sovereign-egress >/dev/null 2>&1 || true' EXIT
  fi
  WAY_OUT_BEGINS=1
  echo "Building the router. This takes a minute or two…"
  if ! compose build --quiet egress || ! egress_start || ! router begin; then
    echo "The router doesn't start, so nothing was changed." >&2
    return 1
  fi
  if has_terminal && [ -z "$(router ways)" ] && ! egress_is_stuck; then ask_proxy || return 1; fi
  if [ "${RUNTIME:-docker}" = podman ]; then
    # Once the setting is persisted an interrupted switch must not leave
    # direct-access containers with an automatic restart policy behind.
    engine stop --ignore sovereign-agent sovereign-workspace sovereign-browser-vault >/dev/null || return 1
    engine rm --ignore sovereign-agent sovereign-workspace sovereign-browser-vault >/dev/null || return 1
  fi
  set_env NYX_WAY_OUT on
  trap - EXIT
  echo "Restarting Nyx with the network router…"
  start_her
  if ! egress_is_closed; then
    echo "A container still has direct network access, so the way out is NOT closed. Run this again: $ME egress on" >&2
    return 1
  fi
  echo "The way out is on. Turn it off at any time with: $ME egress off"
  egress_show
}

egress_off() {
  if egress_is_on; then
    set_env NYX_WAY_OUT off
    echo "Restoring direct network access…"
    start_her
    engine rm -f sovereign-egress >/dev/null 2>&1 || true
    engine network rm sovereign_egress_front sovereign_egress_out sovereign_egress_app sovereign_egress_workspace sovereign_egress_browser >/dev/null 2>&1 || true
  fi
  echo "The way out is off. Dedicated routes pause. Other traffic goes out with the address of this server. Your proxies are kept for the next time."
}

# Only for settings that the router can't read. They stay beside the new ones, and nothing goes out in between.
egress_reset() {
  if ! egress_is_on; then echo "The way out is off, so there is nothing to begin again." >&2; return 1; fi
  if ! egress_is_stuck; then echo "The settings are fine. Change them in the app, under Settings → Network." >&2; return 1; fi
  router reset || return 1
  egress_on
}

egress_show() {
  local seen way
  if ! egress_is_on; then
    echo "The way out is off. Dedicated routes pause. Other traffic goes out with the address of this server. Turn it on with: $ME egress on"
    return 0
  fi
  if ! egress_is_closed; then echo "A container has direct network access, so the way out is NOT closed. Run this: $ME egress on"; fi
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
