import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentSessionStore } from '../src/session-store.ts'

describe('conversations from before', () => {
  let folder = ''
  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-store-')) })
  afterEach(() => { rmSync(folder, { recursive: true, force: true }) })

  it('preserves old conversations without learning from unknown turns, including after a rollback', () => {
    const path = join(folder, 'agent.sqlite')
    const before = new AgentSessionStore(path)
    before.ensureSession({ id: 's' })
    before.appendMessage('s', { role: 'user', content: 'Earlier conversation' })
    before.close()
    const legacy = new DatabaseSync(path)
    legacy.exec('DROP INDEX messages_owner_run; ALTER TABLE messages DROP COLUMN owner_run_id')
    legacy.close()
    const upgraded = new AgentSessionStore(path)
    const first = upgraded.appendMessage('s', { role: 'user', content: 'Owner request' }, 'direct')
    upgraded.appendMessage('s', { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'fs_read', arguments: { path: 'one' } }] }, 'direct')
    upgraded.appendMessage('s', { role: 'assistant', content: '', toolCalls: [{ id: '2', name: 'fs_read', arguments: { path: 'two' } }] }, 'other')
    upgraded.close()
    const oldWriter = new DatabaseSync(path)
    oldWriter.exec("INSERT INTO messages(session_id, role, content, created_at) VALUES('s', 'user', 'After rollback', 0)")
    oldWriter.close()
    const reopened = new AgentSessionStore(path)
    try {
      expect(reopened.listMessages('s').filter(row => row.role === 'user').map(row => row.content)).toEqual(['Earlier conversation', 'Owner request', 'After rollback'])
      expect(reopened.listOwnerMessages()).toMatchObject([{ id: first.id, text: 'Owner request' }])
      expect(reopened.ownerSteps('s', 'direct')).toMatchObject([{ toolCalls: [{ id: '1' }] }])
      expect(reopened.ownerSteps('s', 'other')).toEqual([])
      expect(reopened.hasOwnerRun('other-chat', 'direct')).toBe(false)
      expect(reopened.hasOwnerRun('s', 'direct')).toBe(true)
      expect(reopened.deleteSession('s')).toBe(true)
      expect(reopened.hasOwnerRun('s', 'direct')).toBe(false)
    } finally { reopened.close() }
  })

  it('removes stale search terms on upgrade and clears retired messages from storage', () => {
    const path = join(folder, 'agent.sqlite')
    const before = new AgentSessionStore(path)
    before.ensureSession({ id: 's' })
    before.appendMessage('s', { role: 'user', content: 'savedmessagevalue' })
    before.close()
    const legacy = new DatabaseSync(path)
    legacy.exec(`
      DROP TABLE nyx_maintenance;
      INSERT INTO messages_fts(messages_fts, rank) VALUES ('secure-delete', 0);
      DELETE FROM messages_fts;
      INSERT INTO messages_fts(content, session_id, message_id) VALUES ('stalemessagevalue', 's', 70)
    `)
    legacy.close()
    const store = new AgentSessionStore(path)
    try {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        expect(db.prepare('SELECT content FROM messages_fts').all()).toEqual([{ content: 'savedmessagevalue' }])
        expect(db.prepare("SELECT v FROM messages_fts_config WHERE k = 'secure-delete'").get()?.v).toBe(1)
      } finally { db.close() }
      const { id } = store.appendMessage('s', { role: 'user', content: 'withdrawnmessagevalue' })
      expect(store.takeBackFrom('s', id)).toHaveLength(1)
      expect(statSync(path + '-wal').size).toBe(0)
      expect(store.deleteSession('s')).toBe(true)
      expect(statSync(path + '-wal').size).toBe(0)
    } finally { store.close() }
    const bytes = readFileSync(path)
    for (const text of ['stalemessagevalue', 'withdrawnmessagevalue', 'savedmessagevalue']) expect(bytes.includes(text)).toBe(false)
  })

  it('keeps every message of an older database, and has room for what a provider seals in a new one', () => {
    const path = join(folder, 'agent.sqlite')
    const before = new AgentSessionStore(path)
    before.ensureSession({ id: 's', title: 'Old' })
    before.appendMessage('s', { role: 'user', content: 'Hello' })
    before.appendMessage('s', { role: 'assistant', content: 'Hi', thinking: 'A greeting.' })
    before.close()
    const db = new DatabaseSync(path)
    db.exec('ALTER TABLE messages DROP COLUMN provider_parts')
    db.close()

    const store = new AgentSessionStore(path)
    expect(store.listMessagesAfter('s', 0).map(({ content, thinking, providerParts }) => [content, thinking, providerParts])).toEqual([['Hello', '', undefined], ['Hi', 'A greeting.', undefined]])
    const providerParts = { route: 'openai/x', order: [{ own: { encrypted_content: 'sealed' } }] }
    store.appendMessage('s', { role: 'assistant', content: 'More', providerParts })
    expect(store.listMessagesAfter('s', 0).at(-1)?.providerParts).toEqual(providerParts)
    expect(JSON.stringify(store.listMessages('s'))).not.toContain('sealed')
    store.close()
  })
})
