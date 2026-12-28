/** Immutable page revisions. A row never points at a new revision before its file is durable. */
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { CredentialsVault } from '@nyx-os/kernel'
import type { ArtifactRecord } from './library.ts'

export function replacePrivate(path: string, value: string | Buffer): void {
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, value, { mode: 0o600, flag: 'wx', flush: true })
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}

export function revisionPath(page: ArtifactRecord, version: number): string {
  if (page.filePath.endsWith('.sealed')) return page.filePath.replace(/\.v\d+\.sealed$/, '.v' + version + '.sealed')
  return page.filePath.replace(/(\.\w+)$/, '.v' + version + '$1')
}

export class PageFiles {
  constructor(private readonly dir: string, private readonly vault?: CredentialsVault) {}

  write(id: string, version: number, content: string, ext: string): string {
    const path = join(this.dir, id + (this.vault ? '.v' + version + '.sealed' : '.' + ext))
    replacePrivate(path, this.vault ? this.vault.seal(content, 'library:' + id + ':' + version) : content)
    return path
  }

  read(page: ArtifactRecord): string {
    const path = page.filePath
    if (!existsSync(path)) throw new Error('The file of this page is gone.')
    if (!lstatSync(path).isFile()) throw new Error('Invalid library file.')
    const value = readFileSync(path, 'utf8')
    if (!path.endsWith('.sealed')) return value
    const plain = this.vault?.unseal(value, 'library:' + page.id + ':' + page.version)
    if (plain === undefined) throw new Error('Cannot authenticate this library revision. Check the vault key and backup.')
    return plain
  }

  /** Only migrate regular files produced by the old writer, including retained history. */
  migrate(db: DatabaseSync, pages: readonly ArtifactRecord[], depth: number): void {
    if (!this.vault) return
    for (const page of pages) {
      if (!/^art_[a-zA-Z0-9_-]+$/.test(page.id) || !existsSync(page.filePath) || page.filePath.endsWith('.sealed')) continue
      if (basename(page.filePath).replace(/\.(md|svg|csv|html)$/, '') !== page.id) continue
      const old = []
      db.exec('BEGIN IMMEDIATE')
      try {
        const current = db.prepare('SELECT file_path,version FROM artifacts WHERE id=?').get(page.id)
        if (current?.version !== page.version || String(current.file_path).endsWith('.sealed')) {
          db.exec('ROLLBACK')
          continue
        }
        for (let n = Math.max(1, page.version - depth); n <= page.version; n++) {
          const path = n === page.version ? page.filePath : revisionPath(page, n)
          if (!existsSync(path)) continue
          const sealed = this.write(page.id, n, this.read({ ...page, filePath: path }), '')
          old.push(path)
          if (n === page.version) db.prepare('UPDATE artifacts SET file_path=? WHERE id=?').run(basename(sealed), page.id)
        }
        db.exec('COMMIT')
      } catch (err) { db.exec('ROLLBACK'); throw err }
      for (const path of old) rmSync(path, { force: true })
    }
  }
}
