/**
 * Zero-dependency read-only SQLite, CSV, JSON, and JSONL analytics weapon (`data_query`).
 * Uses Node.js 24 built-in `node:sqlite` with strict read-only SQL enforcement.
 * @module @nyx-os/agent/weapons/data-query
 */

import { readFileSync } from 'node:fs'
import { extname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { defineTool, type NyxTool } from '@nyx-os/kernel'
import { assertSafeFilePath, type PathConfinementMode } from './sandbox.ts'

const TABLE_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/
const COL_SAFE_RE = /[^a-zA-Z0-9_]/g
const FORBIDDEN_SQL_RE = /\b(ATTACH|DETACH|PRAGMA|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|VACUUM|LOAD_EXTENSION)\b/i

export interface DataQueryContext {
  readonly workspaceRoot: string
  readonly confinementMode?: PathConfinementMode
}

/** Validate that a SQL string is strictly a single read-only SELECT/WITH/EXPLAIN query. */
export function assertReadOnlySql(rawSql: string): string {
  const cleaned = rawSql
    .replace(/^\s*(?:--[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)+/g, '')
    .trim()
    .replace(/;+\s*$/, '')
  if (cleaned.length === 0) {
    throw new Error('SQL query cannot be empty.')
  }
  if (cleaned.includes(';')) {
    throw new Error('Read-only SQL guard rejected multi-statement query.')
  }
  if (!/^(?:SELECT|WITH|EXPLAIN)\b/i.test(cleaned)) {
    throw new Error('Read-only SQL guard only permits SELECT, WITH, or EXPLAIN queries.')
  }
  if (FORBIDDEN_SQL_RE.test(cleaned)) {
    throw new Error('Read-only SQL guard rejected forbidden write/schema keyword.')
  }
  return cleaned
}

function coerceScalar(raw: string): string | number | null {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.toLowerCase() === 'null') return null
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed)
    if (Number.isFinite(num)) return num
  }
  return raw
}

