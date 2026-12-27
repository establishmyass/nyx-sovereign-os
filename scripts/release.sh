#!/usr/bin/env bash
# Put the finished apps into a draft release on GitHub, with their checksums and a page that says what each file is.
#   scripts/release.sh <folder with the files>
# release.yml runs it for a tag. It needs GH_TOKEN, GITHUB_REF_NAME, GITHUB_SERVER_URL and GITHUB_REPOSITORY.
set -euo pipefail
cd "$1"

# Exactly the assets for the requested version, even if a previous build left files here.
[[ "$GITHUB_REF_NAME" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo 'Invalid release tag.'; exit 1; }
assets=(nyx-android.apk)
for kind in linux-amd64.deb linux-amd64.AppImage windows-x64-setup.exe windows-x64.zip mac-apple-silicon.dmg mac-intel.dmg; do
  file="nyx-desktop-${GITHUB_REF_NAME#v}-$kind"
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
  echo "Apps for your own Nyx server. How to install them on a computer stands in [Nyx for Linux, Windows and macOS]($at/apps/desktop/README.md)."
  echo
  echo '| System | File |'
  echo '|---|---|'
  echo '| Windows | `-windows-x64-setup.exe`, or the `.zip` without installing |'
  echo '| macOS | `-mac-apple-silicon.dmg` or `-mac-intel.dmg` |'
  echo '| Debian and Ubuntu | `.deb` |'
  echo '| Portable Linux | `.AppImage` |'
  echo "| Android | \`nyx-android.apk\`, see [Nyx for Android]($at/apps/android/README.md) |"
  echo
  echo "The desktop apps aren't signed by Apple or Microsoft, so your system warns at the first start. \`SHA256SUMS.txt\` has the checksum of each file: \`sha256sum --check --ignore-missing SHA256SUMS.txt\`."
  echo
  echo "You can also [build them yourself]($at/apps/desktop/README.md). Your server gets newer with \`nyx update\`."
} > "$notes"

gh release create "$GITHUB_REF_NAME" --repo "$GITHUB_REPOSITORY" --verify-tag --draft --title "Nyx ${GITHUB_REF_NAME#v}" --notes-file "$notes" -- "${assets[@]}" SHA256SUMS.txt
