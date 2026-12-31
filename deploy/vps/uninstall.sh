#!/usr/bin/env bash
# Standalone so a previous one-line installation can use the same remover.
set -euo pipefail
set -f
umask 077

fail() { printf 'Nyx: %s\n' "$*" >&2; exit 1; }

# Do not follow an installation path supplied by the environment or the runtime.
check_install() {
  [[ $EUID == 0 ]] || fail 'Run with sudo.'
  local path
  for path in "$repo" "$repo/deploy" "$SCRIPT_DIR" "$SCRIPT_DIR/sovereignctl" "$SCRIPT_DIR/recovery.sh" "$SCRIPT_DIR/.env" "$wrapper"; do
    [[ $(realpath -e "$path") == "$path" && $(stat -c %u "$path") == 0 ]] || fail "Unverified installation: $path"
    [[ -z $(find "$path" -maxdepth 0 -perm /022 -print) ]] || fail "Writable by others: $path"
  done
  grep -Fxq 'exec bash /opt/nyx/deploy/vps/sovereignctl "$@"' "$wrapper" || fail 'This command manages a different installation.'
  [[ -f "$repo/install.sh" && -f "$SCRIPT_DIR/docker-compose.yml" ]] || fail 'Missing installation files.'
  RUNTIME=$(sed -n 's/^NYX_ENGINE=//p' "$SCRIPT_DIR/.env")
  RUNTIME=${RUNTIME:-docker}
  case "$RUNTIME" in
    podman)
      uid=$(id -u nyx-podman)
      [[ $uid =~ ^[1-9][0-9]*$ && $(id -Gn nyx-podman) == nyx-podman &&
         $(getent passwd nyx-podman | cut -d: -f5-7) == "Nyx rootless containers:$home:/usr/sbin/nologin" &&
         $(realpath -e "$home") == "$home" && $(stat -c %u "$home") == "$uid" ]] || fail 'Unexpected service account.'
      [[ ! -L "$SCRIPT_DIR/podman.sh" && $(stat -c %u "$SCRIPT_DIR/podman.sh") == 0 ]] || fail 'Untrusted Podman adapter.'
      [[ -z $(find "$SCRIPT_DIR/podman.sh" -maxdepth 0 -perm /022 -print) ]] || fail 'Writable Podman adapter.'
      . "$SCRIPT_DIR/podman.sh"
      ;;
    docker)
      [[ ! -e "$home" && ! -L "$home" ]] || fail 'Found both deployment types. Check the active installation.'
      # Never target a remote daemon or a user-selected context.
      unset DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG DOCKER_TLS_VERIFY DOCKER_CERT_PATH
      export DOCKER_HOST=unix:///var/run/docker.sock
      ;;
    *) fail 'Unknown deployment engine.' ;;
  esac
}

engine() {
  if [[ $RUNTIME == podman ]]; then nyx_rootless podman "$@"; else docker "$@"; fi
}

# Do not descend into another disk or a same-filesystem bind mount.
no_mounts() {
  awk -v dir="$1" '$5 == dir || index($5, dir "/") == 1 {bad=1} END {exit bad}' /proc/self/mountinfo ||
    fail "Unmount volumes below $1 first."
}

