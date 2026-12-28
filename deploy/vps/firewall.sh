# shellcheck shell=bash
# The firewall of the server that Nyx runs on. sovereignctl loads this file.
#
# Two things decide what the internet can reach, and both are looked after here:
#
# - ufw guards the programs on the server itself, such as SSH.
# - Docker opens the ports of its containers past ufw. So a rule in ufw can't close them, and Nyx opens hers only
#   while a domain is configured. Before that, her web server listens on the server itself and nowhere else.
#
# SSH always gets its rule before anything is switched on, for every port that SSH really uses. Rules that are already
# there stay.

WEB_COMMENT='Nyx web address'
SSH_COMMENT='SSH, kept open by Nyx'
DATA_VOLUME=sovereign_sovereign_data

engine() {
  if [ "${RUNTIME:-docker}" = podman ]; then nyx_rootless podman "$@"; else docker "$@"; fi
}

# Never interpolate a path supplied by the rootless user into a root service.
data_mount() {
  if [ "${RUNTIME:-docker}" = podman ]; then
    local path=/var/lib/nyx-podman/.local/share/containers/storage/volumes/sovereign_sovereign_data/_data
    [ -d "$path" ] && [ "$(realpath -e "$path")" = "$path" ] || return 1
    printf '%s' "$path"
  else
    docker volume inspect -f '{{.Mountpoint}}' "$DATA_VOLUME"
  fi
}

has_terminal() { (: </dev/tty) 2>/dev/null; }

# ask_which <question> <answer> <answer>: ask until one of the two is typed. An empty line is no answer.
ask_which() {
  local answer
  while true; do
    printf '%s ' "$1" >/dev/tty
    read -r answer </dev/tty || return 1
    case "${answer,,}" in
      "$2" | "$3")
        printf '%s' "${answer,,}"
        return 0
        ;;
      *) printf 'Please type %s or %s.\n' "$2" "$3" >/dev/tty ;;
    esac
  done
}

ask_yes() {
  local answer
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

# set_env <name> <value>: change one line of .env, or add it.
set_env() {
  [ -f "$ENV_FILE" ] || return 0
  if grep -q "^$1=" "$ENV_FILE"; then
    sed -i "s|^$1=.*|$1=$2|" "$ENV_FILE"
  else
    printf '%s=%s\n' "$1" "$2" >>"$ENV_FILE"
  fi
}
read_env() {
  if [ -f "$ENV_FILE" ]; then sed -n "s|^$1=||p" "$ENV_FILE" | tail -n 1; fi
}

# ── Her web address ──────────────────────────────────────────────────────────

# The domain that the owner set in the app or the setup, or the one from .env. Empty without one.
her_domain() {
  local folder domain=''
  folder="$(data_mount 2>/dev/null || true)"
  if [ -n "$folder" ] && [ -f "$folder/settings.json" ] && [ ! -L "$folder/settings.json" ] && [ -r "$folder/settings.json" ]; then
    # Only a plain name counts, because Nyx herself writes this file. It could also be endless or never answer.
    domain="$(timeout 5 dd if="$folder/settings.json" iflag=nofollow,nonblock bs=1000000 count=1 status=none 2>/dev/null | tr -d '\0' | sed -n 's/^  "domain": "\([a-z0-9.-]\{1,253\}\)",\{0,1\}$/\1/p' | sed -n 1p || true)"
  elif [ "$(id -u)" -ne 0 ] && is_running; then
    domain="$(compose exec -T sovereign node "$NYX_BIN" address 2>/dev/null </dev/null | sed -n 's|^https://||p')"
  fi
  if [ -z "$domain" ]; then domain="$(read_env SOVEREIGN_DOMAIN)"; fi
  # Wherever it comes from, a name that only this computer knows opens nothing to the internet.
  case "$domain" in *localhost* | http://* | agent.example.com) domain='' ;; esac
  printf '%s' "$domain"
}

# Open her web ports with a domain, and close them without one. Returns 0 when something changed.
set_web_ports() {
  local wanted='127.0.0.1:' current
  if [ -n "$(her_domain)" ]; then wanted=''; fi
  sync_web_rule "$wanted"
  [ -f "$ENV_FILE" ] || return 1
  current="$(read_env NYX_WEB_LISTEN)"
  if grep -q '^NYX_WEB_LISTEN=' "$ENV_FILE" && [ "$current" = "$wanted" ]; then return 1; fi
  set_env NYX_WEB_LISTEN "$wanted"
}

# Docker hands some connections to her web server through the server itself, for example over IPv6. Those need a rule.
sync_web_rule() {
  [ "$(id -u)" -eq 0 ] && ufw_is_on || return 0
  if [ -z "$1" ]; then
    # The same rule by the owner stays the owner's, so that it isn't taken away later.
    LC_ALL=C ufw show added | grep -E '^ufw allow 80,443/tcp' >/dev/null || LC_ALL=C ufw allow 80,443/tcp comment "$WEB_COMMENT" >/dev/null
  elif LC_ALL=C ufw show added | grep -F "allow 80,443/tcp comment '$WEB_COMMENT'" >/dev/null; then
    LC_ALL=C ufw delete allow 80,443/tcp >/dev/null
  fi
}

# A quoted ExecStart argument still expands systemd specifiers and environment variables.
unit_argument() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g; s/%/%%/g; s/\$/$$/g'
}

