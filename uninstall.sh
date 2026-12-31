#!/usr/bin/env bash
#
# Removes Nyx from a Linux VPS (rootless Podman, legacy Docker, partial installs,
# or standalone systemd mode):
#
#   curl -fsSL https://raw.githubusercontent.com/establishmyass/nyx-sovereign-os/main/uninstall.sh | bash
#
# Interactive by default: lets you save a verified encrypted backup before removal
# (for intact /opt/nyx installations) or purge everything cleanly.
# Never removes SSH access, unrelated containers/images, or shared host packages.
# Optional overrides before bash: NYX_UNINSTALL_MODE=backup|purge.

# Everything is in functions, so that a download that breaks off in the middle does nothing.

nyx_un_fail() {
  printf 'Nyx: %s\n' "$*" >&2
  exit 1
}

nyx_un_has_terminal() { (: </dev/tty) 2>/dev/null; }

nyx_un_no_mounts() {
  awk -v dir="$1" '$5 == dir || index($5, dir "/") == 1 {bad=1} END {exit bad}' /proc/self/mountinfo ||
    nyx_un_fail "Unmount volumes below $1 first."
}

nyx_un_root_owned_safe() {
  local path="$1"
  [[ -e "$path" && ! -L "$path" && $(realpath -e "$path") == "$path" && $(stat -c %u "$path") == 0 ]] || return 1
  [[ -z $(find "$path" -maxdepth 0 -perm /022 -print) ]] || return 1
}

nyx_un_podman() (
  local uid
  uid="$(id -u nyx-podman)" || exit 1
  [[ "$uid" =~ ^[1-9][0-9]*$ ]] || exit 1
  cd /var/lib/nyx-podman || exit 1
  exec /usr/sbin/runuser -u nyx-podman -- /usr/bin/env -i HOME=/var/lib/nyx-podman \
    USER=nyx-podman LOGNAME=nyx-podman PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" /usr/bin/podman "$@"
)

nyx_un_docker() {
  env -u DOCKER_HOST -u DOCKER_CONTEXT -u DOCKER_CONFIG -u DOCKER_TLS_VERIFY -u DOCKER_CERT_PATH \
    DOCKER_HOST=unix:///var/run/docker.sock docker "$@"
}

# Check whether an intact standard /opt/nyx installation can run its own verified remover
# (which supports both verified encrypted backup-before-uninstall and full purge).
nyx_un_can_delegate() {
  local repo=/opt/nyx vps=/opt/nyx/deploy/vps wrapper=/usr/local/bin/nyx path
  for path in "$repo" "$repo/deploy" "$vps" "$vps/uninstall.sh" "$vps/sovereignctl" "$vps/recovery.sh" "$vps/.env" "$wrapper"; do
    nyx_un_root_owned_safe "$path" || return 1
  done
  grep -Fxq 'exec bash /opt/nyx/deploy/vps/sovereignctl "$@"' "$wrapper" || return 1
  [[ -f "$repo/install.sh" && -f "$vps/docker-compose.yml" ]] || return 1
}