inventory() {
  local name list project=com.docker.compose.project=sovereign
  containers=() volumes=() images=() networks=()
  local filter=()
  if [[ $RUNTIME == docker ]]; then filter=(--filter "label=$project"); fi
  list=$(engine ps -a "${filter[@]}" --format '{{.Names}}')
  for name in $list; do
    [[ $name =~ ^sovereign-(agent|workspace|offline|browser-vault|desktop|egress|caddy|tailscale)$ ]] || fail "Unexpected container: $name"
    if [[ $RUNTIME == docker ]]; then
      [[ $(engine inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$name") == "$SCRIPT_DIR" ]] || fail "Another project owns $name"
    fi
    containers+=("$name")
  done
  list=$(engine volume ls "${filter[@]}" --format '{{.Name}}')
  for name in $list; do
    [[ $name =~ ^sovereign_(sovereign_data|workspace|workspace_state|workspace_door|offline_door|browser_door|browser_profile|desktop_door|desktop_settings|caddy_data|caddy_config|tailscale_state|egress_settings|egress_door)$ ]] || fail "Unexpected volume: $name"
    volumes+=("$name")
  done
  if [[ $RUNTIME == docker ]]; then
    list=$(engine network ls "${filter[@]}" --format '{{.Name}}')
    for name in $list; do
      [[ $name =~ ^sovereign_(default|sovereign_internal|sovereign_edge|workspace|browser|egress_[a-z_]+)$ ]] || fail "Unexpected network: $name"
      networks+=("$name")
    done
    list=$(engine image ls "${filter[@]}" --format '{{.Repository}}:{{.Tag}}')
    for name in $list; do
      if [[ $name =~ ^sovereign[-_](sovereign|workspace|offline|browser-vault|desktop|egress):latest$ ]]; then images+=("$name"); fi
    done
  fi
}

# The archive format and recovery key are shared with nyx restore.
save_copy() (
  set +f
  . "$SCRIPT_DIR/recovery.sh"
  BACKUP_DIR="$SCRIPT_DIR/backups"
  recovery_directory
  recovery_identity backup
  local out name file
  out=$(mktemp -d "$backup_root/nyx-XXXXXXXX")
  printf 'Backup directory: %s\n' "$out"
  BACKUP_DIR=$out
  # The previous Docker release calls compose directly from server_backup.
  compose() { docker compose -f "$SCRIPT_DIR/docker-compose.yml" --env-file "$SCRIPT_DIR/.env" "$@"; }
  active_writers() {
    local running
    running=$(engine ps --format '{{.Names}}')
    if grep -qE '^sovereign-(agent|workspace|offline|desktop)$' <<<"$running"; then
      fail 'A writer restarted during shutdown.'
    fi
    writers=()
  }
  server_backup
  tar -czf - -C "$SCRIPT_DIR" .env | age -r "$recipient" > "$out/config.tgz.age"
  local mounts=()
  for name in "${volumes[@]}"; do
    case "$name" in
      sovereign_sovereign_data|sovereign_workspace|*_door) continue ;;
    esac
    mounts+=(-v "$name:/saved/$name:ro")
  done
  if (( ${#mounts[@]} )); then
    engine run --rm --network none --read-only "${mounts[@]}" "$RECOVERY_IMAGE" tar -czf - -C /saved . |
      age -r "$recipient" > "$out/volumes.tgz.age"
  fi
  for file in "$out"/*.tgz.age; do
    age -d -i "$recovery_key" < "$file" | tar -tzf - >/dev/null
  done
  (cd "$out" && sha256sum ./*.age > SHA256SUMS && sha256sum -c SHA256SUMS)
  sync -f "$out"
  sync -f "$recovery_key"
)

remove_nyx() {
  local mode=$1 name unit path answer running
  no_mounts "$repo"
  no_mounts /var/lib/nyx-server-care
  [[ $(realpath -m /root/.config/nyx) == /root/.config/nyx ]] || fail 'Unexpected key directory.'
  inventory
  if [[ $mode == backup ]]; then
    [[ " ${volumes[*]} " == *" sovereign_sovereign_data "* ]] || fail 'Missing data volume. No changes made.'
    [[ $(realpath -m "$backup_root") == "$backup_root" ]] || fail 'Unsafe backup directory.'
  fi
  printf '\nNyx · %s · %s\n  %s (including .env and all old local backups)\n' "$RUNTIME" "$mode" "$repo"
  printf '  Containers: %s\n  Volumes: %s\n' "${containers[*]}" "${volumes[*]}"
  if [[ $RUNTIME == podman ]]; then echo "  nyx-podman account and entire private store: $home"
  else printf '  Images: %s\n  Networks: %s\n' "${images[*]}" "${networks[*]}"; fi
  echo '  Nyx host services, server-care state and logs, web firewall rule and nyx command'
  if [[ $mode == purge ]]; then
    echo '  DELETE recovery key too. Existing encrypted copies will need an offline key!'
  else
    echo "  Keep one verified encrypted snapshot under $backup_root and the separate recovery key."
  fi
  printf 'Type %s to confirm, or Enter to cancel: ' "${mode^^}"
  read -r answer </dev/tty
  [[ $answer == "${mode^^}" ]] || fail 'Cancelled.'
  cd /
  exec 9>/run/nyx-web-ports.lock
  flock -n 9 || fail 'Another Nyx operation is active.'
  local units=()
  resume_units=()
  resume_containers=()
  # A failed backup must not leave an otherwise healthy VPS offline.
  restart_previous() {
    local item
    echo 'Removal aborted before deleting data. Restoring previously active services.' >&2
    for item in "${resume_containers[@]}"; do engine start "$item" || echo "Check $item" >&2; done
    for item in "${resume_units[@]}"; do systemctl start "$item" || echo "Check $item" >&2; done
  }
  if systemctl is-active --quiet nyx-care-reboot.timer; then systemctl stop nyx-care-reboot.timer; fi
  local jobs
  jobs=$(systemctl list-units --no-legend --state=active,activating 'nyx-care-job-*.service' nyx-care-reboot.service)
  [[ -z $jobs ]] ||
    fail 'Wait for server management tasks to finish.'
  running=$(engine ps --format '{{.Names}}')
  for name in "${containers[@]}"; do
    if [[ $RUNTIME == podman && $name == sovereign-caddy ]]; then continue; fi
    if grep -Fxq "$name" <<<"$running"; then resume_containers+=("$name"); fi
  done
  trap restart_previous EXIT
  for unit in nyx-web-ports.path nyx-web-ports.service nyx-server-care.service nyx-web.socket nyx-web.service nyx-containers.service; do
    if [[ -f "$system/$unit" ]]; then
      if systemctl is-active --quiet "$unit"; then resume_units+=("$unit"); fi
      systemctl stop "$unit"
      units+=("$unit")
    fi
  done
  # Stopping the socket can remove Caddy automatically.
  inventory
  if (( ${#containers[@]} )); then engine stop "${containers[@]}"; fi
  if [[ $RUNTIME == podman ]]; then no_mounts "$home"; fi
  if [[ $mode == backup ]]; then
    [[ " ${volumes[*]} " == *" sovereign_sovereign_data "* ]] || fail "Missing data volume."
    mkdir -p "$backup_root"
    echo 'Verifying encrypted backup before removing any volumes…'
    save_copy
  fi
  trap - EXIT
  for unit in "${units[@]}"; do
    case "$unit" in *.path|*.socket|nyx-server-care.service|nyx-containers.service) systemctl disable "$unit" ;; esac
    rm -f -- "$system/$unit"
  done
  if (( ${#containers[@]} )); then engine rm "${containers[@]}"; fi
  if (( ${#volumes[@]} )); then engine volume rm "${volumes[@]}"; fi
  if [[ $RUNTIME == podman ]]; then
    engine system migrate
    loginctl disable-linger nyx-podman
    systemctl stop "user@$uid.service"
    path="$system/user@$uid.service.d"
    [[ ! -L "$path" ]] || fail 'Unexpected systemd directory.'
    rm -f -- "$path/nyx.conf"
    if [[ -d $path ]]; then rmdir --ignore-fail-on-non-empty "$path"; fi
    no_mounts "$home"
    userdel nyx-podman
    rm -rf --one-file-system -- "$home"
  else
    if (( ${#networks[@]} )); then engine network rm "${networks[@]}"; fi
    if (( ${#images[@]} )); then engine image rm "${images[@]}"; fi
  fi
  systemctl daemon-reload
  if command -v ufw >/dev/null && LC_ALL=C ufw show added | grep -Fx "ufw allow 80,443/tcp comment 'Nyx web address'" >/dev/null; then
    ufw delete allow 80,443/tcp
  fi
  rm -rf --one-file-system -- /var/lib/nyx-server-care
  rm -f -- /var/log/nyx-server-care.log /var/log/nyx-server-care-looks.log
  if [[ $mode == purge ]]; then
    rm -f -- /root/.config/nyx/server.agekey
    if [[ -d /root/.config/nyx ]]; then rmdir --ignore-fail-on-non-empty /root/.config/nyx; fi
  fi
  no_mounts "$repo"
  rm -rf --one-file-system -- "$repo"
  rm -f -- "$wrapper"
  echo 'Nyx removed.'
}

main() {
  local repo=/opt/nyx SCRIPT_DIR=/opt/nyx/deploy/vps wrapper=/usr/local/bin/nyx
  local home=/var/lib/nyx-podman system=/etc/systemd/system backup_root=/var/backups
  local mode=${1:-} uid
  (( $# <= 1 )) || fail 'Usage: nyx uninstall [purge|backup]'
  case "$mode" in
    '')
      printf '\nNyx · Uninstall\n  1  Delete everything, including the recovery key\n  2  Back up, verify, then uninstall\n  Enter  Cancel\nChoose: '
      read -r mode </dev/tty
      case "$mode" in 1) mode=purge ;; 2) mode=backup ;; *) fail 'Cancelled.' ;; esac ;;
    purge|backup) ;;
    *) fail 'Usage: nyx uninstall [purge|backup]' ;;
  esac
  check_install
  remove_nyx "$mode"
}
main "$@"
