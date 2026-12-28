#!/usr/bin/env bash
# Only for a fresh emulator. The six APKs use the same set of disposable test keys.
set -euo pipefail
if (( $# != 9 )); then
  echo "Usage: $0 old.apk current.apk next.apk old-test.apk current-test.apk K0_SHA256 CLASSICAL_SHA256 PQC_SHA256 next-legacy.apk" >&2
  exit 2
fi
app=os.nyx.android
adb="$ANDROID_HOME/platform-tools/adb"
aapt="$ANDROID_HOME/build-tools/37.0.0/aapt2"

pin() {
  local hex=${1//:/}
  [[ $hex =~ ^[0-9a-fA-F]{64}$ ]] || { echo 'Expected a SHA-256 fingerprint' >&2; exit 2; }
  echo "${hex,,}"
}
k0=$(pin "$6")
classical=$(pin "$7")
pqc=$(pin "$8")
[[ $k0 != "$classical" && $k0 != "$pqc" && $pqc != "$classical" ]] || { echo 'Signing identities must be distinct'; exit 2; }
version() {
  "$aapt" dump badging "$1" | sed -n "s/^package: name='os[.]nyx[.]android' versionCode='\\([0-9]*\\)'.*/\\1/p"
}
old=$(version "$1")
current=$(version "$2")
next=$(version "$3")
(( 0 < old && old < current && current < next )) || { echo "Expected increasing version codes for $app: $old $current $next"; exit 2; }
[[ $(version "$9") == "$next" ]] || { echo 'Expected the same next version for the rollback test'; exit 2; }
[[ $("$adb" get-serialno) == emulator-* ]] || { echo 'Use a disposable emulator'; exit 2; }
installed=$("$adb" shell pm list packages "$app")
[[ -z $installed ]] || { echo "Use a clean emulator without $app"; exit 2; }
api=$("$adb" shell getprop ro.build.version.sdk | tr -d '\r')
[[ $api =~ ^[0-9]+$ ]] || { echo 'Cannot identify Android version'; exit 2; }
echo "Testing $app on API $api with versions $old → $current → $next"
nonce=$(openssl rand -hex 16)

check() {
  local output
  echo "Checking $app version $1 ($2, $3)"
  output=$("$adb" shell am instrument -w -r -e class "$app.UpgradeTest" \
    -e version "$1" -e scheme "$2" -e state "$3" -e nonce "$nonce" \
    -e k0 "$k0" -e classical "$classical" -e pqc "$pqc" \
    "$app.test/androidx.test.runner.AndroidJUnitRunner" | tr -d '\r')
  # am instrument can exit zero even when the test crashed or an assertion failed.
  if ! grep -qxF 'OK (1 test)' <<<"$output" || ! grep -qxF 'INSTRUMENTATION_CODE: -1' <<<"$output"; then
    echo "$output" >&2
    exit 1
  fi
}
remove_fixture() {
  "$adb" uninstall "$app.test"
  "$adb" uninstall "$app"
}

# Clean installation of the hybrid candidate.
"$adb" install "$2"
"$adb" install "$5"
check "$current" hybrid fresh
if (( api >= 37 )); then
  # The higher version rules out a version downgrade as the reason for refusal.
  if reason=$("$adb" install -r "$9" 2>&1) || [[ $reason != *INSTALL_FAILED_UPDATE_INCOMPATIBLE* ]]; then
    echo "Expected Android to reject an update signed only by K0. Received $reason" >&2
    exit 1
  fi
  echo 'Android rejected the attempted signing key rollback'
  check "$current" hybrid unchanged
fi
remove_fixture

# Start from the original signer, then perform both upgrades without clearing data.
"$adb" install "$1"
"$adb" install "$4"
check "$old" legacy fresh
"$adb" install -r "$2"
"$adb" install -r "$5"
check "$current" hybrid upgraded
"$adb" install -r "$3"
check "$next" hybrid upgraded
remove_fixture
