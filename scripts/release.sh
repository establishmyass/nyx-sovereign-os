#!/usr/bin/env bash
# Put the finished apps into a draft release on GitHub, with their checksums and a page that says what each file is.
#   scripts/release.sh --check-signers | <folder with the files>
# release.yml supplies the tag, repository, GitHub token and three verified public certificate pins.
set -euo pipefail

# Exactly the assets for the requested version, even if a previous build left files here.
channel=()
if [[ "$GITHUB_REF_NAME" == 5.0-dev-testing || "$GITHUB_REF_NAME" == 5.1-dev-testing ]]; then
  version=${GITHUB_REF_NAME%-dev-testing}.0
  channel+=(--prerelease)
else
  [[ "$GITHUB_REF_NAME" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo 'Invalid release tag.'; exit 1; }
  version=${GITHUB_REF_NAME#v}
fi
for pin in "${NYX_ANDROID_CERT_SHA256:-}" "${NYX_ANDROID_CLASSICAL_CERT_SHA256:-}" "${NYX_ANDROID_PQC_CERT_SHA256:-}"; do
  [[ "$pin" =~ ^[0-9a-f]{64}$ ]] || { echo 'Missing or invalid Android certificate fingerprint.' >&2; exit 1; }
done
# An accidentally replaced keystore and matching environment variables would
# pass APK verification but strand existing installations. Anchor the official
# channel independently to the three public fingerprints shipped in v4.1.0.
# Deliberate signer rotations must also review these pins and upgrade tests.
if [[ "${GITHUB_REPOSITORY,,}" == establishmyass/nyx-sovereign-os ]]; then
  [[ "$NYX_ANDROID_CERT_SHA256" == 0dc552b2057084c7ce90ff7739c5f5f35893150990307227c28a55c72f69b0c2 &&
     "$NYX_ANDROID_CLASSICAL_CERT_SHA256" == aacd46ae7f8bda502390bf146ae117fe3f263c1a6137c5bd912a029fad91d6b8 &&
     "$NYX_ANDROID_PQC_CERT_SHA256" == c75f4173c01c03c4ba0472c5df4691c56a4726b241a9fef166bf40529f06f469 ]] || {
    echo 'The official Android signing certificates changed since v4.1.0. Verify upgrade compatibility before publishing.' >&2
    exit 1
  }
fi
if [[ "$1" == --check-signers ]]; then exit 0; fi
cd -- "$1"
assets=(nyx-android.apk)
desktop=(linux-amd64.deb linux-amd64.AppImage windows-x64-setup.exe windows-x64.zip)
release_macos="${RELEASE_MACOS-true}"
case "$release_macos" in
  true) desktop+=(mac-apple-silicon.dmg mac-intel.dmg) ;;
  false) ;;
  *) echo 'RELEASE_MACOS must be true or false.' >&2; exit 1 ;;
esac
for kind in "${desktop[@]}"; do
  file="nyx-desktop-$version-$kind"
  [ -f "$file" ] && [ -s "$file" ] && [ ! -L "$file" ] || { echo "There is no file for $kind."; exit 1; }
  assets+=("$file")
done
[ -f nyx-android.apk ] && [ -s nyx-android.apk ] && [ ! -L nyx-android.apk ] || { echo 'Missing signed Android APK.'; exit 1; }
notes="$(mktemp)"
sums="$(mktemp .sums.XXXXXXXX)"
trap 'rm -f -- "$notes" "$sums"' EXIT
sha256sum -- "${assets[@]}" > "$sums"
mv -fT -- "$sums" SHA256SUMS.txt

