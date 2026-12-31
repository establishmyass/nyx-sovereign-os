import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { downloadPage } from '../../auth/src/download.ts'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SCRIPT = join(import.meta.dirname, '../../../scripts/release.sh')
const DESKTOP = ['linux-amd64.deb', 'linux-amd64.AppImage', 'windows-x64-setup.exe', 'windows-x64.zip', 'mac-apple-silicon.dmg', 'mac-intel.dmg'].map(kind => `nyx-desktop-4.2.0-${kind}`)

let folder = ''
const at = (path: string): string => join(folder, path)

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'nyx-release-'))
  mkdirSync(at('files'))
  mkdirSync(at('bin'))
  for (const name of DESKTOP) writeFileSync(at(`files/${name}`), name)
  // Stands in for GitHub's program, and writes down what it was asked for.
  writeFileSync(at('bin/gh'), `#!/bin/bash
printf '%s\\n' "$@" > '${at('asked')}'
while [ $# -gt 0 ]; do [ "$1" != --notes-file ] || cp "$2" '${at('notes')}'; shift; done
`)
  chmodSync(at('bin/gh'), 0o755)
})
afterEach(() => { rmSync(folder, { recursive: true, force: true }) })

const release = ({ macos, pqc = 'c'.repeat(64), tag = 'v4.2.0' }: { macos?: string, pqc?: string, tag?: string } = {}): { status: number | null, stdout: string } => spawnSync('bash', [SCRIPT, at('files')], {
  encoding: 'utf8',
  env: {
    ...process.env, RELEASE_MACOS: macos, NYX_ANDROID_CERT_SHA256: 'a'.repeat(64), NYX_ANDROID_CLASSICAL_CERT_SHA256: 'b'.repeat(64), NYX_ANDROID_PQC_CERT_SHA256: pqc,
    PATH: `${at('bin')}:${process.env.PATH}`, TMPDIR: folder, GITHUB_REF_NAME: tag, GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'someone/nyx',
  },
})

