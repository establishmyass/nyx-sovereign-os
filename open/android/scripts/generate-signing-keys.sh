#!/usr/bin/env bash
# Generates a sovereign PKCS12 APK signing keystore (supports ML-DSA-87 hybrid key on JDK 25+).
set -euo pipefail
umask 077

if [[ $# -ne 1 || "$1" != *.p12 ]]; then
  echo "Usage: $0 <output.p12>" >&2
  exit 1
fi
OUT="$1"
if [[ -e "$OUT" ]]; then
  echo "Refusing to overwrite existing keystore $OUT" >&2
  exit 1
fi
: "${NYX_ANDROID_KEY_PASSWORD:?Set NYX_ANDROID_KEY_PASSWORD (20+ chars)}"

mkdir -p "$(dirname "$OUT")"
keytool -genkeypair \
  -keystore "$OUT" -storetype PKCS12 -alias nyx \
  -dname "CN=Nyx Sovereign OS Android" -validity 10000 \
  -keyalg RSA -keysize 4096 -sigalg SHA512withRSA \
  -storepass:env NYX_ANDROID_KEY_PASSWORD -keypass:env NYX_ANDROID_KEY_PASSWORD </dev/null

# Add NIST FIPS 204 ML-DSA-87 hybrid PQC keypair automatically when JDK 25+ is present.
JAVA_MAJOR="$(java -version 2>&1 | sed -n 's/.*version "\([0-9]*\).*/\1/p' | head -n 1)"
if [[ -n "$JAVA_MAJOR" && "$JAVA_MAJOR" -ge 25 ]]; then
  keytool -genkeypair \
    -keystore "$OUT" -storetype PKCS12 -alias nyx-pqc \
    -dname "CN=Nyx Sovereign OS Android PQC" -validity 10000 \
    -keyalg ML-DSA-87 -sigalg ML-DSA-87 \
    -storepass:env NYX_ANDROID_KEY_PASSWORD -keypass:env NYX_ANDROID_KEY_PASSWORD </dev/null
  echo "Created hybrid keystore with ML-DSA-87 PQC key: $OUT"
else
  echo "Created APK v2/v3 keystore (paired with nyxd ML-DSA-87 detached manifest): $OUT"
fi
