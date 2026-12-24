#!/usr/bin/env bash
set -euo pipefail

MODE="docker"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --mode=*)
      MODE="${1#*=}"
      shift
      ;;
    -h|--help)
      echo "Usage: ./install.sh [--mode docker|systemd]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

install_docker_mode() {
  if ! command -v docker >/dev/null 2>&1; then
    echo "Docker is not installed. Install Docker Engine + Compose v2 first: https://docs.docker.com/engine/install/" >&2
    exit 1
  fi
  if [ ! -f "$SCRIPT_DIR/.env" ]; then
    cp "$SCRIPT_DIR/.env.example" "$SCRIPT_DIR/.env"
    chmod 600 "$SCRIPT_DIR/.env"
    echo "Created $SCRIPT_DIR/.env from .env.example — fill in the domain and at least one model API key."
  fi
  mkdir -p "$SCRIPT_DIR/backups"
  echo "Building and starting Sovereign Agent OS stack..."
  docker compose -f "$SCRIPT_DIR/docker-compose.yml" --env-file "$SCRIPT_DIR/.env" up -d --build
  echo "Done. Set your password and authenticator app with: $SCRIPT_DIR/sovereignctl setup-link"
}

install_systemd_mode() {
  if [ "$(id -u)" -ne 0 ]; then
    echo "systemd installation must run as root (try: sudo ./install.sh --mode systemd)." >&2
    exit 1
  fi
  if ! id sovereign >/dev/null 2>&1; then
    useradd --system --home-dir /var/lib/sovereign --create-home --shell /usr/sbin/nologin sovereign
  fi
  mkdir -p /opt/sovereign /var/lib/sovereign /etc/sovereign
  chmod 700 /var/lib/sovereign /etc/sovereign
  if [ ! -f "$REPO_ROOT/packages/cli/dist/bin.js" ]; then
    echo "Building production Nyx OS v1.0 artifacts before systemd install..."
    (cd "$REPO_ROOT" && pnpm install --frozen-lockfile && pnpm run build)
  fi
  cp -a "$REPO_ROOT/." /opt/sovereign/
  chown -R sovereign:sovereign /opt/sovereign /var/lib/sovereign
  if [ ! -f /etc/sovereign/sovereign.env ]; then
    cp "$SCRIPT_DIR/.env.example" /etc/sovereign/sovereign.env
    chmod 600 /etc/sovereign/sovereign.env
    chown root:sovereign /etc/sovereign/sovereign.env
  fi
  install -m 0644 "$SCRIPT_DIR/sovereign.service" /etc/systemd/system/sovereign.service
  systemctl daemon-reload
  systemctl enable --now sovereign.service
  echo "Installed sovereign.service. Check logs with: journalctl -u sovereign -f"
}

case "$MODE" in
  docker)
    install_docker_mode
    ;;
  systemd)
    install_systemd_mode
    ;;
  *)
    echo "Unsupported --mode '$MODE'. Expected 'docker' or 'systemd'." >&2
    exit 2
    ;;
esac
