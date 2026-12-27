/**
 * What the simple kinds have in common: the row, its file and the line that says what it was before change together.
 * Each can be taken back, and comes back for 30 days after it was deleted.
 * @module @nyx-os/memory/shelf
 */

import { VersionLog, type Change, type Gone } from '@nyx-os/kernel'
import type { DatabaseSync } from 'node:sqlite'
import type { MemoryFiles, Shelf, Standing, Times } from './files.ts'
import { MemoryValidationError } from './errors.ts'
import type { Page } from './page.ts'

/** Throws for a password, or for text that tries to give orders. */
export type Check = (label: string, text: string | undefined) => void

export abstract class PlainShelf<State extends object> implements Shelf<State> {
  abstract readonly prefix: string
  protected readonly db: DatabaseSync
  protected readonly files: MemoryFiles
  protected readonly check: Check
  private readonly versions: VersionLog<State>

  constructor(db: DatabaseSync, files: MemoryFiles, check: Check, kind: string) {
    this.db = db
    this.files = files
    this.check = check
    this.versions = new VersionLog(db, kind)
  }

  /** At the start, when its table is there. */
  protected begin(): void {
    this.versions.catchUp(() => new Map(this.ids().flatMap(id => { const now = this.now(id); return now === undefined ? [] : [[id, now.state] as const] })))
    this.files.add(this)
  }

  abstract ids(): string[]
  abstract now(id: string): Standing<State> | undefined
  abstract page(state: State): Page
  abstract read(head: Readonly<Record<string, string>>, text: string, folder: string, before: State | undefined): State
  abstract line(state: State): string
  /** Write the row, or take it away. */
  protected abstract row(id: string, state: State | undefined, times: Times): void

  put(id: string, state: State | undefined, change: Change, times?: Times): void {
    this.files.at(() => {
      this.files.notice(id)
      const before = this.now(id)
      const at = Date.now()
      this.row(id, state, times ?? { created: before?.created ?? at, updated: at })
      this.versions.note(id, before?.state, state, change)
      this.files.touch(id, change)
    })
  }

  gone(): Gone<State>[] { return this.versions.gone() }
  bringBack(id: string, n: number, change: Change): void { this.put(id, this.versions.need(id, n), change) }
  forgetForGood(id: string): void {
    if (this.now(id) !== undefined) throw new MemoryValidationError('Delete it first.')
    this.versions.empty(id)
  }
  /** @returns what is gone for good now. */
  tidy(now: number): string[] { return this.versions.tidy(now) }
}
