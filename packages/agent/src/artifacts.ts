/**
 * Artifact Studio deliverable publisher with HMAC-SHA256 time-limited share tokens,
 * plus Commerce Checkout spend-envelope guardrail.
 * @module @nyx-os/agent/artifacts
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'

type SqlRow = Record<string, SQLOutputValue>

export type ArtifactKind = 'html-dashboard' | 'slide-deck-html' | 'svg-diagram' | 'markdown-report' | 'csv-table'

export interface ArtifactRecord {
  readonly id: string
  readonly title: string
  readonly kind: ArtifactKind
  readonly filePath: string
  readonly contentType: string
  readonly createdAt: number
}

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

const EXT_MAP: Record<ArtifactKind, { ext: string; mime: string }> = {
  'html-dashboard': { ext: 'html', mime: 'text/html; charset=utf-8' },
  'slide-deck-html': { ext: 'html', mime: 'text/html; charset=utf-8' },
  'svg-diagram': { ext: 'svg', mime: 'image/svg+xml; charset=utf-8' },
  'markdown-report': { ext: 'md', mime: 'text/markdown; charset=utf-8' },
  'csv-table': { ext: 'csv', mime: 'text/csv; charset=utf-8' },
}

export function signShareToken(id: string, expiresAtSec: number, secret: string): string {
  return createHmac('sha256', secret).update(`${id}.${expiresAtSec}`).digest('hex')
}

export function verifyShareToken(
  id: string,
  expiresAtSec: number,
  providedSig: string,
  secret: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): boolean {
  if (!secret || !Number.isFinite(expiresAtSec) || expiresAtSec < nowSec) return false
  const expected = signShareToken(id, expiresAtSec, secret)
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(providedSig.trim(), 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function asStr(v: SQLOutputValue | undefined): string {
  return typeof v === 'string' ? v : ''
}

function asNum(v: SQLOutputValue | undefined): number {
  return typeof v === 'number' ? v : 0
}

export class ArtifactAndCommerceStore {
  private readonly artifactsDir: string
  private readonly db: DatabaseSync
  private closed = false

  constructor(options: { readonly artifactsDir: string; readonly dbPath?: string }) {
    this.artifactsDir = options.artifactsDir
    mkdirSync(this.artifactsDir, { recursive: true })
    const dbPath = options.dbPath ?? ':memory:'
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        kind TEXT NOT NULL,
        file_path TEXT NOT NULL,
        content_type TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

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

  publish(input: {
    readonly title: string
    readonly kind: ArtifactKind
    readonly content: string
    readonly ttlHours?: number
    readonly shareSecret: string
  }): { record: ArtifactRecord; expiresAt: number; signature: string; sharePath: string } {
    const id = `art_${randomUUID().slice(0, 10)}`
    const meta = EXT_MAP[input.kind] ?? EXT_MAP['markdown-report']
    const filePath = join(this.artifactsDir, `${id}.${meta.ext}`)
    writeFileSync(filePath, input.content, 'utf8')
    const now = Date.now()
    this.db.prepare(`
      INSERT INTO artifacts (id, title, kind, file_path, content_type, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, input.title.slice(0, 160), input.kind, filePath, meta.mime, now)
    const ttlSec = Math.max(300, Math.min(30 * 86_400, Math.round((input.ttlHours ?? 72) * 3600)))
    const expiresAt = Math.floor(now / 1000) + ttlSec
    const signature = signShareToken(id, expiresAt, input.shareSecret)
    return {
      record: { id, title: input.title, kind: input.kind, filePath, contentType: meta.mime, createdAt: now },
      expiresAt,
      signature,
      sharePath: `/share/${id}?exp=${expiresAt}&sig=${signature}`,
    }
  }

  list(): ArtifactRecord[] {
    const rows = this.db.prepare('SELECT * FROM artifacts ORDER BY created_at DESC LIMIT 50').all() as SqlRow[]
    return rows.map(row => ({
      id: asStr(row.id),
      title: asStr(row.title),
      kind: asStr(row.kind) as ArtifactKind,
      filePath: asStr(row.file_path),
      contentType: asStr(row.content_type),
      createdAt: asNum(row.created_at),
    }))
  }

  verifyAndRead(
    id: string,
    expSec: number,
    sig: string,
    secret: string,
  ): { ok: true; contentType: string; content: string; title: string } | { ok: false; reason: string } {
    if (!verifyShareToken(id, expSec, sig, secret)) {
      return { ok: false, reason: 'invalid_or_expired_signature' }
    }
    const row = this.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id) as SqlRow | undefined
    if (row === undefined) return { ok: false, reason: 'artifact_not_found' }
    const fp = asStr(row.file_path)
    if (!existsSync(fp)) return { ok: false, reason: 'artifact_file_missing' }
    return {
      ok: true,
      contentType: asStr(row.content_type),
      content: readFileSync(fp, 'utf8'),
      title: asStr(row.title),
    }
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
