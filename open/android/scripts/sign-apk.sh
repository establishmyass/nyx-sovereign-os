#!/usr/bin/env bash
# Aligns, signs, and verifies a release APK (v2/v3; v3.2 ML-DSA-87 hybrid when Build Tools 37 + JDK 25 are active).
set -euo pipefail
umask 077

if [[ $# -ne 3 ]]; then
  echo "Usage: $0 <keystore.p12> <unsigned.apk> <output.apk>" >&2
  exit 1
fi
KS="$1"
IN_APK="$2"
OUT_APK="$3"
: "${NYX_ANDROID_KEY_PASSWORD:?Set NYX_ANDROID_KEY_PASSWORD}"
: "${ANDROID_HOME:?Set ANDROID_HOME}"

BT_DIR="$(ls -1d "${ANDROID_HOME}"/build-tools/* | sort -V | tail -n 1)"
ZIPALIGN="${BT_DIR}/zipalign"
APKSIGNER="${BT_DIR}/apksigner"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

"$ZIPALIGN" -f -p 4 "$IN_APK" "${TMP}/aligned.apk"
"$APKSIGNER" sign \
  --v1-signing-enabled false \
  --v2-signing-enabled true \
  --v3-signing-enabled true \
  --ks "$KS" --ks-type PKCS12 --ks-key-alias nyx \
  --ks-pass env:NYX_ANDROID_KEY_PASSWORD --key-pass env:NYX_ANDROID_KEY_PASSWORD \
  --out "${TMP}/signed.apk" \
  "${TMP}/aligned.apk"

"$APKSIGNER" verify --print-certs "${TMP}/signed.apk"
install -m 0644 "${TMP}/signed.apk" "$OUT_APK"
echo "Signed and verified APK: $OUT_APK"
