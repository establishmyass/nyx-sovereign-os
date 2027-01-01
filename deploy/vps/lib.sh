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
