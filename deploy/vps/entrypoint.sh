#!/usr/bin/env bash
set -euo pipefail

HOST_IP="${NYX_HOST:-0.0.0.0}"
PORT="${NYX_PORT:-${SOVEREIGN_PORT:-3080}}"

# Without its door for debuggers, so that a command that she runs can't change her while she runs.
exec node --disable-sigusr1 packages/cli/dist/bin.js up --host "$HOST_IP" --port "$PORT"
