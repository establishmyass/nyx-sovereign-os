import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '../../..')
const installer = readFileSync(join(ROOT, 'install.sh'), 'utf8')
const helpers = installer.slice(0, installer.lastIndexOf('\nnyx_main\n'))

describe.skipIf(process.platform !== 'linux')('the one-line setup guide', () => {
  let folder: string
  const envFile = () => join(folder, 'deploy/vps/.env')
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-wizard-'))
    mkdirSync(join(folder, 'deploy/vps'), { recursive: true })
    writeFileSync(`${envFile()}.example`, 'SOVEREIGN_DOMAIN=agent.example.com\n')
  })
  afterEach(() => { rmSync(folder, { recursive: true, force: true }) })

  function run(words: string, values: Record<string, string> = {}, cols = 0) {
    expect(helpers.endsWith('}\n')).toBe(true)
    writeFileSync(join(folder, 'wizard'), `set -eu -o pipefail\n${helpers}\n${words}\n`)
    const args = cols ? ['-qec', `stty rows 24 cols ${cols}; bash wizard`, '/dev/null'] : ['wizard']
    const result = spawnSync(cols ? 'script' : 'bash', args, {
      cwd: folder, env: { PATH: process.env.PATH, TERM: 'xterm-256color', NYX_DIR: folder, ...values },
      input: '', encoding: 'utf8', timeout: 5000,
    })
    return { status: result.status, out: result.stdout + result.stderr }
  }

  it('shows the current step in a terminal and collapses build noise', () => {
    const result = run("nyx_panel 2 Build; nyx_progress 'Build images' echo noisy-build-output", {}, 80)
    expect(result.status, result.out).toBe(0)
    expect(result.out).toContain('SERVER SETUP')
    expect(result.out).toContain('✓ Review')
    expect(result.out).toContain('● Runtime')
    expect(result.out).toContain('○ Domain')
    expect(result.out).toContain('✓\x1b[0m  Build images')
    expect(result.out).not.toContain('noisy-build-output')
  })

  it('keeps plain text for narrow, unattended and non-interactive runs', () => {
    for (const options of [run('nyx_panel 3 Domain'), run('nyx_panel 3 Domain', {}, 40),
      run('nyx_panel 3 Domain', { NYX_YES: '1' }, 80), run('nyx_panel 3 Domain', { NO_COLOR: '1' }, 80)]) {
      expect(options.status, options.out).toBe(0)
      expect(options.out.trim()).toBe('[3/5] Domain')
    }
  })

  it('persists Podman on new installs and rejects an in-place volume switch', () => {
    const result = run('nyx_runtime; NYX_PROFILES=browser; nyx_make_env; echo "$NYX_LABEL"')
    expect(result).toEqual({ status: 0, out: 'Rootless Podman\n' })
    expect(statSync(envFile()).mode & 0o777).toBe(0o600)
    const saved = readFileSync(envFile(), 'utf8')
    expect(saved).toContain('NYX_ENGINE=podman\n')
    expect(run('nyx_runtime', { NYX_ENGINE: 'docker' }).status).toBe(1)
    expect(readFileSync(envFile(), 'utf8')).toBe(saved)
  })

  it('keeps an unmarked Docker deployment intact, even if Podman is available', () => {
    writeFileSync(envFile(), 'SOVEREIGN_DOMAIN=existing.test\n')
    expect(run('nyx_runtime; nyx_make_env; echo "$NYX_ENGINE"')).toEqual({ status: 0, out: 'docker\n' })
    expect(run('nyx_runtime', { NYX_ENGINE: 'podman' }).out).toContain('migration')
    expect(readFileSync(envFile(), 'utf8')).toBe('SOVEREIGN_DOMAIN=existing.test\n')
  })

  it('does not silently choose a runtime if the marker is damaged', () => {
    writeFileSync(envFile(), 'NYX_ENGINE=podman\nNYX_ENGINE=docker\n')
    expect(run('nyx_runtime').status).toBe(1)
  })
})
