#!/usr/bin/env bash
# Linux CI. Exercise the owner path with disposable keys and a local gh double only.
set +x
set -euo pipefail
umask 077
export scripts fixture NYX_ANDROID_OLD_KEY_PASSWORD NYX_ANDROID_KEY_PASSWORD
scripts="$(cd "$(dirname "$0")" && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT
if [ -n "${JAVA_HOME:-}" ]; then export PATH="$JAVA_HOME/bin:$PATH"; fi

reject() {
  if "$@" >/dev/null 2>&1; then echo "Expected rejection from $1" >&2; exit 1; fi
}
NYX_ANDROID_OLD_KEY_PASSWORD="$(openssl rand -hex 32)"
NYX_ANDROID_KEY_PASSWORD="$(openssl rand -hex 32)"
keytool -genkeypair -keystore "$fixture/legacy.p12" -storetype PKCS12 -alias nyx \
  -keyalg RSA -keysize 4096 -validity 10000 -dname 'CN=Nyx Temporary' \
  -storepass:env NYX_ANDROID_OLD_KEY_PASSWORD -keypass:env NYX_ANDROID_OLD_KEY_PASSWORD
legacy="$(keytool -exportcert -keystore "$fixture/legacy.p12" -alias nyx \
  -storepass:env NYX_ANDROID_OLD_KEY_PASSWORD | sha256sum | cut -d' ' -f1)"
before="$(sha256sum "$fixture/legacy.p12")"
NYX_ANDROID_KEY_PASSWORD="$NYX_ANDROID_OLD_KEY_PASSWORD" reject java "$scripts/AndroidSigningKeys.java" "$fixture/legacy.p12"
reject env NYX_ANDROID_KEY_PASSWORD=short "$scripts/generate-android-signing.sh" "$fixture/short.p12"
"$scripts/generate-android-signing.sh" "$fixture/keys.p12" "$fixture/legacy.p12" > "$fixture/pins"
[ "$before" = "$(sha256sum "$fixture/legacy.p12")" ]
[ "$(stat -c %a "$fixture/keys.p12")" = 600 ]
[ "$(wc -l < "$fixture/pins")" = 3 ]
grep -Fx "NYX_ANDROID_CERT_SHA256=$legacy" "$fixture/pins" >/dev/null
reject "$scripts/generate-android-signing.sh" "$fixture/keys.p12"
reject "$scripts/generate-android-signing.sh" "$fixture/duplicate.p12" "$fixture/keys.p12"
[ ! -e "$fixture/duplicate.p12" ]

cat > "$fixture/gh" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
[ "$GH_HOST" = github.com ] && [ -z "${NYX_ANDROID_KEY_PASSWORD:-}${password:-}${encoded:-}" ] || exit 1
repo=establishmyass/nyx-sovereign-os
root="repos/$repo/environments/android-release"
case "$*" in
  "api repos/$repo --jq .owner.id"|"api user --jq .id") echo 42 ;;
  "api repos/$repo/contents/.github/workflows/release.yml?ref=main "*) cat "$scripts/../.github/workflows/release.yml" ;;
  "api --paginate repos/$repo/environments "*) echo android-release ;;
  "api $root") echo '{"can_admins_bypass":false,"deployment_branch_policy":{"custom_branch_policies":true},"protection_rules":[{"type":"required_reviewers","prevent_self_review":false,"reviewers":[{"type":"User","reviewer":{"id":42}}]}]}' ;;
  "api $root --jq "*) echo false ;;
  "api $root/deployment-branch-policies") echo '{"total_count":1,"branch_policies":[{"name":"main","type":"branch"}]}' ;;
  "api --paginate $root/secrets") echo '{"secrets":[{"name":"NYX_ANDROID_KEY"}]}' ;;
  "api --paginate $root/variables") cat "$fixture/known" ;;
  "variable set "*" --repo github.com/$repo --env android-release --body "*)
    grep -Fx "$3=$9" "$fixture/pins" >/dev/null
    echo "$3" >> "$fixture/writes" ;;
  "secret set "*" --repo github.com/$repo --env android-release")
    case "$3" in
      NYX_ANDROID_KEY) openssl base64 -A -d | cmp - "$fixture/keys.p12" ;;
      NYX_ANDROID_KEY_PASSWORD) sha256sum | cmp - "$fixture/password-hash" ;;
      *) exit 1 ;;
    esac
    echo "$3" >> "$fixture/writes" ;;
  *) echo 'Unexpected gh request.' >&2; exit 1 ;;
esac
MOCK
chmod 700 "$fixture/gh"
export PATH="$fixture:$PATH"
[ "$(command -v gh)" = "$fixture/gh" ]
printf '%s' "$NYX_ANDROID_KEY_PASSWORD" | sha256sum > "$fixture/password-hash"
# Use a pseudo-tty to exercise the real interactive gate. The upload script cannot be enabled via a test flag.
upload() {
  printf '%s\ny\n' "$NYX_ANDROID_KEY_PASSWORD" | env -u CI -u NYX_ANDROID_KEY_PASSWORD -u NYX_ANDROID_OLD_KEY_PASSWORD \
    script -qe -E never -c '"$scripts/configure-android-signing.sh" "$fixture/keys.p12"' /dev/null
}
echo '{"variables":[]}' > "$fixture/known"
reject upload
echo "{\"variables\":[{\"name\":\"NYX_ANDROID_CERT_SHA256\",\"value\":\"$legacy\"},{\"name\":\"NYX_ANDROID_PQC_CERT_SHA256\",\"value\":\"changed\"}]}" > "$fixture/known"
reject upload
[ ! -e "$fixture/writes" ]
echo "{\"variables\":[{\"name\":\"NYX_ANDROID_CERT_SHA256\",\"value\":\"$legacy\"}]}" > "$fixture/known"
upload
[ "$(sort -u "$fixture/writes" | wc -l)" = 5 ]
echo 'Android signing key migration and mock upload passed.'
