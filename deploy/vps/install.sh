#!/usr/bin/env bash
set -euo pipefail

MODE=""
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
      echo "Usage: ./install.sh [--mode podman|docker|systemd]"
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
    echo "Created $SCRIPT_DIR/.env from .env.example. Set the domain here and add a model in the app."
  fi
  if ! command -v age >/dev/null || ! command -v age-keygen >/dev/null; then
    echo "For encrypted server backups install age (Debian or Ubuntu: sudo apt-get install age)." >&2
  fi
  (umask 077 && mkdir -p "$SCRIPT_DIR/backups")
  # shellcheck source=addresses.sh
  . "$SCRIPT_DIR/addresses.sh"
  echo "Building and starting Sovereign Agent OS stack..."
  local files=(-f "$SCRIPT_DIR/docker-compose.yml")
  if grep -q '^NYX_WAY_OUT=on$' "$SCRIPT_DIR/.env"; then files+=(-f "$SCRIPT_DIR/docker-compose.egress.yml"); fi
  if ! docker compose "${files[@]}" --env-file "$SCRIPT_DIR/.env" up -d --build; then
    echo "Docker could not start everything. If a port is already in use, 'sudo ss -ltnp' shows which program has 80 or 443. Stop it, then run this again." >&2
    exit 1
  fi
  echo "For a manual install, use $SCRIPT_DIR/sovereignctl setup domain and $SCRIPT_DIR/sovereignctl setup password. Then add a model in the app."
}

# Use the same public runtime tree as Docker. Never copy a checkout, its .env or backups to the service.
install_service_files() (
  local destination="$1" node="$2" stage
  cd "$REPO_ROOT"
  stage="$(mktemp -d)"
  trap 'rm -rf -- "$stage"' EXIT
  "$node" scripts/stage-runtime.mjs "$stage/runtime"
  # Copy the children only, keeping the service directory's own private permissions.
  cp -a -- "$stage/runtime/"* "$destination/"
)

install_systemd_mode() {
  if [ "$(id -u)" -ne 0 ]; then
    echo "systemd installation must run as root (try: sudo ./install.sh --mode systemd)." >&2
    exit 1
  fi
  if ! id sovereign >/dev/null 2>&1; then
    useradd --system --home-dir /var/lib/sovereign --create-home --shell /usr/sbin/nologin sovereign
  fi
  install -d -o root -g sovereign -m 0750 /opt/sovereign
  mkdir -p /var/lib/sovereign /etc/sovereign
  chmod 700 /var/lib/sovereign /etc/sovereign
  local node
  node="$(PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin command -v node || true)"
  if [ -z "$node" ] || ! "$node" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; then
    echo "The service needs Node 24 or newer in /usr/local/bin or /usr/bin." >&2
    exit 1
  fi
  # Build every time, so that an update isn't left out.
  if command -v pnpm >/dev/null 2>&1; then
    (cd "$REPO_ROOT" && pnpm install --frozen-lockfile && pnpm run build)
  elif [ ! -f "$REPO_ROOT/packages/cli/dist/bin.js" ]; then
    echo "Install pnpm first, or run 'pnpm install && pnpm run build' in $REPO_ROOT as your own user." >&2
    exit 1
  fi
  install_service_files /opt/sovereign "$node"
  chown -R sovereign:sovereign /var/lib/sovereign
  if [ ! -f /etc/sovereign/sovereign.env ]; then
    cp "$SCRIPT_DIR/.env.example" /etc/sovereign/sovereign.env
    chmod 600 /etc/sovereign/sovereign.env
    chown root:sovereign /etc/sovereign/sovereign.env
  fi
  install -m 0644 "$SCRIPT_DIR/sovereign.service" /etc/systemd/system/sovereign.service
  systemctl daemon-reload
  systemctl enable sovereign.service
  systemctl restart sovereign.service
  echo "Nyx runs on http://127.0.0.1:3080. Logs: journalctl -u sovereign -f"
  echo "Set a password in a private terminal:"
  echo "  sudo systemctl stop sovereign"
  echo "  sudo -u sovereign NYX_HOME=/var/lib/sovereign node /opt/sovereign/packages/cli/dist/bin.js setup password"
  echo "  sudo systemctl start sovereign"
}

if [ -z "$MODE" ]; then
  if [ -f "$SCRIPT_DIR/.env" ]; then
    MODE="$(sed -n 's/^NYX_ENGINE=//p' "$SCRIPT_DIR/.env")"
    MODE="${MODE:-docker}"
  else
    MODE=podman
  fi
fi

case "$MODE" in
  podman)
    # Use the same guided installer and root-owned checkout as the public command.
    export NYX_ENGINE=podman
    exec bash "$REPO_ROOT/install.sh"
    ;;
  docker)
    if grep -qs '^NYX_ENGINE=podman$' "$SCRIPT_DIR/.env"; then
      echo "This installation uses Podman. Use nyx update or follow the migration guide." >&2
      exit 1
    fi
    install_docker_mode
    ;;
  systemd)
    install_systemd_mode
    ;;
  *)
    echo "Unsupported --mode '$MODE'. Expected 'podman', 'docker' or 'systemd'." >&2
    exit 2
    ;;
esac
