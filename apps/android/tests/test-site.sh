#!/usr/bin/env bash
# Android 17 requires public CT for a DNS name under a system CA. Only this
# non-publishable build trusts the local test CA, and only for the fixture host.
set -euo pipefail
umask 077
site=${1:?Supply a new directory outside the checkout}
mkdir "$site"
site=$(realpath "$site")
mkdir -p "$site/res/raw" "$site/res/xml"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=Nyx UI fixture' \
  -keyout "$site/trusted.key" -out "$site/trusted.crt" 2>/dev/null
cp "$site/trusted.crt" "$site/res/raw/nyx_test_ca.crt"
cat > "$site/res/xml/only_https.xml" <<'XML'
<network-security-config>
    <base-config cleartextTrafficPermitted="false" />
    <domain-config cleartextTrafficPermitted="false">
        <domain includeSubdomains="false">nyx.example.com</domain>
        <trust-anchors><certificates src="@raw/nyx_test_ca" /></trust-anchors>
    </domain-config>
</network-security-config>
XML
export JAVA_HOME="$JAVA_HOME_21_X64"
gradle -p apps/android --no-daemon --console=plain -PnyxTestSiteResources="$site/res" assembleLocalUi assembleReleaseAndroidTest
apk=apps/android/build/outputs/apk
ca=$("$ANDROID_HOME/build-tools/37.0.0/aapt2" dump resources "$apk"/localUi/*.apk |
  awk '$1 == "resource" && $3 == "raw/nyx_test_ca" { getline; print $3 }')
[[ "$ca" == res/*.crt ]]
unzip -p "$apk"/localUi/*.apk "$ca" | cmp "$site/trusted.crt" -
export JAVA_HOME="$JAVA_HOME_25_X64"
export NYX_ANDROID_KEY_PASSWORD
NYX_ANDROID_KEY_PASSWORD=$(openssl rand -hex 32)
trap 'rm -f -- "$site/temporary.p12"' EXIT
scripts/generate-android-signing.sh "$site/temporary.p12" > "$site/pins"
while IFS='=' read -r name pin; do
  [[ $name =~ ^NYX_ANDROID_(CLASSICAL_|PQC_)?CERT_SHA256$ && $pin =~ ^[a-f0-9]{64}$ ]]
  export "$name=$pin"
done < "$site/pins"
scripts/sign-android.sh sign "$site/temporary.p12" "$apk"/localUi/*.apk "$site/app.apk"
scripts/sign-android.sh sign "$site/temporary.p12" "$apk"/androidTest/release/*.apk "$site/test.apk"