# The app sets the domain, but only the server can open ports. This has systemd do it as soon as the setting changes.
watch_domain() {
  local folder units=/etc/systemd/system
  [ "$(id -u)" -eq 0 ] && [ -d /run/systemd/system ] || return 0
  folder="$(data_mount 2>/dev/null)" || return 0
  cat >"$units/nyx-web-ports.service.new" <<EOF
[Unit]
Description=Apply Nyx domain access rules
After=network.target
StartLimitIntervalSec=60
StartLimitBurst=30

[Service]
Type=oneshot
ExecStart=/bin/bash "$(unit_argument "$SCRIPT_DIR/sovereignctl")" web-ports
EOF
  cat >"$units/nyx-web-ports.path.new" <<EOF
[Unit]
Description=Watch for changes to the Nyx domain

[Path]
PathChanged=$folder/settings.json

[Install]
WantedBy=multi-user.target
EOF
  if ! cmp -s "$units/nyx-web-ports.service.new" "$units/nyx-web-ports.service" || ! cmp -s "$units/nyx-web-ports.path.new" "$units/nyx-web-ports.path"; then
    mv "$units/nyx-web-ports.service.new" "$units/nyx-web-ports.service"
    mv "$units/nyx-web-ports.path.new" "$units/nyx-web-ports.path"
    systemctl daemon-reload
    systemctl enable -q nyx-web-ports.path
    systemctl restart nyx-web-ports.path
  else
    rm -f "$units/nyx-web-ports.service.new" "$units/nyx-web-ports.path.new"
  fi
}

# ── ufw ──────────────────────────────────────────────────────────────────────

# These read everything that ufw says, because it fails when "grep -q" stops listening early.
has_ufw() { command -v ufw >/dev/null 2>&1; }
ufw_is_on() { has_ufw && LC_ALL=C ufw status 2>/dev/null | grep '^Status: active' >/dev/null; }
ufw_closes_the_rest() { LC_ALL=C ufw status verbose 2>/dev/null | grep -E '^Default: (deny|reject) \(incoming\)' >/dev/null; }
has_ipv6() { [ -e /proc/net/if_inet6 ]; }
ufw_guards_ipv6() { ! has_ipv6 || grep -qE '^IPV6="?yes' /etc/default/ufw 2>/dev/null; }

