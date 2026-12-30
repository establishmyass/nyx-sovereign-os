# shellcheck shell=bash
# The Docker data and this host's recovery key must never share a volume or build context.
RECOVERY_IMAGE=docker.io/library/debian@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979

recovery_directory() {
  umask 077
  if [ -L "$BACKUP_DIR" ]; then echo "Use a real directory for $BACKUP_DIR." >&2; return 1; fi
  mkdir -p "$BACKUP_DIR"
  [ "$(stat -c %u "$BACKUP_DIR")" = "$EUID" ] || { echo "$BACKUP_DIR belongs to another user." >&2; return 1; }
  chmod 700 "$BACKUP_DIR"
  exec 8<"$BACKUP_DIR"
  flock -n 8 || { echo "A backup or a restore is already running." >&2; return 1; }
}

# Pin the public recipient separately. Never replace a missing identity on a later update.
recovery_identity() {
  local operation="$1" dir pin="$BACKUP_DIR/.age-recipient" repo canonical copies
  if [ "$EUID" = 0 ]; then dir=/root/.config/nyx; else dir="$HOME/.config/nyx"; fi
  repo="$(realpath "$SCRIPT_DIR/../..")"
  if ! command -v age >/dev/null || ! command -v age-keygen >/dev/null; then
    echo "Install age first (on Debian or Ubuntu: sudo apt-get install age). No plaintext backup was made." >&2
    return 1
  fi
  canonical="$(realpath -m "$dir")"
  if [[ "$canonical/" == "$repo/"* ]] || [ -L "$dir" ] || { [ "$EUID" = 0 ] && [ "$canonical" != "$dir" ]; }; then
    echo "Keep the private recovery directory outside the installation." >&2
    return 1
  fi
  mkdir -p "$dir"
  if [ "$(stat -c %u:%a "$dir")" != "$EUID:700" ]; then
    echo "The recovery directory must belong to you and have mode 700: $dir" >&2
    return 1
  fi
  recovery_key="$dir/server.agekey"
  if [ ! -e "$recovery_key" ] && [ ! -L "$recovery_key" ]; then
    shopt -s nullglob
    copies=("$BACKUP_DIR"/*.age)
    if [ "$operation" != backup ] || [ -e "$pin" ] || [ -L "$pin" ] || (( ${#copies[@]} )); then
      echo "Missing recovery key. Put your original private key back at $recovery_key (mode 600)." >&2
      return 1
    fi
    # -o creates the key exclusively. No private material passes through shell variables or Docker.
    age-keygen -o "$recovery_key"
  fi
  if [ ! -f "$recovery_key" ] || [ -L "$recovery_key" ] || [ "$(stat -c %u:%a:%h "$recovery_key")" != "$EUID:600:1" ]; then
    echo "The recovery key must be a private file you own (mode 600): $recovery_key" >&2
    return 1
  fi
  recipient="$(age-keygen -y "$recovery_key")"
  [[ "$recipient" =~ ^age1[a-z0-9]+$ ]] || { echo 'Expected a single age recovery key.' >&2; return 1; }
  if [ "$operation" = backup ]; then
    if [ -L "$pin" ] || { [ -e "$pin" ] && { [ ! -f "$pin" ] || [ "$(<"$pin")" != "$recipient" ]; }; }; then
      echo "Recovery key changed. Restore the original key before making more backups." >&2
      return 1
    fi
    if [ ! -e "$pin" ]; then printf '%s\n' "$recipient" >"$pin"; fi
  fi
}

valid_server_archive() {
  tar -itzf - | awk '
    !/^(\.\/)?sovereign\// || /\/\.\.(\/|$)/ { bad = 1 }
    END { exit (!NR || bad) }'
}

# Only encrypted bytes are written to disk. Verify the result before publishing it.
server_backup() (
  recovery_directory
  recovery_identity backup
  local partial out volume=() part=() copies
  partial="$(mktemp "$BACKUP_DIR/.backup-XXXXXX")"
  out="$BACKUP_DIR/sovereign-backup-$(date -u +%Y%m%dT%H%M%SZ)-${partial##*-}.tar.gz.age"
  trap 'rm -f -- "$partial"' EXIT
  local volumes
  volumes="$(engine volume ls --format '{{.Name}}')" || { echo 'Cannot verify data volumes. No backup made.' >&2; return 1; }
  if ! grep -qx sovereign_sovereign_data <<<"$volumes"; then
    echo 'Application data volume missing. No backup made.' >&2
    return 1
  fi
  if grep -qx sovereign_workspace <<<"$volumes"; then
    volume=(-v sovereign_workspace:/files/sovereign/workspace:ro)
    part=(-C /files sovereign/workspace)
  fi
  # Do not pause a running service while its recovery image downloads.
  engine image inspect "$RECOVERY_IMAGE" >/dev/null 2>&1 || engine pull "$RECOVERY_IMAGE" >/dev/null
  # Resume the services before the verification pass, even on a failed copy.
  (
    active_writers
    if (( ${#writers[@]} )); then
      trap 'compose --profile desktop unpause "${writers[@]}" >/dev/null || echo "Could not resume all services. Check nyx status." >&2' EXIT
      compose --profile desktop pause "${writers[@]}" >/dev/null
    fi
    engine run --rm --network none --read-only \
      -v sovereign_sovereign_data:/data/sovereign:ro \
      "${volume[@]}" "$RECOVERY_IMAGE" tar -czf - -C /data sovereign "${part[@]}" \
      | age -r "$recipient" >"$partial"
  )
  age -d -i "$recovery_key" <"$partial" | valid_server_archive
  # An exclusive link, never an overwrite of a previous copy.
  ln -T -- "$partial" "$out"
  echo "Backup created: $out"
  echo "Keep a separate offline copy of $recovery_key. It is required to restore this encrypted archive." >&2
  shopt -s nullglob
  copies=("$BACKUP_DIR"/*.tar.gz)
  if (( ${#copies[@]} )); then echo "There are ${#copies[@]} older unencrypted copies in $BACKUP_DIR. Store them privately." >&2; fi
  copies=("$BACKUP_DIR"/*.tar.gz.age)
  if (( ${#copies[@]} > 7 )); then echo "There are ${#copies[@]} recovery copies. Review disk space and archive old copies offline. Nothing is removed automatically." >&2; fi
)

server_restore() (
  local archive="$1" snapshot pinned="${2:-}" workspace=()
  recovery_directory
  snapshot="$(mktemp "$BACKUP_DIR/.restore-XXXXXX")"
  trap 'rm -f -- "$snapshot"' EXIT
  # Check exactly the bytes that will be used. Keep ciphertext encrypted throughout staging.
  cp --reflink=auto -- "$archive" "$snapshot"
  if [ -n "$pinned" ]; then
    [ "$(sha256sum <"$snapshot")" = "$pinned  -" ] || { echo "Update snapshot changed." >&2; return 1; }
    workspace=(-v sovereign_workspace:/files)
  fi
  if [[ "$archive" == *.age ]]; then
    recovery_identity restore
    age -d -i "$recovery_key" <"$snapshot" >/dev/null
    read_archive() { age -d -i "$recovery_key" <"$snapshot"; }
  else
    echo "Reading a legacy archive without encryption. Use only trusted backups." >&2
    read_archive() { cat -- "$snapshot"; }
  fi
  if ! read_archive | valid_server_archive; then
    echo "This is not a complete Nyx server backup. No data was changed." >&2
    return 1
  fi
  stop_writers
  # The key, filename and neighbouring files never enter Docker. Extract to a fresh directory
  # on the same volume first. A bad archive or a full disk leaves the current installation intact.
  read_archive | engine run --rm -i --network none --read-only \
    -v sovereign_sovereign_data:/data/sovereign "${workspace[@]}" "$RECOVERY_IMAGE" bash -eu -c '
      cd "$2"
      stage=$(mktemp -d .restore-XXXXXX)
      trap "rm -rf -- $stage" EXIT
      tar -xzf - -C "$stage"
      test -d "$stage/sovereign"
      test ! -L "$stage/sovereign"
      if [ -d "$stage/sovereign/workspace" ]; then chown -Rh 10001:10001 "$stage/sovereign/workspace"; fi
      shopt -s dotglob nullglob
      mkdir "$stage/original"
      # From here an interrupted move must leave the old files available to the operator.
      trap - EXIT
      if [ "$1" = rollback ]; then
        # The normal manual import keeps an earlier workspace alongside the restored files.
        # On rollback that would expose newer private files to an older program. An encrypted
        # copy already exists. Keep both trees in staging until this entire move succeeds.
        files="$3"
        test -d "$files"
        test ! -L "$files"
        prior="$stage/sovereign/workspace"
        test ! -L "$prior"
        if [ -e "$prior" ]; then test -d "$prior"; fi
        mkdir "$stage/newer-workspace"
        for file in "$files/"*; do mv -T -- "$file" "$stage/newer-workspace/${file##*/}"; done
        if [ -d "$prior" ]; then
          for file in "$prior/"*; do mv -T -- "$file" "$files/${file##*/}"; done
          rmdir "$prior"
        fi
        chown -Rh 10003:10003 "$files"
      fi
      for file in *; do
        if [ "$file" != "$stage" ]; then mv -T -- "$file" "$stage/original/$file"; fi
      done
      # Restore data without reviving access for devices removed since the snapshot.
      # Put the flag in place before any restored file can become live.
      : > .reset-device-trust
      for file in "$stage/sovereign/"*; do
        # A snapshot taken before a previous reset cannot narrow this one.
        [ "${file##*/}" = .reset-device-trust ] && continue
        mv -T -- "$file" "${file##*/}"
      done
      chown 10001:10001 .
      chmod --reference="$stage/sovereign" .
      rm -rf -- "$stage"' restore "${pinned:+rollback}" /data/sovereign /files
  compose run --rm --no-deps -T sovereign node "$NYX_BIN" auth close-first-install </dev/null
  echo "Restored backup from $archive. Run $ME start, then sign in again and reconnect your computers."
)