# Fallback removal for partial/interrupted /opt/nyx installs, orphaned Nyx resources,
# or standalone systemd installations where `nyx uninstall` is unavailable.
nyx_un_cleanup_fallback() {
  local mode="${1:-}"
  local repo=/opt/nyx home=/var/lib/nyx-podman system=/etc/systemd/system wrapper=/usr/local/bin/nyx
  local has_podman=no has_docker=no has_systemd_app=no has_repo=no has_units=no has_care=no has_wrapper=no
  local uid='' unit name answer
  local units=() docker_containers=() docker_volumes=() docker_networks=() docker_images=()

  if [[ "$mode" == backup ]]; then
    nyx_un_fail 'Backup-before-uninstall requires an intact /opt/nyx installation. Save your data manually, then run with NYX_UNINSTALL_MODE=purge.'
  fi
  if [[ -n "$mode" && "$mode" != purge ]]; then
    nyx_un_fail 'Usage: NYX_UNINSTALL_MODE=purge|backup'
  fi

  if id nyx-podman >/dev/null 2>&1; then
    uid="$(id -u nyx-podman)"
    if [[ $uid =~ ^[1-9][0-9]*$ && $(id -Gn nyx-podman) == nyx-podman &&
          $(getent passwd nyx-podman | cut -d: -f5-7) == "Nyx rootless containers:$home:/usr/sbin/nologin" ]]; then
      if [[ -e "$home" ]]; then
        [[ ! -L "$home" && $(realpath -e "$home") == "$home" && $(stat -c %u "$home") == "$uid" ]] ||
          nyx_un_fail "Unexpected nyx-podman home directory: $home"
      fi
      has_podman=yes
    else
      nyx_un_fail 'Existing nyx-podman account is not a dedicated Nyx service account. Refusing automatic removal.'
    fi
  fi

  if command -v docker >/dev/null 2>&1 && nyx_un_docker info >/dev/null 2>&1; then
    local project=com.docker.compose.project=sovereign
    while IFS= read -r name; do
      [[ -n "$name" ]] || continue
      [[ $name =~ ^sovereign-(agent|workspace|offline|browser-vault|desktop|egress|caddy|tailscale)$ ]] || continue
      docker_containers+=("$name")
    done < <(nyx_un_docker ps -a --filter "label=$project" --format '{{.Names}}' 2>/dev/null || true)
    while IFS= read -r name; do
      [[ -n "$name" ]] || continue
      [[ $name =~ ^sovereign_(sovereign_data|workspace|workspace_state|workspace_door|offline_door|browser_door|browser_profile|desktop_door|desktop_settings|caddy_data|caddy_config|tailscale_state|egress_settings|egress_door)$ ]] || continue
      docker_volumes+=("$name")
    done < <(nyx_un_docker volume ls --filter "label=$project" --format '{{.Name}}' 2>/dev/null || true)
    while IFS= read -r name; do
      [[ -n "$name" ]] || continue
      [[ $name =~ ^sovereign_(default|sovereign_internal|sovereign_edge|workspace|browser|egress_[a-z_]+)$ ]] || continue
      docker_networks+=("$name")
    done < <(nyx_un_docker network ls --filter "label=$project" --format '{{.Name}}' 2>/dev/null || true)
    while IFS= read -r name; do
      [[ -n "$name" ]] || continue
      [[ $name =~ ^sovereign[-_](sovereign|workspace|offline|browser-vault|desktop|egress):latest$ ]] || continue
      docker_images+=("$name")
    done < <(nyx_un_docker image ls --filter "label=$project" --format '{{.Repository}}:{{.Tag}}' 2>/dev/null || true)
    if (( ${#docker_containers[@]} || ${#docker_volumes[@]} || ${#docker_networks[@]} || ${#docker_images[@]} )); then
      has_docker=yes
    fi
  fi

  for unit in nyx-web-ports.path nyx-web-ports.service nyx-server-care.service nyx-web.socket nyx-web.service nyx-containers.service nyx-care-reboot.timer nyx-care-reboot.service; do
    if [[ -f "$system/$unit" ]]; then
      units+=("$unit")
      has_units=yes
    fi
  done

  if [[ -f "$system/sovereign.service" || -d /opt/sovereign || -d /etc/sovereign || -d /var/lib/sovereign ]]; then
    has_systemd_app=yes
  fi
  if [[ -e "$repo" ]]; then
    nyx_un_root_owned_safe "$repo" || nyx_un_fail "Unverified directory: $repo"
    has_repo=yes
  fi
  if [[ -e /var/lib/nyx-server-care || -e /var/log/nyx-server-care.log || -e /var/log/nyx-server-care-looks.log ]]; then
    has_care=yes
  fi
  if [[ -f "$wrapper" && ! -L "$wrapper" ]] && grep -q 'deploy/vps/sovereignctl' "$wrapper" 2>/dev/null; then
    has_wrapper=yes
  fi

  if [[ "$has_podman" == no && "$has_docker" == no && "$has_systemd_app" == no && "$has_repo" == no &&
        "$has_units" == no && "$has_care" == no && "$has_wrapper" == no ]]; then
    printf 'No Nyx installation found on this server. Nothing was changed.\n'
    return 0
  fi

  if [[ "$has_repo" == yes ]]; then nyx_un_no_mounts "$repo"; fi
  if [[ -d /var/lib/nyx-server-care ]]; then nyx_un_no_mounts /var/lib/nyx-server-care; fi
  if [[ "$has_podman" == yes && -d "$home" ]]; then nyx_un_no_mounts "$home"; fi
  if [[ "$has_systemd_app" == yes ]]; then
    [[ ! -d /opt/sovereign ]] || nyx_un_no_mounts /opt/sovereign
    [[ ! -d /var/lib/sovereign ]] || nyx_un_no_mounts /var/lib/sovereign
  fi

  printf '\nNyx · One-Line Uninstall (purge)\n'
  if [[ "$has_repo" == yes ]]; then printf '  Source and backups: %s\n' "$repo"; fi
  if [[ "$has_podman" == yes ]]; then printf '  Rootless Podman account and entire store: nyx-podman (%s)\n' "$home"; fi
  if [[ "$has_docker" == yes ]]; then
    printf '  Legacy Docker containers: %s\n' "${docker_containers[*]:-none}"
    printf '  Legacy Docker volumes: %s\n' "${docker_volumes[*]:-none}"
  fi
  if [[ "$has_units" == yes ]]; then printf '  Systemd units: %s\n' "${units[*]}"; fi
  if [[ "$has_systemd_app" == yes ]]; then
    printf '  Standalone systemd service: sovereign.service, /opt/sovereign, /etc/sovereign, /var/lib/sovereign\n'
  fi
  if [[ "$has_care" == yes ]]; then printf '  Server-care state and logs: /var/lib/nyx-server-care\n'; fi
  if [[ "$has_wrapper" == yes ]]; then printf '  Command wrapper: %s\n' "$wrapper"; fi
  printf '  Recovery key (if present): /root/.config/nyx/server.agekey\n'
  printf '  Shared host packages (podman, docker, ufw, git) and SSH rules stay untouched.\n\n'

  if [[ "${NYX_YES:-}" == 1 && "$mode" == purge ]]; then
    :
  else
    nyx_un_has_terminal || nyx_un_fail 'Run in a terminal to confirm, or set NYX_YES=1 NYX_UNINSTALL_MODE=purge.'
    printf 'Type PURGE to permanently delete these Nyx resources, or Enter to cancel: ' >/dev/tty
    read -r answer </dev/tty || nyx_un_fail 'Cancelled.'
    [[ "$answer" == PURGE ]] || nyx_un_fail 'Cancelled.'
  fi

  cd /
  if [[ -d /run ]]; then
    exec 9>/run/nyx-web-ports.lock
    flock -n 9 || nyx_un_fail 'Another Nyx operation is active.'
  fi

  if [[ -d /run/systemd/system ]]; then
    local jobs
    jobs="$(systemctl list-units --no-legend --state=active,activating 'nyx-care-job-*.service' nyx-care-reboot.service 2>/dev/null || true)"
    [[ -z "$jobs" ]] || nyx_un_fail 'Wait for server management tasks to finish.'
  fi
  for unit in "${units[@]}"; do
    if [[ -d /run/systemd/system ]]; then
      systemctl stop "$unit" 2>/dev/null || true
      case "$unit" in *.path|*.socket|*.timer|nyx-server-care.service|nyx-containers.service) systemctl disable "$unit" 2>/dev/null || true ;; esac
    fi
    rm -f -- "$system/$unit"
  done

  if [[ "$has_podman" == yes ]]; then
    if command -v podman >/dev/null 2>&1; then
      local p_containers=() p_volumes=()
      while IFS= read -r name; do [[ -n "$name" ]] && p_containers+=("$name"); done < <(nyx_un_podman ps -a --format '{{.Names}}' 2>/dev/null || true)
      if (( ${#p_containers[@]} )); then
        nyx_un_podman stop "${p_containers[@]}" 2>/dev/null || true
        nyx_un_podman rm -f "${p_containers[@]}" 2>/dev/null || true
      fi
      while IFS= read -r name; do [[ -n "$name" ]] && p_volumes+=("$name"); done < <(nyx_un_podman volume ls --format '{{.Name}}' 2>/dev/null || true)
      if (( ${#p_volumes[@]} )); then
        nyx_un_podman volume rm -f "${p_volumes[@]}" 2>/dev/null || true
      fi
      nyx_un_podman system migrate 2>/dev/null || true
    fi
    if [[ -d /run/systemd/system ]]; then
      loginctl disable-linger nyx-podman 2>/dev/null || true
      systemctl stop "user@$uid.service" 2>/dev/null || true
    fi
    local dropin="$system/user@$uid.service.d"
    if [[ -d "$dropin" && ! -L "$dropin" ]]; then
      rm -f -- "$dropin/nyx.conf"
      rmdir --ignore-fail-on-non-empty "$dropin" 2>/dev/null || true
    fi
    if [[ -d "$home" ]]; then nyx_un_no_mounts "$home"; fi
    userdel nyx-podman
    rm -rf --one-file-system -- "$home"
  fi

  if [[ "$has_docker" == yes ]]; then
    if (( ${#docker_containers[@]} )); then
      nyx_un_docker stop "${docker_containers[@]}" 2>/dev/null || true
      nyx_un_docker rm "${docker_containers[@]}" 2>/dev/null || true
    fi
    if (( ${#docker_volumes[@]} )); then nyx_un_docker volume rm "${docker_volumes[@]}" 2>/dev/null || true; fi
    if (( ${#docker_networks[@]} )); then nyx_un_docker network rm "${docker_networks[@]}" 2>/dev/null || true; fi
    if (( ${#docker_images[@]} )); then nyx_un_docker image rm "${docker_images[@]}" 2>/dev/null || true; fi
  fi

  if [[ "$has_systemd_app" == yes ]]; then
    if [[ -f "$system/sovereign.service" ]]; then
      if [[ -d /run/systemd/system ]]; then
        systemctl disable --now sovereign.service 2>/dev/null || true
      fi
      rm -f -- "$system/sovereign.service"
    fi
    if [[ -d /opt/sovereign && ! -L /opt/sovereign ]]; then
      nyx_un_no_mounts /opt/sovereign
      rm -rf --one-file-system -- /opt/sovereign
    fi
    if [[ -d /etc/sovereign && ! -L /etc/sovereign ]]; then
      rm -rf --one-file-system -- /etc/sovereign
    fi
    if [[ -d /var/lib/sovereign && ! -L /var/lib/sovereign ]]; then
      nyx_un_no_mounts /var/lib/sovereign
      rm -rf --one-file-system -- /var/lib/sovereign
    fi
    if id sovereign >/dev/null 2>&1 && [[ $(getent passwd sovereign | cut -d: -f6-7) == /var/lib/sovereign:/usr/sbin/nologin ]]; then
      userdel sovereign 2>/dev/null || true
    fi
  fi

  if [[ -d /run/systemd/system ]]; then
    systemctl daemon-reload
  fi
  if command -v ufw >/dev/null 2>&1 && LC_ALL=C ufw show added 2>/dev/null | grep -Fx "ufw allow 80,443/tcp comment 'Nyx web address'" >/dev/null; then
    ufw delete allow 80,443/tcp >/dev/null
  fi
  rm -rf --one-file-system -- /var/lib/nyx-server-care
  rm -f -- /var/log/nyx-server-care.log /var/log/nyx-server-care-looks.log
  if [[ -e /root/.config/nyx/server.agekey && ! -L /root/.config/nyx && ! -L /root/.config/nyx/server.agekey ]]; then
    rm -f -- /root/.config/nyx/server.agekey
    rmdir --ignore-fail-on-non-empty /root/.config/nyx 2>/dev/null || true
  fi
  if [[ "$has_repo" == yes ]]; then
    nyx_un_no_mounts "$repo"
    rm -rf --one-file-system -- "$repo"
  fi
  if [[ "$has_wrapper" == yes ]]; then
    rm -f -- "$wrapper"
  fi
  printf 'Nyx removed.\n'
}

nyx_uninstall_main() {
  set -euo pipefail
  set -f
  umask 077
  [ "$(uname -s)" = Linux ] || nyx_un_fail 'This removes a Linux VPS installation of Nyx.'
  local mode="${1:-${NYX_UNINSTALL_MODE:-}}"
  if [ "$(id -u)" -ne 0 ]; then
    command -v sudo >/dev/null 2>&1 || nyx_un_fail 'This needs root privileges. Sign in as root, or run with sudo.'
    if nyx_un_has_terminal; then exec </dev/tty; fi
    exec sudo NYX_UNINSTALL_MODE="$mode" NYX_YES="${NYX_YES:-}" \
      bash -c "$(declare -f nyx_un_fail nyx_un_has_terminal nyx_un_no_mounts nyx_un_root_owned_safe nyx_un_podman nyx_un_docker nyx_un_can_delegate nyx_un_cleanup_fallback nyx_uninstall_main); nyx_uninstall_main \"\$1\"" nyx-uninstall "$mode"
  fi

  if nyx_un_can_delegate; then
    if [[ -n "$mode" ]]; then
      exec bash /opt/nyx/deploy/vps/uninstall.sh "$mode"
    else
      exec bash /opt/nyx/deploy/vps/uninstall.sh
    fi
  fi
  nyx_un_cleanup_fallback "$mode"
}

nyx_uninstall_main "$@"
