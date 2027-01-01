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
[[ -f "${HERE}/nyx-fp-chromium.apparmor" ]] || fail "browser AppArmor profile missing"
for rule in "allow userns," "allow pix /** -> &nyx-fp-chromium," \
  "deny /var/lib/nyx/.master.key* rwklm," "deny /var/lib/nyx/vault.pq.json* rwklm," \
  "deny /var/lib/nyx/state/{,**} rwklm," "deny /run/nyx/admin.sock rwklm,"; do
  grep -qF "$rule" "${HERE}/nyx-fp-chromium.apparmor" || fail "browser AppArmor profile missing: ${rule}"
done
grep -q '/etc/apparmor.d/nyx-fp-chromium' "${HERE}/install.sh" || fail "install.sh does not install browser AppArmor profile"
grep -q '/etc/apparmor.d/nyx-fp-chromium' "${HERE}/uninstall.sh" || fail "uninstall.sh does not remove browser AppArmor profile"
bash -n "${HERE}/install.sh" "${HERE}/uninstall.sh"

# Settings that stop nyx-sandbox from working must not enter the unit (reasons are in the unit).
if grep -q '^RestrictNamespaces=' "${HERE}/nyxd.service"; then
  fail "nyxd.service contains a setting that breaks nyx-sandbox"
fi
for setting in NoNewPrivileges=true CapabilityBoundingSet= ProtectClock=true ProtectControlGroups=true \
  ProtectKernelModules=true RestrictSUIDSGID=true LockPersonality=true SystemCallArchitectures=native \
  "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK" BindReadOnlyPaths=/sys ProtectSystem=strict \
  ProtectKernelTunables=true ProtectKernelLogs=true BindReadOnlyPaths=/proc:/run/nyx-proc:norbind; do
  grep -qxF "$setting" "${HERE}/nyxd.service" || fail "nyxd.service lost ${setting}"
done

# The self-test runs under every isolation setting of the unit, and its answer decides.
answer='"offline_capable":true'
systemd-run() { printf '%s\n' "$@" >"${TMP}/args"; echo "{${answer}}"; }
sandbox_works_in_unit "${HERE}/nyxd.service" || fail "a working sandbox was rejected"
for setting in ProtectKernelTunables=true BindReadOnlyPaths=/proc:/run/nyx-proc:norbind NoNewPrivileges=true PrivateTmp=true; do
  grep -qxF "$setting" "${TMP}/args" || fail "the self-test ran without ${setting}"
done
answer='"offline_capable":false'
if sandbox_works_in_unit "${HERE}/nyxd.service"; then fail "a broken sandbox was accepted"; fi
unset -f systemd-run

printf 'sysfs /sys sysfs rw 0 0\nproc /proc/sys proc ro,nosuid 0 0\nproc /run/nyx-proc proc ro 0 0\n' >"${TMP}/mounts"
if kernel_settings_are_read_only 1 "${TMP}/mounts" 2>/dev/null; then fail "a writable /sys was accepted"; fi
printf 'sysfs /sys sysfs ro,nosuid 0 0\n' >>"${TMP}/mounts"
kernel_settings_are_read_only 1 "${TMP}/mounts" || fail "a read-only bind over /sys was not recognised"
echo "deploy/vps: ok"
