#!/usr/bin/env bash
# Write a new three-key PKCS12. Optionally carry forward the original RSA identity.
set +x
set +a
unset CLASSPATH JAVA_TOOL_OPTIONS _JAVA_OPTIONS JDK_JAVA_OPTIONS JDK_JAVAC_OPTIONS confirmation
set -euo pipefail
umask 077
export LC_ALL=C
if [ "$#" -lt 1 ] || [ "$#" -gt 2 ] || [[ "$1" != *.p12 ]]; then
  echo 'Usage: scripts/generate-android-signing.sh OUTPUT.p12 [EXISTING_K0.p12]' >&2
  exit 1
fi
if [ -n "${JAVA_HOME:-}" ]; then export PATH="$JAVA_HOME/bin:$PATH"; fi
if ! java --version 2>/dev/null | awk 'NR == 1 { ok = int($2) >= 25 } END { exit !ok }' || ! command -v keytool >/dev/null; then
  echo 'Set JAVA_HOME to a JDK 25 or newer installation.' >&2
  exit 1
fi
checker="$(dirname "$0")/AndroidSigningKeys.java"
file="$1"
if [ -e "$file" ] || [ -L "$file" ]; then
  echo 'Refusing to replace an existing file. Back up and reuse your signing identity.' >&2
  exit 1
fi
if [ "$#" = 2 ] && [ ! -f "$2" ]; then echo 'Original RSA keystore missing.' >&2; exit 1; fi

# CI uses a random password for disposable test keys. Never prompt with echo enabled.
export -n NYX_ANDROID_KEY_PASSWORD NYX_ANDROID_OLD_KEY_PASSWORD
if [ -z "${NYX_ANDROID_KEY_PASSWORD:-}" ]; then
  [ -t 0 ] || { echo 'Use an interactive terminal to create a signing identity.' >&2; exit 1; }
  IFS= read -rs -p 'New PKCS12 password (20+ printable ASCII characters without spaces): ' NYX_ANDROID_KEY_PASSWORD
  printf '\n' >&2
  IFS= read -rs -p 'Repeat password: ' confirmation
  printf '\n' >&2
  [ "$NYX_ANDROID_KEY_PASSWORD" = "$confirmation" ] || { echo 'Passwords differ.' >&2; exit 1; }
  unset confirmation
fi
[[ "$NYX_ANDROID_KEY_PASSWORD" =~ ^[!-~]{20,}$ ]] || { echo 'Choose 20+ printable ASCII characters without spaces.' >&2; exit 1; }

# Stage beside the destination so link(2) publishes only a complete, validated file and never replaces one.
stage="$(mktemp -d "$(dirname "$file")/.nyx-sign.XXXXXXXX")"
store="$stage/keys.p12"
trap 'unset NYX_ANDROID_KEY_PASSWORD NYX_ANDROID_OLD_KEY_PASSWORD; rm -f -- "$store"; rmdir -- "$stage"' EXIT
create_key() {
  local alias="$1" name="$2"
  shift 2
  NYX_ANDROID_KEY_PASSWORD="$NYX_ANDROID_KEY_PASSWORD" keytool -genkeypair \
    -keystore "$store" -storetype PKCS12 -alias "$alias" -dname "CN=$name" -validity 10000 \
    -storepass:env NYX_ANDROID_KEY_PASSWORD -keypass:env NYX_ANDROID_KEY_PASSWORD "$@" </dev/null >&2
}
if [ "$#" = 2 ]; then
  if [ -z "${NYX_ANDROID_OLD_KEY_PASSWORD:-}" ]; then
    [ -t 0 ] || { echo 'Missing original RSA keystore password.' >&2; exit 1; }
    IFS= read -rs -p 'Original RSA PKCS12 password: ' NYX_ANDROID_OLD_KEY_PASSWORD
    printf '\n' >&2
  fi
  original="$(NYX_ANDROID_KEY_PASSWORD="$NYX_ANDROID_OLD_KEY_PASSWORD" java "$checker" "$2" --legacy)"
  NYX_ANDROID_KEY_PASSWORD="$NYX_ANDROID_KEY_PASSWORD" NYX_ANDROID_OLD_KEY_PASSWORD="$NYX_ANDROID_OLD_KEY_PASSWORD" \
    keytool -importkeystore -noprompt -srckeystore "$2" -srcstoretype PKCS12 -srcalias nyx \
      -srcstorepass:env NYX_ANDROID_OLD_KEY_PASSWORD -srckeypass:env NYX_ANDROID_OLD_KEY_PASSWORD \
      -destkeystore "$store" -deststoretype PKCS12 -destalias nyx \
      -deststorepass:env NYX_ANDROID_KEY_PASSWORD -destkeypass:env NYX_ANDROID_KEY_PASSWORD </dev/null >&2
  unset NYX_ANDROID_OLD_KEY_PASSWORD
else
  create_key nyx 'Nyx Android' -keyalg RSA -keysize 4096 -sigalg SHA512withRSA
fi
create_key nyx-classical 'Nyx Android Classical' -keyalg EC -groupname secp384r1 -sigalg SHA384withECDSA
create_key nyx-pqc 'Nyx Android PQC' -keyalg ML-DSA-87 -sigalg ML-DSA-87
pins="$(NYX_ANDROID_KEY_PASSWORD="$NYX_ANDROID_KEY_PASSWORD" java "$checker" "$store")"
unset NYX_ANDROID_KEY_PASSWORD
if [ "$#" = 2 ] && [ "${pins%%$'\n'*}" != "$original" ]; then
  echo 'Original signing certificate changed. Stopped.' >&2
  exit 1
fi
ln -- "$store" "$file"
printf '%s\n' "$pins"
echo "Created $file. Back up this file, the password and all three fingerprints offline." >&2
