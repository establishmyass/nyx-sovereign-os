#!/usr/bin/env bash
set -euo pipefail

HOST_IP="${NYX_HOST:-0.0.0.0}"
PORT="${NYX_PORT:-${SOVEREIGN_PORT:-3080}}"

exec node packages/cli/dist/bin.js up --host "$HOST_IP" --port "$PORT"
