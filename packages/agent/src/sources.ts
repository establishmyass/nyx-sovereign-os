/**
 * The pages that a conversation got from the web, each with a short id such as s1. She puts it behind a claim, and it
 * stays the same for as long as the conversation lasts, also after a restart. So a reader finds the page behind a claim.
 * @module @nyx-os/agent/sources
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Code isn't touched: a list there may well have a place [s1]. */
const CODE = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/
/** [s1] or [s1, s2], also with an address behind it that she wrote herself. */
const MARK = /\[(s\d+(?:\s*[,;]\s*s\d+)*)\](?:\([^()\s]*\))?/g
const LINKED = /\[s\d+\]\((https?:[^()\s]+)\)/g

/** For a place that shows only the first words of an answer, such as a push message. */
export const withoutSources = (text: string): string => text.replace(/\s?\[s\d+\](?:\([^()\s]*\))?/g, '')

export class SourceBook {
  private readonly db: DatabaseSync

  constructor(dbPath: string = ':memory:') {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000')
    this.db.exec('CREATE TABLE IF NOT EXISTS sources (session_id TEXT NOT NULL, number INTEGER NOT NULL, url TEXT NOT NULL, PRIMARY KEY (session_id, number), UNIQUE (session_id, url))')
  }

  /** The id of a page. It may be known by one of its other addresses, such as the one that led to it. */
  idOf(sessionId: string, address: string, ...others: readonly string[]): string {
    const urls = [address, ...others].map(url => url.replace(/#.*$/, ''))
    const known = this.db.prepare('SELECT number FROM sources WHERE session_id = ? AND url = ?')
    for (const url of urls) {
      const row = known.get(sessionId, url)
      if (row !== undefined) return `s${row.number}`
    }
    this.db.prepare('INSERT OR IGNORE INTO sources SELECT ?, COALESCE(MAX(number), 0) + 1, ? FROM sources WHERE session_id = ?').run(sessionId, urls[0] ?? '', sessionId)
    return `s${known.get(sessionId, urls[0] ?? '')?.number}`
  }

  /** Her words with an address behind each id, so that it leads to the page wherever they are read. */
  link(sessionId: string, text: string): string {
    if (!/\[s\d/.test(text)) return text
    const urls = new Map(this.db.prepare('SELECT number, url FROM sources WHERE session_id = ?').all(sessionId).map(({ number, url }) => [`s${number}`, String(url).replaceAll('(', '%28').replaceAll(')', '%29')]))
    return text.split(CODE).map((part, index) => index % 2 === 1 ? part : part.replace(MARK, (whole: string, ids: string) => {
      const all = ids.split(/\s*[,;]\s*/)
      // An id that nobody gave out leads nowhere, also when she or a page wrote an address behind it.
      return all.some(id => urls.has(id)) ? all.map(id => urls.has(id) ? `[${id}](${urls.get(id)})` : `[${id}]`).join(' ') : whole.replace(/\([^()]*\)$/, '')
    })).join('')
  }

  /** What a helper reported, with the ids of the conversation that it worked for. */
  takeOver(sessionId: string, reply: string): { readonly reply: string, readonly sources?: readonly { readonly source: string, readonly url: string }[] } {
    const found = new Map<string, string>()
    const words = reply.replace(LINKED, (_whole, linked: string) => {
      // As the page is known there, before the brackets in its address were written in another way for a link.
      const url = linked.replaceAll('%28', '(').replaceAll('%29', ')')
      const source = this.idOf(sessionId, url, linked)
      found.set(source, url)
      return `[${source}]`
    })
    return { reply: words, ...(found.size === 0 ? {} : { sources: [...found].map(([source, url]) => ({ source, url })) }) }
  }

  forget(sessionId: string): void { this.db.prepare('DELETE FROM sources WHERE session_id = ?').run(sessionId) }

  close(): void { if (this.db.isOpen) this.db.close() }
}
