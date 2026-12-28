#!/usr/bin/env bash
# Run locally after reviewing this file, the signing helpers and release.yml. Never run this in CI.
set +x
set +a
unset CLASSPATH JAVA_TOOL_OPTIONS _JAVA_OPTIONS JDK_JAVA_OPTIONS JDK_JAVAC_OPTIONS
set -euo pipefail
umask 077
[ -z "${CI:-}" ] && [ -t 0 ] || { echo 'Run in an interactive terminal on your own computer.' >&2; exit 1; }
[ "$#" = 1 ] && [ -f "$1" ] || { echo 'Usage: scripts/configure-android-signing.sh KEYSTORE.p12' >&2; exit 1; }
file="$1"
if [ -n "${JAVA_HOME:-}" ]; then export PATH="$JAVA_HOME/bin:$PATH"; fi
for tool in gh jq java openssl; do command -v "$tool" >/dev/null || { echo "Install $tool first." >&2; exit 1; }; done
java --version 2>/dev/null | awk 'NR == 1 { ok = int($2) >= 25 } END { exit !ok }' ||
  { echo 'Set JAVA_HOME to a JDK 25 or newer installation.' >&2; exit 1; }
export GITHUB_REPOSITORY=establishmyass/nyx-sovereign-os GH_HOST=github.com
unset GH_DEBUG NYX_ANDROID_KEY_PASSWORD NYX_ANDROID_OLD_KEY_PASSWORD NYX_ANDROID_KEY password encoded
repo="$GITHUB_REPOSITORY"
root="repos/$repo/environments/android-release"
scripts="$(cd "$(dirname "$0")" && pwd)"
owner="$(gh api "repos/$repo" --jq '.owner.id')"
[[ "$owner" =~ ^[1-9][0-9]*$ ]] && [ "$(gh api user --jq .id)" = "$owner" ] || { echo 'Use the repository owner account.' >&2; exit 1; }
# Confirm the isolated signing workflow has reached main before sending any secret.
workflow="$scripts/../.github/workflows/release.yml"
grep -Fx '    environment: android-release' "$workflow" >/dev/null
gh api "repos/$repo/contents/.github/workflows/release.yml?ref=main" -H 'Accept: application/vnd.github.raw+json' |
  cmp -s - "$workflow" || { echo 'The reviewed release workflow does not match main. Stopped.' >&2; exit 1; }
for helper in AndroidSigningKeys.java VerifyAndroidSignature.java sign-android.sh; do
  digest="$(openssl dgst -sha256 -r < "$scripts/$helper" | awk '{print $1}')"
  [[ "$digest" =~ ^[0-9a-f]{64}$ ]] && grep -Fx "          $digest  scripts/$helper" "$workflow" >/dev/null ||
    { echo "Signing helper $helper does not match the reviewed workflow." >&2; exit 1; }
done

# Never overwrite an existing environment policy. An existing environment must pass the same checks.
names="$(gh api --paginate "repos/$repo/environments" --jq '.environments[].name')"
if ! grep -Fx android-release <<<"$names" >/dev/null; then
  jq -n --argjson id "$owner" '{can_admins_bypass:false,prevent_self_review:false,reviewers:[{type:"User",id:$id}],deployment_branch_policy:{protected_branches:false,custom_branch_policies:true}}' |
    gh api -X PUT "$root" --input - >/dev/null
  gh api -X POST "$root/deployment-branch-policies" -f name=main -f type=branch >/dev/null
fi
"$scripts/check-android-release.sh"
# Some GitHub REST versions omit the administrator bypass state. Never infer it from a missing field.
if [ "$(gh api "$root" --jq '.can_admins_bypass | tostring')" != false ]; then
  echo "Check https://github.com/$repo/settings/environments in your browser."
  read -r -p 'Confirm administrator bypass is disabled in android-release [y/N] ' confirmed
  [[ "$confirmed" == y || "$confirmed" == Y ]] || exit 1
fi

# Validate the exact bytes that will be uploaded. Keep secrets off the command line and out of gh's environment.
trap 'unset password encoded' EXIT
encoded="$(openssl base64 -A -in "$file")"
[ -n "$encoded" ] && [ "${#encoded}" -le 49152 ] || { echo 'Invalid file or too large for GitHub Secrets.' >&2; exit 1; }
IFS= read -rs -p 'PKCS12 password: ' password
printf '\n'
pins="$(printf '%s' "$encoded" | openssl base64 -A -d | NYX_ANDROID_KEY_PASSWORD="$password" java "$scripts/AndroidSigningKeys.java" /dev/stdin)"
printf '%s\n' "$pins"

# Allow the original RSA-only K0 to gain its two descendants. Never silently change any pinned identity.
known="$(gh api --paginate "$root/variables" | jq -es '
  [.[].variables[] | select(.name | IN("NYX_ANDROID_CERT_SHA256","NYX_ANDROID_CLASSICAL_CERT_SHA256","NYX_ANDROID_PQC_CERT_SHA256"))] | from_entries')"
has_key="$(gh api --paginate "$root/secrets" | jq -rs 'any(.[].secrets[]; .name == "NYX_ANDROID_KEY")')"
if [ "$has_key" = true ] && ! jq -e 'has("NYX_ANDROID_CERT_SHA256")' <<<"$known" >/dev/null; then
  echo 'The environment already has a key without a pinned RSA fingerprint. Verify it offline first.' >&2
  exit 1
fi
while IFS='=' read -r name cert; do
  [[ "$cert" =~ ^[0-9a-f]{64}$ ]] && jq -e --arg name "$name" --arg cert "$cert" \
    'has($name) == false or .[$name] == $cert' <<<"$known" >/dev/null ||
    { echo "Existing $name differs. Stopped." >&2; exit 1; }
done <<<"$pins"
read -r -p 'Store these three fingerprints and replace the Nyx android-release credentials? [y/N] ' yes
[[ "$yes" == y || "$yes" == Y ]] || exit 1
while IFS='=' read -r name cert; do
  gh variable set "$name" --repo "github.com/$repo" --env android-release --body "$cert"
done <<<"$pins"
printf '%s' "$encoded" | gh secret set NYX_ANDROID_KEY --repo "github.com/$repo" --env android-release
printf '%s' "$password" | gh secret set NYX_ANDROID_KEY_PASSWORD --repo "github.com/$repo" --env android-release
unset password encoded
echo 'Signing configured. Keep the keystore, password and all three fingerprints backed up offline.'
