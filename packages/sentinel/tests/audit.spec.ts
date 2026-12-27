import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { computeEntryHash, GENESIS_HASH, SentinelAuditLedger } from '../src/audit.ts'
import { ApprovalStore } from '../src/approval-store.ts'

it('reads existing audit rows and appends unambiguous records from separate connections', () => {
  const folder = mkdtempSync(join(tmpdir(), 'nyx-ledger-'))
  const file = join(folder, 'audit.db')
  const prior = { timestamp: 1, sessionId: 'chat', toolName: 'read', decision: 'allow', actor: 'a|b', reason: 'c', prevHash: GENESIS_HASH }
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE audit_log (seq INTEGER PRIMARY KEY, timestamp INTEGER, session_id TEXT, tool_name TEXT, decision TEXT, actor TEXT, reason TEXT, prev_hash TEXT, entry_hash TEXT)')
  db.prepare('INSERT INTO audit_log VALUES (1,1,?,?,?,?,?,?,?)').run('chat','read','allow','a|b','c', GENESIS_HASH,computeEntryHash(prior, 1))
  db.close()
  const first = new SentinelAuditLedger(file)
  const other = new SentinelAuditLedger(file)
  const approvals = new ApprovalStore(join(folder, 'approvals.sqlite'))
  try {
    expect(computeEntryHash(prior)).not.toEqual(computeEntryHash({ ...prior, actor: 'a', reason: 'b|c' }))
    first.append(prior)
    other.append(prior)
    expect(first.verifyChain()).toEqual({ ok: true, count: 3 })
    if (process.platform !== 'win32') expect(statSync(join(folder, 'approvals.sqlite')).mode & 0o777).toBe(0o600)
  } finally {
    approvals.close()
    first.close()
    other.close()
    rmSync(folder, { recursive: true, force: true })
  }
})