describe('a release', () => {
  it('checks the previous official signing identities before creating a tag or draft', () => {
    const pins = {
      NYX_ANDROID_CERT_SHA256: '0dc552b2057084c7ce90ff7739c5f5f35893150990307227c28a55c72f69b0c2',
      NYX_ANDROID_CLASSICAL_CERT_SHA256: 'aacd46ae7f8bda502390bf146ae117fe3f263c1a6137c5bd912a029fad91d6b8',
      NYX_ANDROID_PQC_CERT_SHA256: 'c75f4173c01c03c4ba0472c5df4691c56a4726b241a9fef166bf40529f06f469',
    }
    const run = (args: string, change: Record<string, string>) => spawnSync('bash', [SCRIPT, args], {
      env: { PATH: `${at('bin')}:${process.env.PATH}`, GITHUB_REPOSITORY: 'establishmyass/nyx-sovereign-os',
        GITHUB_SERVER_URL: 'https://github.com', GITHUB_REF_NAME: 'v4.2.0', ...pins, ...change },
    }).status
    expect(run('--check-signers', {})).toBe(0)
    writeFileSync(at('files/nyx-android.apk'), 'apk')
    for (const name of Object.keys(pins)) {
      const replacement = { [name]: 'e'.repeat(64) }
      expect(run('--check-signers', replacement)).toBe(1)
      expect(run(at('files'), replacement)).toBe(1)
    }
    expect(existsSync(at('asked'))).toBe(false)
    expect(existsSync(at('files/SHA256SUMS.txt'))).toBe(false)
    const workflow = readFileSync(join(import.meta.dirname, '../../../.github/workflows/release.yml'), 'utf8')
    expect(workflow).toMatch(/sign-android\.sh verify [^\n]+\n +GITHUB_REF_NAME="\$TAG" scripts\/release\.sh --check-signers[\s\S]*git push origin/)
  })

  it('directs 4.2 owners to the new installer and resolves both QR destinations in 5.0', () => {
    writeFileSync(at('files/nyx-android.apk'), 'apk')
    for (const old of DESKTOP) writeFileSync(at('files/' + old.replace('4.2.0', '5.0.0')), 'client')
    expect(release({ tag: 'v5.0.0', macos: 'false' }).status).toBe(0)
    const notes = readFileSync(at('notes'), 'utf8')
    expect(notes).toContain('v5.0.0/docs/5.0.md')
    expect(notes).toContain('new 5.0 installer')
    expect(notes).not.toContain('nyx update')
    const sums = readFileSync(at('files/SHA256SUMS.txt'), 'utf8')
    expect(sums).not.toMatch(/4\.2\.0|\.dmg/)
    writeFileSync(at('.release'), 'v5.0.0\n' + sums)
    for (const [agent, file] of [['Android', 'nyx-android.apk'], ['Linux', 'nyx-desktop-5.0.0-linux-amd64.AppImage']] as const) {
      expect(downloadPage(agent, at('.release'), '5.0.0').html).toContain(`/releases/download/v5.0.0/${file}"`)
    }
  })

  it.each([
    ['5.0-dev-testing', '5.0.0'],
    ['5.1-dev-testing', '5.1.0'],
  ] as const)('keeps %s distinct from stable all the way to the QR download', (tag, version) => {
    writeFileSync(at('files/nyx-android.apk'), 'apk')
    for (const old of DESKTOP) writeFileSync(at('files/' + old.replace('4.2.0', version)), 'client')
    expect(release({ tag, macos: 'false' }).status).toBe(0)
    const args = readFileSync(at('asked'), 'utf8').trimEnd().split('\n')
    expect(args.slice(0, 3)).toEqual(['release', 'create', tag])
    expect(args).toContain('--prerelease')
    expect(args).not.toContain('--latest')
    expect(readFileSync(at('notes'), 'utf8')).toContain(`/${tag}/install.sh | NYX_BRANCH=${tag} bash`)
    const installer = readFileSync(join(import.meta.dirname, '../../../install.sh'), 'utf8')
    const block = installer.slice(installer.indexOf('  local release='), installer.indexOf("  nyx_say '  Building images"))
    mkdirSync(at('deploy/vps'), { recursive: true })
    writeFileSync(at('package.json'), JSON.stringify({ version, private: true }, null, 2))
    writeFileSync(at('deploy/vps/RELEASE_TAG'), tag + '\n')
    const run = () => execFileSync('bash', ['-ec', [
      'NYX_REPO=https://github.com/establishmyass/nyx-sovereign-os.git',
      'NYX_DIR=$PWD',
      'curl() { echo "$@" > request; cat files/SHA256SUMS.txt; }',
      'manifest() {', block, '}', 'manifest',
    ].join('\n')], { cwd: folder })
    run()
    expect(readFileSync(at('request'), 'utf8')).toContain(`/releases/download/${tag}/SHA256SUMS.txt`)
    for (const [platform, file] of [['Android', 'nyx-android.apk'], ['Linux', `nyx-desktop-${version}-linux-amd64.AppImage`]] as const) {
      expect(downloadPage(platform, at('deploy/vps/.release'), version).html).toContain('/releases/download/' + tag + '/' + file + '"')
    }
    for (const invalid of ['../unexpected', tag === '5.1-dev-testing' ? '5.0-dev-testing' : '5.1-dev-testing']) {
      writeFileSync(at('deploy/vps/RELEASE_TAG'), invalid)
      run()
      expect(readFileSync(at('request'), 'utf8')).toContain(`/releases/download/v${version}/SHA256SUMS.txt`)
    }
    expect(release({ tag: `v${version}-dev-testing`, macos: 'false' }).status).toBe(1)
  })

  it('lists all required clients and their checksums', () => {
    writeFileSync(at('files/nyx-android.apk'), 'apk')
    expect(release().status).toBe(0)
    const asked = readFileSync(at('asked'), 'utf8').trimEnd().split('\n')
    expect(asked).toContain('--draft')
    expect(asked).not.toContain('--prerelease')
    expect(asked.slice(0, 3)).toEqual(['release', 'create', 'v4.2.0'])
    expect(asked.slice(asked.indexOf('--') + 1).sort()).toEqual(['SHA256SUMS.txt', 'nyx-android.apk', ...DESKTOP].sort())
    execFileSync('sha256sum', ['--check', '--quiet', 'SHA256SUMS.txt'], { cwd: at('files') })
    expect(readFileSync(at('files/SHA256SUMS.txt'), 'utf8').trimEnd().split('\n')).toHaveLength(DESKTOP.length + 1)
    const notes = readFileSync(at('notes'), 'utf8')
    expect(notes).toContain('`.AppImage`')
    expect(notes).toContain('| macOS | `-mac-apple-silicon.dmg` or `-mac-intel.dmg` |')
    expect(notes).toContain('no publisher signatures')
    expect(notes).toContain(`NYX_ANDROID_CERT_SHA256=${'a'.repeat(64)}`)
    expect(notes).toContain(`NYX_ANDROID_CLASSICAL_CERT_SHA256=${'b'.repeat(64)}`)
    expect(notes).toContain(`NYX_ANDROID_PQC_CERT_SHA256=${'c'.repeat(64)}`)
    expect(notes).toContain('https://github.com/someone/nyx/blob/v4.2.0/apps/desktop/README.md')
  })

  it('omits macOS from the upload, checksums and notes only when explicitly disabled', () => {
    writeFileSync(at('files/nyx-android.apk'), 'apk')
    expect(release({ macos: 'true' }).status).toBe(0)
    expect(readFileSync(at('files/SHA256SUMS.txt'), 'utf8')).toContain('.dmg')
    const names = ['nyx-android.apk', ...DESKTOP.filter(name => !name.endsWith('.dmg'))].sort()
    // Reuse the previous output, including both DMGs and the old manifest.
    expect(release({ macos: 'false' }).status).toBe(0)
    const asked = readFileSync(at('asked'), 'utf8').trimEnd().split('\n')
    expect(asked.slice(asked.indexOf('--') + 1).sort()).toEqual(['SHA256SUMS.txt', ...names].sort())
    const sums = readFileSync(at('files/SHA256SUMS.txt'), 'utf8').trimEnd().split('\n')
    expect(sums.map(line => line.slice(66)).sort()).toEqual(names)
    // Match what install.sh writes for the public QR destination.
    writeFileSync(at('.release'), `v4.2.0\n${sums.join('\n')}\n`)
    for (const [agent, file] of [['Android', 'nyx-android.apk'], ['Linux', 'nyx-desktop-4.2.0-linux-amd64.AppImage']] as const) {
      const html = downloadPage(agent, at('.release'), '4.2.0').html
      expect(html).toContain(`/releases/download/v4.2.0/${file}"`)
      expect(html).toContain(sums.find(line => line.endsWith(file))!.slice(0, 64))
    }
    execFileSync('sha256sum', ['--check', '--quiet', 'SHA256SUMS.txt'], { cwd: at('files') })
    const notes = readFileSync(at('notes'), 'utf8')
    expect(notes).not.toMatch(/macOS|\.dmg|Apple/)
    expect(notes).toContain('no publisher signatures')
    for (const name of DESKTOP.filter(name => name.endsWith('.dmg'))) rmSync(at(`files/${name}`))
    expect(release({ macos: 'false' }).status).toBe(0)
    expect(release({ macos: 'true' }).status).toBe(1)
  })

  it.each(['', 'flase', 'TRUE', '0'])('rejects invalid RELEASE_MACOS=%j before publication', macos => {
    writeFileSync(at('files/nyx-android.apk'), 'apk')
    expect(release({ macos }).status).toBe(1)
    expect(existsSync(at('asked'))).toBe(false)
  })

  it.each(['nyx-android.apk', ...DESKTOP.filter(name => !name.endsWith('.dmg'))])('still requires %s without macOS', name => {
    writeFileSync(at('files/nyx-android.apk'), 'apk')
    rmSync(at(`files/${name}`))
    expect(release({ macos: 'false' }).status).toBe(1)
    expect(existsSync(at('asked'))).toBe(false)
  })

  it('can run twice without including stale files or hashing the manifest itself', () => {
    writeFileSync(at('files/nyx-android.apk'), 'apk')
    writeFileSync(at('files/nyx-desktop-1.0.0-mac-intel.dmg'), 'old')
    writeFileSync(at('files/notes.txt'), 'left over')
    expect(release().status).toBe(0)
    const first = readFileSync(at('files/SHA256SUMS.txt'), 'utf8')
    expect(release().status).toBe(0)
    expect(readFileSync(at('files/SHA256SUMS.txt'), 'utf8')).toBe(first)
    expect(readFileSync(at('asked'), 'utf8')).not.toMatch(/notes\.txt|1\.0\.0/)
    rmSync(at('files/nyx-desktop-4.2.0-mac-intel.dmg'))
    expect(release().status).toBe(1)
  })

  it('stops before publication if a certificate fingerprint is missing', () => {
    writeFileSync(at('files/nyx-android.apk'), 'apk')
    expect(release({ pqc: '' }).status).toBe(1)
    expect(existsSync(at('asked'))).toBe(false)
  })

  it('stops before publication if the signed APK is absent', () => {
    expect(release().status).toBe(1)
    expect(existsSync(at('asked'))).toBe(false)
  })

  it('has the Android app when it was signed with the owner\'s key', () => {
    writeFileSync(at('files/nyx-android.apk'), 'apk')
    expect(release().status).toBe(0)
    expect(readFileSync(at('asked'), 'utf8')).toContain('nyx-android.apk')
    expect(readFileSync(at('files/SHA256SUMS.txt'), 'utf8')).toContain('nyx-android.apk')
    expect(readFileSync(at('notes'), 'utf8')).toMatch(/\| Android \| `nyx-android\.apk`/)
    expect(readFileSync(at('notes'), 'utf8')).not.toContain('No Android app')
  })

  it('isn\'t made when an app for one system is missing', () => {
    rmSync(at('files/nyx-desktop-4.2.0-mac-intel.dmg'))
    const { status, stdout } = release()
    expect([status, stdout]).toEqual([1, 'There is no file for mac-intel.dmg.\n'])
    expect(existsSync(at('asked'))).toBe(false)
  })
})