at="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/blob/$GITHUB_REF_NAME"
{
  if (( ${#channel[@]} )); then
    echo 'Development preview. Keep a separate encrypted backup and recovery key before upgrading.'
    echo
    echo '开发测试版。升级前请另存加密备份和恢复密钥。下方命令安装本次预览版。'
    echo
    echo '```bash'
    echo "curl -fsSL https://raw.githubusercontent.com/$GITHUB_REPOSITORY/$GITHUB_REF_NAME/install.sh | NYX_BRANCH=$GITHUB_REF_NAME bash"
    echo '```'
    echo
    echo 'The Android preview uses the regular signing identity and app data. To return to an older release, restore the pre-upgrade backup on a separate installation.'
    echo
  fi
  echo "Apps for your own Nyx server. See the [desktop installation guide]($at/apps/desktop/README.md)."
  echo
  if [ "$version" = 5.1.0 ]; then
    echo '## What changed in 5.1'
    echo
    echo '- Grant a bot one or eight hours in an isolated server workspace. Its workers ask Nyx first. Offline commands can change or delete files in that folder.'
    echo '- 工作区授权支持 1 或 8 小时。协作 Agent 优先向 Nyx 请示。建议在可恢复的项目副本中试用，模型调用与公开检索仍可联网。'
    echo '- Check financial units and the contents of exported summaries before sharing. 发布或转发预算前，请核对计量单位和项目名称。'
    echo
    echo "[工作区授权 / Workspace access]($at/docs/5.1-workspace.md) · [Orchestration]($at/docs/5.1-p0.md) · [On-demand tools and model routing]($at/docs/5.1.md)"
    echo
  elif [ "$version" = 5.0.0 ]; then
    echo '## What changed in 5.0'
    echo
    echo '- One-line VPS installs always use rootless Podman, automatically migrate legacy Docker deployments in-place after an encrypted backup, and pair with a standalone one-line `uninstall.sh`.'
    echo '- Connect official CLI subscription plans (`claude-plan`, `codex-plan`, `antigravity-plan`) alongside API keys for $0 API billing.'
    echo '- Vault v3 (`AES-256-GCM` + per-write `HKDF-SHA512`) stores encrypted payment cards and contact profiles with HTTPS browser blind-autofill (`fill_card`, `fill_profile`) and Bot `vault_info`.'
    echo '- Review completed work, check SHA-256 file receipts, request revisions and recover interrupted jobs (including read-only Sent mail checks across Gmail, Outlook, Yahoo and AgentMail).'
    echo '- Review bot-specific memories, expiring decisions and proposed lessons before keeping them, and delegate repos to Claude Code, Codex, Antigravity or FreeHand.'
    echo '- Set model destinations, inspect estimated costs per successful task, harden MCP/mail/memory/crypto-DeFi boundaries and configure optional real-time audio with continuous screen sharing across Web, Desktop and Android.'
    echo
    echo "Read the [migration and rollback notes]($at/docs/5.0.md) before switching versions."
    echo
  elif [ "$GITHUB_REF_NAME" = v4.2.0 ]; then
    echo '## What changed in 4.2'
    echo
    echo '- Open a bot in the sidebar to resume its conversation. Bots have separate browser profiles, saved logins and optional network routes.'
    echo '- New VPS installations use rootless Podman and a guided setup. Existing Docker installations keep their engine and data.'
    echo '- Review approvals in the signed-in app. Notifications no longer carry message text or approval codes. Offline reading can be turned off.'
    echo '- Nyx rebuilds local search indexes on first use. Back up before upgrading and allow extra time and disk space for large histories.'
    echo
    echo "[Upgrade notes and privacy changes]($at/docs/4.2.md) · [VPS setup and recovery]($at/deploy/vps/README.md)"
    echo
  fi
  echo '| System | File |'
  echo '|---|---|'
  echo '| Windows | `-windows-x64-setup.exe`, or the `.zip` without installing |'
  if [ "$release_macos" = true ]; then
    echo '| macOS | `-mac-apple-silicon.dmg` or `-mac-intel.dmg` |'
  fi
  echo '| Debian and Ubuntu | `.deb` |'
  echo '| Portable Linux | `.AppImage` |'
  echo "| Android | \`nyx-android.apk\`, see [Nyx for Android]($at/apps/android/README.md) |"
  echo
  echo 'Android signing certificate fingerprints (SHA-256)'
  echo
  echo '```'
  echo "NYX_ANDROID_CERT_SHA256=$NYX_ANDROID_CERT_SHA256"
  echo "NYX_ANDROID_CLASSICAL_CERT_SHA256=$NYX_ANDROID_CLASSICAL_CERT_SHA256"
  echo "NYX_ANDROID_PQC_CERT_SHA256=$NYX_ANDROID_PQC_CERT_SHA256"
  echo '```'
  echo
  echo "Compare these with your trusted fingerprints before [verifying the APK]($at/apps/android/README.md#verify-a-release)."
  echo
  echo 'The desktop packages have no publisher signatures. Your system may warn you or block installation.'
  echo 'To verify your downloads, save `SHA256SUMS.txt` in the same folder and run `sha256sum --check --ignore-missing SHA256SUMS.txt`.'
  echo
  echo "You can also [build them yourself]($at/apps/desktop/README.md)."
  if (( ${#channel[@]} )); then
    echo 'Use the pinned installer above to select this testing build.'
  elif [ "$version" = 5.0.0 ]; then
    echo 'Upgrading from 4.2 requires a backup and the new 5.0 installer. The old updater lacks the new rollback checks.'
  else
    echo 'Run `nyx update` to update your server.'
  fi
} > "$notes"

gh release create "$GITHUB_REF_NAME" --repo "$GITHUB_REPOSITORY" --verify-tag --draft "${channel[@]}" --title "Nyx ${GITHUB_REF_NAME#v}" --notes-file "$notes" -- "${assets[@]}" SHA256SUMS.txt
