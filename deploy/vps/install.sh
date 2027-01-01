#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=deploy/vps/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

DOMAIN=""
REPO_DIR="/opt/nyx"
PREBUILT_BIN_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain)
      DOMAIN="${2:-}"
      shift 2
      ;;
    --repo)
      REPO_DIR="${2:-/opt/nyx}"
      shift 2
      ;;
    --prebuilt-bin)
      PREBUILT_BIN_DIR="${2:-}"
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  echo "Please run deploy/vps/install.sh as root." >&2
  exit 1
fi

if [[ -z "$DOMAIN" ]]; then
  echo "Usage: $0 --domain <your.domain.tld> [--repo /opt/nyx] [--prebuilt-bin /path]" >&2
  exit 1
fi

echo "==> [1/7] Installing Ubuntu system prerequisites (caddy, ufw, rustc/cargo, git, python3, apparmor, xvfb)..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl git python3 ufw caddy apparmor apparmor-utils rustc cargo xz-utils xvfb fonts-liberation fonts-liberation2 fonts-crosextra-carlito fonts-crosextra-caladea fonts-noto-cjk libnss3 libatk-bridge2.0-0 libdrm2 libxkbcommon0 libgbm1 >/dev/null

# The service runs from /opt/nyx, so that is where the web files have to be. Lock the tree down before
# anything in it is built or executed as root.
if [[ "$(realpath "$REPO_DIR")" != "/opt/nyx" ]]; then
  install -d -m 0755 /opt/nyx/open
  rm -rf /opt/nyx/open/web
  cp -R "${REPO_DIR}/open/web" /opt/nyx/open/web
fi
lock_down_tree /opt/nyx
rm -rf /opt/nyx/open/web/tests # the web folder is public, the test harness is not part of the app
chmod -R a+rX /opt/nyx/open/web

# Digest of the release asset as published by GitHub for this tag. Change it together with the version.
FP_CHROME_VER="158.0.8127.107"
FP_CHROME_SHA256="c2a1f0aae7e04b66a9e3603275399a15c56fc701658fd9a563e0e075c8050963"
FP_CHROME_DIR="/opt/nyx-fp-chromium"
if [[ "$(uname -m)" == "x86_64" && ! -x "${FP_CHROME_DIR}/chrome" ]]; then
  echo "==> [1b/7] Installing C++ fingerprint-chromium ${FP_CHROME_VER} (Ungoogled Chromium anti-detect kernel)..."
  FP_URL="https://github.com/adryfish/fingerprint-chromium/releases/download/${FP_CHROME_VER}/ungoogled-chromium-${FP_CHROME_VER}-1-x86_64_linux.tar.xz"
  FP_TMP="$(mktemp -d /tmp/nyx-fp-chrome.XXXXXX)"
  trap 'rm -rf "$FP_TMP"' EXIT
  if ! curl -fsSL "$FP_URL" -o "${FP_TMP}/fp.tar.xz"; then
    echo "Could not download fingerprint-chromium. Nyx works without it; run this script again to add the AI browser." >&2
  elif ! verify_sha256 "${FP_TMP}/fp.tar.xz" "$FP_CHROME_SHA256"; then
    echo "The downloaded browser is not the expected file. Installation stopped; nothing was unpacked." >&2
    exit 1
  else
    mkdir -p "$FP_CHROME_DIR"
    tar -xJf "${FP_TMP}/fp.tar.xz" --no-same-owner --strip-components=1 -C "$FP_CHROME_DIR"
    chmod -R a+rX "$FP_CHROME_DIR"
    ln -sfn "${FP_CHROME_DIR}/chrome" /usr/local/bin/fingerprint-chromium
  fi
  rm -rf "$FP_TMP"
  trap - EXIT
fi
if [[ -d "$FP_CHROME_DIR" ]]; then
  lock_down_tree "$FP_CHROME_DIR"
fi

echo "==> [2/7] Building Rust nyx-sandbox natively against host glibc..."
SB_BUILD="$(mktemp -d /tmp/nyx-sandbox-build.XXXXXX)"
CARGO_TARGET_DIR="$SB_BUILD" cargo build --release --manifest-path "${REPO_DIR}/core/nyx-sandbox/Cargo.toml"
install -m 0755 "${SB_BUILD}/release/nyx-sandbox" /usr/local/bin/nyx-sandbox
rm -rf "$SB_BUILD"

