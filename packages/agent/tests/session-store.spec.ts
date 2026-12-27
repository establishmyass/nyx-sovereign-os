import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentSessionStore } from '../src/session-store.ts'

describe('conversations from before', () => {
  let folder = ''
  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-store-')) })
  afterEach(() => { rmSync(folder, { recursive: true, force: true }) })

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
