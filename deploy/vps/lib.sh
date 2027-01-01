# Helper functions for install.sh. Sourced, not executed; test-lib.sh tests them without root.

# verify_sha256 <file> <expected hex digest>
# Succeeds only for a complete digest that matches. A missing or malformed digest is a failure.
verify_sha256() {
  local file="$1" want="${2:-}" got
  if [[ ! "$want" =~ ^[0-9a-f]{64}$ ]]; then
    echo "No valid SHA-256 digest is pinned for ${file##*/}." >&2
    return 1
  fi
  got="$(sha256sum -- "$file")" || return 1
  got="${got%% *}"
  if [[ "$got" != "$want" ]]; then
    echo "SHA-256 mismatch for ${file##*/}: expected ${want}, got ${got}." >&2
    return 1
  fi
}

# lock_down_tree <dir> [owner]
# Gives the tree to owner (default root) and removes write access for everybody else. Code in it
# runs as root during installation and is served by nyxd, so no other account may change it.
lock_down_tree() {
  local dir="$1" owner="${2:-root:root}"
  # -h changes links themselves, so a planted link cannot redirect the change to another file.
  chown -hR "$owner" "$dir"
  chmod -R go-w "$dir"
}

# unit_hardening <unit file>
# Prints the unit's isolation settings, one per line, so that a check runs under exactly what the service gets.
unit_hardening() {
  grep -E '^(NoNewPrivileges|CapabilityBoundingSet|AmbientCapabilities|Protect[A-Za-z]+|Private[A-Za-z]+|Restrict[A-Za-z]+|LockPersonality|SystemCallArchitectures|ReadOnlyPaths|BindReadOnlyPaths|UMask)=' "$1"
}

# sandbox_works_in_unit <unit file>
# Runs the nyx-sandbox self-test as the service user under the settings of the unit.
sandbox_works_in_unit() {
  local props=() p
  while IFS= read -r p; do props+=(-p "$p"); done < <(unit_hardening "$1")
  systemd-run --quiet --wait --pipe --collect --uid=nyx --gid=nyx "${props[@]}" \
    /usr/local/bin/nyx-sandbox check 2>/dev/null | grep -q '"offline_capable":true'
}

# kernel_settings_are_read_only <pid>
# Looks at the mounts of the running service instead of trusting the unit: the topmost mount on each path counts.
kernel_settings_are_read_only() {
  local mounts="${2:-/proc/$1/mounts}" path opts
  for path in /sys /proc/sys /run/nyx-proc; do
    opts="$(awk -v p="$path" '$2 == p { o = $4 } END { print o }' "$mounts")"
    [[ "$opts" == ro || "$opts" == ro,* ]] || { echo "${path} is not read-only for the service." >&2; return 1; }
  done
}
