import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const VPS = resolve(import.meta.dirname, '../../../deploy/vps')

/** `nyx desktop on` and `off`, with a stand-in for Docker. */
describe.skipIf(process.platform !== 'linux')('turning the desktop on the server on and off', () => {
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
      engine() { :; }
      egress_is_on() { return 1; }
      egress_is_closed() { return 1; }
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

  it('keeps the desktop profile enabled when removal fails', () => {
    const result = run('desktop off', 'desktop,browser', 'return 1')
    expect([result.code, result.after]).toEqual([1, 'desktop,browser'])
    expect(result.out).not.toContain('Server desktop is off')
  })

  it('starts the browser only after a health check and preserves the desktop and tailnet', () => {
    const { code, out, after } = run('browser on', 'desktop,tailnet')
    expect([code, after], out).toEqual([0, 'desktop,tailnet,browser'])
    expect(out).toContain('compose up -d --wait --wait-timeout 90 browser-vault')
    expect(run('browser off', after).after).toEqual('desktop,tailnet')
  })

  it('reports failed browser starts and preserves the previous profiles', () => {
    const failed = run('browser on', 'desktop', 'echo "compose $*"; [ "$1" != up ]')
    expect([failed.code, failed.after]).toEqual([1, 'desktop'])
    expect(failed.out).toContain('compose --profile browser rm -fs browser-vault')
    const blocked = run('egress_is_on() { return 0; }; browser on', 'browser,desktop')
    expect([blocked.code, blocked.after]).toEqual([1, 'browser,desktop'])
    expect(blocked.out).toContain('compose --profile browser rm -fs browser-vault')
    const stays = run('browser off', 'browser', 'return 1')
    expect([stays.code, stays.after]).toEqual([1, 'browser'])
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
