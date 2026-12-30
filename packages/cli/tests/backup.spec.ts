import { createCipheriv, randomBytes, scryptSync } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { totpCode, totpStep } from '@nyx-os/auth'
import { createNyxOs, exportSovereignBackup, importSovereignBackup, type NyxOsInstance } from '../src/index.ts'
import { tidyRestores } from '../src/backup.ts'
import { runSetup } from '../src/setup.ts'

const PHRASE = 'seven quiet moons'
const HOUR = 3_600_000

// Several round trips use the production scrypt cost, even on shared CI runners.
describe('backups', { timeout: 20_000 }, () => {
  let folder: string
  let home: string
  let os: NyxOsInstance | undefined

  const boot = async (homeDir: string, env: NodeJS.ProcessEnv = {}): Promise<NyxOsInstance> => {
    os = await createNyxOs({ homeDir, workspaceRoot: join(homeDir, 'workspace'), port: 0, authToken: 'start-token-0123456789', env, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0, scryptCost: 1024 })
    await os.listen()
    return os
  }
  const stop = async (): Promise<void> => { await os?.shutdown(); os = undefined }
  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-backup-')); home = join(folder, 'home') })
  afterEach(async () => { await stop(); rmSync(folder, { recursive: true, force: true }) })

  it('requires fresh computer registration after restoring an older backup and keeps new pairings on subsequent boots', async () => {
    const file = join(folder, 'before-removal.nyxbak')
    const key = 'NYX_PC_KEY_' + Buffer.from('office').toString('hex')
    const pc = { id: 'office', name: 'Office', kind: 'ssh', platform: 'linux', endpoint: 'user@office.invalid' } as const
    const first = await boot(home)
    first.mesh.registerNode(pc)
    first.vault.setSecret(key, 'previous-pairing')
    first.vault.setSecret('NYX_PC_KEY_6162', 'orphaned-pairing')
    first.vault.setSecret('APP_SETTING', 'keep')
    await stop()
    await exportSovereignBackup({ homeDir: home, outPath: file, passphrase: PHRASE })
    expect((await boot(home)).mesh.removeNode(pc.id)).toBe(true)
    await stop()
    await importSovereignBackup({ homeDir: home, inPath: file, passphrase: PHRASE })
    expect(existsSync(join(home,'state','developer.sqlite'))).toBe(false)
    const restored = await boot(home)
    expect(restored.mesh.listNodes()).toEqual([])
    expect(restored.vault.has(key)).toBe(false)
    expect(restored.vault.has('NYX_PC_KEY_6162')).toBe(false)
    expect(restored.vault.resolve('APP_SETTING')).toBe('keep')
    restored.mesh.registerNode(pc)
    restored.vault.setSecret(key, 'confirmed-again')
    await stop()
    const next = await boot(home)
    expect(next.mesh.listNodes().map(node => node.id)).toEqual([pc.id])
    expect(next.vault.resolve(key)).toBe('confirmed-again')
  })

  it('finishes the VPS device reset on startup even if the restore stopped before the auth command', async () => {
    const first = await boot(home)
    const setup = first.auth.beginLocalSetup()
    await first.auth.completeLocalSetup({ draftId: setup.draftId, password: 'only for this temporary server', code: totpCode(setup.secret, totpStep()) })
    first.auth.addDevice({ name: 'Previous phone' })
    first.vault.setSecret('NYX_PC_KEY_6162', 'previous-pairing')
    await stop()
    const flag = join(home, '.reset-device-trust')
    writeFileSync(flag, '')
    const restored = await boot(home)
    expect(restored.auth.isSetUp).toBe(true)
    expect(restored.auth.listDevices()).toEqual([])
    expect(restored.vault.has('NYX_PC_KEY_6162')).toBe(false)
    expect(existsSync(flag)).toBe(false)
  })

  it('restoring a backup made before first sign-in cannot reopen enrollment', async () => {
    const env = { NYX_DOMAIN_IN_APP: 'true', NYX_CLAIM_DIR: folder }
    await runSetup({ homeDir: home, env, part: 'domain', value: 'mine.example.test', firstInstall: true })
    expect((await boot(home, env)).auth.firstLink()).toBeDefined()
    await stop()
    const copy = join(folder, 'copy.nyxbak')
    const other = join(folder, 'restored')
    await exportSovereignBackup({ homeDir: home, outPath: copy, passphrase: PHRASE })
    await importSovereignBackup({ homeDir: other, inPath: copy, passphrase: PHRASE })
    const restored = await boot(other, env)
    expect(restored.auth.isSetUp).toBe(false)
    expect(restored.auth.firstLink()).toBeUndefined()
  })

  it('rejects redirected private files and ignores orphan SQLite journals', async () => {
    mkdirSync(home)
    const other = join(folder, 'other')
    const outPath = join(folder, 'copy.nyxbak')
    const run = () => exportSovereignBackup({ homeDir: home, outPath, passphrase: PHRASE })
    writeFileSync(other, 'not for export')
    for (const link of [symlinkSync, linkSync]) {
      link(other, join(home, '.env'))
      await expect(run()).rejects.toThrow('without links')
      expect(existsSync(outPath)).toBe(false)
      rmSync(join(home, '.env'))
    }
    symlinkSync(folder, join(home, 'state'))
    await expect(run()).rejects.toThrow('without links')
    rmSync(join(home, 'state'))
    mkdirSync(join(home, 'state'))
    for (const name of ['old.sqlite-wal', 'old.sqlite-shm', 'old.sqlite-journal', 'trip-journal']) {
      writeFileSync(join(home, 'state', name), name)
    }
    expect((await run()).fileCount).toBe(1)
  })

  it('does not serve an unlocked data directory when its lock is unsafe', async () => {
    mkdirSync(join(home, '.running'), { recursive: true })
    await expect(boot(home)).rejects.toThrow('without links')
  })

  it('validates the entire recovery journal before removing anything', () => {
    const aside = join(home, 'before-restore-test')
    mkdirSync(aside, { recursive: true })
    writeFileSync(join(home, 'settings.json'), '{}')
    writeFileSync(join(aside, '.unfinished'), 'settings.json\n..')
    expect(() => tidyRestores(home)).toThrow()
    expect(readFileSync(join(home, 'settings.json'), 'utf8')).toBe('{}')
  })

  it('authenticates the backup metadata and payload before extraction', async () => {
    mkdirSync(home)
    writeFileSync(join(home, 'settings.json'), '{}')
    const outPath = join(folder, 'fresh.nyxbak')
    await exportSovereignBackup({ homeDir: home, outPath, passphrase: PHRASE })
    const bytes = readFileSync(outPath)
    const header = JSON.parse(bytes.subarray(0, bytes.indexOf(10)).toString())
    expect(header.format).toBe('nyx-backup-v3')
    header.createdAt++
    writeFileSync(outPath, Buffer.concat([Buffer.from(JSON.stringify(header)), bytes.subarray(bytes.indexOf(10))]))
    const restored = join(folder, 'restored')
    await expect(importSovereignBackup({ homeDir: restored, inPath: outPath, passphrase: PHRASE })).rejects.toThrow('damaged')
    expect(existsSync(join(restored, 'settings.json'))).toBe(false)
    expect(readdirSync(restored).filter(file => file.startsWith('.restoring-'))).toEqual([])
  })

  it('restores the per-installation salt of a nightly backup without including the master secret', async () => {
    const env = { NYX_MASTER_KEY: 'test key for nightly backup' }
    const original = await boot(home, env)
    original.vault.setSecret('TEST_TOKEN', 'preserved')
    const sealed = original.vault.seal('known', 'sample')
    await stop()
    const before = process.env.NYX_MASTER_KEY
    process.env.NYX_MASTER_KEY = env.NYX_MASTER_KEY
    const outPath = join(folder, 'nightly.nyxbak')
    const other = join(folder, 'restored')
    try {
      await exportSovereignBackup({ homeDir: home, outPath })
      await importSovereignBackup({ homeDir: other, inPath: outPath })
    } finally {
      if (before === undefined) delete process.env.NYX_MASTER_KEY
      else process.env.NYX_MASTER_KEY = before
    }
    expect(existsSync(join(other, '.master.key'))).toBe(false)
    expect(existsSync(join(other, '.old-keys'))).toBe(false)
    expect(readFileSync(join(other, '.master.salt'))).toEqual(readFileSync(join(home, '.master.salt')))
    const restored = await boot(other, env)
    expect(restored.vault.resolve('TEST_TOKEN')).toBe('preserved')
    expect(restored.vault.unseal(sealed, 'sample')).toBe('known')
  })

  it('brings everything back on another server, also with another key there', async () => {
    const first = await boot(home, { NYX_MASTER_KEY: 'the key of the first server' })
    first.vault.setSecret('DEEPSEEK_API_KEY', 'standin-key')
    first.memory.remember({ category: 'identity', content: 'The owner has a sister, Lan' })
    writeFileSync(join(home, 'settings.json'), '{"quiet":"kept"}')
    mkdirSync(join(home, 'workspace', 'node_modules'), { recursive: true })
    writeFileSync(join(home, 'workspace', 'node_modules', 'big.js'), 'x')
    writeFileSync(join(home, 'workspace', 'empty.txt'), '')
    writeFileSync(join(home, 'workspace', 'photo.bin'), Buffer.alloc(3_000_000, 7))
    symlinkSync('/etc/hostname', join(home, 'workspace', 'link'))
    const before = process.env.NYX_MASTER_KEY
    process.env.NYX_MASTER_KEY = 'the key of the first server'
    const copy = join(folder, 'copy.nyxbak')
    try { await exportSovereignBackup({ homeDir: home, outPath: copy, passphrase: PHRASE }) } finally { if (before === undefined) delete process.env.NYX_MASTER_KEY; else process.env.NYX_MASTER_KEY = before }
    await stop()
    expect(readFileSync(copy).includes('a sister, Lan')).toBe(false)
    expect(statSync(copy).mode & 0o77).toBe(0)

    const other = join(folder, 'other')
    // What an older database left beside its file must not get mixed in.
    mkdirSync(join(other, 'state'), { recursive: true })
    writeFileSync(join(other, 'state', 'memory.sqlite-wal'), 'old')
    await importSovereignBackup({ homeDir: other, inPath: copy, passphrase: PHRASE })
    expect(readdirSync(other).filter(name => name.startsWith('.restoring'))).toEqual([])
    expect(readdirSync(join(other, 'workspace')).sort()).toEqual(['empty.txt', 'photo.bin'])
    expect(statSync(join(other, 'workspace', 'photo.bin')).size).toBe(3_000_000)
    expect(readFileSync(join(other, 'settings.json'), 'utf8')).toContain('kept')
    const second = await boot(other, { NYX_MASTER_KEY: 'another key' })
    expect(second.vault.resolve('DEEPSEEK_API_KEY')).toBe('standin-key')
    expect(second.memory.recall({ query: 'sister' })[0]?.record.content).toContain('Lan')
  })

  it('changes nothing when the backup is damaged, cut off or opened with a wrong passphrase', async () => {
    mkdirSync(join(home, 'skills', 'a'), { recursive: true })
    writeFileSync(join(home, 'skills', 'a', 'SKILL.md'), 'Mine'.repeat(50_000))
    const copy = join(folder, 'copy.nyxbak')
    await exportSovereignBackup({ homeDir: home, outPath: copy, passphrase: PHRASE })
    writeFileSync(join(home, 'skills', 'a', 'SKILL.md'), 'Newer')
    const good = readFileSync(copy)
    const flipped = Buffer.from(good)
    flipped[good.length - 40] = (flipped[good.length - 40] ?? 0) ^ 1
    for (const [bytes, passphrase] of [[good, 'not this one'], [flipped, PHRASE], [good.subarray(0, -20), PHRASE], [Buffer.from('{"format":"x"}'), PHRASE], [Buffer.alloc(0), PHRASE]] as const) {
      writeFileSync(copy, bytes)
      await expect(importSovereignBackup({ homeDir: home, inPath: copy, passphrase })).rejects.toThrow('Nothing was changed')
    }
    expect(readFileSync(join(home, 'skills', 'a', 'SKILL.md'), 'utf8')).toBe('Newer')
    expect(readdirSync(home).filter(name => name !== '.running')).toEqual(['skills'])
  })

  it('keeps odd names, the newest rows and a folder that replaced a file, and sets aside what was there', async () => {
    const work = join(home, 'workspace')
    mkdirSync(join(work, 'docs'), { recursive: true })
    const names = ['..\\..\\notes.txt', 'docs\\a.txt', 'travel-journal', 'notes']
    for (const name of names) writeFileSync(join(work, name), name)
    writeFileSync(join(home, '.master.key'), 'a'.repeat(64))
    const db = new DatabaseSync(join(work, 'own.db'))
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE a (b); INSERT INTO a VALUES (7)')
    const night = join(folder, 'night.nyxbak')
    const copy = join(folder, 'copy.nyxbak')
    await exportSovereignBackup({ homeDir: home, outPath: night })
    await exportSovereignBackup({ homeDir: home, outPath: copy, passphrase: PHRASE })
    db.close()

    // Another server, with a vault, a key and files of its own.
    const other = join(folder, 'other')
    const first = await boot(other)
    first.vault.setSecret('BRAVE_API_KEY', 'standin-key')
    const sealed = first.vault.seal('hush', 'test')
    await stop()
    mkdirSync(join(other, 'workspace', 'notes'))
    const ownNight = join(folder, 'own-night.nyxbak')
    await exportSovereignBackup({ homeDir: other, outPath: ownNight })
    const { before = '' } = await importSovereignBackup({ homeDir: other, inPath: copy, passphrase: PHRASE })
    for (const name of names) expect(readFileSync(join(other, 'workspace', name), 'utf8')).toBe(name)
    const read = new DatabaseSync(join(other, 'workspace', 'own.db'))
    expect(read.prepare('SELECT b FROM a').get()).toEqual({ b: 7 })
    read.close()
    expect(existsSync(join(before, 'vault.enc.json'))).toBe(true)
    // She starts, and what was closed with the key from before still opens.
    expect((await boot(other)).vault.unseal(sealed, 'test')).toBe('hush')
    await stop()
    await importSovereignBackup({ homeDir: other, inPath: ownNight })
    expect((await boot(other)).vault.resolve('BRAVE_API_KEY')).toBe('standin-key')
  })

  it('takes back a restore that was cut off, and never puts one in place that she could not start with', async () => {
    const first = await boot(home)
    first.vault.setSecret('BRAVE_API_KEY', 'standin-key')
    await expect(boot(home)).rejects.toThrow('already running')
    os = first
    await stop()
    const night = join(folder, 'night.nyxbak')
    await exportSovereignBackup({ homeDir: home, outPath: night })
    const key = readFileSync(join(home, '.master.key'), 'utf8')

    // The power went out after the old parts were set aside and some new ones were in place.
    const aside = join(home, 'before-restore-x')
    mkdirSync(aside)
    writeFileSync(join(aside, '.unfinished'), 'state\nsettings.json')
    renameSync(join(home, 'state'), join(aside, 'state'))
    renameSync(join(home, 'vault.enc.json'), join(aside, 'vault.enc.json'))
    mkdirSync(join(home, 'state'))
    writeFileSync(join(home, 'settings.json'), '{}')
    mkdirSync(join(home, '.restoring-x'))
    expect((await boot(home)).vault.resolve('BRAVE_API_KEY')).toBe('standin-key')
    await stop()
    expect(readdirSync(home).filter(name => /restor/.test(name))).toEqual([])

    // A night of this server on another one, opened with its key.
    const other = join(folder, 'other')
    await importSovereignBackup({ homeDir: other, inPath: night, passphrase: key })
    expect((await boot(other)).vault.resolve('BRAVE_API_KEY')).toBe('standin-key')
    await stop()
    // Without the key of its vault, a copy would be of no use.
    writeFileSync(join(home, '.master.key'), 'b'.repeat(64))
    await expect(exportSovereignBackup({ homeDir: home, outPath: join(folder, 'copy'), passphrase: PHRASE })).rejects.toThrow('NYX_MASTER_KEY')
  })

  it('brings back a folder that only an older version made, and leaves one alone that isn\'t in the backup', async () => {
    const parts = ['skills/a/SKILL.md', 'from-before/notes/tea.md'].flatMap((path) => {
      const head = Buffer.from(JSON.stringify({ path, mode: 0o600, size: 4 }))
      const length = Buffer.alloc(4)
      length.writeUInt32BE(head.length)
      return [length, head, Buffer.from('kept')]
    })
    const [salt, iv] = [randomBytes(16), randomBytes(12)]
    const cipher = createCipheriv('aes-256-gcm', scryptSync(PHRASE, salt, 32), iv)
    const old = join(folder, 'old.nyxbak')
    writeFileSync(old, Buffer.concat([Buffer.from(`${JSON.stringify({ format: 'nyx-backup-v2', createdAt: 1, salt: salt.toString('base64'), iv: iv.toString('base64') })}\n`), cipher.update(gzipSync(Buffer.concat([...parts, Buffer.alloc(4)]))), cipher.final(), cipher.getAuthTag()]))
    await importSovereignBackup({ homeDir: home, inPath: old, passphrase: PHRASE })
    const note = join(home, 'from-before', 'notes', 'tea.md')
    expect(readFileSync(note, 'utf8')).toBe('kept')

    await boot(home)
    await stop()
    const copy = join(folder, 'copy.nyxbak')
    await exportSovereignBackup({ homeDir: home, outPath: copy, passphrase: PHRASE })
    await importSovereignBackup({ homeDir: home, inPath: copy, passphrase: PHRASE })
    expect(readFileSync(note, 'utf8')).toBe('kept')
  })

  it('makes one every night, keeps seven, and makes up for a night when it was off', async () => {
    const { backups } = await boot(home)
    os?.kernel.require<{ set(key: string, value: unknown): void }>('settings').set('timeZone', 'America/Chicago')
    // Noon, and there is none yet.
    expect(await backups.look()).toBe(true)
    expect(await backups.look()).toBe(false)
    const [name = ''] = readdirSync(join(home, 'backups'))
    const at = statSync(join(home, 'backups', name)).mtimeMs
    const next = (hour: number, days = 1): number => { for (let time = at + days * 20 * HOUR; ; time += HOUR) if (Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hourCycle: 'h23' }).format(time)) === hour && time - at >= 20 * HOUR) return time }
    expect(await backups.look(at + 19 * HOUR)).toBe(false)
    expect(await backups.look(next(3))).toBe(true)
    // Older nights, each with a time of its own. The next backup takes the place of the oldest ones.
    for (let day = 1; day < 9; day += 1) {
      const old = join(home, 'backups', `nyx-2026-01-0${day}T03-00-00Z.nyxbak`)
      writeFileSync(old, 'x')
      utimesSync(old, day * 86_400, day * 86_400)
    }
    await backups.make(at + 48 * HOUR)
    const kept = readdirSync(join(home, 'backups')).filter(file => file.startsWith('nyx-2026-01-0')).sort()
    expect(readdirSync(join(home, 'backups'))).toHaveLength(7)
    expect(kept.map(file => file.slice(12, 14))).toEqual(['05', '06', '07', '08'])
    expect(backups.status()).toMatchObject({ count: 7, problem: '' })
    // It opens with the key of this server, but not under her feet.
    const file = join(home, 'backups', name)
    await expect(importSovereignBackup({ homeDir: home, inPath: file })).rejects.toThrow('stop Nyx first')
    await stop()
    expect((await importSovereignBackup({ homeDir: home, inPath: file })).restoredFiles).toBeGreaterThan(5)
  })

  it('says when her files lie in a folder of the owner, which no backup holds', async () => {
    const isWithout = async (nyx: NyxOsInstance): Promise<unknown> => (await (await fetch(`${nyx.http.baseUrl}/api/backup`, { headers: { authorization: 'Bearer start-token-0123456789' } })).json() as { isWithoutFolder: unknown }).isWithoutFolder
    expect(await isWithout(await boot(home))).toBe(false)
    await stop()
    os = await createNyxOs({ homeDir: home, workspaceRoot: join(folder, 'projects'), port: 0, authToken: 'start-token-0123456789', env: {}, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0, scryptCost: 1024 })
    await os.listen()
    expect(await isWithout(os)).toBe(true)
  })

  it('gives a copy only to the device that confirmed the owner with a password and code', async () => {
    const nyx = await boot(home)
    const post = async (path: string, body: object, cookie = ''): Promise<{ status: number, data: any, cookie: string }> => {
      const res = await fetch(`${nyx.http.baseUrl}${path}`, { method: 'POST', headers: { cookie, origin: nyx.http.baseUrl, 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return { status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] ?? '' }
    }
    const password = 'quiet moon over water'
    const { draftId, secret } = nyx.auth.beginLocalSetup()
    const [recovery] = await nyx.auth.completeLocalSetup({ draftId, password, code: totpCode(secret, totpStep()) })
    const { cookie } = await post('/api/auth/sign-in', { password, code: totpCode(secret, totpStep() + 1) })
    expect((await post('/api/backup/copy', { passphrase: PHRASE })).status).toBe(401)
    expect((await post('/api/backup/copy', { passphrase: 'short', password, code: recovery }, cookie)).data.error).toContain('12 characters')
    // 401 would tell the app that it is signed out.
    expect(await post('/api/backup/copy', { passphrase: PHRASE, password: 'wrong', code: recovery }, cookie)).toMatchObject({ status: 403, data: { ok: false } })
    expect(readdirSync(home).includes('backups') ? readdirSync(join(home, 'backups')) : []).toEqual([])
    const { data: { id } } = await post('/api/backup/copy', { passphrase: PHRASE, password, code: recovery }, cookie)
    expect((await fetch(`${nyx.http.baseUrl}/api/backup/copy?id=${id}`)).status).toBe(401)
    const other = nyx.auth.addDevice({ name: 'Another phone' })
    const otherHeaders = { authorization: `Bearer ${other.key}` }
    expect((await fetch(`${nyx.http.baseUrl}/api/backup`, { headers: otherHeaders })).status).toBe(200)
    expect((await fetch(`${nyx.http.baseUrl}/api/backup/copy?id=${id}`, { headers: otherHeaders })).status).toBe(404)
    const res = await fetch(`${nyx.http.baseUrl}/api/backup/copy?id=${id}`, { headers: { cookie } })
    expect(res.headers.get('content-disposition')).toMatch(/nyx-[\d-]+\.nyxbak/)
    const copy = join(folder, 'mine.nyxbak')
    writeFileSync(copy, Buffer.from(await res.arrayBuffer()))
    await importSovereignBackup({ homeDir: join(folder, 'new'), inPath: copy, passphrase: PHRASE })
    expect(existsSync(join(folder, 'new', '.master.key'))).toBe(true)
    await stop()
    expect(readdirSync(join(home, 'backups'))).toEqual([])
  })
})
