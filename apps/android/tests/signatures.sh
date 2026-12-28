#!/usr/bin/env bash
# Make fixtures for disposable emulators. This job never receives the publisher's secrets.
set -euo pipefail
umask 077
if [[ $# != 5 ]]; then
  echo 'Usage: signatures.sh previous.apk candidate.apk next.apk instrumentation.apk OUTPUT_DIR' >&2
  exit 2
fi
# The release candidate must have the original HTTPS policy and no UI test trust anchor.
aapt="$ANDROID_HOME/build-tools/37.0.0/aapt2"
resources=$("$aapt" dump resources "$2")
[[ "$resources" != *raw/nyx_test_ca* ]] || { echo 'UI test CA in release candidate'; exit 1; }
config=$(awk '$1 == "resource" && $3 == "xml/only_https" { getline; print $3 }' <<<"$resources")
policy=$("$aapt" dump xmltree "$2" --file "$config")
[[ "$policy" == *'cleartextTrafficPermitted=false'* && "$policy" != *'domain-config'* ]]
[[ $(awk '/A: src=/ { print $2 }' <<<"$policy") == 'src="system"' ]]
unset NYX_ANDROID_KEY NYX_ANDROID_OLD_KEY_PASSWORD
out=$5
mkdir "$out"
tmp=$(mktemp -d)
trap 'unset NYX_ANDROID_KEY_PASSWORD; rm -rf -- "$tmp"' EXIT
export NYX_ANDROID_KEY_PASSWORD
NYX_ANDROID_KEY_PASSWORD=$(openssl rand -hex 32)
store=$tmp/test.p12
sign=scripts/sign-android.sh
scripts/generate-android-signing.sh "$store" > "$tmp/pins"
cut -d= -f2 "$tmp/pins" > "$out/pins.txt"
mapfile -t pins < "$out/pins.txt"
export NYX_ANDROID_CERT_SHA256="${pins[0]}" NYX_ANDROID_CLASSICAL_CERT_SHA256="${pins[1]}" NYX_ANDROID_PQC_CERT_SHA256="${pins[2]}"

legacy() {
  "$JAVA_HOME/bin/java" --enable-native-access=ALL-UNNAMED -jar "$ANDROID_HOME/build-tools/37.0.0/lib/apksigner.jar" sign \
    --ks "$store" --ks-type PKCS12 --ks-pass env:NYX_ANDROID_KEY_PASSWORD --key-pass env:NYX_ANDROID_KEY_PASSWORD \
    --ks-key-alias nyx --v4-signing-enabled false --out "$2" "$1"
}
"$sign" sign "$store" "$2" "$out/nyx-android.apk"
"$sign" sign "$store" "$3" "$out/next.apk"
"$sign" sign "$store" "$4" "$out/test.apk"
legacy "$1" "$out/previous.apk"
legacy "$3" "$out/next-legacy.apk"
legacy "$4" "$out/previous-test.apk"

# Exercise the exact release transition, including replacement of all temporary identities.
second=$tmp/release-test.p12
scripts/generate-android-signing.sh "$second" > "$tmp/new-pins"
mapfile -t next < <(cut -d= -f2 "$tmp/new-pins")
export NYX_ANDROID_CERT_SHA256="${next[0]}" NYX_ANDROID_CLASSICAL_CERT_SHA256="${next[1]}" NYX_ANDROID_PQC_CERT_SHA256="${next[2]}"
"$sign" sign "$second" "$out/nyx-android.apk" "$tmp/signed.apk"
unset NYX_ANDROID_KEY_PASSWORD
"$sign" verify "$tmp/signed.apk"

reject() {
  local label=$1
  shift
  if "$@" > "$tmp/result" 2>&1; then
    echo "Accepted $label" >&2
    exit 1
  fi
  echo "Rejected $label"
}
for pin in NYX_ANDROID_CERT_SHA256 NYX_ANDROID_CLASSICAL_CERT_SHA256 NYX_ANDROID_PQC_CERT_SHA256; do
  reject "wrong $pin" env "$pin=${pins[0]}" "$sign" verify "$tmp/signed.apk"
  grep -Fq "Certificate mismatch: $pin" "$tmp/result"
done
export NYX_ANDROID_CERT_SHA256="${pins[0]}" NYX_ANDROID_CLASSICAL_CERT_SHA256="${pins[1]}" NYX_ANDROID_PQC_CERT_SHA256="${pins[2]}"
reject "legacy-only signature" "$sign" verify "$out/previous.apk"
grep -Fq "Unexpected v3.2 verification on API 37" "$tmp/result"
cp "$out/nyx-android.apk" "$tmp/damaged.apk"
printf 'invalid' | dd of="$tmp/damaged.apk" bs=1 seek=128 conv=notrunc status=none
reject "damaged APK" "$sign" verify "$tmp/damaged.apk"
