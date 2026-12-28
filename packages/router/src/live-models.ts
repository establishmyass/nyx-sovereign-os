/**
 * What the providers said about their models, kept beside the routes, so that it counts from the first moment after a
 * start. A provider that can't be reached changes nothing here.
 * @module @nyx-os/router/live-models
 */

import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { openPrivateDatabase } from '@nyx-os/kernel'
import { splitRoute, type LiveModel } from '@nyx-os/llm'

export interface LiveList {
  readonly provider: string
  readonly at: number
  readonly models: readonly LiveModel[]
}

export class LiveModels {
  private readonly db: DatabaseSync
  private readonly lists = new Map<string, LiveList>()

  constructor(path: string) {
    this.db = openPrivateDatabase(path)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS live_models (provider TEXT PRIMARY KEY, at INTEGER NOT NULL, models_json TEXT NOT NULL) STRICT;
    `)
    for (const { provider, at, models_json: json } of this.db.prepare('SELECT * FROM live_models').all() as Record<string, SQLOutputValue>[]) {
      try {
        this.lists.set(String(provider), { provider: String(provider), at: Number(at), models: JSON.parse(String(json)) as LiveModel[] })
      } catch { /* A damaged row is asked for again. */ }
    }
  }

  all(): LiveList[] { return [...this.lists.values()] }
  at(provider: string): number { return this.lists.get(provider)?.at ?? 0 }

  keep(list: LiveList): void {
    this.lists.set(list.provider, list)
    this.db.prepare('INSERT OR REPLACE INTO live_models (provider, at, models_json) VALUES (?, ?, ?)').run(list.provider, list.at, JSON.stringify(list.models))
  }

  forget(provider: string): void {
    this.lists.delete(provider)
    this.db.prepare('DELETE FROM live_models WHERE provider = ?').run(provider)
  }

  close(): void { this.db.close() }

  /**
   * The newest version of the same model that the provider offers, or the newest that is left when this one is gone.
   * A model whose name holds no version, or that isn't in the list, stays as it is.
   */
  newest(route: string, idOf: (provider: string) => string): string {
    const { provider, model } = splitRoute(route)
    const family = familyOf(model)
    const list = this.lists.get(idOf(provider))
    if (family === undefined || list === undefined) return route
    const best = list.models.flatMap(({ id }) => { const other = familyOf(id); return other?.name === family.name ? [{ id, version: other.version }] : [] })
      .sort((a, b) => compare(b.version, a.version))[0]
    return best === undefined || compare(best.version, family.version) === 0 ? route : `${provider}/${best.id}`
  }
}

/** `claude-opus-5-6` is version 5.6 of `claude-opus-#`. A longer number is a date or a size, and belongs to the name. */
export function familyOf(model: string): { readonly name: string, readonly version: readonly number[] } | undefined {
  const lower = model.toLowerCase()
  const found = /(?<![\d.])\d{1,2}(?:[.-]\d{1,2})*(?!\d)/.exec(lower)
  if (found === null) return undefined
  return { name: `${lower.slice(0, found.index)}#${lower.slice(found.index + found[0].length)}`, version: found[0].split(/[.-]/).map(Number) }
}

/** Whether the first is an earlier version of the same model. */
export function isOlder(route: string, than: string): boolean {
  const [one, other] = [familyOf(route), familyOf(than)]
  return one !== undefined && other !== undefined && one.name === other.name && compare(one.version, other.version) < 0
}

function compare(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0)
  return 0
}
