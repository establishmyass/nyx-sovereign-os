/**
 * What she learned about working with the owner: rules that come from what they said and did, each with the words that
 * show it. The owner sees every one in the app, can change it, and can take it back.
 * @module @nyx-os/memory/learned
 */

import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { VersionLog, atOnce, leaveNothing, type Change, type Version } from '@nyx-os/kernel'
import { keywords, pickWhatMatters } from './what-matters.ts'

/** What taught her: a wish, a correction, a no, praise, the same request again and again, a mistake, or the owner's pen. */
export const LEARNED_FROM = ['said', 'corrected', 'turned_down', 'praised', 'repeated', 'mistake', 'written'] as const
export type LearnedFrom = typeof LEARNED_FROM[number]

export interface LearnedRecord {
  readonly id: string
  /** A rule counts from now on. An offer is something that she wants to propose once. */
  readonly kind: 'rule' | 'offer'
  readonly rule: string
  readonly from: LearnedFrom
  /** The words or the step that show it, exactly as they were. */
  readonly quote: string
  /** The kind of job it is for. Empty when it counts for everything. */
  readonly fits: string
  /** The chat where it came from. */
  readonly sessionId: string
  /** The owner took it back when this is false. It stays, so that she doesn't learn it again. */
  readonly isOn: boolean
  /** How often a job came up that it is for, or how often an offer was made. */
  readonly uses: number
  readonly lastUsedAt: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface LearnInput {
  readonly kind?: 'rule' | 'offer'
  readonly rule: string
  readonly from: LearnedFrom
  readonly quote?: string
  readonly fits?: string
  readonly sessionId?: string
}

export interface LearnResult {
  readonly record: LearnedRecord
  readonly outcome: 'new' | 'changed' | 'taken-back'
}

/** A rule as a version keeps it. How often it was used is no part of it. */
export type LearnedState = Pick<LearnedRecord, 'kind' | 'rule' | 'from' | 'quote' | 'fits' | 'sessionId' | 'isOn'>
const stateOf = ({ kind, rule, from, quote, fits, sessionId, isOn }: LearnedRecord): LearnedState => ({ kind, rule, from, quote, fits, sessionId, isOn })
const HERS: Change = { by: 'nyx' }

/** With plain words of theirs the owner can bring back a rule that they took back. Her own conclusions can't. */
const THEIR_WORD = new Set<LearnedFrom>(['said', 'corrected', 'written'])
const COLUMNS = 'id, kind, rule, learned_from AS "from", quote, fits, session_id AS sessionId, is_on AS isOn, uses, last_used_at AS lastUsedAt, created_at AS createdAt, updated_at AS updatedAt'

const tidy = (text: string, longest: number): string => text.replace(/\s+/g, ' ').trim().slice(0, longest)

export class LearnedStore {
  private readonly db: DatabaseSync
  private readonly check: (label: string, text: string) => void
  private readonly versions: VersionLog<LearnedState>

  /** `check` throws for a password or for text that tries to give orders. */
  constructor(db: DatabaseSync, check: (label: string, text: string) => void) {
    this.db = db
    this.check = check
    db.exec(`
      CREATE TABLE IF NOT EXISTS learned (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        rule TEXT NOT NULL,
        learned_from TEXT NOT NULL,
        quote TEXT NOT NULL,
        fits TEXT NOT NULL,
        session_id TEXT NOT NULL,
        is_on INTEGER NOT NULL,
        uses INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT
    `)
    this.versions = new VersionLog(db, 'rule')
    this.versions.catchUp(() => new Map(this.list(-1).map(record => [record.id, stateOf(record)])))
  }

  /** Everything, newest first, also what was taken back. */
  list(limit: number = 500): LearnedRecord[] {
    return (this.db.prepare(`SELECT ${COLUMNS} FROM learned ORDER BY updated_at DESC, rowid DESC LIMIT ?`).all(limit) as unknown as (Omit<LearnedRecord, 'isOn'> & { isOn: number })[])
      .map(row => ({ ...row, isOn: row.isOn === 1 }))
  }

  get(id: string): LearnedRecord | undefined { return this.list().find(item => item.id === id) }

  /** Rules for everything, which are always in mind. */
  always(): LearnedRecord[] { return this.list().filter(item => item.isOn && item.kind === 'rule' && item.fits === '') }

  /** Rules for one kind of job that belong to a message. */
  fitting(message: string): LearnedRecord[] {
    const some = this.list().filter(item => item.isOn && item.kind === 'rule' && item.fits !== '')
    return pickWhatMatters(message, some.map(item => ({ ...item, content: `${item.fits} ${item.rule}`, tags: [], importance: 5 })), 5)
  }

  /** What she wants to propose and hasn't yet. */
  openOffers(): LearnedRecord[] { return this.list().filter(item => item.isOn && item.kind === 'offer' && item.uses === 0) }

