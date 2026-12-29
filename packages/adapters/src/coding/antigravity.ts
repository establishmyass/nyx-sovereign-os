/**
 * The Google CLI supplies its own ACP server. Fetch only on demand, inside
 * the isolated agent home, and use the same release for sign-in and work.
 * Linux URLs and SHA-256 from https://formulae.brew.sh/api/cask/antigravity-cli.json
 * @module @nyx-os/adapters/coding/antigravity
 */

import type { ProgramCall } from '@nyx-os/slots'

const VERSION = '1.6.4-4620199824064512'
const BOOT = `set -eu
umask 077
saved_path=$PATH
PATH=/usr/bin:/bin
case "$(uname -sm)" in
  "Linux x86_64") path=linux-x64/cli_linux_x64.tar.gz; hash=67034c90fbd89a50bf474a1031c2aef8a4af9233ee9bab085a103636cd417ff0 ;;
  "Linux aarch64") path=linux-arm/cli_linux_arm64.tar.gz; hash=eeade1b2b4f13bb950c1eceea202ba3ed3476ddc09a356ee442c711293361564 ;;
  *) echo 'Antigravity requires a Linux x64 or arm64 workspace.' >&2; exit 1 ;;
esac
cache="$HOME/.cache/nyx/agy-${VERSION}"
mkdir -p "$cache"
archive="$cache/cli.tar.gz"
# Keep ACP stdout clean even on Linux implementations that print failed checks with --status.
verify() { printf '%s  %s\\n' "$hash" "$1" | sha256sum --check --status >/dev/null; }
if ! verify "$archive" 2>/dev/null; then
  tmp=$(mktemp "$cache/download.XXXXXXXX")
  trap 'rm -f "$tmp"' EXIT
  (unset GEMINI_API_KEY GOOGLE_GEMINI_BASE_URL
   curl --disable --fail --silent --show-error --proto '=https' --connect-timeout 15 --max-time 210 \
     "https://storage.googleapis.com/antigravity-public/antigravity-cli/${VERSION}/$path" -o "$tmp")
  verify "$tmp" || { echo 'Antigravity download failed SHA-256 verification.' >&2; exit 1; }
  mv -fT "$tmp" "$archive"
fi
tar --no-same-owner -xzf "$archive" -C "$cache"
export AGY_CLI_DISABLE_AUTO_UPDATE=true
export AGY="$cache/antigravity"
if [ "$1" = login ]; then
  exec script --echo never -qefc '"$AGY" login --no-browser' /dev/null
fi
if [ "$1" = headless ]; then
  shift
fi
export PATH="$saved_path"
exec "$AGY" "$@"`

export function agy(action: 'login' | 'acp' | 'headless', extraArgs: readonly string[] = []): ProgramCall {
  const args = action === 'acp'
    ? ['--process-per-session', ...extraArgs]
    : action === 'headless'
      ? [...extraArgs]
      : []
  return { command: '/bin/sh', args: ['-c', BOOT, 'agy', action, ...args], env: {} }
}
