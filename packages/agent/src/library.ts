/**
 * The library: pages that she made and trackers that she and the owner keep together.
 * Everything in it is for the owner alone until they share it, and a shared link ends when they say so.
 * @module @nyx-os/agent/library
 */

import { Script } from 'node:vm'
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { PageFiles, revisionPath } from './sealed-pages.ts'
import { openPrivateDatabase, type CredentialsVault } from '@nyx-os/kernel'
import { MAIN_BOT } from '@nyx-os/memory'
import { csvLine, escapeHtml, finishHtml, markdownToHtml, readCsv, tableHtml, wrapPage } from './page-html.ts'

type SqlRow = Record<string, SQLOutputValue>

export const PAGE_KINDS = ['html-dashboard', 'slide-deck-html', 'svg-diagram', 'markdown-report', 'csv-table'] as const
export type ArtifactKind = typeof PAGE_KINDS[number]

export interface ArtifactRecord {
  readonly ownerBot: string
  readonly id: string
  readonly title: string
  readonly kind: ArtifactKind
  readonly filePath: string
  readonly contentType: string
  readonly createdAt: number
  readonly updatedAt: number
  /** Goes up with each change. The one before can come back. */
  readonly version: number
  /** Trackers whose rows this page shows. */
  readonly uses: readonly string[]
}

export const COLUMN_TYPES = ['text', 'number', 'date', 'check', 'choice', 'link'] as const
export type CellValue = string | number | boolean
export type TrackerRow = Readonly<Record<string, CellValue>>

export interface TrackerColumn {
  readonly name: string
  readonly type: typeof COLUMN_TYPES[number]
  /** For numbers, such as "$" or "km". */
  readonly unit?: string
  readonly options?: readonly string[]
  readonly total?: 'sum' | 'average' | 'last'
  readonly goal?: number
}

export interface TrackerRecord {
  readonly ownerBot: string
  readonly id: string
  readonly title: string
  readonly columns: readonly TrackerColumn[]
  readonly createdAt: number
  readonly updatedAt: number
  readonly rowCount: number
}

export interface SavedRow { readonly row: number, readonly values: TrackerRow }

const KINDS: Record<ArtifactKind, { readonly ext: string, readonly mime: string }> = {
  'html-dashboard': { ext: 'html', mime: 'text/html; charset=utf-8' },
  'slide-deck-html': { ext: 'html', mime: 'text/html; charset=utf-8' },
  'svg-diagram': { ext: 'svg', mime: 'image/svg+xml; charset=utf-8' },
  'markdown-report': { ext: 'md', mime: 'text/markdown; charset=utf-8' },
  'csv-table': { ext: 'csv', mime: 'text/csv; charset=utf-8' },
}
const MAX_PAGE = 2_000_000
const MAX_ROWS = 5000
const MAX_COLUMNS = 30
const OLD_VERSIONS = 10

/** A share link belongs to one item, one end, and one round of sharing. Stopping to share starts a new round. */
export function signShareToken(id: string, expiresAtSec: number, secret: string, round: number = 0): string {
  return createHmac('sha256', secret).update(round === 0 ? `${id}.${expiresAtSec}` : `${id}.${expiresAtSec}.${round}`).digest('hex')
}