  /** Keep something. The same rule in other words takes the place of the one before. */
  keep(input: LearnInput, by: Change = HERS): LearnResult {
    const now = Date.now()
    const next = { kind: input.kind ?? 'rule', rule: tidy(input.rule, 400), quote: tidy(input.quote ?? '', 300), fits: tidy(input.fits ?? '', 120), sessionId: input.sessionId ?? '' }
    if (next.rule.length < 3) throw new Error('Write what she should do.')
    this.check('rule', `${next.rule}\n${next.fits}\n${next.quote}`)
    const all = this.list().filter(item => item.kind === next.kind)
    const refused = THEIR_WORD.has(input.from) ? undefined : all.find(item => !item.isOn && isLike(item, next, 0.6))
    if (refused !== undefined) return { record: refused, outcome: 'taken-back' }
    const same = all.find(item => isLike(item, next, 0.75))
    const id = same?.id ?? `lrn_${randomBytes(4).toString('hex')}`
    this.write(id, { ...next, from: input.from, isOn: true }, { ...by, chat: by.chat ?? next.sessionId }, now)
    return { record: this.need(id), outcome: same === undefined ? 'new' : 'changed' }
  }

  /** Another wording for a rule, with the words that show it. */
  change(id: string, input: LearnInput, by: Change = HERS): LearnedRecord {
    const old = this.need(id)
    const rule = tidy(input.rule, 400)
    if (rule.length < 3) throw new Error('Write what she should do.')
    this.check('rule', `${rule}\n${input.fits ?? ''}\n${input.quote ?? ''}`)
    this.write(id, { ...stateOf(old), rule, from: input.from, quote: tidy(input.quote ?? '', 300), fits: tidy(input.fits ?? '', 120), isOn: true }, by)
    return this.need(id)
  }

  /** The owner takes a rule back, or wants it again. */
  switch(id: string, isOn: boolean, by: Change = HERS): boolean {
    const old = this.get(id)
    // It keeps its place in the list, so the owner finds it where it was.
    if (old !== undefined) this.write(id, { ...stateOf(old), isOn }, by, old.updatedAt)
    return old !== undefined
  }

  /** What a rule was before, the newest first. */
  earlier(id: string): Version<LearnedState>[] { return this.versions.earlier(id, this.stateNow(id)) }
  /** One that was taken back is only for the owner to want again, because she took it back for them. */
  isHersToTakeBack(id: string, n: number): boolean { return this.get(id)?.isOn === true && this.versions.isHersToTakeBack(id, n, this.stateNow(id)) }
  private stateNow(id: string): LearnedState | undefined { const now = this.get(id); return now === undefined ? undefined : stateOf(now) }
  bringBack(id: string, n: number, by: Change): LearnedRecord {
    this.need(id)
    this.write(id, { ...this.versions.need(id, n), isOn: true }, by)
    return this.need(id)
  }
  /** Nothing of the text of one earlier version stays. What it says now stays. */
  forgetVersion(id: string, n: number): void {
    const { rule } = this.versions.need(id, n)
    this.versions.emptySome(id, state => state.rule === rule)
    leaveNothing(this.db)
  }
  /** What she changed last, and what it was before. */
  latestChanges(limit: number): ReturnType<VersionLog<LearnedState>['hers']> { return this.versions.hers(limit).filter(({ state }) => state?.isOn === true) }
  tidy(now: number): void { this.versions.tidy(now) }

  private write(id: string, state: LearnedState, by: Change, now: number = Date.now()): void {
    atOnce(this.db, () => {
      const before = this.get(id)
      this.db.prepare(`
        INSERT INTO learned (id, kind, rule, learned_from, quote, fits, session_id, is_on, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET rule = excluded.rule, learned_from = excluded.learned_from, quote = excluded.quote, fits = excluded.fits,
          session_id = excluded.session_id, is_on = excluded.is_on, updated_at = excluded.updated_at
      `).run(id, state.kind, state.rule, state.from, state.quote, state.fits, state.sessionId, state.isOn ? 1 : 0, now, now)
      this.versions.note(id, before === undefined ? undefined : stateOf(before), state, by)
    })
  }

  noteUse(ids: readonly string[]): void {
    const note = this.db.prepare('UPDATE learned SET uses = uses + 1, last_used_at = ? WHERE id = ?')
    for (const id of ids) note.run(Date.now(), id)
  }

  private need(id: string): LearnedRecord {
    const record = this.get(id)
    if (record === undefined) throw new Error('That rule is gone.')
    return record
  }
}

/** Whether two say the same: most of their words are the same, and they are for the same kind of job. */
function isLike(one: Pick<LearnedRecord, 'rule' | 'fits'>, other: Pick<LearnedRecord, 'rule' | 'fits'>, least: number): boolean {
  const plain = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  if (plain(one.rule) === plain(other.rule)) return true
  if ((one.fits === '') !== (other.fits === '')) return false
  const [words, known] = [keywords(one.rule), keywords(other.rule)]
  const shared = [...words].filter(word => known.has(word)).length
  return shared >= 2 && shared / new Set([...words, ...known]).size >= least
}
