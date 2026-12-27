#!/usr/bin/env bash
# Put the finished apps into a release on GitHub, with their checksums and a page that says what each file is.
#   scripts/release.sh <folder with the files>
# release.yml runs it for a tag. It needs GH_TOKEN, GITHUB_REF_NAME, GITHUB_SERVER_URL and GITHUB_REPOSITORY.
set -euo pipefail
cd "$1"

# A release without one of these would look finished and not be it.
for kind in linux-amd64.deb linux-amd64.tar.gz windows-x64-setup.exe windows-x64.zip mac-apple-silicon.dmg mac-intel.dmg; do
  compgen -G "nyx-desktop-*-$kind" > /dev/null || { echo "There is no file for $kind."; exit 1; }
done
sha256sum -- * > SHA256SUMS.txt

at="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/blob/$GITHUB_REF_NAME"
notes="$(mktemp)"
{
  echo "Apps for your own Nyx server. How to install them on a computer stands in [Nyx for Linux, Windows and macOS]($at/apps/desktop/README.md)."
  echo
  echo '| System | File |'
  echo '|---|---|'
  echo '| Windows | `-windows-x64-setup.exe`, or the `.zip` without installing |'
  echo '| macOS | `-mac-apple-silicon.dmg` or `-mac-intel.dmg` |'
  echo '| Debian and Ubuntu | `.deb` |'
  echo '| Other Linux | `.tar.gz` |'
  if [ -f nyx-android.apk ]; then
    echo "| Android | \`nyx-android.apk\`, see [Nyx for Android]($at/apps/android/README.md) |"
  else
    echo
    echo "**No Android app this time:** the key that signs it isn't set up for this repository. [Nyx for Android]($at/apps/android/README.md) says how to build it, and how to add a key."
  fi
  echo
  echo "The desktop apps aren't signed by Apple or Microsoft, so your system warns at the first start. \`SHA256SUMS.txt\` has the checksum of each file: \`sha256sum --check --ignore-missing SHA256SUMS.txt\`."
  echo
  echo "You can also [build them yourself]($at/apps/desktop/README.md). Your server gets newer with \`nyx update\`."
} > "$notes"

gh release create "$GITHUB_REF_NAME" --repo "$GITHUB_REPOSITORY" --verify-tag --title "Nyx ${GITHUB_REF_NAME#v}" --notes-file "$notes" -- *