export function verifyShareToken(id: string, expiresAtSec: number, providedSig: string, secret: string, nowSec: number = Math.floor(Date.now() / 1000), round: number = 0): boolean {
  if (!secret || !Number.isFinite(expiresAtSec) || expiresAtSec < nowSec) return false
  const a = Buffer.from(signShareToken(id, expiresAtSec, secret, round), 'utf8')
  const b = Buffer.from(providedSig.trim(), 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

const str = (value: SQLOutputValue | undefined): string => typeof value === 'string' ? value : ''
const num = (value: SQLOutputValue | undefined): number => typeof value === 'number' ? value : 0
const cleanTitle = (title: string): string => cutWords(title.replace(/\s+/g, ' ').trim(), 160)

/** Shorten a text between two words. Half of an address would look like an address of its own. */
export function cutWords(text: string, length: number): string {
  if (text.length <= length) return text
  const cut = text.slice(0, length + 1).replace(/\s?\S*$/, '')
  return cut === '' ? text.replace(/^https?:\/\//i, '').slice(0, 20) : cut
}

export function showCell(value: CellValue | undefined, column: TrackerColumn): string {
  if (value === undefined || value === '') return ''
  if (column.type === 'check') return value === true ? '✓' : ''
  if (column.type !== 'number') return String(value)
  const shown = Number(value).toLocaleString('en-US', { maximumFractionDigits: 4 })
  return column.unit === undefined ? shown : /^[$€£¥]$/.test(column.unit) ? `${column.unit}${shown}` : `${shown} ${column.unit}`
}

/** A change of the columns would take something away. It happens only when the owner knows. */
export class LostCellsError extends Error {
  readonly cells: number
  constructor(cells: number) {
    super(`This would take away what stands in ${cells} ${cells === 1 ? 'cell' : 'cells'}, because a column goes or gets another kind. Nothing changed yet.`)
    this.name = 'LostCellsError'
    this.cells = cells
  }
}

export class LibraryStore {
  private readonly dir: string
  private readonly db: DatabaseSync

  private readonly files: PageFiles
  private readonly deliveryVault: CredentialsVault | undefined

  constructor(options: { readonly artifactsDir: string, readonly dbPath?: string, readonly vault?: CredentialsVault | undefined }) {
    this.deliveryVault = options.vault
    this.files = new PageFiles(options.artifactsDir, options.vault)
    this.dir = options.artifactsDir
    mkdirSync(this.dir, { recursive: true })
    this.db = openPrivateDatabase(options.dbPath ?? ':memory:')
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000')
    const isFirst = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'library_shares'").get() === undefined
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL,
        created INTEGER NOT NULL, sealed INTEGER NOT NULL, payload TEXT NOT NULL, UNIQUE(owner,path,sha256)
      );
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL, file_path TEXT NOT NULL, content_type TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS library_shares (item_id TEXT PRIMARY KEY, round INTEGER NOT NULL DEFAULT 0, until INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS trackers (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, columns_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tracker_rows (
        id INTEGER PRIMARY KEY AUTOINCREMENT, tracker_id TEXT NOT NULL REFERENCES trackers(id) ON DELETE CASCADE, values_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tracker_rows_of ON tracker_rows (tracker_id, id);
    `)
    const columns = new Set((this.db.prepare('PRAGMA table_info(artifacts)').all() as SqlRow[]).map(row => str(row.name)))
    for (const [name, type] of [['updated_at', 'INTEGER NOT NULL DEFAULT 0'], ['version', 'INTEGER NOT NULL DEFAULT 1'], ['uses_json', "TEXT NOT NULL DEFAULT '[]'"]] as const) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE artifacts ADD COLUMN ${name} ${type}`)
    }
    // The authenticated owner sees all items. Bot tools must supply their runtime identity.
    // Older items remain with the main bot. The model cannot change ownership.
    for (const table of ['artifacts', 'trackers']) {
      if (!this.db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === 'owner_bot')) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN owner_bot TEXT NOT NULL DEFAULT 'primary'`)
      }
      this.db.exec(`CREATE INDEX IF NOT EXISTS ${table}_by_bot ON ${table}(owner_bot, updated_at)`)
    }
    // Links from before could run for up to 30 days. Show such pages as shared, so that the owner can stop them.
    if (isFirst) this.db.prepare('INSERT INTO library_shares (item_id, round, until) SELECT id, 0, created_at / 1000 + 2592000 FROM artifacts WHERE created_at / 1000 + 2592000 > ?').run(Math.floor(Date.now() / 1000))
    if (options.vault && this.db.prepare("SELECT 1 FROM artifacts WHERE file_path NOT LIKE '%.sealed' LIMIT 1").get()) {
      this.files.migrate(this.db, this.listPages(-1), OLD_VERSIONS)
    }
  }

  // ── Pages ────────────────────────────────────────────────────────────────

  private pageOf(row: SqlRow): ArtifactRecord {
    const kind = str(row.kind) as ArtifactKind
    return {
      id: str(row.id), ownerBot: str(row.owner_bot), title: str(row.title), kind, contentType: str(row.content_type), createdAt: num(row.created_at),
      // Only the name counts, so that a backup also works in another folder.
      filePath: join(this.dir, basename(str(row.file_path).replaceAll('\\', '/'))),
      updatedAt: num(row.updated_at) || num(row.created_at), version: num(row.version) || 1, uses: JSON.parse(str(row.uses_json) || '[]') as string[],
    }
  }

  listPages(limit: number = 200, bot?: string): ArtifactRecord[] {
    return (this.db.prepare(`SELECT * FROM artifacts ${bot === undefined ? '' : 'WHERE owner_bot = ?'} ORDER BY MAX(updated_at, created_at) DESC LIMIT ?`).all(...(bot === undefined ? [] : [bot]), limit) as SqlRow[]).map(row => this.pageOf(row))
  }

  getPage(id: string, bot?: string): ArtifactRecord | undefined {
    const row = this.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id) as SqlRow | undefined
    return row === undefined || (bot !== undefined && row.owner_bot !== bot) ? undefined : this.pageOf(row)
  }

  readPage(page: ArtifactRecord): string {
    return this.files.read(page)
  }

  addPage(input: { readonly title: string, readonly kind: ArtifactKind, readonly content: string, readonly uses?: readonly string[] }, bot: string = MAIN_BOT): ArtifactRecord {
    const kind = KINDS[input.kind]
    if (kind === undefined) throw new Error(`There is no kind "${String(input.kind)}". There are: ${PAGE_KINDS.join(', ')}.`)
    checkPage(input.content)
    const uses = this.knownTrackers(input.uses, bot)
    const id = `art_${randomUUID().slice(0, 10)}`
    const name = basename(this.files.write(id, 1, input.content, kind.ext))
    const now = Date.now()
    this.db.prepare('INSERT INTO artifacts (id, title, kind, file_path, content_type, created_at, updated_at, uses_json, owner_bot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, cleanTitle(input.title) || 'Page', input.kind, name, kind.mime, now, now, JSON.stringify(uses), bot)
    return this.getPage(id) as ArtifactRecord
  }

  changePage(id: string, input: { readonly title?: string, readonly content?: string, readonly uses?: readonly string[] }, bot?: string): ArtifactRecord {
    const page = this.getPage(id, bot)
    if (page === undefined) throw new Error('This page is gone.')
    const uses = input.uses === undefined ? page.uses : this.knownTrackers(input.uses, page.ownerBot)
    let { version, filePath } = page
    if (input.content !== undefined && input.content !== this.readPage(page)) {
      checkPage(input.content)
      if (!filePath.endsWith('.sealed')) copyFileSync(page.filePath, revisionPath(page, version))
      version += 1
      filePath = this.files.write(id, version, input.content, KINDS[page.kind].ext)
    }
    this.db.prepare('UPDATE artifacts SET file_path = ?, title = ?, version = ?, uses_json = ?, updated_at = ? WHERE id = ?')
      .run(basename(filePath), cleanTitle(input.title ?? '') || page.title, version, JSON.stringify(uses), Date.now(), id)
    if (version !== page.version && page.version > OLD_VERSIONS) rmSync(revisionPath(page, page.version - OLD_VERSIONS), { force: true })
    return this.getPage(id) as ArtifactRecord
  }

  /** Bring the version before the last change back. */
  undoPage(id: string): ArtifactRecord {
    const page = this.getPage(id)
    const before = page === undefined ? '' : revisionPath(page, page.version - 1)
    if (page === undefined || !existsSync(before)) throw new Error('There is no older version.')
    const sealed = page.filePath.endsWith('.sealed')
    if (sealed) this.files.read({ ...page, filePath: before, version: page.version - 1 })
    else copyFileSync(before, page.filePath)
    this.db.prepare('UPDATE artifacts SET file_path = ?, version = ?, updated_at = ? WHERE id = ?')
      .run(basename(sealed ? before : page.filePath), page.version - 1, Date.now(), id)
    rmSync(sealed ? page.filePath : before)
    return this.getPage(id) as ArtifactRecord
  }

  hasOlder(page: ArtifactRecord): boolean { return existsSync(revisionPath(page, page.version - 1)) }


  private knownTrackers(ids: readonly string[] | undefined, bot: string): string[] {
    const known = [...new Set(ids ?? [])]
    for (const id of known) if (this.getTracker(id, bot) === undefined) throw new Error(`There is no tracker "${id}".`)
    return known
  }

  // ── Trackers ─────────────────────────────────────────────────────────────

  private trackerOf(row: SqlRow): TrackerRecord {
    return { id: str(row.id), ownerBot: str(row.owner_bot), title: str(row.title), columns: JSON.parse(str(row.columns_json)) as TrackerColumn[], createdAt: num(row.created_at), updatedAt: num(row.updated_at), rowCount: num(row.row_count) }
  }

  listTrackers(bot?: string): TrackerRecord[] {
    return (this.db.prepare(`SELECT *, (SELECT COUNT(*) FROM tracker_rows WHERE tracker_id = trackers.id) AS row_count FROM trackers ${bot === undefined ? '' : 'WHERE owner_bot = ?'} ORDER BY updated_at DESC`).all(...(bot === undefined ? [] : [bot])) as SqlRow[]).map(row => this.trackerOf(row))
  }

  getTracker(id: string, bot?: string): TrackerRecord | undefined {
    const row = this.db.prepare('SELECT *, (SELECT COUNT(*) FROM tracker_rows WHERE tracker_id = trackers.id) AS row_count FROM trackers WHERE id = ?').get(id) as SqlRow | undefined
    return row === undefined || (bot !== undefined && row.owner_bot !== bot) ? undefined : this.trackerOf(row)
  }

  rowsOf(id: string, bot?: string): SavedRow[] {
    if (bot !== undefined && !this.getTracker(id, bot)) return []
    return (this.db.prepare('SELECT id, values_json FROM tracker_rows WHERE tracker_id = ? ORDER BY id').all(id) as SqlRow[]).map(row => ({ row: num(row.id), values: JSON.parse(str(row.values_json)) as TrackerRow }))
  }

  addTracker(input: { readonly title: string, readonly columns: readonly unknown[], readonly rows?: readonly unknown[] }, bot: string = MAIN_BOT): TrackerRecord {
    const title = cleanTitle(input.title)
    if (title === '') throw new Error('A tracker needs a name.')
    const columns = readColumns(input.columns)
    const id = `trk_${randomUUID().slice(0, 10)}`
    const now = Date.now()
    this.together(() => {
      this.db.prepare('INSERT INTO trackers (id, title, columns_json, created_at, updated_at, owner_bot) VALUES (?, ?, ?, ?, ?, ?)').run(id, title, JSON.stringify(columns), now, now, bot)
      this.insertRows(id, columns, input.rows ?? [])
    })
    return this.getTracker(id) as TrackerRecord
  }

  /** All of it happens, or nothing. */
  changeTracker(id: string, input: { readonly title?: string, readonly columns?: readonly unknown[], readonly add?: readonly unknown[], readonly change?: readonly unknown[], readonly remove?: readonly unknown[], readonly loseCells?: boolean }, bot?: string): { readonly tracker: TrackerRecord, readonly added: number[], readonly changed: number, readonly removed: number } {
    const old = this.getTracker(id, bot)
    if (old === undefined) throw new Error('This tracker is gone.')
    let { columns } = old
    let added: number[] = []
    let changed = 0
    let removed = 0
    this.together(() => {
      if (input.columns !== undefined) {
        const wanted = input.columns
        columns = readColumns(wanted)
        const names = wanted.map((item, i) => {
          const name = columns[i]?.name ?? ''
          const said = (item as { was?: unknown }).was
          const was = old.columns.find(column => column.name.toLowerCase() === String(said ?? name).trim().toLowerCase())?.name
          if (was === undefined && typeof said === 'string' && said.trim() !== '') throw new Error(`There is no column "${said.slice(0, 60)}" that could become "${name}".`)
          return { name, was }
        })
        let lost = 0
        for (const { row, values } of this.rowsOf(id)) {
          const next: Record<string, CellValue> = {}
          for (const [i, { name, was }] of names.entries()) {
            const column = columns[i]
            if (was === undefined || values[was] === undefined || column === undefined) continue
            try { const value = readCell(values[was], column); if (value !== undefined) next[name] = value } catch { /* left out */ }
          }
          lost += Object.keys(values).length - Object.keys(next).length
          this.db.prepare('UPDATE tracker_rows SET values_json = ? WHERE id = ?').run(JSON.stringify(next), row)
        }
        if (lost > 0 && input.loseCells !== true) throw new LostCellsError(lost)
      }
      for (const item of input.change ?? []) {
        const { row, values } = (typeof item === 'object' && item !== null ? item : {}) as { row?: unknown, values?: unknown }
        const saved = this.db.prepare('SELECT values_json FROM tracker_rows WHERE id = ? AND tracker_id = ?').get(Number(row) || 0, id) as SqlRow | undefined
        if (saved === undefined) throw new Error(`There is no row ${String(row)}.`)
        const next: Record<string, CellValue> = { ...JSON.parse(str(saved.values_json)) as TrackerRow }
        for (const [name, value] of Object.entries(readRow(values, columns, true))) if (value === undefined) delete next[name]; else next[name] = value
        this.db.prepare('UPDATE tracker_rows SET values_json = ? WHERE id = ?').run(JSON.stringify(next), Number(row))
        changed += 1
      }
      for (const row of input.remove ?? []) {
        if (Number(this.db.prepare('DELETE FROM tracker_rows WHERE id = ? AND tracker_id = ?').run(Number(row) || 0, id).changes) === 0) throw new Error(`There is no row ${String(row)}.`)
        removed += 1
      }
      added = this.insertRows(id, columns, input.add ?? [])
      this.db.prepare('UPDATE trackers SET title = ?, columns_json = ?, updated_at = ? WHERE id = ?').run(cleanTitle(input.title ?? '') || old.title, JSON.stringify(columns), Date.now(), id)
    })
    return { tracker: this.getTracker(id) as TrackerRecord, added, changed, removed }
  }

  private insertRows(id: string, columns: readonly TrackerColumn[], rows: readonly unknown[]): number[] {
    if (num((this.db.prepare('SELECT COUNT(*) AS count FROM tracker_rows WHERE tracker_id = ?').get(id) as SqlRow).count) + rows.length > MAX_ROWS) throw new Error(`A tracker holds at most ${MAX_ROWS} rows.`)
    return rows.map((row) => {
      const values = readRow(row, columns, false)
      if (Object.keys(values).length === 0) throw new Error('A row is empty.')
      return Number(this.db.prepare('INSERT INTO tracker_rows (tracker_id, values_json) VALUES (?, ?)').run(id, JSON.stringify(values)).lastInsertRowid)
    })
  }

  private together(work: () => void): void {
    this.db.exec('BEGIN IMMEDIATE')
    try { work(); this.db.exec('COMMIT') } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  // ── Both ─────────────────────────────────────────────────────────────────

  remove(id: string, bot?: string): boolean {
    const page = this.getPage(id, bot)
    if (bot !== undefined && !page && !this.getTracker(id, bot)) return false
    if (page !== undefined) {
      rmSync(page.filePath, { force: true })
      for (let version = page.version; version > 0 && version >= page.version - OLD_VERSIONS - 1; version -= 1) rmSync(revisionPath(page, version), { force: true })
    }
    // The round stays, so that an old link never works again.
    this.stopSharing(id)
    return Number(this.db.prepare('DELETE FROM artifacts WHERE id = ?').run(id).changes) + Number(this.db.prepare('DELETE FROM trackers WHERE id = ?').run(id).changes) > 0
  }

  shareOf(id: string): { readonly round: number, readonly until: number } {
    const row = this.db.prepare('SELECT round, until FROM library_shares WHERE item_id = ?').get(id) as SqlRow | undefined
    return { round: num(row?.round), until: num(row?.until) }
  }

  share(id: string, hours: number, secret: string, bot?: string): { readonly path: string, readonly until: number, readonly signature: string } {
    if (bot !== undefined && !this.getPage(id, bot) && !this.getTracker(id, bot)) throw new Error('This item is unavailable.')
    const seconds = Math.max(300, Math.min(30 * 86_400, Math.round((Number.isFinite(hours) ? hours : 72) * 3600)))
    const until = Math.floor(Date.now() / 1000) + seconds
    this.db.prepare('INSERT INTO library_shares (item_id, round, until) VALUES (?, 0, ?) ON CONFLICT(item_id) DO UPDATE SET until = MAX(until, excluded.until)').run(id, until)
    const signature = signShareToken(id, until, secret, this.shareOf(id).round)
    return { path: `/share/${id}?exp=${until}&sig=${signature}`, until, signature }
  }

  stopSharing(id: string): void {
    this.db.prepare('INSERT INTO library_shares (item_id, round, until) VALUES (?, 1, 0) ON CONFLICT(item_id) DO UPDATE SET round = round + 1, until = 0').run(id)
  }

  isLinkGood(id: string, until: number, signature: string, secret: string): boolean {
    return verifyShareToken(id, until, signature, secret, undefined, this.shareOf(id).round)
  }

  /** The item as one page. Undefined when it is gone. */
  render(id: string): { readonly title: string, readonly html: string } | undefined {
    const tracker = this.getTracker(id)
    if (tracker !== undefined) {
      const rows = this.rowsOf(id).map(({ values }) => tracker.columns.map(column => showCell(values[column.name], column)))
      return { title: tracker.title, html: wrapPage(tracker.title, `<h1>${escapeHtml(tracker.title)}</h1>${rows.length === 0 ? '<p class="soft">Nothing in it yet.</p>' : tableHtml(tracker.columns.map(column => column.name), rows)}`) }
    }
    const page = this.getPage(id)
    if (page === undefined || !existsSync(page.filePath)) return undefined
    const content = this.readPage(page)
    const { title } = page
    switch (page.kind) {
      case 'svg-diagram': return { title, html: wrapPage(title, content.replace(/<\?xml[^>]*\?>|<!doctype[^>]*>/gi, '')) }
      case 'markdown-report': return { title, html: wrapPage(title, markdownToHtml(content)) }
      case 'csv-table': {
        const [head = [], ...rows] = readCsv(content)
        return { title, html: wrapPage(title, `<h1>${escapeHtml(title)}</h1>${tableHtml(head, rows)}`) }
      }
      default: {
        const trackers = Object.fromEntries(page.uses.flatMap((used) => {
          const found = this.getTracker(used, page.ownerBot)
          return found === undefined ? [] : [[found.title, { columns: found.columns, rows: this.rowsOf(used).map(({ values }) => values) }]]
        }))
        return { title, html: finishHtml(title, content, page.uses.length === 0 ? undefined : { trackers }) }
      }
    }
  }

  /** The item as a file for the owner. */
  file(id: string): { readonly name: string, readonly type: string, readonly content: string } | undefined {
    const named = (title: string, ext: string): string => `${title.replace(/[\\/:*?"<>|\p{Cc}]+/gu, ' ').trim().slice(0, 80) || 'Page'}.${ext}`
    const tracker = this.getTracker(id)
    if (tracker !== undefined) {
      const rows = this.rowsOf(id).map(({ values }) => tracker.columns.map((column) => { const value = values[column.name]; return value === undefined ? '' : value === true ? 'yes' : value === false ? 'no' : String(value) }))
      return { name: named(tracker.title, 'csv'), type: KINDS['csv-table'].mime, content: `\uFEFF${[tracker.columns.map(column => column.name), ...rows].map(csvLine).join('\r\n')}\r\n` }
    }
    const page = this.getPage(id)
    if (page === undefined) return undefined
    const { ext, mime } = KINDS[page.kind]
    return { name: named(page.title, ext), type: mime, content: ext === 'html' ? this.render(id)?.html ?? '' : this.readPage(page) }
  }

  /** A chat card always retrieves the exact bytes at handoff, never a draft at the same path. */
  deliver(owner:string, path:string, bytes:Buffer): { delivery:string, sha256:string } {
    if (bytes.length>16*1024*1024) throw new Error('Snapshot too large.')
    if (/\.html?$/i.test(path)) {
      // Parse, never execute workspace code in the server. Runtime testing remains an executor responsibility.
      for (const match of bytes.toString('utf8').matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
        if (/\b(?:type|src)\s*=/i.test(match[1]!)) continue
        try { new Script(match[2]!) } catch { throw new Error('Inline script syntax error. Fix the draft before handing it over.') }
      }
    }
    const sha256=createHash('sha256').update(bytes).digest('hex')
    const existing=this.db.prepare('SELECT id FROM deliveries WHERE owner=? AND path=? AND sha256=?').get(owner,path,sha256)
    if (existing) return {delivery:String(existing.id),sha256}
    const delivery=randomUUID()
    const encoded=bytes.toString('base64')
    const value=this.deliveryVault?.seal(encoded,'delivery:'+delivery) ?? encoded
    this.db.prepare('INSERT INTO deliveries VALUES (?,?,?,?,?,?,?,?)').run(delivery,owner,path,sha256,bytes.length,Date.now(),this.deliveryVault?1:0,value)
    return {delivery,sha256}
  }
  deliveries() {
    return this.db.prepare('SELECT id AS delivery,path,owner AS ownerBot,size,created AS changedAt,sha256 FROM deliveries ORDER BY created DESC,rowid DESC').all()
  }
  delivery(id:string,path:string):Buffer|undefined {
    const row=this.db.prepare('SELECT payload,sha256,sealed FROM deliveries WHERE id=? AND path=?').get(id,path)
    if (!row) return
    const data=row.sealed ? this.deliveryVault?.unseal(String(row.payload),'delivery:'+id) : String(row.payload)
    if (data===undefined) return
    const bytes=Buffer.from(data,'base64')
    return createHash('sha256').update(bytes).digest('hex')===row.sha256 ? bytes : undefined
  }
  removeDelivery(id:string):boolean {
    return this.db.prepare('DELETE FROM deliveries WHERE id=?').run(id).changes===1
  }

  close(): void { if (this.db.isOpen) this.db.close() }
}

function checkPage(content: string): void {
  if (content.trim() === '') throw new Error('The page is empty.')
  if (content.length > MAX_PAGE) throw new Error('This page is too large.')
}

function readColumns(input: readonly unknown[]): TrackerColumn[] {
  if (input.length === 0 || input.length > MAX_COLUMNS) throw new Error(`A tracker has 1 to ${MAX_COLUMNS} columns.`)
  const names = new Set<string>()
  return input.map((item) => {
    const given = (typeof item === 'string' ? { name: item } : typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>
    const name = String(given.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60)
    if (name === '' || name === '__proto__') throw new Error('Every column needs a name.')
    if (names.has(name.toLowerCase())) throw new Error(`Two columns are called "${name}".`)
    names.add(name.toLowerCase())
    const type = given.type === undefined || given.type === '' ? 'text' : COLUMN_TYPES.find(known => known === given.type)
    if (type === undefined) throw new Error(`"${name}" can't be a ${String(given.type)}. There are: ${COLUMN_TYPES.join(', ')}.`)
    const unit = typeof given.unit === 'string' ? given.unit.trim().slice(0, 12) : ''
    const options = Array.isArray(given.options) ? [...new Set(given.options.map(option => String(option).trim().slice(0, 60)).filter(Boolean))].slice(0, 50) : []
    const goal = typeof given.goal === 'number' ? given.goal : readNumber(String(given.goal ?? '')) ?? Number.NaN
    if (type === 'number' && String(given.goal ?? '').trim() !== '' && !(goal > 0)) throw new Error(`"${String(given.goal).slice(0, 40)}" is no goal for "${name}". Write a number above 0.`)
    return {
      name, type,
      ...(type === 'number' && unit !== '' ? { unit } : {}),
      ...(type === 'choice' ? { options } : {}),
      ...(type === 'number' && (given.total === 'sum' || given.total === 'average' || given.total === 'last') ? { total: given.total } : {}),
      ...(type === 'number' && Number.isFinite(goal) ? { goal } : {}),
    }
  })
}

/** Read a number the way people write one: "$1,250.50", "0,125", "1.250,5 kg" or "12 000". */
export function readNumber(words: string, unit: string = ''): number | undefined {
  const joined = words.replace(/\u2212/g, '-').replace(/(\d)[\s'\u2019\u00A0\u202F](?=\d{3}(?:\D|$))/g, '$1')
  const [found, ...more] = joined.match(/[-+]?(?:\d[\d.,]*|[.,]\d+)(?:e[-+]?\d+)?/gi) ?? []
  if (found === undefined || more.length > 0) return undefined
  const isNegative = /-\s*[^\d\s]{0,3}\s*$/.test(joined.slice(0, joined.indexOf(found)))
  let digits = found.replace(/[.,]+$/, '')
  const [comma, dot] = [digits.lastIndexOf(','), digits.lastIndexOf('.')]
  if (comma !== -1 && dot !== -1) digits = comma > dot ? digits.replaceAll('.', '').replace(',', '.') : digits.replaceAll(',', '')
  // A comma before three digits groups them, but nobody writes "0,125" for 125.
  else if (/^[-+]?[1-9]\d{0,2}(?:,\d{3})+$/.test(digits)) digits = digits.replaceAll(',', '')
  // Money without small coins never has three digits behind a point.
  else if (/^[-+]?[1-9]\d{0,2}(?:\.\d{3}){2,}$/.test(digits) || (/₫|đ|\b(?:vnd|dong|krw|idr|rp|jpy)\b|¥|₩/i.test(`${words} ${unit}`) && /^[-+]?[1-9]\d{0,2}\.\d{3}$/.test(digits))) digits = digits.replaceAll('.', '')
  else digits = digits.replace(',', '.')
  const read = Number(digits)
  return Number.isFinite(read) ? isNegative ? -read : read : undefined
}

/** What stands in a cell, or undefined for an empty one. */
function readCell(value: unknown, column: TrackerColumn): CellValue | undefined {
  if (column.type === 'check') return value === true || /^(?:true|yes|x|1|✓|on)$/i.test(String(value ?? '').trim()) ? true : undefined
  const words = String(value ?? '').trim()
  if (words === '') return undefined
  switch (column.type) {
    case 'number': {
      const read = typeof value === 'number' ? value : readNumber(words, column.unit)
      if (read === undefined || !Number.isFinite(read)) throw new Error(`"${words.slice(0, 40)}" is no number for "${column.name}".`)
      return read
    }
    case 'date': {
      const day = /^(\d{4}-\d{2}-\d{2})(?:T.*)?$/.exec(words)?.[1]
      if (day === undefined || new Date(`${day}T00:00:00Z`).toJSON()?.slice(0, 10) !== day) throw new Error(`"${words.slice(0, 40)}" is no day for "${column.name}". Write it like 2026-12-24.`)
      return day
    }
    case 'link': {
      const url = URL.parse(/^[\w-]+(?:\.[\w-]+)+(?:[/?#]|$)/.test(words) ? `https://${words}` : words)
      if (url === null || !/^https?:$/.test(url.protocol)) throw new Error(`"${words.slice(0, 40)}" is no link for "${column.name}".`)
      return url.href.slice(0, 2000)
    }
    default: return words.slice(0, 4000)
  }
}

/** The cells of one row. In a change, an empty cell comes as undefined, so that it can be cleared. */
function readRow(input: unknown, columns: readonly TrackerColumn[], isChange: boolean): Record<string, CellValue | undefined> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new Error('A row is written like {"Name of a column": value}.')
  const out: Record<string, CellValue | undefined> = {}
  for (const [name, value] of Object.entries(input)) {
    const column = columns.find(item => item.name.toLowerCase() === name.trim().toLowerCase())
    if (column === undefined) throw new Error(`There is no column "${name.slice(0, 60)}". There are: ${columns.map(item => item.name).join(', ')}.`)
    const cell = readCell(value, column)
    if (cell !== undefined || isChange) out[column.name] = cell
  }
  return out
}
