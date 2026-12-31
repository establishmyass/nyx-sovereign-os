# shellcheck shell=bash
# In-place migration from a legacy Docker Compose Nyx VPS installation to rootless Podman.
# Sourced by sovereignctl only when upgrading an existing Docker deployment.

MIGRATE_PERSISTENT_VOLUMES=(
  sovereign_sovereign_data
  sovereign_workspace
  sovereign_workspace_state
  sovereign_browser_profile
  sovereign_desktop_settings
  sovereign_caddy_data
  sovereign_caddy_config
  sovereign_egress_settings
  sovereign_tailscale_state
)

MIGRATE_DOOR_VOLUMES=(
  sovereign_workspace_door
  sovereign_offline_door
  sovereign_browser_door
  sovereign_desktop_door
  sovereign_egress_door
)

MIGRATE_MARKER=/var/lib/nyx-podman/.nyx-docker-migration-pending

# Never target a remote daemon or user-selected context during migration.
docker_local() {
  env -u DOCKER_HOST -u DOCKER_CONTEXT -u DOCKER_CONFIG -u DOCKER_TLS_VERIFY -u DOCKER_CERT_PATH \
    DOCKER_HOST=unix:///var/run/docker.sock docker "$@"
}

# List only Nyx Docker containers owned by this installation directory.
docker_nyx_containers() {
  local name owner
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    [[ "$name" =~ ^sovereign-(agent|workspace|offline|browser-vault|desktop|egress|caddy|tailscale)$ ]] || continue
    owner="$(docker_local inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$name" 2>/dev/null || true)"
    if [ "$owner" = "$SCRIPT_DIR" ]; then printf '%s\n' "$name"; fi
  done < <(docker_local ps -a --filter label=com.docker.compose.project=sovereign --format '{{.Names}}')
}

