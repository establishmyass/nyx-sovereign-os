#!/usr/bin/env bash
# Tests for lib.sh and the installer rules that depend on it. Needs no root and no network.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/vps/lib.sh
source "${HERE}/lib.sh"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

printf 'payload' >"${TMP}/file"
GOOD="$(sha256sum "${TMP}/file")"; GOOD="${GOOD%% *}"
verify_sha256 "${TMP}/file" "$GOOD" || fail "matching digest refused"
for bad in "" "${GOOD:0:63}" "${GOOD^^}x" "$(printf '0%.0s' {1..64})"; do
  if verify_sha256 "${TMP}/file" "$bad" 2>/dev/null; then fail "digest '${bad}' accepted"; fi
done
if verify_sha256 "${TMP}/missing" "$GOOD" 2>/dev/null; then fail "missing file accepted"; fi

mkdir -p "${TMP}/tree/sub"
printf 'x' >"${TMP}/tree/sub/f"
printf 'x' >"${TMP}/outside"
ln -s "${TMP}/outside" "${TMP}/tree/link"
chmod 0777 "${TMP}/tree" "${TMP}/tree/sub"
chmod 0666 "${TMP}/tree/sub/f" "${TMP}/outside"
lock_down_tree "${TMP}/tree" "$(id -u):$(id -g)"
[[ -z "$(find "${TMP}/tree" ! -type l -perm /022)" ]] || fail "tree still writable for others"
[[ "$(stat -c %a "${TMP}/outside")" == 666 ]] || fail "link target outside the tree was changed"

grep -Eq '^FP_CHROME_SHA256="[0-9a-f]{64}"$' "${HERE}/install.sh" || fail "browser digest is not pinned"
grep -q 'verify_sha256 .*FP_CHROME_SHA256' "${HERE}/install.sh" || fail "browser archive is not checked"
grep -q '^lock_down_tree /opt/nyx$' "${HERE}/install.sh" || fail "/opt/nyx is not locked down"
bash -n "${HERE}/install.sh" "${HERE}/uninstall.sh"

# Settings that stop nyx-sandbox from working must not enter the unit (reasons are in the unit).
if grep -Eq '^(ProtectKernelTunables|ProtectKernelLogs|RestrictNamespaces)=' "${HERE}/nyxd.service"; then
  fail "nyxd.service contains a setting that breaks nyx-sandbox"
fi

for setting in NoNewPrivileges=true CapabilityBoundingSet= ProtectClock=true ProtectControlGroups=true \
  ProtectKernelModules=true RestrictSUIDSGID=true LockPersonality=true SystemCallArchitectures=native \
  "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK" ReadOnlyPaths=/sys ProtectSystem=strict; do
  grep -qxF "$setting" "${HERE}/nyxd.service" || fail "nyxd.service lost ${setting}"
done

# The probe decides: on only if the sandbox passes with the settings, and off again after a kernel change.
probe_ok=1
systemd-run() {
  if [[ "$*" == *ProtectKernelTunables=yes* && $probe_ok == 0 ]]; then
    echo '{"ok":true,"offline_capable":false}'
  else
    echo '{"ok":true,"offline_capable":true}'
  fi
}
conf="${TMP}/dropin/10-kernel-tunables.conf"
enable_kernel_tunables_if_possible "${TMP}/dropin" >/dev/null
grep -q '^ProtectKernelTunables=true$' "$conf" || fail "tunables protection not enabled although it works"
probe_ok=0
enable_kernel_tunables_if_possible "${TMP}/dropin" >/dev/null
[[ ! -e "$conf" ]] || fail "tunables protection kept although it breaks the sandbox"
unset -f systemd-run
echo "deploy/vps: ok"
