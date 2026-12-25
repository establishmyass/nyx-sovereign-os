/**
 * What was paid and what may be: a row for each payment that never changes, and beside it everything that happened to
 * it, which is only ever added. How much is left for today comes from here and from nowhere else.
 * @module @nyx-os/payments/ledger
 */

import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import type { Money, PaymentOrder, Purchase } from '@nyx-os/slots'

/**
 * `offered`: the owner hasn't said yes yet. `sent`: it went to the maker, and the answer isn't here yet. `open`, `paid`,
 * `gone` and `unknown` are what the maker says.
 */
export type PaymentState = 'offered' | 'sent' | 'open' | 'paid' | 'gone' | 'unknown'
/** In these, money may leave at any time. */
const MAY_COST: readonly PaymentState[] = ['sent', 'open', 'unknown']
const NEXT: Readonly<Record<PaymentState, readonly PaymentState[]>> = {
  offered: ['sent', 'gone'], sent: ['open', 'paid', 'gone', 'unknown'], open: ['paid', 'gone', 'unknown'], unknown: ['open', 'paid', 'gone'], paid: [], gone: [],
}

export interface Payment {
  readonly id: string
  readonly way: string
  readonly order: PaymentOrder
  readonly sessionId: string
  readonly expiresAt: number
  readonly state: PaymentState
  /** What really left, once it is paid. */
  readonly paidMinor: number
  readonly handle: string
  readonly note: string
  readonly at: number
}

export interface PaymentLimits {
  readonly currency: string
  readonly oneMinor: number
  /** For any 24 hours, so that nothing is freed at midnight. */
  readonly dayMinor: number
}

export class OverLimitError extends Error {}

const DAY_MS = 86_400_000

/** A print over everything that the owner says yes to. Another shop, another sum or another way is another print. */
export const printOf = (way: string, { site, merchant, purpose, amount, ref, total }: Omit<PaymentOrder, 'once' | 'approved'>, expiresAt: number): string =>
  createHash('sha256').update(JSON.stringify([way, ref, site, merchant, purpose, amount.minor, amount.currency, total.minor, total.currency, expiresAt])).digest('hex')

