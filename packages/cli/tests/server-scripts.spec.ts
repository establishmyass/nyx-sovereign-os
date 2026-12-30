import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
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
    mkdirSync(at('claim'), { mode: 0o700 })
    program('curl', 'printf 200')
    program('docker', `case "$1" in
  ps) [ ! -e '${at('running')}' ] || echo sovereign-agent ;;
  compose)
    echo "$*" >>'${at('asked')}'
    while [ "$#" -gt 0 ] && [ "$1" != node ]; do shift; done
    [ "$#" -gt 1 ] || exit 0
    shift 2
    if [ "$1" = qr ]; then cat >'${at('qr')}'; exit 0; fi
    exec '${process.execPath}' '${BIN}' "$@" ;;
esac`)
  })
  afterEach(() => { rmSync(folder, { recursive: true, force: true }) })
  function program(name: string, script: string): void {
    writeFileSync(at('bin', name), `#!/bin/bash\n${script}\n`)
    chmodSync(at('bin', name), 0o755)
  }
  const env = (): NodeJS.ProcessEnv => ({ PATH: `${at('bin')}:${process.env.PATH ?? ''}`, HOME: folder, LANG: 'C.UTF-8', NYX_HOME: at('home'), NYX_DOMAIN_IN_APP: 'true', NYX_CLAIM_DIR: at('claim') })

  function sovereignctl(...args: string[]): { code: number | null, out: string } {
    cpSync(join(ROOT, 'deploy/vps'), at('repo/deploy/vps'), { recursive: true, filter: file => !['.env', 'backups'].includes(basename(file)) })
    // Fixture keys stay in this test's home even when running the suite as root.
    if (process.getuid?.() === 0) {
      const script = at('repo/deploy/vps/recovery.sh')
      writeFileSync(script, readFileSync(script, 'utf8').replace('dir=/root/', 'dir="$HOME"/'))
    }
    const { status, stdout, stderr } = spawnSync('bash', [at('repo/deploy/vps/sovereignctl'), ...args], { env: env(), encoding: 'utf8', input: '' })
    return { code: status, out: `${stdout}${stderr}` }
  }

  it('hands sudo a terminal after a piped install, without requiring one in automation', () => {
    program('id', 'echo 1000')
    program('sudo', 'if [ -t 0 ]; then echo interactive; else echo unattended; fi')
    const line = "cat install.sh | bash"
    const options = { env: env(), cwd: ROOT, encoding: 'utf8' as const, timeout: 10_000, input: '' }
    expect(execFileSync('script', ['-qec', line, '/dev/null'], options).trim()).toBe('interactive')
    expect(execFileSync('setsid', ['--wait', 'bash', '-c', line], options).trim()).toBe('unattended')
  })

  it('takes the domain without a question and prints only a public address without a terminal', () => {
    // This server has no IPv4, so nobody can say its address.
    program('ip', 'exit 2')
    expect(sovereignctl('is-configured')).toEqual({ code: 1, out: '' })
    expect(sovereignctl('setup', '--before-start', 'domain', 'nyx.example.org').code).toBe(0)
    // Nobody can be asked there, so Docker must not look for a terminal.
    expect(readFileSync(at('asked'), 'utf8')).toMatch(/ run --rm --no-deps -T sovereign node \S+ setup --no-hint domain nyx\.example\.org\n/)
    const link = sovereignctl('link')
    expect(link.code).toBe(0)
    expect(link.out).toContain('Open your Nyx\nhttps://nyx.example.org/')
    expect(link.out).not.toContain('#claim=')
    expect(sovereignctl('is-configured').code).toBe(1)
  }, 30_000)

  it('offers a private link in a terminal only after HTTPS works and sends just the download address to the QR encoder', () => {
    expect(sovereignctl('setup', '--before-start', '--first-install', 'domain', 'nyx.example.org').code).toBe(0)
    const terminal = (more: NodeJS.ProcessEnv = {}) => execFileSync('script', ['-qec', `bash '${at('repo/deploy/vps/sovereignctl')}' link`, '/dev/null'], {
      env: { ...env(), ...more }, input: '', encoding: 'utf8', timeout: 20_000,
    })
    program('sleep', 'exit 0')
    program('curl', 'printf 302')
    const unavailable = terminal()
    expect(unavailable).toContain('not reachable over HTTPS')
    expect(unavailable).not.toContain('#claim=')
    program('curl', `case "$*" in
      *127.0.0.1:3080/sign-in*) echo 'x-nyx-setup-site: ${'a'.repeat(32)}' ;;
      *https://*/sign-in*) echo "X-Nyx-Setup-Site: $REMOTE_SITE" ;;
    esac
    printf 200`)
    const wrongSite = terminal({ REMOTE_SITE: 'b'.repeat(32) })
    expect(wrongSite).toContain('Could not confirm')
    expect(wrongSite).not.toContain('#claim=')
    expect(sovereignctl('link').out).not.toContain('#claim=')
    expect(terminal({ NYX_YES: '1' })).not.toContain('#claim=')
    const shown = terminal({ REMOTE_SITE: 'a'.repeat(32) })
    const privatePart = /#claim=([\w-]{43})/.exec(shown)?.[1]
    expect(privatePart).toBeDefined()
    expect(readFileSync(at('qr'), 'utf8')).toBe('https://nyx.example.org/download')
    expect(readFileSync(at('asked'), 'utf8')).not.toContain(privatePart)
    expect(sovereignctl('link', '--revoke').code).toBe(0)
    const replaced = terminal({ REMOTE_SITE: 'a'.repeat(32) })
    expect(replaced.includes('#claim=')).toBe(true)
    expect(replaced).not.toContain(privatePart)
  }, 60_000)

  it('starts her on a server without sshd, instead of ending without a word', () => {
    for (const name of ['sshd', 'ss']) program(name, 'exit 127')
    const run = (more: object): string => execFileSync('bash', ['-c', `set -euo pipefail; . '${join(ROOT, 'deploy/vps/firewall.sh')}'; ports="$(ssh_ports)"; echo "ports: $ports"`], { env: { ...env(), ...more }, encoding: 'utf8' })
    expect(run({})).toMatch(/^ports:/)
    expect(run({ SSH_CONNECTION: '203.0.113.9 50000 203.0.113.7 2222' })).toContain('2222')
  })

  const ageMissing = !process.env.CI && spawnSync('age-keygen', ['--version']).error?.message.includes('ENOENT')
  it.skipIf(ageMissing)('restores the pinned pre-update state and keeps newer private files out of the older workspace', () => {
    const data = at('sovereign')
    const workspace = at('files/sovereign/workspace')
    mkdirSync(data)
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(data, 'settings.json'), 'original')
    writeFileSync(join(data, '.reset-device-trust'), 'computers')
    writeFileSync(join(workspace, 'notes.md'), 'before')
    program('chown', 'exit 0')
    // Execute the actual extraction program with disposable directories as the two named volumes.
    program('docker', `set -eu
case "$1" in
  volume) echo sovereign_sovereign_data; echo sovereign_workspace ;;
  run)
    case " $* " in
      *" -i "*)
        [[ " $* " = *" -v sovereign_workspace:/files "* ]]
        while [ "$1" != -c ]; do shift; done
        test "$3" = restore
        test "$4" = rollback
        test "$5" = /data/sovereign
        test "$6" = /files
        exec bash -eu -c "$2" restore rollback "$HOME/sovereign" "$HOME/files/sovereign/workspace" ;;
      *) tar -czf - -C "$HOME" sovereign -C "$HOME/files" sovereign/workspace ;;
    esac ;;
esac`)
    const first = sovereignctl('backup')
    expect(first.code, first.out).toBe(0)
    const snapshot = /^Backup created: (.+)$/m.exec(first.out)?.[1] ?? ''
    const hash = createHash('sha256').update(readFileSync(snapshot)).digest('hex')
    writeFileSync(join(data, 'settings.json'), 'newer')
    writeFileSync(join(data, 'private.sealed'), 'new bot')
    writeFileSync(join(workspace, 'notes.md'), 'after')
    writeFileSync(join(workspace, '.new-bot'), 'private')
    expect(sovereignctl('restore-update', snapshot, '0'.repeat(64)).code).not.toBe(0)
    expect(readFileSync(join(data, 'settings.json'), 'utf8')).toBe('newer')
    const rolled = sovereignctl('restore-update', snapshot, hash)
    expect(rolled.code, rolled.out).toBe(0)
    // The compose stub does not run the reset. The next real startup must consume the flag.
    expect(readdirSync(data).sort()).toEqual(['.reset-device-trust', 'settings.json'])
    expect(readFileSync(join(data, '.reset-device-trust'), 'utf8')).toBe('')
    expect(readFileSync(join(data, 'settings.json'), 'utf8')).toBe('original')
    expect(readdirSync(workspace)).toEqual(['notes.md'])
    expect(readFileSync(join(workspace, 'notes.md'), 'utf8')).toBe('before')
    const preserved = /^Backup created: (.+)$/m.exec(rolled.out)?.[1] ?? ''
    expect(preserved).not.toBe(snapshot)
    const input = execFileSync('age', ['-d', '-i', at('.config/nyx/server.agekey'), preserved])
    expect(execFileSync('tar', ['-Oxzf', '-', 'sovereign/workspace/.new-bot'], { input, encoding: 'utf8' })).toBe('private')
    expect(execFileSync('tar', ['-Oxzf', '-', 'sovereign/private.sealed'], { input, encoding: 'utf8' })).toBe('new bot')
  })

  it.skipIf(ageMissing)('keeps a private encrypted server copy and passes only its bytes to the restore container', () => {
    mkdirSync(at('sovereign'))
    writeFileSync(at('sovereign', 'settings.json'), '{}')
    program('docker', `case "$1" in
  volume) echo sovereign_sovereign_data ;;
  run)
    printf '%s\\n' "$@" >> "$HOME/args"
    case " $* " in
      *" -i "*) cat > "$HOME/received" ;;
      *) tar -czf - -C "$HOME" sovereign ;;
    esac ;;
esac`)
    const saved = sovereignctl('backup')
    expect(saved.code, saved.out).toBe(0)
    const key = at('.config/nyx/server.agekey')
    expect(statSync(key).mode & 0o777).toBe(0o600)
    expect(saved.out).not.toContain('AGE-SECRET-KEY-')
    const backup = /^Backup created: (.+)$/m.exec(saved.out)?.[1] ?? ''
    expect(backup).toMatch(/\.tar\.gz\.age$/)
    expect(readFileSync(backup).subarray(0, 21).toString()).toMatch(/^age-encryption.org\/v1/)
    expect(statSync(backup).mode & 0o777).toBe(0o600)
    const copy = at("Sofia's saved copy.tar.gz.age")
    const contents = readFileSync(backup)
    writeFileSync(copy, contents.subarray(0, contents.length - 1))
    expect(sovereignctl('restore', copy).code).not.toBe(0)
    expect(readFileSync(at('args'), 'utf8')).not.toContain('-i\n')
    cpSync(backup, copy)
    const restored = sovereignctl('restore', copy)
    expect(restored.code, restored.out).toBe(0)
    const plain = execFileSync('age', ['-d', '-i', key, backup])
    expect(readFileSync(at('received'))).toEqual(plain)
    const args = readFileSync(at('args'), 'utf8')
    expect(args).not.toContain('Sofia')
    expect(args).not.toContain(folder)
    expect(args.match(/--network\nnone\n/g)).toHaveLength(2)
    const legacy = at('repo/deploy/vps/backups/legacy.tar.gz')
    writeFileSync(legacy, plain)
    const another = sovereignctl('backup')
    expect(another.code).toBe(0)
    expect(another.out).toContain('older unencrypted')
    expect(readFileSync(legacy)).toEqual(plain)
    expect(readFileSync(backup)).toEqual(contents)
    renameSync(key, at('offline'))
    expect(sovereignctl('backup').out).toContain('Missing recovery key')
    expect(sovereignctl('restore', copy).out).toContain('Missing recovery key')
    expect(sovereignctl('restore', legacy).code).toBe(0)
    expect(readFileSync(at('received'))).toEqual(plain)
    renameSync(at('offline'), key)
    chmodSync(key, 0o644)
    expect(sovereignctl('backup').out).toContain('mode 600')
  })

  it.skipIf(ageMissing)('hides partial backups, unpauses Nyx and refuses unreadable copies before stopping her', () => {
    program('docker', `echo "$*" >> "$HOME/asked"
if [ "$1" = volume ]; then echo sovereign_sovereign_data; echo sovereign_workspace; fi
if [[ "$*" == *"ps --status running"* ]]; then echo sovereign; echo workspace; echo desktop; fi
if [ "$1" = run ]; then printf partial; exit 1; fi`)
    expect(sovereignctl('backup').code).toBe(1)
    expect(readdirSync(at('repo/deploy/vps/backups'))).toEqual(['.age-recipient'])
    const asked = readFileSync(at('asked'), 'utf8')
    expect(asked).toContain('pause sovereign workspace desktop')
    expect(asked).toContain('unpause sovereign workspace desktop')
    const copy = at('incomplete.tar.gz')
    writeFileSync(copy, 'incomplete')
    expect(sovereignctl('restore', copy).code).toBe(1)
    expect(readFileSync(at('asked'), 'utf8')).toBe(asked)
  })

  it.skipIf(ageMissing)('does not silently omit the workspace if volume inspection fails', () => {
    program('docker', 'if [ "$1" = volume ]; then exit 125; fi')
    const saved = sovereignctl('backup')
    expect(saved.code).toBe(1)
    expect(saved.out).toContain('Cannot verify data volumes')
    program('docker', 'if [ "$1" = volume ]; then echo sovereign_workspace; fi')
    expect(sovereignctl('backup').out).toContain('Application data volume missing')
    expect(readdirSync(at('repo/deploy/vps/backups'))).toEqual(['.age-recipient'])
  })

  it('rolls back a failed first management probe and preserves an existing pairing on a failed retry', () => {
    const source = readFileSync(join(ROOT, 'deploy/vps/server-care.sh'), 'utf8')
    writeFileSync(at('care.sh'), source.replace('/run/systemd/system', folder))
    const probe = (enabled: boolean) => {
      const result = spawnSync('bash', ['-c', `set -euo pipefail
        SCRIPT_DIR="$HOME"; . "$1"
        ME=nyx; ENV_FILE="$1"; enabled="$2"
        python3() { :; }
        openssl() { :; }
        care_is_on() { [ "$enabled" = 1 ]; }
        care_files_are_safe() { :; }
        care_start() { :; }
        care() { :; }
        compose() { echo "compose $*"; [ "$1" != exec ]; }
        wait_for_her() { :; }
        set_env() { echo "$1=$2"; enabled=1; }
        systemctl() { echo "systemctl $*"; }
        care_on --yes`, 'bash', at('care.sh'), enabled ? '1' : '0'], { env: env(), encoding: 'utf8' })
      expect(result.status).toBe(1)
      return result.stdout + result.stderr
    }
    const fresh = probe(false)
    expect(fresh).toContain('systemctl disable -q --now nyx-server-care.service')
    expect(fresh).toContain('NYX_SERVER_CARE_DOOR=./server-care/closed')
    const retry = probe(true)
    expect(retry).toContain('Could not verify')
    expect(retry).not.toContain('systemctl disable')
    expect(retry).not.toContain('NYX_SERVER_CARE_DOOR=')
  })

  it('installs a readable production tree from a private checkout, preserving the service directory mode', () => {
    const installer = readFileSync(join(ROOT, 'deploy/vps/install.sh'), 'utf8')
    const helper = installer.slice(installer.indexOf('install_service_files()'), installer.indexOf('install_systemd_mode()'))
    const target = at('service files')
    mkdirSync(target, { mode: 0o750 })
    chmodSync(target, 0o750)
    for (let run = 0; run < 2; run++) {
      execFileSync('bash', ['-c', `set -euo pipefail\numask 077\nREPO_ROOT="$1"\n${helper}\ninstall_service_files "$2" "$3"`, 'bash', ROOT, target, process.execPath])
    }
    expect(statSync(target).mode & 0o777).toBe(0o750)
    expect(statSync(join(target, 'packages/cli/dist')).mode & 0o777).toBe(0o755)
    expect(statSync(join(target, 'packages/cli/dist/bin.js')).mode & 0o777).toBe(0o644)
    expect(statSync(join(target, 'packages/cli/node_modules/@nyx-os/kernel')).mode & 0o777).toBe(0o755)
    expect(statSync(join(target, 'deploy/vps/entrypoint.sh')).mode & 0o777).toBe(0o755)
    expect(readdirSync(target).sort()).toEqual(['LICENSE', 'NOTICE', 'deploy', 'packages'])
    expect(readdirSync(join(target, 'deploy/vps'))).not.toContain('.env')
  })

  it('permits Chromium sandboxing in a default-deny seccomp profile', () => {
    const profile: { defaultAction: string, syscalls: { action: string, names: string[], errnoRet?: number }[] } =
      JSON.parse(readFileSync(join(ROOT, 'deploy/vps/browser/seccomp.json'), 'utf8'))
    expect(profile.defaultAction).toBe('SCMP_ACT_ERRNO')
    const allowed = profile.syscalls.filter(rule => rule.action === 'SCMP_ACT_ALLOW').flatMap(rule => rule.names)
    expect(allowed).toEqual(expect.arrayContaining(['clone', 'unshare', 'seccomp', 'prctl', 'setgroups']))
    for (const call of ['ptrace', 'pidfd_getfd', 'memfd_secret', 'mount', 'bpf', 'setns', 'io_uring_setup']) {
      expect(allowed).not.toContain(call)
    }
    expect(profile.syscalls).toContainEqual({ names: ['clone3'], action: 'SCMP_ACT_ERRNO', errnoRet: 38 })
  })

  it('quotes a custom installation path in the generated command and keeps each argument', () => {
    const location = "Sofia's Nyx"
    mkdirSync(at(location, 'deploy/vps'), { recursive: true })
    writeFileSync(at(location, 'deploy/vps/sovereignctl'), 'printf "%s\\n" "$@"\n')
    program('id', 'echo 0')
    const functions = readFileSync(join(ROOT, 'install.sh'), 'utf8')
      .replace(/\nnyx_main\n$/, '\n')
      .replace('/usr/local/bin/nyx', '"$HOME/nyx"')
    expect(functions).not.toContain('/usr/local/bin/nyx')
    execFileSync('bash', ['-c', `${functions}\nset -euo pipefail\nnyx_make_command`], {
      cwd: folder, env: { ...env(), NYX_DIR: location },
    })
    expect(execFileSync(at('nyx'), ['status', 'with spaces'], { env: env(), encoding: 'utf8' })).toBe('status\nwith spaces\n')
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
    // Keep git checkout permissions deterministic even in an environment with a private umask.
    const update = (): number | null => spawnSync('bash', ['-c', `${functions}\numask 022; NYX_DIR='${at('server')}'; git -C "$NYX_DIR" fetch -q origin main && nyx_take_version FETCH_HEAD`], { env: env() }).status
    expect(update()).toBe(0)
    expect(readFileSync(at('server', control), 'utf8')).toBe('two\n')
    expect(statSync(at('server', control)).mode & 0o111).toBe(0o111)

    writeFileSync(at('server', control), 'mine\n')
    writeFileSync(at('source', control), 'three\n')
    git(at('source'), 'commit', '-qam', 'Another one')
    expect(update()).not.toBe(0)
    expect(readFileSync(at('server', control), 'utf8')).toBe('mine\n')
  })

  it('stops a running sovereign-agent before setup even when engine ps streams more container names after it', () => {
    writeFileSync(at('running'), '')
    program('docker', `case "$1" in
  ps)
    echo test-ca
    echo sovereign-agent
    sleep 0.05
    echo sovereign-workspace
    echo sovereign-browser-vault
    echo sovereign-caddy ;;
  compose)
    echo "$*" >>'${at('asked')}'
    while [ "$#" -gt 0 ] && [ "$1" != node ]; do shift; done
    [ "$#" -gt 1 ] || exit 0
    shift 2
    exec '${process.execPath}' '${BIN}' "$@" ;;
esac`)
    const result = sovereignctl('setup', '--before-start', 'domain', 'nyx.example.org')
    expect(result.code, result.out).toBe(0)
    expect(readFileSync(at('asked'), 'utf8')).toContain('--progress quiet stop sovereign')
  }, 30_000)
})
