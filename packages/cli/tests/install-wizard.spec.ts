import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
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

  it.skipIf(!existsSync('/etc/os-release') || !/^ID=(debian|ubuntu)$/m.test(readFileSync('/etc/os-release', 'utf8')))('passes its own timestamp across sudo without trusting an environment value', () => {
    const forged = '1700000000000:1000'
    // No real sudo in this PATH, even if the mock cannot be executed.
    symlinkSync('/bin/bash', join(folder, 'bash'))
    writeFileSync(join(folder, 'sudo'), '#!/bin/bash\nprintf "%s" "${!#}"\n', { mode: 0o700 })
    const result = run('uname() { echo Linux; }; id() { echo 1000; }; nyx_has_terminal() { return 1; }; nyx_main', {
      PATH: folder, NYX_INSTALL_CLOCK: forged, install_clock: forged,
    })
    expect(result.status, result.out).toBe(0)
    expect(result.out).toMatch(/^\d{13}:\d+$/)
    expect(result.out).not.toBe(forged)
    expect(Math.abs(Date.now() - Number(result.out.split(':')[0]))).toBeLessThan(5000)
    expect(readFileSync(join(folder, 'wizard'), 'utf8')).not.toContain(forged)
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

  function updateFixture(): void {
    writeFileSync(join(folder, 'deploy/vps/sovereignctl'), `set -eu
echo "$1" >> steps
case "$1" in
  has-data) exit "\${PROBE:-0}" ;;
  backup)
    mkdir -p deploy/vps/backups
    out="$NYX_DIR/deploy/vps/backups/sovereign-backup-sample.tar.gz.age"
    (umask 077; echo saved > "$out")
    if [ "\${BAD:-}" = yes ]; then chmod 644 "$out"; fi
    echo "Backup created: $out" ;;
  restore-update)
    test "$3  -" = "$(sha256sum <"$2")"
    exit "\${RESTORE:-0}" ;;
esac`)
  }
  const update = `control="$NYX_DIR/deploy/vps/sovereignctl"
prev_commit="previous"
backup_file=""
backup_sha=""
docker() { [ "$1" = volume ] || return 2; echo sovereign_sovereign_data; }
git() { echo reset >> steps; }
nyx_checkpoint "$control"`
  const rollback = 'nyx_rollback "$control" "$prev_commit" "$backup_file" yes'

  it.each(['docker', 'podman'])('pins even a stopped %s volume, then restores it before switching revisions', engine => {
    updateFixture()
    const result = run(update + '\n' + rollback, { NYX_ENGINE: engine })
    expect(result.status).toBe(1) // The attempted update failed. Service recovery succeeded.
    expect(result.out).toContain('returned to the previous version')
    expect(readFileSync(join(folder, 'steps'), 'utf8')).toBe(
      (engine === 'podman' ? 'has-data\n' : '') + 'backup\nrestore-update\nreset\nbuild\nstart\n')
  })

  it.each([
    { reason: 'an unsafe snapshot', bad: 'yes' },
    { reason: 'changed bytes', replace: true },
    { reason: 'a failed restore', restore: '1' },
    { reason: 'an unreadable volume', probe: '2' },
    { reason: 'no pre-upgrade data snapshot', probe: '1' },
  ])('never boots the old binary when there is $reason', options => {
    updateFixture()
    const result = run([update, options.replace ? 'echo changed > "$backup_file"' : '', rollback].join('\n'), {
      NYX_ENGINE: 'podman', BAD: options.bad ?? '', RESTORE: options.restore ?? '0', PROBE: options.probe ?? '0',
    })
    expect(result.status, result.out).toBe(1)
    expect(readFileSync(join(folder, 'steps'), 'utf8')).not.toMatch(/reset|build|start/)
  })

  it('schedules automatic Docker-to-Podman migration for unmarked or Docker deployments', () => {
    writeFileSync(envFile(), 'SOVEREIGN_DOMAIN=existing.test\n')
    expect(run('nyx_runtime; nyx_make_env; echo "$NYX_ENGINE:$NYX_MIGRATE_DOCKER"')).toEqual({ status: 0, out: 'podman:yes\n' })
    expect(run('nyx_runtime', { NYX_ENGINE: 'docker' }).status).toBe(1)
    expect(readFileSync(envFile(), 'utf8')).toBe('SOVEREIGN_DOMAIN=existing.test\n')
    writeFileSync(envFile(), 'SOVEREIGN_DOMAIN=existing.test\nNYX_ENGINE=docker\n')
    expect(run('nyx_runtime; echo "$NYX_ENGINE:$NYX_MIGRATE_DOCKER"')).toEqual({ status: 0, out: 'podman:yes\n' })
  })

  it('rolls back a failed Docker-to-Podman migration back to Docker without deleting Docker data', () => {
    updateFixture()
    const result = run(update + '\ngit() { if [ "$3" = rev-parse ]; then echo newer; else echo reset >> steps; fi; }\n' + rollback, { NYX_ENGINE: 'podman', NYX_MIGRATE_DOCKER: 'yes' })
    expect(result.status).toBe(1)
    expect(result.out).toContain('returned to the previous Docker setup')
    expect(readFileSync(join(folder, 'steps'), 'utf8')).toBe('backup\nrollback-docker-migration\nreset\nbuild\nstart\n')
  })

  it('does not silently choose a runtime if the marker is damaged', () => {
    writeFileSync(envFile(), 'NYX_ENGINE=podman\nNYX_ENGINE=docker\n')
    expect(run('nyx_runtime').status).toBe(1)
  })
})