# Every port that people get into this server by SSH with: the connection that the owner has now, what SSH listens on,
# and what its settings say.
ssh_ports() {
  # Not every server has all of these programs. One that is missing must not end the start of Nyx without a word.
  {
    printf '%s\n' "${SSH_CONNECTION:-}" | awk '{ print $4 }' || true
    ss -Hltnp 2>/dev/null | awk '/"(sshd|dropbear)[^"]*"/ { sub(/.*:/, "", $4); print $4 }' || true
    ss -Htnp state established 2>/dev/null | awk '/"(sshd|dropbear)[^"]*"/ { sub(/.*:/, "", $3); print $3 }' || true
    if [ -d /run/systemd/system ]; then
      systemctl show -p Listen ssh.socket sshd.socket 2>/dev/null | grep -oE '[0-9]+ \(Stream\)' | awk '{ print $1 }' || true
    fi
    # shellcheck disable=SC2230
    PATH="$PATH:/usr/sbin" sshd -T 2>/dev/null | awk '$1 == "port" { print $2 }' || true
  } | { grep -xE '[0-9]{1,5}' || true; } | sort -nu
}

# Does a rule in ufw already let this port in? Rules for one address only don't count.
ufw_lets_in() {
  local rules
  rules="$(LC_ALL=C ufw show added 2>/dev/null | grep -E '^ufw (allow|limit) ' | grep -v ' from ' || true)"
  if grep -qE "^ufw (allow|limit) (in )?$1(/tcp)?( |$)" <<<"$rules"; then return 0; fi
  [ "$1" = 22 ] && grep -qiE '^ufw (allow|limit) (in )?(OpenSSH|ssh)( |$)' <<<"$rules"
}
# Does a rule of the owner close it on purpose?
ufw_shuts_out() { LC_ALL=C ufw show added 2>/dev/null | grep -E "^ufw (deny|reject) (in )?$1(/tcp)?( |$)" >/dev/null; }
# Is there a rule of any kind that names the port? Then the owner has already decided about it.
ufw_knows() {
  if ufw_lets_in "$1"; then return 0; fi
  LC_ALL=C ufw show added 2>/dev/null | grep -E "^ufw .*[ ,]$1(/(tcp|udp)|,|:| |$)" >/dev/null
}

