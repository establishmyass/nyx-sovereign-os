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

# sandbox_works_with [extra systemd property...]
# Runs the nyx-sandbox self-test as the service user under the unit's settings plus the given ones.
sandbox_works_with() {
  local extra=() p
  for p in "$@"; do extra+=(-p "$p"); done
  systemd-run --quiet --wait --pipe --collect --uid=nyx --gid=nyx \
    -p NoNewPrivileges=yes -p CapabilityBoundingSet= -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes \
    -p ProtectControlGroups=yes -p ProtectKernelModules=yes -p ProtectClock=yes -p RestrictSUIDSGID=yes \
    -p RestrictRealtime=yes -p LockPersonality=yes -p SystemCallArchitectures=native -p ReadOnlyPaths=/sys \
    "${extra[@]}" /usr/local/bin/nyx-sandbox check 2>/dev/null | grep -q '"offline_capable":true'
}

# enable_kernel_tunables_if_possible [unit drop-in directory]
# Adds ProtectKernelTunables= and ProtectKernelLogs= only if the sandbox still works with them on this kernel.
enable_kernel_tunables_if_possible() {
  local dir="${1:-/etc/systemd/system/nyxd.service.d}" conf
  conf="${dir}/10-kernel-tunables.conf"
  if sandbox_works_with ProtectKernelTunables=yes ProtectKernelLogs=yes; then
    install -d -m 0755 "$dir"
    printf '[Service]\nProtectKernelTunables=true\nProtectKernelLogs=true\n' >"$conf"
    echo "Kernel settings protection: on."
  else
    rm -f "$conf"
    echo "Kernel settings protection: left off, this kernel would disable nyx-sandbox with it."
  fi
}