migrate_from_docker() {
  [ "$EUID" -eq 0 ] || { echo 'Migration needs root.' >&2; return 1; }
  [ -f "$ENV_FILE" ] || { echo "Missing $ENV_FILE." >&2; return 1; }
  if [ "$(read_env NYX_ENGINE)" = podman ]; then return 0; fi
  # shellcheck source=recovery.sh
  . "$SCRIPT_DIR/recovery.sh"

  if ! docker_local info >/dev/null 2>&1; then
    if [ -d /run/systemd/system ]; then systemctl start docker >/dev/null 2>&1 || true; fi
    docker_local info >/dev/null 2>&1 || { echo 'Docker is not running, so existing volumes cannot be migrated to Podman.' >&2; return 1; }
  fi
  id -u nyx-podman >/dev/null 2>&1 || { echo 'Run provision-podman before migrating from Docker.' >&2; return 1; }

  local podman_vols docker_vols vol
  podman_vols="$(nyx_rootless podman volume ls --format '{{.Name}}')" || { echo 'Cannot inspect rootless Podman volumes.' >&2; return 1; }
  if grep -qx sovereign_sovereign_data <<<"$podman_vols" && [ ! -e "$MIGRATE_MARKER" ]; then
    echo 'Found an existing Podman data volume alongside a Docker .env. Inspect both before migrating.' >&2
    return 1
  fi

  docker_vols="$(docker_local volume ls --format '{{.Name}}')" || { echo 'Cannot inspect Docker volumes.' >&2; return 1; }
  local to_copy=()
  for vol in "${MIGRATE_PERSISTENT_VOLUMES[@]}"; do
    if grep -qx "$vol" <<<"$docker_vols"; then to_copy+=("$vol"); fi
  done
  if (( ${#to_copy[@]} == 0 )); then
    echo 'No legacy Docker data volumes found; switching configuration to rootless Podman.'
    set_env NYX_ENGINE podman
    return 0
  fi

  # Pre-fetch the pinned transfer image in both engines before stopping live containers.
  docker_local image inspect "$RECOVERY_IMAGE" >/dev/null 2>&1 || docker_local pull -q "$RECOVERY_IMAGE" >/dev/null
  nyx_rootless podman image inspect "$RECOVERY_IMAGE" >/dev/null 2>&1 || nyx_rootless podman pull -q "$RECOVERY_IMAGE" >/dev/null

  local containers=() name
  while IFS= read -r name; do
    [ -n "$name" ] && containers+=("$name")
  done < <(docker_nyx_containers)

  # Pause the old Docker domain watcher so it does not fire during container switchover.
  if [ -d /run/systemd/system ]; then
    systemctl stop nyx-web-ports.path nyx-web-ports.service 2>/dev/null || true
  fi

  local created=()
  abort_docker_migration() {
    local item
    echo 'Docker-to-Podman migration failed. Keeping original Docker volumes intact.' >&2
    for item in "${created[@]}"; do
      nyx_rootless podman volume rm -f "$item" >/dev/null 2>&1 || true
    done
    nyx_rootless rm -f "$MIGRATE_MARKER" >/dev/null 2>&1 || true
    # Restart Docker services so the VPS does not stay offline after a copy failure.
    if [ -f "$ENV_FILE" ] && [ "$(read_env NYX_ENGINE)" != podman ]; then
      local files=(-f "$COMPOSE_FILE")
      if egress_is_on; then files+=(-f "$SCRIPT_DIR/docker-compose.egress.yml"); fi
      docker_local compose "${files[@]}" --env-file "$ENV_FILE" up -d >/dev/null 2>&1 || true
    fi
  }
  trap abort_docker_migration EXIT

  # Stop gracefully so SQLite and Chromium flush, then remove old Docker containers
  # so ports 80/443/3080 are freed and Docker cannot restart them on reboot.
  if (( ${#containers[@]} )); then
    echo 'Stopping legacy Docker Nyx containers (preserving Docker volumes for rollback)…'
    docker_local stop "${containers[@]}" >/dev/null
    docker_local rm "${containers[@]}" >/dev/null
  fi

  nyx_rootless touch "$MIGRATE_MARKER"
  local src_count dst_count
  for vol in "${to_copy[@]}"; do
    echo "  Migrating volume $vol…"
    nyx_rootless podman volume rm -f "$vol" >/dev/null 2>&1 || true
    nyx_rootless podman volume create "$vol" >/dev/null
    created+=("$vol")
    # Preserve container-internal numeric UID/GID ownership (10001/10002/10003/0) across
    # rootless userns mapping without writing unencrypted temporary files to the host disk.
    docker_local run --rm --network none --read-only -v "$vol:/src:ro" "$RECOVERY_IMAGE" \
      tar --numeric-owner -C /src -cf - . \
      | nyx_rootless podman run --rm -i --network none -v "$vol:/dst" "$RECOVERY_IMAGE" \
      tar --numeric-owner -C /dst -xpf -
    src_count="$(docker_local run --rm --network none --read-only -v "$vol:/src:ro" "$RECOVERY_IMAGE" sh -c 'find /src -type f | wc -l')"
    dst_count="$(nyx_rootless podman run --rm --network none --read-only -v "$vol:/dst:ro" "$RECOVERY_IMAGE" sh -c 'find /dst -type f | wc -l')"
    if [ "${dst_count:-0}" -lt "${src_count:-0}" ]; then
      echo "Volume copy incomplete for $vol ($dst_count < $src_count files)." >&2
      return 1
    fi
  done

  set_env NYX_ENGINE podman
  trap - EXIT
  echo 'Copied legacy Docker volumes into rootless Podman.'
}

rollback_docker_migration() {
  [ "$EUID" -eq 0 ] || return 1
  if [ -d /run/systemd/system ]; then
    systemctl disable --now nyx-web.socket 2>/dev/null || true
    systemctl stop nyx-web.service 2>/dev/null || true
  fi
  if id -u nyx-podman >/dev/null 2>&1; then
    local name vol
    for name in sovereign-agent sovereign-workspace sovereign-offline sovereign-browser-vault sovereign-desktop sovereign-egress sovereign-caddy sovereign-tailscale; do
      nyx_rootless podman stop --ignore "$name" >/dev/null 2>&1 || true
      nyx_rootless podman rm --ignore "$name" >/dev/null 2>&1 || true
    done
    if [ -e "$MIGRATE_MARKER" ]; then
      for vol in "${MIGRATE_PERSISTENT_VOLUMES[@]}" "${MIGRATE_DOOR_VOLUMES[@]}"; do
        nyx_rootless podman volume rm -f "$vol" >/dev/null 2>&1 || true
      done
      nyx_rootless rm -f "$MIGRATE_MARKER" >/dev/null 2>&1 || true
    fi
  fi
  if [ -f "$ENV_FILE" ]; then set_env NYX_ENGINE docker; fi
}

cleanup_docker_migration() {
  [ "$EUID" -eq 0 ] || return 1
  if id -u nyx-podman >/dev/null 2>&1; then
    nyx_rootless rm -f "$MIGRATE_MARKER" >/dev/null 2>&1 || true
  fi
  docker_local info >/dev/null 2>&1 || return 0

  local project=com.docker.compose.project=sovereign name vol
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    docker_local rm -f "$name" >/dev/null 2>&1 || true
  done < <(docker_nyx_containers)

  local existing_vols
  existing_vols="$(docker_local volume ls --format '{{.Name}}' 2>/dev/null || true)"
  for vol in "${MIGRATE_PERSISTENT_VOLUMES[@]}" "${MIGRATE_DOOR_VOLUMES[@]}"; do
    if grep -qx "$vol" <<<"$existing_vols"; then
      docker_local volume rm "$vol" >/dev/null 2>&1 || true
    fi
  done

  while IFS= read -r name; do
    [ -n "$name" ] || continue
    [[ "$name" =~ ^sovereign_(default|sovereign_internal|sovereign_edge|workspace|browser|egress_[a-z_]+)$ ]] || continue
    docker_local network rm "$name" >/dev/null 2>&1 || true
  done < <(docker_local network ls --filter "label=$project" --format '{{.Name}}' 2>/dev/null || true)

  while IFS= read -r name; do
    [ -n "$name" ] || continue
    [[ "$name" =~ ^sovereign[-_](sovereign|workspace|browser-vault|desktop|egress):latest$ ]] || continue
    docker_local image rm "$name" >/dev/null 2>&1 || true
  done < <(docker_local image ls --filter "label=$project" --format '{{.Repository}}:{{.Tag}}' 2>/dev/null || true)

  echo 'Migrated from Docker to Rootless Podman. Legacy Nyx Docker resources cleaned up.'
}