echo "==> [3/7] Installing static Post-Quantum Go binaries (nyxd, nyx)..."
if [[ -n "$PREBUILT_BIN_DIR" && -x "${PREBUILT_BIN_DIR}/nyxd" && -x "${PREBUILT_BIN_DIR}/nyx" ]]; then
  install -m 0755 "${PREBUILT_BIN_DIR}/nyxd" /usr/local/bin/nyxd
  install -m 0755 "${PREBUILT_BIN_DIR}/nyx" /usr/local/bin/nyx
elif [[ -x "${REPO_DIR}/bin/nyxd" && -x "${REPO_DIR}/bin/nyx" ]]; then
  install -m 0755 "${REPO_DIR}/bin/nyxd" /usr/local/bin/nyxd
  install -m 0755 "${REPO_DIR}/bin/nyx" /usr/local/bin/nyx
else
  if ! command -v go >/dev/null 2>&1; then
    echo "Go 1.27+ is required when prebuilt static binaries are not bundled." >&2
    exit 1
  fi
  (cd "${REPO_DIR}/core/nyxd" && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /usr/local/bin/nyxd ./cmd/nyxd)
  (cd "${REPO_DIR}/open/cli" && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /usr/local/bin/nyx .)
  chmod 0755 /usr/local/bin/nyxd /usr/local/bin/nyx
fi

echo "==> [4/7] Configuring unprivileged user, directories & AppArmor userns profile..."
if ! id -u nyx >/dev/null 2>&1; then
  useradd --system --home-dir /var/lib/nyx --shell /usr/sbin/nologin nyx
fi
install -d -m 0700 -o nyx -g nyx /var/lib/nyx /var/lib/nyx/workspace
install -d -m 0750 -o nyx -g nyx /run/nyx
install -d -m 0755 /etc/nyx
install -d -m 0700 /root/.config/nyx

cat >/etc/nyx/nyxd.env <<EOF
NYX_DOMAIN=${DOMAIN}
NYX_TRUST_PROXY=true
EOF
chmod 0640 /etc/nyx/nyxd.env
chown root:nyx /etc/nyx/nyxd.env

install -m 0644 "${REPO_DIR}/deploy/vps/nyx-sandbox.apparmor" /etc/apparmor.d/nyx-sandbox
install -m 0644 "${REPO_DIR}/deploy/vps/nyx-fp-chromium.apparmor" /etc/apparmor.d/nyx-fp-chromium
if command -v apparmor_parser >/dev/null 2>&1 && [[ -d /sys/kernel/security/apparmor ]]; then
  apparmor_parser -r /etc/apparmor.d/nyx-sandbox
  apparmor_parser -r /etc/apparmor.d/nyx-fp-chromium
fi

echo "==> [5/7] Configuring firewall (UFW: 22, 80, 443/tcp+udp)..."
ufw allow 22/tcp >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw allow 443/udp >/dev/null
ufw --force enable >/dev/null

echo "==> [6/7] Installing and starting hardened nyxd.service..."
install -m 0644 "${REPO_DIR}/deploy/vps/nyxd.service" /etc/systemd/system/nyxd.service
# The unit must leave nyx-sandbox its namespaces. Ask the sandbox itself, under the same settings.
rm -f /etc/systemd/system/nyxd.service.d/10-kernel-tunables.conf
if ! sandbox_works_in_unit /etc/systemd/system/nyxd.service; then
  echo "WARNING: nyx-sandbox cannot isolate commands on this server. Nyx will refuse to run them." >&2
fi
systemctl daemon-reload
systemctl enable nyxd.service
systemctl restart nyxd.service # also picks up new binaries and unit settings on an update

# Wait for nyxd admin socket & HTTP listener
for i in $(seq 1 30); do
  if [[ -S /run/nyx/admin.sock ]] && curl -fsS http://127.0.0.1:3080/api/v1/health >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

if ! kernel_settings_are_read_only "$(systemctl show -p MainPID --value nyxd.service)"; then
  echo "WARNING: kernel settings are not fully protected from nyxd on this system." >&2
fi

echo "==> [7/7] Configuring Caddy TLS 1.3 reverse proxy for ${DOMAIN}..."
sed "s|__NYX_DOMAIN__|${DOMAIN}|g" "${REPO_DIR}/deploy/vps/Caddyfile" >/etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile >/dev/null
systemctl enable --now caddy.service
systemctl reload caddy.service || systemctl restart caddy.service

echo ""
echo "Nyx Sovereign OS 8.0.0 deployed successfully for https://${DOMAIN}"
/usr/local/bin/nyx status
