import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNyxOs, exportSovereignBackup, importSovereignBackup, type NyxOsInstance } from '../src/index.ts'

const external = 'test-only-original-master'
const phrase = 'test-only-travel-copy'
const owner = 'atlas'
const v1 = 'Private itinerary for Wednesday.'
const v2 = 'Private itinerary for Saturday.'

describe('portable encrypted library backups', { timeout: 30_000 }, () => {
  let folder: string
  let home: string
  let other: string
  let archive: string
  let os: NyxOsInstance | undefined
  const boot = async (homeDir: string, master?: string) => {
    vi.stubEnv('NYX_MASTER_KEY', master)
    os = await createNyxOs({
      homeDir, workspaceRoot: join(homeDir, 'workspace'),
      env: { ...(master ? { NYX_MASTER_KEY: master } : {}), NYX_BROWSER_DOOR: join(folder, 'no-browser') },
      enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0, backupIntervalMs: 0,
    })
    return os.agent.library
  }
  const stop = async () => { await os?.shutdown(); os = undefined }
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-library-transfer-'))
    home = join(folder, 'original')
    other = join(folder, 'restored')
    archive = join(folder, 'transfer.nyxbak')
  })
  afterEach(async () => {
    await stop()
    vi.unstubAllEnvs()
    rmSync(folder, { force: true, recursive: true })
  })

  it('restores history under another home and key, writes a new version, and travels once more', async () => {
    const source = await boot(home, external)
    os!.vault.setSecret('TEST_TOKEN', 'test-only-vault-entry')
    const page = source.addPage({ title: 'Trips', kind: 'markdown-report', content: v1 }, owner)
    const changed = source.changePage(page.id, { content: v2 }, owner)
    await exportSovereignBackup({ homeDir: home, outPath: archive, passphrase: phrase })
    await stop()
    expect(readFileSync(archive).includes(Buffer.from(v2))).toBe(false)
    renameSync(home, join(folder, 'offline'))
    const targetKey = 'second-machine-test-key'
    await boot(other, targetKey)
    await stop()
    mkdirSync(join(other, 'received'), { recursive: true })
    writeFileSync(join(other, 'received', 'prior-home'), 'stale')
    const { before } = await importSovereignBackup({ homeDir: other, inPath: archive, passphrase: phrase })
    expect(existsSync(join(other, 'received'))).toBe(false)
    expect(existsSync(join(before!, 'received', 'prior-home'))).toBe(true)
    const restored = await boot(other, targetKey)
    const inNewHome = restored.getPage(page.id, owner)!
    expect(inNewHome.filePath).toBe(join(other, 'artifacts', basename(changed.filePath)))
    expect(restored.getPage(page.id, 'unrelated')).toBeUndefined()
    expect(restored.readPage(inNewHome)).toBe(v2)
    expect(restored.hasOlder(inNewHome)).toBe(true)
    expect(restored.render(page.id)?.html).toContain(v2)
    expect(os!.vault.resolve('TEST_TOKEN')).toBe('test-only-vault-entry')
    expect(statSync(inNewHome.filePath).mode & 0o077).toBe(0)
    const thirdText = 'Travel cancelled.'
    restored.changePage(page.id, { content: thirdText }, owner)
    const second = join(folder, 'second.nyxbak')
    await exportSovereignBackup({ homeDir: other, outPath: second, passphrase: phrase })
    await stop()
    vi.stubEnv('NYX_MASTER_KEY', undefined)
    const final = join(folder, 'last')
    await importSovereignBackup({ homeDir: final, inPath: second, passphrase: phrase })
    const latest = await boot(final)
    expect(latest.readPage(latest.getPage(page.id, owner)!)).toBe(thirdText)
    expect(latest.readPage(latest.undoPage(page.id))).toBe(v2)
    expect(latest.readPage(latest.undoPage(page.id))).toBe(v1)
    expect(os!.vault.resolve('TEST_TOKEN')).toBe('test-only-vault-entry')
  })

  it('opens a nightly archive using the original external master even with no key vault to trigger recovery', async () => {
    const source = await boot(home, external)
    const page = source.addPage({ title: 'Route', kind: 'markdown-report', content: v1 })
    await stop()
    expect(existsSync(join(home, 'vault.enc.json'))).toBe(false)
    await exportSovereignBackup({ homeDir: home, outPath: archive })
    vi.stubEnv('NYX_MASTER_KEY', undefined)
    await importSovereignBackup({ homeDir: other, inPath: archive, passphrase: external })
    const restored = await boot(other)
    expect(restored.readPage(restored.getPage(page.id)!)).toBe(v1)
    expect(readFileSync(join(other, '.old-keys'), 'utf8')).not.toContain(external)
  })

  it('refuses a missing external key, a damaged history revision and a missing current page before publishing a copy', async () => {
    const source = await boot(home, external)
    const page = source.addPage({ title: 'Route', kind: 'markdown-report', content: v1 })
    const changed = source.changePage(page.id, { content: v2 })
    await stop()
    const copy = () => exportSovereignBackup({ homeDir: home, outPath: archive, passphrase: phrase })
    vi.stubEnv('NYX_MASTER_KEY', undefined)
    await expect(copy()).rejects.toThrow('NYX_MASTER_KEY')
    expect(existsSync(archive)).toBe(false)
    vi.stubEnv('NYX_MASTER_KEY', external)
    const prior = readFileSync(page.filePath)
    writeFileSync(page.filePath, readFileSync(changed.filePath))
    await expect(copy()).rejects.toThrow('library revision')
    writeFileSync(page.filePath, prior)
    rmSync(changed.filePath)
    await expect(copy()).rejects.toThrow('missing')
    expect(existsSync(archive)).toBe(false)
    expect(readdirSync(folder).filter(p => p.startsWith('.nyx-backup-'))).toEqual([])
  })
})
