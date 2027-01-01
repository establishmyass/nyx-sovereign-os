#!/usr/bin/env bash
set -euo pipefail
umask 022

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_DIR="${SCRIPT_DIR}/out"
VERSION="8.0.0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out)
      OUT_DIR="${2:-}"
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

mkdir -p "$OUT_DIR"
TMP_WORK="$(mktemp -d "${TMPDIR:-/tmp}/nyx-desktop-build.XXXXXX")"
trap 'rm -rf "$TMP_WORK"' EXIT

echo "==> [1/5] Running C address security tests..."
gcc -std=c11 -Wall -Wextra -Werror "${SCRIPT_DIR}/tests/address_test.c" -o "${TMP_WORK}/address_test"
"${TMP_WORK}/address_test"

echo "==> [2/5] Testing and building pure-Rust Zero-FUSE SHA3-512 AppImage runtime & Skydive Agent..."
CARGO_TARGET_DIR="${TMP_WORK}/cargo" cargo test --manifest-path "${SCRIPT_DIR}/appimage-stub/Cargo.toml"
CARGO_TARGET_DIR="${TMP_WORK}/cargo" cargo build --release --manifest-path "${SCRIPT_DIR}/appimage-stub/Cargo.toml"
STUB_BIN="${TMP_WORK}/cargo/release/nyx-appimage-stub"

CARGO_TARGET_DIR="${TMP_WORK}/cargo" cargo test --manifest-path "${SCRIPT_DIR}/skydive-agent/Cargo.toml"
CARGO_TARGET_DIR="${TMP_WORK}/cargo" cargo build --release --manifest-path "${SCRIPT_DIR}/skydive-agent/Cargo.toml"
SKYDIVE_BIN="${TMP_WORK}/cargo/release/nyx-skydive"

echo "==> [3/5] Compiling native GTK + WebKitGTK desktop binary..."
BIN_PATH="${TMP_WORK}/nyx-desktop-bin"
WEBKIT_DEP="libwebkitgtk-6.0-4 | libwebkit2gtk-4.1-0"
if pkg-config --exists webkitgtk-6.0 gtk4; then
  gcc -std=c11 -O2 -DNYX_WEBKIT6 "${SCRIPT_DIR}/src/nyx_desktop.c" \
    $(pkg-config --cflags --libs webkitgtk-6.0 gtk4) \
    -o "$BIN_PATH"
  strip "$BIN_PATH" || true
  WEBKIT_DEP="libwebkitgtk-6.0-4, libgtk-4-1"
elif pkg-config --exists webkit2gtk-4.1 gtk+-3.0; then
  gcc -std=c11 -O2 -DNYX_WEBKIT41 "${SCRIPT_DIR}/src/nyx_desktop.c" \
    $(pkg-config --cflags --libs webkit2gtk-4.1 gtk+-3.0) \
    -o "$BIN_PATH"
  strip "$BIN_PATH" || true
  WEBKIT_DEP="libwebkit2gtk-4.1-0, libgtk-3-0t64 | libgtk-3-0"
else
  echo "error: libwebkitgtk-6.0-dev (or libwebkit2gtk-4.1-dev) is required to compile nyx-desktop" >&2
  exit 1
fi

echo "==> [4/5] Assembling Zero-FUSE SHA3-512 AppImage..."
APPDIR="${TMP_WORK}/Nyx.AppDir"
mkdir -p "${APPDIR}/usr/bin"
install -m 0755 "$BIN_PATH" "${APPDIR}/usr/bin/nyx-desktop-bin"
install -m 0755 "$SKYDIVE_BIN" "${APPDIR}/usr/bin/nyx-skydive"
install -m 0644 "${SCRIPT_DIR}/assets/icon.png" "${APPDIR}/nyx-desktop.png"
install -m 0644 "${SCRIPT_DIR}/assets/icon.png" "${APPDIR}/.DirIcon"

cat >"${APPDIR}/nyx-desktop.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=Nyx Sovereign OS
Comment=Post-Quantum Sovereign AI Security Operations & Cairn Blackboard
Exec=AppRun %U
Icon=nyx-desktop
Terminal=false
Categories=Security;Network;Utility;
StartupWMClass=os.nyx.desktop
Actions=toggle;switch;

[Desktop Action toggle]
Name=Show or Hide Nyx
Exec=AppRun --toggle

[Desktop Action switch]
Name=Switch Sovereign Server
Exec=AppRun --switch-server
EOF