export class PaymentLedger {
  private readonly db: DatabaseSync

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    if (path !== ':memory:') chmodSync(path, 0o600)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS payments (
        id TEXT PRIMARY KEY,
        way TEXT NOT NULL,
        ref TEXT NOT NULL,
        site TEXT NOT NULL,
        merchant TEXT NOT NULL,
        purpose TEXT NOT NULL,
        amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
        amount_currency TEXT NOT NULL,
        total_minor INTEGER NOT NULL CHECK (total_minor > 0),
        currency TEXT NOT NULL,
        print TEXT NOT NULL,
        session_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS payment_events (
        payment_id TEXT NOT NULL REFERENCES payments(id),
        n INTEGER NOT NULL,
        at INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('offered', 'sent', 'open', 'paid', 'gone', 'unknown')),
        paid_minor INTEGER NOT NULL DEFAULT 0,
        handle TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (payment_id, n)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS payments_stay BEFORE UPDATE ON payments BEGIN SELECT RAISE(ABORT, 'A payment stays as it was offered.'); END;
      CREATE TRIGGER IF NOT EXISTS payments_never_go BEFORE DELETE ON payments BEGIN SELECT RAISE(ABORT, 'A payment stays on file.'); END;
      CREATE TRIGGER IF NOT EXISTS payment_events_stay BEFORE UPDATE ON payment_events BEGIN SELECT RAISE(ABORT, 'What happened stays as it was.'); END;
      CREATE TRIGGER IF NOT EXISTS payment_events_never_go BEFORE DELETE ON payment_events BEGIN SELECT RAISE(ABORT, 'What happened stays as it was.'); END;
    `)
  }

  private atOnce<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private readonly SELECT = `
    SELECT p.*, e.state, e.at, e.note, e.paid_minor,
      COALESCE((SELECT handle FROM payment_events h WHERE h.payment_id = p.id AND h.handle != '' ORDER BY h.n DESC LIMIT 1), '') AS handle
    FROM payments p JOIN payment_events e ON e.payment_id = p.id AND e.n = (SELECT MAX(n) FROM payment_events WHERE payment_id = p.id)`

  add(way: string, purchase: Purchase, offer: { readonly ref: string, readonly total: PaymentOrder['total'], readonly expiresAt: number }, sessionId: string, now: number): Payment {
    const id = `pay_${randomBytes(6).toString('hex')}`
    this.atOnce(() => {
      this.db.prepare(`INSERT INTO payments (id, way, ref, site, merchant, purpose, amount_minor, amount_currency, total_minor, currency, print, session_id, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, way, offer.ref, purchase.site, purchase.merchant, purchase.purpose, purchase.amount.minor, purchase.amount.currency,
        offer.total.minor, offer.total.currency, printOf(way, { ...purchase, ref: offer.ref, total: offer.total }, offer.expiresAt), sessionId, now, offer.expiresAt)
      this.db.prepare('INSERT INTO payment_events (payment_id, n, at, state) VALUES (?, 1, ?, \'offered\')').run(id, now)
    })
    return this.need(id)
  }

  /** Write down what happened. What can't follow on what was there is refused, so nothing is paid twice. */
  private note(id: string, state: PaymentState, now: number, more: { readonly paidMinor?: number, readonly handle?: string, readonly note?: string }): void {
    const before = this.need(id)
    if (!NEXT[before.state].includes(state)) throw new Error(`This payment is ${before.state} already.`)
    this.db.prepare('INSERT INTO payment_events (payment_id, n, at, state, paid_minor, handle, note) SELECT ?, MAX(n) + 1, ?, ?, ?, ?, ? FROM payment_events WHERE payment_id = ?')
      .run(id, now, state, more.paidMinor ?? 0, more.handle ?? '', more.note ?? '', id)
  }

  become(id: string, state: Exclude<PaymentState, 'offered' | 'sent'>, now: number, more: { readonly paidMinor?: number, readonly handle?: string, readonly note?: string } = {}): Payment {
    this.atOnce(() => { this.note(id, state, now, more) })
    return this.need(id)
  }

  /** Hold the money and mark the payment as sent, in one step. Of two at once, only one gets what is left. */
  send(id: string, limits: PaymentLimits, now: number, since?: number): Payment {
    this.atOnce(() => {
      this.checkRoom(this.need(id).order.total, limits, now, since)
      this.note(id, 'sent', now, {})
    })
    return this.need(id)
  }

  /** Whether the limits allow this one, on top of all that was paid or may still be. */
  checkRoom(total: Money, { currency, oneMinor, dayMinor }: PaymentLimits, now: number, since?: number): void {
    if (total.currency !== currency) throw new OverLimitError(`Payments are allowed in ${currency} only.`)
    if (total.minor > oneMinor) throw new OverLimitError('This is more than one payment may be.')
    if (total.minor + this.heldMinor(now, since) > dayMinor) throw new OverLimitError('With what was paid within a day, this is more than the limit.')
  }

  /**
   * What left within the last 24 hours, and all that may still leave. Money in another currency than today's limit counts by its number too, which is more careful than leaving it out.
   * @param since counts from here on, when that is longer than a day by the clock */
  heldMinor(now: number, since: number = now - DAY_MS): number {
    const row = this.db.prepare(`SELECT COALESCE(SUM(CASE WHEN state = 'paid' THEN CASE WHEN MAX(at, sent_at) > ? THEN paid_minor ELSE 0 END ELSE total_minor END), 0) AS held
      FROM (SELECT p.total_minor, e.state, e.at, e.paid_minor, (SELECT MAX(at) FROM payment_events s WHERE s.payment_id = p.id AND s.state = 'sent') AS sent_at
        FROM payments p JOIN payment_events e ON e.payment_id = p.id AND e.n = (SELECT MAX(n) FROM payment_events WHERE payment_id = p.id)
        WHERE e.state IN ('paid', ${MAY_COST.map(state => `'${state}'`).join(', ')}))`).get(Math.min(now - DAY_MS, since))
    return Number(row?.held ?? 0)
  }

  get(id: string): Payment | undefined { const row = this.db.prepare(`${this.SELECT} WHERE p.id = ?`).get(id); return row === undefined ? undefined : read(row) }
  need(id: string): Payment {
    const payment = this.get(id)
    if (payment === undefined) throw new Error(`There is no payment "${id}".`)
    return payment
  }
  list(limit: number = 20): Payment[] { return this.db.prepare(`${this.SELECT} ORDER BY p.created_at DESC, p.rowid DESC LIMIT ?`).all(limit).map(read) }
  /** Those whose end isn't known. */
  open(): Payment[] { return this.db.prepare(`${this.SELECT} WHERE e.state IN (${MAY_COST.map(state => `'${state}'`).join(', ')})`).all().map(read) }

  close(): void { this.db.close() }
}

function read(row: Record<string, SQLOutputValue>): Payment {
  const words = (name: string): string => String(row[name])
  return {
    id: words('id'), way: words('way'), sessionId: words('session_id'), expiresAt: Number(row.expires_at), state: words('state') as PaymentState,
    paidMinor: Number(row.paid_minor), handle: words('handle'), note: words('note'), at: Number(row.at),
    order: {
      site: words('site'), merchant: words('merchant'), purpose: words('purpose'), amount: { minor: Number(row.amount_minor), currency: words('amount_currency') },
      ref: words('ref'), total: { minor: Number(row.total_minor), currency: words('currency') }, once: words('id'), approved: words('print'),
    },
  }
}
