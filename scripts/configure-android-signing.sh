#!/usr/bin/env bash
# Run locally after reviewing this file and check-android-release.sh. Never run this in CI.
set +x
set -euo pipefail
umask 077
[ -z "${CI:-}" ] && [ -t 0 ] || { echo 'Run in an interactive terminal on your own computer.' >&2; exit 1; }
file="${1:?Supply the local path to nyx-release.p12}"
test -f "$file"
for tool in gh jq keytool openssl; do command -v "$tool" >/dev/null || { echo "Install $tool first." >&2; exit 1; }; done
export GITHUB_REPOSITORY=establishmyass/nyx-sovereign-os
repo="$GITHUB_REPOSITORY"
root="repos/$repo/environments/android-release"
owner="$(gh api "repos/$repo" --jq '.owner.id')"
test "$(gh api user --jq .id)" = "$owner" || { echo 'Use the repository owner account.' >&2; exit 1; }
# Never overwrite an existing environment policy. An existing environment must pass the same checks.
names="$(gh api --paginate "repos/$repo/environments" --jq '.environments[].name')"
if ! grep -Fx android-release <<<"$names" >/dev/null; then
  jq -n --argjson id "$owner" '{can_admins_bypass:false,prevent_self_review:false,reviewers:[{type:"User",id:$id}],deployment_branch_policy:{protected_branches:false,custom_branch_policies:true}}' |
    gh api -X PUT "$root" --input - >/dev/null
  gh api -X POST "$root/deployment-branch-policies" -f name=main -f type=branch >/dev/null
fi
"$(dirname "$0")/check-android-release.sh"
# Confirm the isolated signing workflow has reached main before sending any secret.
workflow="$(dirname "$0")/../.github/workflows/release.yml"
grep -Fx '    environment: android-release' "$workflow" >/dev/null
gh api "repos/$repo/contents/.github/workflows/release.yml?ref=main" -H 'Accept: application/vnd.github.raw+json' |
  cmp -s - "$workflow" || { echo 'The reviewed release workflow does not match main. Stopped.' >&2; exit 1; }
# Some GitHub REST versions omit the administrator bypass state. Never infer it from a missing field.
if [ "$(gh api "$root" --jq '.can_admins_bypass | tostring')" != false ]; then
  echo "Check https://github.com/$repo/settings/environments in your browser."
  read -r -p 'Confirm administrator bypass is disabled in android-release [y/N] ' confirmed
  [[ "$confirmed" == y || "$confirmed" == Y ]] || exit 1
fi
read -r -s -p 'PKCS12 password: ' NYX_LOCAL_PASSWORD
printf '\n'
trap 'unset NYX_LOCAL_PASSWORD' EXIT
cert="$(NYX_LOCAL_PASSWORD="$NYX_LOCAL_PASSWORD" keytool -exportcert -alias nyx -keystore "$file" -storetype PKCS12 -storepass:env NYX_LOCAL_PASSWORD | openssl dgst -sha256 -r | awk '{print $1}')"
[[ "$cert" =~ ^[0-9a-f]{64}$ ]]
known="$(gh api --paginate "$root/variables" --jq '.variables[]|select(.name=="NYX_ANDROID_CERT_SHA256")|.value')"
[ -z "$known" ] || [ "$known" = "$cert" ] || { echo 'Existing signing identity differs. Stopped.' >&2; exit 1; }
printf 'Signing certificate SHA-256: %s\n' "$cert"
read -r -p 'Store this signing identity in Nyx android-release? [y/N] ' yes
[[ "$yes" == y || "$yes" == Y ]] || exit 1
gh variable set NYX_ANDROID_CERT_SHA256 --repo "$repo" --env android-release --body "$cert"
openssl base64 -A -in "$file" | gh secret set NYX_ANDROID_KEY --repo "$repo" --env android-release
printf '%s' "$NYX_LOCAL_PASSWORD" | gh secret set NYX_ANDROID_KEY_PASSWORD --repo "$repo" --env android-release
unset NYX_LOCAL_PASSWORD
echo 'Signing configured. Keep the original key and password backed up offline.'