/** Minimal RFC-4180 CSV parser returning coerced row objects keyed by header names. */
export function parseCsvRows(csvText: string): Record<string, string | number | null>[] {
  const records: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < csvText.length; i += 1) {
    const ch = csvText[i]
    if (inQuotes) {
      if (ch === '"') {
        if (csvText[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\r') {
      if (csvText[i + 1] === '\n') i += 1
      row.push(field)
      if (row.some(cell => cell.length > 0)) records.push(row)
      row = []
      field = ''
    } else if (ch === '\n') {
      row.push(field)
      if (row.some(cell => cell.length > 0)) records.push(row)
      row = []
      field = ''
    } else {
      field += ch
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    if (row.some(cell => cell.length > 0)) records.push(row)
  }

  const headerLine = records[0]
  if (headerLine === undefined || headerLine.length === 0) return []
  const headers = headerLine.map((h, idx) => {
    const cleaned = h.trim().replace(COL_SAFE_RE, '_').replace(/^_+|_+$/g, '')
    return cleaned.length > 0 ? cleaned : `col_${idx + 1}`
  })

  const out: Record<string, string | number | null>[] = []
  for (let r = 1; r < records.length; r += 1) {
    const line = records[r]
    if (line === undefined) continue
    const obj: Record<string, string | number | null> = {}
    for (let c = 0; c < headers.length; c += 1) {
      const col = headers[c] ?? `col_${c + 1}`
      obj[col] = coerceScalar(line[c] ?? '')
    }
    out.push(obj)
  }
  return out
}

function loadRowsIntoMemoryDb(db: DatabaseSync, tableName: string, rows: readonly Record<string, unknown>[]): string[] {
  const columnsSet = new Set<string>()
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      const safeKey = key.replace(COL_SAFE_RE, '_').replace(/^_+|_+$/g, '') || 'col'
      columnsSet.add(safeKey)
    }
  }
  const columns = [...columnsSet]
  if (columns.length === 0) return []

  const colDefs = columns.map((col) => {
    const allNumeric = rows.some(r => typeof r[col] === 'number')
      && rows.every(r => r[col] === undefined || r[col] === null || typeof r[col] === 'number')
    return `"${col}" ${allNumeric ? 'REAL' : 'TEXT'}`
  })
  db.exec(`CREATE TABLE "${tableName}" (${colDefs.join(', ')})`)

  const placeholders = columns.map(() => '?').join(', ')
  const stmt = db.prepare(`INSERT INTO "${tableName}" (${columns.map(c => `"${c}"`).join(', ')}) VALUES (${placeholders})`)
  for (const row of rows) {
    const rawValues = columns.map((col) => {
      const exact = row[col]
      const fallback = exact !== undefined
        ? exact
        : Object.entries(row).find(([k]) => (k.replace(COL_SAFE_RE, '_').replace(/^_+|_+$/g, '') || 'col') === col)?.[1]
      if (fallback === undefined || fallback === null) return null
      if (typeof fallback === 'number' || typeof fallback === 'string') return fallback
      if (typeof fallback === 'boolean') return fallback ? 1 : 0
      return JSON.stringify(fallback)
    })
    stmt.run(...rawValues)
  }
  return columns
}

export function createDataQueryTool(ctx: DataQueryContext): NyxTool {
  const confinementMode: PathConfinementMode = ctx.confinementMode ?? 'open'

  return defineTool({
    name: 'data_query',
    description: 'Run strictly read-only SQL analytics (SELECT/WITH/EXPLAIN) over workspace SQLite (.sqlite/.db), CSV, JSON, JSONL files, or inline jsonRows via built-in node:sqlite.',
    parameters: {
      sql: { type: 'string', required: true },
      filePath: { type: 'string' },
      jsonRows: { type: 'string' },
      tableName: { type: 'string' },
      limit: { type: 'integer' },
    },
    execute: (args) => {
      const sql = assertReadOnlySql(String(args.sql ?? ''))
      const tableName = typeof args.tableName === 'string' && TABLE_NAME_RE.test(args.tableName.trim())
        ? args.tableName.trim()
        : 'dataset'
      const limit = Math.max(1, Math.min(500, Math.floor(Number(args.limit ?? 100))))

      const filePathRaw = typeof args.filePath === 'string' && args.filePath.trim().length > 0 ? args.filePath.trim() : undefined
      const jsonRowsRaw = typeof args.jsonRows === 'string' && args.jsonRows.trim().length > 0 ? args.jsonRows.trim() : undefined

      if (filePathRaw !== undefined) {
        const target = filePathRaw.startsWith('/') ? resolve(filePathRaw) : resolve(ctx.workspaceRoot, filePathRaw)
        const safePath = assertSafeFilePath(target, ctx.workspaceRoot, confinementMode)
        const ext = extname(safePath).toLowerCase()
        if (ext === '.sqlite' || ext === '.db' || ext === '.sqlite3') {
          const roDb = new DatabaseSync(safePath, { readOnly: true })
          try {
            const rows = roDb.prepare(sql).all()
            return { ok: true, source: safePath, rowCount: rows.length, truncated: rows.length > limit, rows: rows.slice(0, limit) }
          } finally {
            roDb.close()
          }
        }
        const raw = readFileSync(safePath, 'utf8')
        let parsedRows: Record<string, unknown>[]
        if (ext === '.csv') {
          parsedRows = parseCsvRows(raw)
        } else if (ext === '.jsonl' || ext === '.ndjson') {
          parsedRows = raw
            .split(/\r?\n/)
            .map(l => l.trim())
            .filter(Boolean)
            .map(l => JSON.parse(l) as Record<string, unknown>)
        } else {
          const parsed: unknown = JSON.parse(raw)
          if (!Array.isArray(parsed)) throw new Error('JSON file must contain an array of row objects.')
          parsedRows = parsed.map(item => (typeof item === 'object' && item !== null ? item as Record<string, unknown> : { value: item }))
        }
        const memDb = new DatabaseSync(':memory:')
        try {
          const columns = loadRowsIntoMemoryDb(memDb, tableName, parsedRows)
          const rows = memDb.prepare(sql).all()
          return { ok: true, source: safePath, tableName, columns, rowCount: rows.length, truncated: rows.length > limit, rows: rows.slice(0, limit) }
        } finally {
          memDb.close()
        }
      }

      if (jsonRowsRaw !== undefined) {
        const parsed: unknown = JSON.parse(jsonRowsRaw)
        if (!Array.isArray(parsed)) throw new Error('jsonRows must be a JSON array of objects.')
        const parsedRows = parsed.map(item => (typeof item === 'object' && item !== null ? item as Record<string, unknown> : { value: item }))
        const memDb = new DatabaseSync(':memory:')
        try {
          const columns = loadRowsIntoMemoryDb(memDb, tableName, parsedRows)
          const rows = memDb.prepare(sql).all()
          return { ok: true, tableName, columns, rowCount: rows.length, truncated: rows.length > limit, rows: rows.slice(0, limit) }
        } finally {
          memDb.close()
        }
      }

      const memDb = new DatabaseSync(':memory:')
      try {
        const rows = memDb.prepare(sql).all()
        return { ok: true, rowCount: rows.length, truncated: rows.length > limit, rows: rows.slice(0, limit) }
      } finally {
        memDb.close()
      }
    },
  })
}
