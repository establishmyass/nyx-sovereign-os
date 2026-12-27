import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const VPS = resolve(import.meta.dirname, '../../../deploy/vps')

/** `nyx desktop on` and `off`, with a stand-in for Docker. */
describe.skipIf(process.platform !== 'linux')('turning the desktop on her server on and off', () => {
  let folder: string
  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-desktop-')) })
  afterEach(() => { rmSync(folder, { recursive: true, force: true }) })

  function run(command: string, before: string, compose = 'echo "compose $*"'): { readonly code: number | null, readonly out: string, readonly after: string } {
    const env = join(folder, '.env')
    writeFileSync(env, `TZ=UTC\nCOMPOSE_PROFILES=${before}\n`)
    const { status, stdout, stderr } = spawnSync('bash', ['-c', `set -euo pipefail
      unset COMPOSE_PROFILES; ENV_FILE="$2/.env"; ME=nyx
      set_env() { sed -i "s|^$1=.*|$1=$2|" "$ENV_FILE"; }
      read_env() { sed -n "s|^$1=||p" "$ENV_FILE" | tail -n 1; }
      docker() { :; }
      compose() { ${compose}; }
      . "$1"
      ${command}`, 'bash', join(VPS, 'desktop.sh'), folder], { encoding: 'utf8' })
    return { code: status, out: stdout + stderr, after: /^COMPOSE_PROFILES=(.*)$/m.exec(readFileSync(env, 'utf8'))?.[1] ?? 'nothing there' }
  }

  it.each([['browser', 'browser,desktop'], ['', 'desktop'], ['browser,tailnet', 'browser,tailnet,desktop'], ['browser,desktop', 'browser,desktop']])('turns it on beside "%s"', (before, after) => {
    const { code, out, ...found } = run('desktop on', before)
    expect([code, found.after], out).toEqual([0, after])
    expect(out).toMatch(/compose build --quiet desktop\ncompose up -d --no-deps desktop/)
  })

  it.each([['browser,desktop', 'browser'], ['desktop', ''], ['desktop,tailnet', 'tailnet'], ['browser', 'browser']])('turns it off in "%s", and leaves the rest', (before, after) => {
    const { code, out, ...found } = run('desktop off', before)
    expect([code, found.after], out).toEqual([0, after])
  })

  it('leaves everything as it was when it doesn\'t start', () => {
    const { code, out, after } = run('desktop on', 'browser', 'return 1')
    expect([code, after], out).toEqual([1, 'browser'])
  })

  it('has no network, no rights and no way to write outside of its folders', () => {
    const compose = readFileSync(join(VPS, 'docker-compose.yml'), 'utf8')
    const part = /\n {2}desktop:\n([\s\S]*?)\n {2}\w/.exec(compose)?.[1] ?? ''
    for (const line of ['network_mode: none', 'read_only: true', '- no-new-privileges:true', 'cap_drop:\n      - ALL', 'profiles:\n      - desktop']) expect(part).toContain(line)
    expect(part).not.toMatch(/ports:|env_file:|privileged|sovereign_data|docker\.sock/)
    // The way out leaves it alone, because there is none.
    expect(readFileSync(join(VPS, 'docker-compose.egress.yml'), 'utf8')).not.toMatch(/^ {2}desktop:/m)
  })
})