# Programs on the server that the internet reaches now and a new firewall would close: "8080/tcp nginx" on each line.
# SSH, Nyx and Docker aren't among them, and neither are the parts of the system that need no open port.
other_programs() {
  local known
  known=" $(ssh_ports | tr '\n' ' ')"
  ss -Hltunp 2>/dev/null | awk -v known="$known" '
    {
      address = $5; port = $5
      sub(/:[^:]*$/, "", address); sub(/.*:/, "", port)
      sub(/%.*/, "", address); gsub(/[][]/, "", address)
      if (address ~ /^127\./ || address == "::1" || address ~ /^::ffff:127\./) next
      name = "unknown program"
      if (match($0, /\(\("[^"]+"/)) name = substr($0, RSTART + 3, RLENGTH - 4)
      if ($1 == "tcp" && index(known, " " port " ") > 0) next
      if (name ~ /^(docker-proxy|dockerd|systemd-resolve|systemd-network|systemd-timesyn|dhclient|dhcpcd|chronyd|ntpd|avahi-daemon|NetworkManager|tailscaled)/) next
      # A program that talks to others from a passing port looks like this too.
      if ($1 == "udp" && port >= 32768 && name != "unknown program") next
      print port "/" $1 " " name
    }' | sort -u | sort -n | while read -r port name; do
    if ! ufw_knows "${port%/*}"; then echo "$port $name"; fi
  done
}

# Containers of others whose ports Docker opens to everybody: "8080 blog" on each line.
open_containers() {
  docker ps --format '{{.Names}}|{{.Ports}}' 2>/dev/null | while IFS='|' read -r name ports; do
    [[ "$name" == sovereign-* ]] && continue
    grep -oE '(0\.0\.0\.0|\[::\]|::):[0-9-]+->' <<<"$ports" | sed -E 's/.*:([0-9-]+)->/\1/' | sort -nu | while read -r port; do echo "$port $name"; done
  done || true
}

# Why ufw shouldn't be touched on this server. Empty when it can be.
other_firewall() {
  if [ -d /run/systemd/system ] && systemctl is-active -q firewalld 2>/dev/null; then
    echo "This server uses firewalld."
  elif ! has_ufw && dpkg -s netfilter-persistent 2>/dev/null | grep '^Status: install ok installed' >/dev/null; then
    echo "This server keeps its own iptables rules (netfilter-persistent), and ufw would replace them."
  elif ! has_ufw && ! command -v apt-get >/dev/null 2>&1; then
    echo "ufw can't be installed here."
  fi
}

list_ports() {
  local list
  list="$(tr '\n' ' ' | sed 's/ *$//; s/ /, /g')"
  if [[ "$list" == *,* ]]; then echo "ports $list"; else echo "port $list"; fi
}

# Only an existing Docker network identifies the clients of a local service.
allow_local_services() {
  # Rootless traffic has no privileged Docker bridge subnet to allow through ufw.
  [ "${RUNTIME:-docker}" != podman ] || return 0
  [ -f "$ENV_FILE" ] || return 0
  local ports subnet local_port
  ports="$(grep -v '^[[:space:]]*#' "$ENV_FILE" | grep -oE 'host\.docker\.internal:[0-9]+' | sed 's/.*://' | sort -nu || true)"
  [ -n "$ports" ] || return 0
  subnet="$(docker network inspect -f '{{range .IPAM.Config}}{{println .Subnet}}{{end}}' sovereign_sovereign_edge 2>/dev/null | grep -m 1 '\.' || true)"
  if ! [[ "$subnet" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/[0-9]{1,2}$ ]]; then
    echo 'No Nyx edge subnet yet. No local service ports were opened. Check the network and run nyx firewall on again.' >&2
    return 0
  fi
  for local_port in $ports; do
    LC_ALL=C ufw allow from "$subnet" to any port "$local_port" proto tcp comment 'Nyx uses this program' >/dev/null
  done
}

# Turn the firewall on, or complete it, if something is missing. Without a word it asks first. "install" doesn't ask,
# because the setup did, and "on" doesn't even mind that the owner said no before.
guard_server() {
  local agreed="${1:-}" was_on=false ssh others='' keep='' port name reason rule containers
  [ "$(id -u)" -eq 0 ] || return 0
  if [ "$(read_env NYX_FIREWALL)" = off ] && [ "$agreed" != on ]; then return 0; fi
  if ufw_is_on; then was_on=true; fi

  ssh="$(ssh_ports)"
  if [ "$was_on" = true ] && ufw_closes_the_rest && ufw_guards_ipv6; then
    # Already as it should be. The owner gets in with the rules that are there, so SSH needs none from here.
    if [ "$agreed" = on ]; then allow_local_services; fi
    echo "The firewall of this server is on, and your rules stay as they are."
    return 0
  fi

  reason="$(other_firewall)"
  if [ -n "$reason" ]; then
    printf '\nFirewall: %s I left it as it is. Let in only SSH, and ports 80 and 443 once a domain is configured.\n' "$reason"
    return 0
  fi
  if [ -z "$ssh" ]; then
    printf '\nFirewall: I can'\''t tell which port you use for SSH, so I left it off rather than lock you out. Sign in with SSH and run: %s firewall on\n' "$ME"
    return 0
  fi
  for port in $ssh; do
    if ufw_shuts_out "$port" && ! ufw_lets_in "$port"; then
      if [ "$was_on" = true ] && [ "$port" != "$(awk '{ print $4 }' <<<"${SSH_CONNECTION:-}")" ]; then
        # Closed by the owner, and working like that. So it stays closed.
        ssh="$(grep -vx "$port" <<<"$ssh" || true)"
        continue
      fi
      printf '\nFirewall: a rule of yours in ufw closes port %s, which SSH uses. I left the firewall as it is rather than lock you out. Delete that rule with "ufw delete deny %s", and run: %s firewall on\n' "$port" "$port" "$ME"
      return 0
    fi
  done
  others="$(other_programs)"

  echo
  echo "Firewall"
  if [ "$was_on" = true ]; then
    echo "ufw is on, but it leaves more open than it should. This closes the rest. Only this stays reachable from outside:"
  else
    echo "The firewall of this server is off. This turns on ufw. Then only this stays reachable from outside, over IPv4 and IPv6:"
  fi
  if [ -n "$ssh" ]; then echo "  - SSH, $(list_ports <<<"$ssh")"; fi
  if [ -n "$(her_domain)" ]; then
    echo "  - web access, ports 80 and 443"
  else
    echo "  - no public Nyx services. Ports 80 and 443 open by themselves once a domain is configured."
  fi
  if has_ufw && LC_ALL=C ufw show added 2>/dev/null | grep -E '^ufw (allow|limit) ' >/dev/null; then echo "  - what your own rules in ufw allow. They all stay."; fi
  containers="$(open_containers | sed -E 's/^([^ ]+) (.*)/\2 (port \1)/' | paste -sd ',' - | sed 's/,/, /g')"
  if [ -n "$containers" ]; then echo "  - other containers: $containers. Docker opens those past ufw, so ufw can't close them."; fi
  if [ -n "$others" ]; then
    echo "These other programs can be reached from outside now:"
    sed 's/^/  - /' <<<"$others"
  fi

  if [ -z "$agreed" ] && has_terminal && ! ask_yes "Go on with the firewall?"; then
    if [ "$was_on" = false ]; then set_env NYX_FIREWALL off; fi
    echo "Nothing was changed. You can do it later with: $ME firewall on"
    return 0
  fi
  if [ -n "$others" ]; then
    if has_terminal && [ "${NYX_YES:-}" != 1 ]; then
      keep="$(ask_which "Close them, or keep them open? [close/keep]" close keep)" || keep=keep
    else
      keep=keep
      echo "Nobody is here to ask, so they stay open."
    fi
  fi

  if ! has_ufw; then
    echo "Installing ufw…"
    DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 -qq update >/dev/null </dev/null || true
    if DEBIAN_FRONTEND=noninteractive apt-get -s install ufw 2>/dev/null </dev/null | grep '^Remv ' >/dev/null; then
      echo "Installing ufw would remove another package of this server, so I left the firewall off."
      return 0
    fi
    if ! DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 -qq install -y ufw >/dev/null </dev/null || ! has_ufw; then
      echo "ufw couldn't be installed, so the firewall is still off. Try again with: $ME firewall on" >&2
      return 0
    fi
  fi

  if has_ipv6 && ! ufw_guards_ipv6; then
    sed -i 's/^IPV6=.*/IPV6=yes/' /etc/default/ufw
    # The rules from before count for IPv4 only. The same ones once more give them their part for IPv6.
    LC_ALL=C ufw show added | grep -E '^ufw ' | while read -r rule; do xargs env LC_ALL=C <<<"$rule" >/dev/null 2>&1 || true; done || true
  fi
  if ! has_ipv6 && grep -qE '^IPV6="?yes' /etc/default/ufw; then sed -i 's/^IPV6=.*/IPV6=no/' /etc/default/ufw; fi

  # SSH first, and in front of every other rule, so that none of them can shut it out.
  for port in $ssh; do
    if ! ufw_lets_in "$port" && ! LC_ALL=C ufw prepend allow "$port/tcp" comment "$SSH_COMMENT" >/dev/null; then
      echo "The rule for SSH on port $port failed, so I changed nothing else." >&2
      return 0
    fi
  done
  if [ "$keep" = keep ]; then
    while read -r port name; do
      [ -n "$port" ] && LC_ALL=C ufw allow "$port" comment "$name, open before Nyx came" >/dev/null
    done <<<"$others"
  fi
  # Programs on the server that .env has her use, such as a model without Docker.
  allow_local_services
  LC_ALL=C ufw default deny incoming >/dev/null
  if [ "$was_on" = true ]; then LC_ALL=C ufw reload >/dev/null; else LC_ALL=C ufw --force enable >/dev/null || true; fi

  # Trust what is there, not what was asked for.
  for port in $ssh; do
    if ! ufw_is_on || ! ufw_lets_in "$port"; then
      LC_ALL=C ufw disable >/dev/null || true
      echo "The firewall didn't come up the way it should, so I turned it off again. Nothing is locked." >&2
      return 0
    fi
  done
  if [ "$(read_env NYX_FIREWALL)" = off ]; then set_env NYX_FIREWALL on; fi
  echo "The firewall is on. Keep this window open, and sign in from a second one to be sure that it lets you in."
  echo "If it doesn't, this turns it off again: ufw disable"
}

# ── What is open ─────────────────────────────────────────────────────────────

# Shows what the internet reaches on this server. Returns 1 when the firewall doesn't guard it.
show_open() {
  local domain is_guarded=true rules line port name
  if [ "$(id -u)" -ne 0 ]; then
    echo "What is open can only be read as root: sudo $ME firewall"
    return 0
  fi
  domain="$(her_domain)"
  echo "What the internet can reach on this server"
  if ufw_is_on && ufw_closes_the_rest; then
    if ufw_guards_ipv6; then
      echo "  Firewall       on (ufw). It closes everything that isn't listed here$(if has_ipv6; then echo ', over IPv6 too'; fi)."
    else
      is_guarded=false
      echo "  Firewall       on (ufw), but NOT for IPv6. Fix it with: $ME firewall on"
    fi
  elif ufw_is_on; then
    is_guarded=false
    echo "  Firewall       on (ufw), but it lets everything in that no rule closes. Fix it with: $ME firewall on"
  elif [ -n "$(other_firewall)" ]; then
    echo "  Firewall       $(other_firewall) I can't say what it lets in."
  else
    is_guarded=false
    echo "  Firewall       OFF. Turn it on with: $ME firewall on"
  fi

  ssh_ports | while read -r port; do
    if ! ufw_is_on || ! ufw_closes_the_rest || ufw_lets_in "$port"; then line=open
    elif ufw_knows "$port"; then line="only as your own rules say"
    else line="closed by ufw"; fi
    printf '  %-14s %s, port %s\n' SSH "$line" "$port"
  done
  if [ "${RUNTIME:-docker}" = podman ]; then
    line=''
    if systemctl is-active -q nyx-web.socket && grep -qs '^ListenStream=443$' /etc/systemd/system/nyx-web.socket; then line=open; fi
  else
    line="$(docker port sovereign-caddy 2>/dev/null | grep -E '^(80|443)/tcp' | grep -v '127\.0\.0\.1' || true)"
  fi
  if [ -n "$line" ]; then
    echo "  Nyx            open, ports 80 and 443$([ -z "$domain" ] || echo ", at https://$domain")"
    if [ -z "$domain" ]; then echo "                 No domain is configured, so these can be closed. That happens with: $ME start"; fi
  elif [ -n "$domain" ]; then
    echo "  Nyx            closed, although the domain is $domain. Open it with: $ME start"
  else
    echo "  Nyx            closed, until a domain is configured. Set one with: $ME setup domain"
  fi
  open_containers | while read -r port name; do printf '  %-14s open, the container "%s". Docker opens it past ufw, so ufw can'\''t close it.\n' "Port $port" "$name"; done
  if ufw_is_on; then
    rules="$(LC_ALL=C ufw show added | grep '^ufw ' | grep -vF -e "$SSH_COMMENT" -e "$WEB_COMMENT" || true)"
    if [ -n "$rules" ]; then
      echo "  Other rules in ufw:"
      sed 's/^/    /' <<<"$rules"
    fi
  else
    other_programs | while read -r port name; do printf '  %-14s open, %s\n' "Port $port" "$name"; done
  fi
  echo "Your provider may have a firewall of its own in front of the server. This can't see it."
  [ "$is_guarded" = true ]
}
