import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SCRIPT = resolve(import.meta.dirname, '../../../deploy/vps/egress.sh')

/** `nyx egress on` and `off`, with stand-ins for Docker, for the router and for the start of all containers. */
describe.skipIf(process.platform !== 'linux')('turning the way out on and off', () => {
  let folder: string
  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-egress-')); writeFileSync(join(folder, '.env'), 'TZ=UTC\n') })
  afterEach(() => { rmSync(folder, { recursive: true, force: true }) })
  const setting = (): string => /^NYX_WAY_OUT=(.*)$/m.exec(readFileSync(join(folder, '.env'), 'utf8'))?.[1] ?? 'not there'

  function run(command: string, { version = '28.0.0', networks = 'sovereign_egress_front sovereign_egress_app', stub = '' } = {}): { readonly code: number | null, readonly out: string } {
    const { status, stdout, stderr } = spawnSync('bash', ['-c', `set -euo pipefail
      SCRIPT_DIR="$2"; ENV_FILE="$2/.env"; ME=nyx
      set_env() { sed -i "/^$1=/d" "$ENV_FILE"; echo "$1=$2" >>"$ENV_FILE"; }
      read_env() { sed -n "s|^$1=||p" "$ENV_FILE" | tail -n 1; }
      has_terminal() { return 1; }
      engine() { docker "$@"; }
      has_part() { return 0; }
      docker() {
        case "$1" in
          version) echo ${version} ;;
          compose) echo v2.40.3 ;;
          inspect) echo '${networks}' ;;
          *) echo "docker $*" >>"$SCRIPT_DIR/docker.log" ;;
        esac
      }
      compose() { echo "compose $* (way out: $(egress_is_on && echo on || echo off))"; }
      start_her() { echo "she starts (setting: $(read_env NYX_WAY_OUT))"; }
      . "$1"
      router() { echo "router $*"; }
      ${stub}
      ${command}`, 'bash', SCRIPT, folder], { encoding: 'utf8' })
    return { code: status, out: stdout + stderr }
  }

  it('keeps credentials out of terminal output and process arguments when entering the proxy field by field', () => {
    // Supply the terminal input from a test file without changing how read and printf handle spaces.
    const script = join(folder, 'egress.sh')
    writeFileSync(script, readFileSync(SCRIPT, 'utf8').replace('exec </dev/tty >/dev/tty', 'exec <"$SCRIPT_DIR/answers"'))
    writeFileSync(join(folder, 'answers'), '3\n2001:db8::1\n65536\n1080\nuser@example\n  a:@#%/中文  \n2\ny\n')
    const { status, stdout, stderr } = spawnSync('bash', ['-c', `set -eu
      . "$1"
      SCRIPT_DIR="$2"
      router() { echo "$*"; cat > "$SCRIPT_DIR/received"; }
      ask_proxy`, 'bash', script, folder], { encoding: 'utf8' })
    expect(status, stdout + stderr).toBe(0)
    expect(stdout).toContain('Port must be between')
    expect(stdout).toContain('begin browser --fields')
    expect(stdout + stderr).not.toMatch(/user@example|中文/)
    expect(readFileSync(join(folder, 'received'), 'utf8')).toBe('socks5\n2001:db8::1\n1080\nuser@example\n  a:@#%/中文  \n')
  })

  it('starts the router first, and her after that with the setting that closes the rest', () => {
    const { code, out } = run('egress on')
    expect(code, out).toBe(0)
    const order = ['compose build --quiet egress (way out: on)', 'router begin', 'she starts (setting: on)', 'The way out is on.'].map(words => out.indexOf(words))
    expect(order.every((at, index) => at >= 0 && at > (order[index - 1] ?? -1)), out).toBe(true)
    expect(setting()).toBe('on')
  })

  it('leaves everything as it was when the router doesn\'t start, or when the owner stops in the middle', () => {
    for (const stub of ['compose() { return 1; }', 'router() { return 1; }', 'router() { kill -INT $$; sleep 1; }']) {
      const { code, out } = run('egress on', { stub })
      expect(code, out).not.toBe(0)
      expect(out).not.toContain('she starts')
      expect(setting()).toBe('not there')
    }
  })

  it('starts her again each time, because the last one may have ended halfway', () => {
    expect(run('egress on', { stub: 'start_her() { return 1; }' }).code).not.toBe(0)
    expect(setting()).toBe('on')
    expect(run('egress on').out).toContain('she starts')
  })

  it('never says that it is on while something of hers is in an open network', () => {
    for (const networks of ['sovereign_sovereign_internal sovereign_sovereign_edge', 'sovereign_egress_app sovereign_sovereign_edge', 'sovereign_workspace', 'sovereign_browser']) {
      const { code, out } = run('egress on', { networks })
      expect(code, networks).toBe(1)
      expect(out).toContain('NOT closed')
      expect(out).not.toContain('The way out is on.')
    }
  })

  it('refuses a Docker that can\'t close a network, before it changes anything', () => {
    const { code, out } = run('egress on', { version: '27.5.1' })
    expect(code).toBe(1)
    expect(out).toContain('needs Docker 28')
    expect(setting()).toBe('not there')
  })

  it('asks for no proxy while the settings can\'t be read, and begins again only when the owner says so', () => {
    const broken = 'has_terminal() { return 0; }; ask_proxy() { echo "asks for a proxy"; }; router() { case "$1" in show) echo "Nothing goes out: the settings can\'t be read." ;; ways) ;; *) echo "router $*" ;; esac; }'
    expect(run('egress on', { stub: broken }).out).not.toContain('asks for a proxy')
    const { code, out } = run('egress reset', { stub: broken })
    expect(code, out).toBe(0)
    expect(out.indexOf('router reset')).toBeGreaterThan(-1)
    expect(out.indexOf('router begin')).toBeGreaterThan(out.indexOf('router reset'))
    const fine = run('egress reset', { stub: 'router() { echo "router $*"; }' })
    expect(fine.code).toBe(1)
    expect(fine.out).not.toContain('router reset')
  })

  it('turns it off, and says what that means', () => {
    run('egress on')
    const { code, out } = run('egress off')
    expect(code, out).toBe(0)
    expect(out).toContain('she starts (setting: off)')
    expect(readFileSync(join(folder, 'docker.log'), 'utf8')).toContain('docker rm -f sovereign-egress')
    expect(out).toContain('with the address of this server')
    expect(run('egress').out).toContain('The way out is off')
  })
})