# Adaptive AppRun: runs native GTK+WebKitGTK binary; falls back to isolated Chromium --app mode if host lacks WebKitGTK libs.
cat >"${APPDIR}/AppRun" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
umask 022
HERE="$(cd "$(dirname "$0")" && pwd)"
if [[ "${1:-}" == "skydive" ]]; then
  shift
  exec "${HERE}/usr/bin/nyx-skydive" "$@"
fi
if "${HERE}/usr/bin/nyx-desktop-bin" --version >/dev/null 2>&1; then
  exec "${HERE}/usr/bin/nyx-desktop-bin" "$@"
fi
CONF="${XDG_CONFIG_HOME:-$HOME/.config}/nyx-desktop/settings.conf"
SERVER="${NYX_SERVER_URL:-}"
if [[ -z "$SERVER" && -f "$CONF" ]]; then
  SERVER="$(sed -n 's/^server=//p' "$CONF" | head -n 1)"
fi
if [[ -z "$SERVER" && -t 0 ]]; then
  read -r -p "Enter your Nyx Sovereign Server URL (e.g. https://nyx.example.top): " SERVER
fi
if [[ -z "$SERVER" ]]; then
  echo "Nyx Desktop fallback mode requires NYX_SERVER_URL or 'server=https://...' in $CONF" >&2
  exit 1
fi
TARGET="$SERVER"
PROFILE="${XDG_DATA_HOME:-$HOME/.local/share}/nyx-desktop/chromium-app"
mkdir -p "$PROFILE" && chmod 0700 "$PROFILE"
for browser in chromium chromium-browser google-chrome brave-browser; do
  if command -v "$browser" >/dev/null 2>&1; then
    exec "$browser" --app="$TARGET" --user-data-dir="$PROFILE" --class=NyxSovereignOS "$@"
  fi
done
echo "Nyx Desktop requires libwebkitgtk-6.0-4 (or chromium). Install via: sudo apt install libwebkitgtk-6.0-4" >&2
exit 1
EOF
chmod 0755 "${APPDIR}/AppRun"

PAYLOAD="${TMP_WORK}/appdir.tar.gz"
tar -czf "$PAYLOAD" -C "$APPDIR" .
APPIMAGE="${OUT_DIR}/nyx-desktop-linux-x86_64.AppImage"
"$STUB_BIN" --nyx-pack-appimage "$STUB_BIN" "$PAYLOAD" "$APPIMAGE"
"$APPIMAGE" --appimage-version

echo "==> [5/5] Building Debian/Ubuntu .deb package..."
if command -v dpkg-deb >/dev/null 2>&1; then
  DEB_ROOT="${TMP_WORK}/deb"
  mkdir -p "${DEB_ROOT}/DEBIAN" "${DEB_ROOT}/usr/bin" "${DEB_ROOT}/usr/share/applications" "${DEB_ROOT}/usr/share/icons/hicolor/512x512/apps"
  chmod 0755 "${DEB_ROOT}" "${DEB_ROOT}/DEBIAN"
  install -m 0755 "$BIN_PATH" "${DEB_ROOT}/usr/bin/nyx-desktop"
  install -m 0755 "$SKYDIVE_BIN" "${DEB_ROOT}/usr/bin/nyx-skydive"
  sed 's|^Exec=AppRun|Exec=/usr/bin/nyx-desktop|g' "${APPDIR}/nyx-desktop.desktop" >"${DEB_ROOT}/usr/share/applications/nyx-desktop.desktop"
  chmod 0644 "${DEB_ROOT}/usr/share/applications/nyx-desktop.desktop"
  install -m 0644 "${SCRIPT_DIR}/assets/icon.png" "${DEB_ROOT}/usr/share/icons/hicolor/512x512/apps/nyx-desktop.png"
  SIZE_KB="$(du -sk "$DEB_ROOT" | cut -f1)"
  cat >"${DEB_ROOT}/DEBIAN/control" <<EOF
Package: nyx-desktop
Version: ${VERSION}
Architecture: amd64
Maintainer: Nyx Sovereign OS <ops@nyx-sovereign.invalid>
Installed-Size: ${SIZE_KB}
Depends: ${WEBKIT_DEP}, xdg-utils
Section: utils
Priority: optional
Description: Nyx Sovereign OS Post-Quantum Native Desktop Client (Zero Electron)
EOF
  DEB_OUT="${OUT_DIR}/nyx-desktop-linux-amd64.deb"
  dpkg-deb --root-owner-group -Zxz --build "$DEB_ROOT" "$DEB_OUT" >/dev/null
  ls -lh "$APPIMAGE" "$DEB_OUT"
else
  ls -lh "$APPIMAGE"
fi
