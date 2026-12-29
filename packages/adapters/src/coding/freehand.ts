/**
 * Microsoft FreeHand ACP launcher (MIT License, https://github.com/microsoft/FreeHand).
 * Runs inside Nyx's isolated workspace home and routes model requests through Nyx's metered key-door proxy.
 * @module @nyx-os/adapters/coding/freehand
 */

import type { ProgramCall } from '@nyx-os/slots'

const VERSION = '0.2.1'

const LAUNCH = `set -eu
umask 077
export FREEHAND_HOME="$HOME/.freehand"
export FREEHAND_NO_UPDATE_CHECK=1
mkdir -p "$FREEHAND_HOME"
set -- --provider anthropic
if [ -n "\${ANTHROPIC_BASE_URL:-}" ]; then
  set -- "$@" --api-base "$ANTHROPIC_BASE_URL" --api-key-env ANTHROPIC_API_KEY
fi
set -- "$@" acp
if command -v freehand >/dev/null 2>&1; then
  exec freehand "$@"
fi
if command -v uvx >/dev/null 2>&1; then
  exec uvx --from "freehand-ai==${VERSION}" freehand "$@"
fi
echo 'FreeHand requires the "freehand" CLI or "uvx" (uv) installed inside the workspace.' >&2
exit 1`

export function freehandAcp(): ProgramCall {
  return { command: '/bin/sh', args: ['-c', LAUNCH, 'freehand'], env: {} }
}
