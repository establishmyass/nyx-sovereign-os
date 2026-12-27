import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BIN } from './outside/support/nyx.ts'

const ROOT = resolve(import.meta.dirname, '../../..')

/** The scripts of the server as they are, with a stand-in for Docker that runs her program right here. */
describe.skipIf(process.platform !== 'linux')('the scripts of the server', () => {
  let folder: string
  const at = (...path: string[]): string => join(folder, ...path)
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-scripts-'))
    mkdirSync(at('bin'))
    program('docker', `case "$1" in
  ps) [ ! -e '${at('running')}' ] || echo sovereign-agent ;;
  compose)
    echo "$*" >>'${at('asked')}'
    while [ "$#" -gt 0 ] && [ "$1" != node ]; do shift; done
    [ "$#" -gt 1 ] || exit 0
    shift 2
    exec '${process.execPath}' '${BIN}' "$@" ;;
esac`)
  })
  afterEach(() => { rmSync(folder, { recursive: true, force: true }) })
  function program(name: string, script: string): void {
    writeFileSync(at('bin', name), `#!/bin/bash\n${script}\n`)
    chmodSync(at('bin', name), 0o755)
  }
  const env = (): NodeJS.ProcessEnv => ({ PATH: `${at('bin')}:${process.env.PATH ?? ''}`, HOME: folder, LANG: 'C.UTF-8', NYX_HOME: at('home'), NYX_DOMAIN_IN_APP: 'true' })

  function sovereignctl(...args: string[]): { code: number | null, out: string } {
    cpSync(join(ROOT, 'deploy/vps'), at('vps'), { recursive: true })
    const { status, stdout, stderr } = spawnSync('bash', [at('vps/sovereignctl'), ...args], { env: env(), encoding: 'utf8', input: '' })
    return { code: status, out: `${stdout}${stderr}` }
  }

  it('knows when she is set up, takes the domain without a question, and says what is missing instead of a link', () => {
    // This server has no IPv4, so nobody can say its address.
    program('ip', 'exit 2')
    expect(sovereignctl('is-configured')).toEqual({ code: 1, out: '' })
    expect(sovereignctl('setup', '--before-start', 'domain', 'nyx.example.org').code).toBe(0)
    // Nobody can be asked there, so Docker must not look for a terminal.
    expect(readFileSync(at('asked'), 'utf8')).toMatch(/ run --rm --no-deps -T sovereign node \S+ setup --no-hint domain nyx\.example\.org\n/)
    const link = sovereignctl('link')
    expect(link.code).toBe(0)
    expect(link.out).toMatch(/Not finished yet: run \S*sovereignctl setup\nMissing: a password, an AI model\n/)
    expect(link.out).not.toContain('https://')
    expect(sovereignctl('is-configured').code).toBe(1)
  }, 30_000)

  it('starts her on a server without sshd, instead of ending without a word', () => {
    for (const name of ['sshd', 'ss']) program(name, 'exit 127')
    const run = (more: object): string => execFileSync('bash', ['-c', `set -euo pipefail; . '${join(ROOT, 'deploy/vps/firewall.sh')}'; ports="$(ssh_ports)"; echo "ports: $ports"`], { env: { ...env(), ...more }, encoding: 'utf8' })
    expect(run({})).toMatch(/^ports:/)
    expect(run({ SSH_CONNECTION: '203.0.113.9 50000 203.0.113.7 2222' })).toContain('2222')
  })

  it('updates a server whose owner gave sovereignctl back its right to run, and keeps what they changed themselves', () => {
    const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, encoding: 'utf8' })
    const control = 'deploy/vps/sovereignctl'
    mkdirSync(at('source/deploy/vps'), { recursive: true })
    writeFileSync(at('source', control), 'one\n', { mode: 0o644 })
    git(at('source'), 'init', '-q', '-b', 'main')
    git(at('source'), 'add', '.')
    git(at('source'), 'commit', '-qm', 'Without the right to run')
    git(folder, 'clone', '-q', at('source'), at('server'))
    writeFileSync(at('source', control), 'two\n')
    chmodSync(at('source', control), 0o755)
    git(at('source'), 'commit', '-qam', 'With it')
    chmodSync(at('server', control), 0o755)
    // Everything but the last line, which starts the setup.
    const functions = readFileSync(join(ROOT, 'install.sh'), 'utf8').replace(/\nnyx_main\n$/, '\n')
    const update = (): number | null => spawnSync('bash', ['-c', `${functions}\nNYX_DIR='${at('server')}'; git -C "$NYX_DIR" fetch -q origin main && nyx_take_version FETCH_HEAD`], { env: env() }).status
    expect(update()).toBe(0)
    expect(readFileSync(at('server', control), 'utf8')).toBe('two\n')
    expect(statSync(at('server', control)).mode & 0o111).toBe(0o111)

    writeFileSync(at('server', control), 'mine\n')
    writeFileSync(at('source', control), 'three\n')
    git(at('source'), 'commit', '-qam', 'Another one')
    expect(update()).not.toBe(0)
    expect(readFileSync(at('server', control), 'utf8')).toBe('mine\n')
  })
})
