import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const INSTALL = readFileSync(resolve(import.meta.dirname, '../../../install.sh'), 'utf8')

/** The step of install.sh that brings a server to the newest version, with real repositories. */
describe('an update on the server', () => {
  let root: string
  let server: string
  let source: string

  const git = (dir: string, ...args: string[]): string => execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  function commit(dir: string, name: string, content: string): void {
    writeFileSync(join(dir, name), content)
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', `Change ${name}`)
  }
  /** Write every commit of main anew, with another name on it and the same files. */
  function writeHistoryAnew(): void {
    let last = ''
    for (const old of git(source, 'rev-list', '--reverse', 'main').split('\n')) {
      last = git(source, '-c', 'user.name=Somebody else', 'commit-tree', `${old}^{tree}`, '-m', 'The same', ...(last === '' ? [] : ['-p', last]))
    }
    git(source, 'reset', '-q', '--hard', last)
  }
  function update(env: Record<string, string> = {}): { ok: boolean, said: string } {
    const script = INSTALL.replace(/\nnyx_main\n$/, '\nset -euo pipefail\nnyx_get_code\n')
    const { status, stdout, stderr } = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, NYX_DIR: server, NYX_REPO: source, NYX_BRANCH: 'main', ...env } })
    return { ok: status === 0, said: stdout + stderr }
  }
  const isNewest = (): boolean => git(server, 'rev-parse', 'HEAD') === git(source, 'rev-parse', 'main')

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nyx-update-'))
    server = join(root, 'server')
    source = join(root, 'source')
    execFileSync('git', ['init', '-q', '-b', 'main', source])
    commit(source, '.gitignore', '.env\n')
    commit(source, 'Caddyfile', 'one\n')
    commit(source, 'app.js', 'one\n')
    expect(update().ok).toBe(true)
    writeFileSync(join(server, '.env'), 'KEY=mine\n')
  })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  it.each([
    ['the usual way', () => {}],
    ['when the history was written anew', writeHistoryAnew],
  ])('gets the newest version and leaves .env, %s', (_when, change) => {
    change()
    commit(source, 'app.js', 'two\n')
    expect(update()).toMatchObject({ ok: true })
    expect(isNewest()).toBe(true)
    expect(git(server, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
    expect(git(server, 'status', '--porcelain')).toBe('')
    expect(readFileSync(join(server, '.env'), 'utf8')).toBe('KEY=mine\n')
    // The next one is an ordinary update again.
    commit(source, 'app.js', 'three\n')
    expect(update().ok && isNewest()).toBe(true)
  })

  it.each([
    ['the usual way', () => {}],
    ['when the history was written anew', writeHistoryAnew],
  ])('takes only the version that the owner said yes to in server care, %s', (_when, change) => {
    change()
    commit(source, 'app.js', 'two\n')
    const agreed = git(source, 'rev-parse', 'main')
    expect(update({ NYX_COMMIT: agreed }).ok && isNewest()).toBe(true)
    commit(source, 'app.js', 'three\n')
    const { ok, said } = update({ NYX_COMMIT: agreed })
    expect(ok).toBe(false)
    expect(said).toContain('even newer version since your yes')
    expect(git(server, 'rev-parse', 'HEAD')).toBe(agreed)
  })

  it('keeps a file that was changed by hand, as long as the new version has no other one', () => {
    writeFileSync(join(server, 'Caddyfile'), 'by hand\n')
    writeHistoryAnew()
    commit(source, 'app.js', 'two\n')
    expect(update().ok && isNewest()).toBe(true)
    expect(readFileSync(join(server, 'Caddyfile'), 'utf8')).toBe('by hand\n')
  })

  it.each([
    ['changed a file that the new version changes too', () => { writeFileSync(join(server, 'app.js'), 'by hand\n') }],
    ['has a file of their own where the new version puts one', () => { writeFileSync(join(server, 'new.js'), 'by hand\n') }],
    ['made a commit of their own', () => { commit(server, 'Caddyfile', 'by hand\n') }],
  ])('stops, and changes nothing, when the owner %s', (_what, change) => {
    change()
    const before = git(server, 'rev-parse', 'HEAD')
    const files = ['app.js', 'Caddyfile', 'new.js'].map(name => existsSync(join(server, name)) && readFileSync(join(server, name), 'utf8'))
    writeHistoryAnew()
    commit(source, 'app.js', 'two\n')
    commit(source, 'new.js', 'one\n')
    const { ok, said } = update()
    expect(ok).toBe(false)
    expect(said).toContain('changed by hand')
    expect(git(server, 'rev-parse', 'HEAD')).toBe(before)
    expect(['app.js', 'Caddyfile', 'new.js'].map(name => existsSync(join(server, name)) && readFileSync(join(server, name), 'utf8'))).toEqual(files)
  })

  it('goes back to the previous version and restores the backup when the new version fails to start', () => {
    const before = git(server, 'rev-parse', 'HEAD')
    commit(source, 'app.js', 'broken\n')
    expect(update().ok && isNewest()).toBe(true)

    const logFile = join(root, 'ctl.log')
    const backupFile = join(root, 'backup.tar.gz')
    writeFileSync(backupFile, 'saved-data')
    const fakeCtl = join(root, 'fake-ctl')
    writeFileSync(fakeCtl, `#!/usr/bin/env bash\necho "$*" >> "${logFile}"\n`)
    chmodSync(fakeCtl, 0o755)

    const digest = createHash('sha256').update('saved-data').digest('hex')
    const script = INSTALL.replace(/\nnyx_main\n$/, `\nset -euo pipefail\nbackup_sha="${digest}"\nnyx_rollback "${fakeCtl}" "${before}" "${backupFile}" yes\n`)
    // Do not start an old binary on 5.0 state if the pre-upgrade archive changed.
    writeFileSync(backupFile, 'changed-data')
    const rejected = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, NYX_DIR: server } })
    expect(rejected.status).not.toBe(0)
    expect(rejected.stdout + rejected.stderr).toContain('missing or changed')
    expect(existsSync(logFile)).toBe(false)
    expect(isNewest()).toBe(true)
    writeFileSync(backupFile, 'saved-data')
    const { status, stdout, stderr } = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, NYX_DIR: server } })
    expect(status).not.toBe(0)
    expect(stdout + stderr).toContain('returned to the previous version')
    expect(git(server, 'rev-parse', 'HEAD')).toBe(before)
    expect(readFileSync(join(server, 'app.js'), 'utf8')).toBe('one\n')
    expect(readFileSync(logFile, 'utf8').trim().split('\n')).toEqual([
      `restore-update ${backupFile} ${digest}`,
      'build',
      'start',
    ])
  })

  it('goes back without restoring data when the build fails before starting', () => {
    const before = git(server, 'rev-parse', 'HEAD')
    commit(source, 'app.js', 'broken-build\n')
    expect(update().ok && isNewest()).toBe(true)

    const logFile = join(root, 'ctl-build.log')
    const backupFile = join(root, 'backup.tar.gz')
    writeFileSync(backupFile, 'saved-data')
    const fakeCtl = join(root, 'fake-ctl-build')
    writeFileSync(fakeCtl, `#!/usr/bin/env bash\necho "$*" >> "${logFile}"\n`)
    chmodSync(fakeCtl, 0o755)

    const script = INSTALL.replace(/\nnyx_main\n$/, `\nset -euo pipefail\nnyx_rollback "${fakeCtl}" "${before}" "${backupFile}" no\n`)
    const { status, stdout, stderr } = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, NYX_DIR: server } })
    expect(status).not.toBe(0)
    expect(stdout + stderr).toContain('returned to the previous version')
    expect(git(server, 'rev-parse', 'HEAD')).toBe(before)
    expect(readFileSync(logFile, 'utf8').trim().split('\n')).toEqual([
      'build',
      'start',
    ])
  })
})
