/**
 * Commerce Checkout spend-envelope guardrail.
 * @module @nyx-os/agent/commerce
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'

type SqlRow = Record<string, SQLOutputValue>

export interface CommerceOrderCheck {
  readonly id: string
  readonly merchant: string
  readonly itemSummary: string
  readonly amountUsd: number
  readonly currency: string
  readonly status: 'approval-required' | 'blocked-policy' | 'blocked-limit'
  readonly reason: string
  readonly createdAt: number
}

function asStr(v: SQLOutputValue | undefined): string {
  return typeof v === 'string' ? v : ''
}

function asNum(v: SQLOutputValue | undefined): number {
  return typeof v === 'number' ? v : 0
}

export class CommerceStore {
  private readonly db: DatabaseSync
  private closed = false

  constructor(options: { readonly dbPath?: string }) {
    const dbPath = options.dbPath ?? ':memory:'
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS commerce_ledger (
        id TEXT PRIMARY KEY,
        merchant TEXT NOT NULL,
        item_summary TEXT NOT NULL,
        amount_usd REAL NOT NULL,
        currency TEXT NOT NULL,
        day_key TEXT NOT NULL,
        status TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `)
  }

  evaluateCommerceCheckout(input: {
    readonly merchant: string
    readonly itemSummary: string
    readonly amountUsd: number
    readonly currency?: string
    readonly maxTxUsd?: number
    readonly dailyCapUsd?: number
  }): CommerceOrderCheck {
    const id = `pay_${randomUUID().slice(0, 8)}`
    const now = Date.now()
    const dayKey = new Date(now).toISOString().slice(0, 10)
    const maxTx = input.maxTxUsd ?? 50
    const dailyCap = input.dailyCapUsd ?? 100
    const currency = input.currency ?? 'USD'
    const amount = Number(input.amountUsd)

    let status: CommerceOrderCheck['status'] = 'approval-required'
    let reason = `Staged for mandatory owner checkout approval ($${amount.toFixed(2)} ${currency} at ${input.merchant}).`
    if (!Number.isFinite(amount) || amount <= 0) {
      status = 'blocked-policy'
      reason = 'Invalid purchase amount.'
    } else if (/crypto|casino|gift\s*card|wire\s*transfer/i.test(`${input.merchant} ${input.itemSummary}`)) {
      status = 'blocked-policy'
      reason = 'Blocked high-risk merchant/item category.'
    } else if (amount > maxTx) {
      status = 'blocked-limit'
      reason = `Amount $${amount.toFixed(2)} exceeds single-transaction envelope ($${maxTx.toFixed(2)}).`
    } else {
      const sumRow = this.db.prepare(
        "SELECT COALESCE(SUM(amount_usd), 0) AS total FROM commerce_ledger WHERE day_key = ? AND status = 'approval-required'",
      ).get(dayKey) as SqlRow | undefined
      const spent = asNum(sumRow?.total)
      if (spent + amount > dailyCap) {
        status = 'blocked-limit'
        reason = `Daily commerce envelope exceeded ($${(spent + amount).toFixed(2)} > $${dailyCap.toFixed(2)}).`
      }
    }
    this.db.prepare(`
      INSERT INTO commerce_ledger (id, merchant, item_summary, amount_usd, currency, day_key, status, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.merchant.slice(0, 120), input.itemSummary.slice(0, 240), amount, currency, dayKey, status, reason, now)
    return {
      id,
      merchant: input.merchant,
      itemSummary: input.itemSummary,
      amountUsd: amount,
      currency,
      status,
      reason,
      createdAt: now,
    }
  }

  listCommerceOrders(limit: number = 25): CommerceOrderCheck[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(limit)))
    const rows = this.db.prepare(
      'SELECT * FROM commerce_ledger ORDER BY created_at DESC LIMIT ?',
    ).all(clamped) as SqlRow[]
    return rows.map(row => ({
      id: asStr(row.id),
      merchant: asStr(row.merchant),
      itemSummary: asStr(row.item_summary),
      amountUsd: asNum(row.amount_usd),
      currency: asStr(row.currency) || 'USD',
      status: asStr(row.status) as CommerceOrderCheck['status'],
      reason: asStr(row.reason),
      createdAt: asNum(row.created_at),
    }))
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
