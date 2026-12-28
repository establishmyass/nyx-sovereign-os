#!/usr/bin/env bash
# JDK 25 and Android SDK Build Tools 37.0.0 on Linux. No Gradle or network access.
set +x
set -euo pipefail
umask 077
export LC_ALL=C
export -n NYX_ANDROID_KEY_PASSWORD
unset NYX_ANDROID_KEY CLASSPATH JAVA_TOOL_OPTIONS _JAVA_OPTIONS JDK_JAVA_OPTIONS
here=$(cd "$(dirname "$0")" && pwd)
jar="${ANDROID_HOME:?Set ANDROID_HOME}/build-tools/37.0.0/lib/apksigner.jar"
java="${JAVA_HOME:?Set JAVA_HOME to JDK 25}/bin/java"
printf '%s  %s\n' 2defad215d7ff52968a409cde528cdaef7918b115e276b8e3378ca7a178e4180 "$jar" | sha256sum --check --status -
for pin in "${NYX_ANDROID_CERT_SHA256:?}" "${NYX_ANDROID_CLASSICAL_CERT_SHA256:?}" "${NYX_ANDROID_PQC_CERT_SHA256:?}"; do
  [[ "$pin" =~ ^[a-f0-9]{64}$ ]] || { echo 'Expected a lowercase SHA-256 pin.' >&2; exit 1; }
done
verify() {
  "$java" --class-path "$jar" "$here/VerifyAndroidSignature.java" "$@"
}
if [[ $# == 2 && $1 == verify ]]; then
  verify "$2"
  exit
fi
if [[ $# != 4 || $1 != sign ]]; then
  echo 'Usage: sign-android.sh sign keys.p12 tested.apk output.apk | verify output.apk' >&2
  exit 2
fi
key=$2
tested=$3
out=$4
[[ -f "$key" && -f "$tested" && ! -e "$out" && ! -L "$out" ]] || { echo 'Missing input or existing output.' >&2; exit 1; }
pins=$(NYX_ANDROID_KEY_PASSWORD="${NYX_ANDROID_KEY_PASSWORD:?}" "$java" "$here/AndroidSigningKeys.java" "$key")
expected="NYX_ANDROID_CERT_SHA256=$NYX_ANDROID_CERT_SHA256
NYX_ANDROID_CLASSICAL_CERT_SHA256=$NYX_ANDROID_CLASSICAL_CERT_SHA256
NYX_ANDROID_PQC_CERT_SHA256=$NYX_ANDROID_PQC_CERT_SHA256"
[[ "$pins" == "$expected" ]] || { echo 'Keystore does not match the three approved certificates.' >&2; exit 1; }

stage=$(mktemp -d "$(dirname "$out")/.nyx-apk.XXXXXXXX")
trap 'unset NYX_ANDROID_KEY_PASSWORD; rm -f -- "$stage"/{classical.line,pqc.line,signed.apk}; rmdir -- "$stage"' EXIT
signer() {
  NYX_ANDROID_KEY_PASSWORD="$NYX_ANDROID_KEY_PASSWORD" "$java" --enable-native-access=ALL-UNNAMED -jar "$jar" "$@"
}
store=(--ks "$key" --ks-type PKCS12 --ks-pass env:NYX_ANDROID_KEY_PASSWORD --key-pass env:NYX_ANDROID_KEY_PASSWORD --ks-key-alias)
# Two direct rotations from K0. Preserve installed data without authorizing a K0-only rollback.
for role in classical pqc; do
  signer rotate --out "$stage/$role.line" --old-signer "${store[@]}" nyx \
    --set-installed-data true --set-rollback false --new-signer "${store[@]}" "nyx-$role"
done
signer sign --v1-signing-enabled false --v4-signing-enabled false --hybrid-min-sdk-version 37 --out "$stage/signed.apk" \
  "${store[@]}" nyx \
  --next-signer "${store[@]}" nyx-classical --hybrid-signer-role classical --signer-lineage "$stage/classical.line" \
  --next-signer "${store[@]}" nyx-pqc --hybrid-signer-role pqc --signer-lineage "$stage/pqc.line" "$tested"
unset NYX_ANDROID_KEY_PASSWORD
verify "$stage/signed.apk" "$tested"
ln -T -- "$stage/signed.apk" "$out"
