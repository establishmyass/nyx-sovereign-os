import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const FIREWALL = resolve(import.meta.dirname, '../../../deploy/vps/firewall.sh')

/** The script that sovereignctl loads, with stand-ins for Docker and for her container. Docker reads what it leaves in .env. */
describe.skipIf(process.platform !== 'linux')('which addresses of the server her web ports listen on', () => {
  let folder: string
  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-ports-')) })
  afterEach(() => { rmSync(folder, { recursive: true, force: true }) })

  /** What stands in .env after the ports were set. `address` is what she says herself while she runs, and undefined when she doesn't. */
  function listensOn(domainInEnv: string, address?: string, before = '127.0.0.1:'): string {
    const env = join(folder, '.env')
    writeFileSync(env, `SOVEREIGN_DOMAIN=${domainInEnv}\nNYX_WEB_LISTEN=${before}\n`)
    execFileSync('bash', ['-c', `set -euo pipefail
      SCRIPT_DIR="$2"; ENV_FILE="$2/.env"; NYX_BIN=bin.js; SAYS="$3"
      . "$1"
      id() { echo 1000; }
      docker() { return 1; }
      is_running() { [ -n "$SAYS" ]; }
      compose() { printf '%s\\n' "$SAYS"; }
      set_web_ports || true`, 'bash', FIREWALL, folder, address ?? ''], { stdio: ['ignore', 'ignore', 'inherit'] })
    return /^NYX_WEB_LISTEN=(.*)$/m.exec(readFileSync(env, 'utf8'))?.[1] ?? 'nothing there'
  }

  it.each([
    ['localhost', undefined],
    ['localhost', 'https://localhost'],
    ['agent.example.com', 'http://127.0.0.1:3080'],
    ['', 'https://nyx.localhost'],
    ['', undefined],
  ])('only the server itself, with "%s" in .env while she says %s', (domain, address) => {
    expect(listensOn(domain, address)).toBe('127.0.0.1:')
    expect(listensOn(domain, address, '')).toBe('127.0.0.1:')
  })

  it.each([
    ['nyx.example.org', undefined],
    ['nyx.example.org', 'https://nyx.example.org'],
    ['localhost', 'https://nyx.example.org'],
  ])('every address, with "%s" in .env while she says %s', (domain, address) => {
    expect(listensOn(domain, address)).toBe('')
  })
})
