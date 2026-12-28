import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { NyxKernel } from '@nyx-os/kernel'
import { profileOf, type LlmStreamRequest } from '@nyx-os/llm'
import { sourceKindsOf } from '../src/context.ts'
import type { AgentParts } from '../src/parts.ts'
import { AgentSessionStore } from '../src/session-store.ts'
import { readConversation, readStanding, Reading } from '../src/turn/conversation.ts'
import { createContextTool } from '../src/weapons/context-tool.ts'
import type { Turn } from '../src/turn/turn.ts'

const session = { id: 's' }
const route = { route: 'local/fixture' }
const partsFor = (store: AgentSessionStore, requests: LlmStreamRequest[] = []): AgentParts => ({
  store,
  routeFor: () => route,
  llm: {
    profile: () => ({ ...profileOf(route.route, 8192), history: 2000 }),
    complete: (req: LlmStreamRequest) => { requests.push(req); return { text: 'A private summary without any file headings.' } },
  },
}) as unknown as AgentParts
const read = (parts: AgentParts) => readConversation(parts, {
  session, route, reading: new Reading(), signal: new AbortController().signal,
} as unknown as Turn, 0)

describe('privacy of folded history', () => {
  it('carries sources into model summaries, subsequent summaries and the main request after restart', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'nyx-note-privacy-'))
    const file = join(folder, 'agent.sqlite')
    let store = new AgentSessionStore(file)
    try {
      store.ensureSession(session)
      store.appendMessage('s', { role: 'user', content: 'An earlier request.' })
      store.notes.put('s', { from: 1, upTo: 1, parts: [[1, 1]], text: 'Earlier image summary.', sourceKinds: ['image'] })
      store.appendMessage('s', { role: 'user', content: 'Read this. '.repeat(1100) + '\n\n[Attached Document: manifest.txt]\nA parcel' })
      store.appendMessage('s', { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'measure', arguments: {} }] })
      store.appendMessage('s', { role: 'tool', content: '22 grams', toolName: 'measure', toolCallId: 'c1' })
      store.appendMessage('s', { role: 'user', content: 'What is next?' })
      const requests: LlmStreamRequest[] = []
      const rows = await read(partsFor(store, requests))
      const kinds = ['document', 'image', 'tool']
      expect(requests[0]?.messages[0]?.content).toContain('Earlier image summary')
      expect(requests[0]?.sourceKinds?.toSorted()).toEqual(kinds)
      expect(sourceKindsOf(rows).toSorted()).toEqual(kinds)
      store.close()
      store = new AgentSessionStore(file)
      const later = readStanding(partsFor(store), 's', undefined)
      expect(later.some(row => row.content.includes('private summary'))).toBe(true)
      expect(sourceKindsOf(later).toSorted()).toEqual(kinds)
    } finally {
      store.close()
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('keeps tool and document provenance when folding adjacent summaries together', async () => {
    const store = new AgentSessionStore()
    try {
      store.ensureSession(session)
      for (const kind of ['tool', 'document'] as const) {
        const { id } = store.appendMessage('s', { role: 'user', content: 'History.' })
        store.notes.put('s', { from: id, upTo: id, parts: [[id, id]], text: 'Note. '.repeat(1200), sourceKinds: [kind] })
      }
      store.appendMessage('s', { role: 'user', content: 'Continue.' })
      const requests: LlmStreamRequest[] = []
      const rows = await read(partsFor(store, requests))
      expect(requests).toHaveLength(1)
      expect(requests[0]?.sourceKinds).toEqual(['tool', 'document'])
      expect(store.notes.list('s')).toHaveLength(1)
      expect(sourceKindsOf(rows)).toEqual(['tool', 'document'])
    } finally { store.close() }
  })

  it('applies the same protection to a model-written context_fold note', async () => {
    const store = new AgentSessionStore()
    try {
      store.ensureSession(session)
      store.appendMessage('s', { role: 'user', content: 'Read.\n\n[Attached Document: report.txt]\n' + 'report '.repeat(900) })
      store.appendMessage('s', { role: 'assistant', content: 'Done.' })
      store.appendMessage('s', { role: 'user', content: 'Continue.' })
      store.appendMessage('s', { role: 'assistant', content: '', toolCalls: [{ id: 'x', name: 'context_fold', arguments: {} }] })
      const parts = partsFor(store)
      const tool = createContextTool(parts)
      await tool.execute({ from: 1, to: 2, note: 'Remember the value.' }, { sessionId: 's', actor: 'owner', kernel: new NyxKernel() })
      const rows = readStanding(parts, 's', undefined)
      expect(rows[0]?.content).toContain('Remember the value.')
      expect(sourceKindsOf(rows)).toEqual(['document'])
    } finally { store.close() }
  })

  it('keeps the assistant copy of a blocked file out of local fallback notes', async () => {
    const store = new AgentSessionStore()
    try {
      store.ensureSession(session)
      store.appendMessage('s', { role: 'user', content: 'Check this. '.repeat(1000) + '\n\n[Attached Document: report.txt]\nfixture-marker' })
      store.appendMessage('s', { role: 'assistant', content: 'The file says fixture-marker.' })
      store.appendMessage('s', { role: 'user', content: 'Continue.' })
      const parts = partsFor(store)
      parts.llm.complete = async () => { throw new Error('Blocked in fixture.') }
      const rows = await read(parts)
      expect(rows[0]?.content).toContain('Check this.')
      expect(JSON.stringify(rows)).not.toContain('fixture-marker')
      expect(store.notes.list('s')).toHaveLength(0)
    } finally { store.close() }
  })

  it('recovers only potentially exposed legacy assistant rows after an attachment and keeps the boundary after restart', () => {
    const folder = mkdtempSync(join(tmpdir(), 'nyx-legacy-caption-'))
    const file = join(folder, 'agent.sqlite')
    let store = new AgentSessionStore(file)
    try {
      store.ensureSession(session)
      store.ensureSession({ id: 'other' })
      store.appendMessage('s', { role: 'assistant', content: 'Earlier message.' })
      store.appendMessage('s', { role: 'user', content: 'Describe.', attachments: [{ kind: 'image', mimeType: 'image/png', dataBase64: 'AAAA' }] })
      store.appendMessage('s', { role: 'assistant', content: 'Description.' })
      store.appendMessage('s', { role: 'user', content: 'Continue.' })
      store.appendMessage('other', { role: 'assistant', content: 'Another subject.' })
      store.close()
      const db = new DatabaseSync(file)
      db.exec('DROP INDEX IF EXISTS unlabelled_messages; ALTER TABLE messages DROP COLUMN source_kinds')
      db.close()
      for (let i = 0; i < 2; i++) {
        store = new AgentSessionStore(file)
        expect(store.listMessages('s').filter(row => row.sourceKinds?.length).map(row => row.content)).toEqual(['Description.'])
        expect(store.listMessages('other').some(row => row.sourceKinds?.length)).toBe(false)
        if (!i) store.close()
      }
    } finally {
      store.close()
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('relabels only the messages inserted by an older writer during a rollback', () => {
    const folder = mkdtempSync(join(tmpdir(), 'nyx-rollback-provenance-'))
    const file = join(folder, 'agent.sqlite')
    let store = new AgentSessionStore(file)
    try {
      store.ensureSession(session)
      store.ensureSession({ id: 'other' })
      store.appendMessage('s', { role: 'user', content: 'See [Attached Document: notes.txt]' })
      store.appendMessage('s', { role: 'assistant', content: 'A clean response.', sourceKinds: [] })
      store.close()
      const old = new DatabaseSync(file)
      try {
        const add = old.prepare('INSERT INTO messages(session_id,role,content,created_at) VALUES (?,?,?,1)')
        add.run('s', 'assistant', 'A file summary.')
        add.run('s', 'tool', 'Private.')
        add.run('s', 'assistant', 'A mixed summary.')
        add.run('other', 'tool', 'Different result.')
        add.run('other', 'assistant', 'Just a tool summary.')
      } finally { old.close() }
      store = new AgentSessionStore(file)
      expect(store.listMessages('s').filter(m => m.role === 'assistant').map(m => m.sourceKinds)).toEqual([
        undefined, ['document'], ['document', 'tool'],
      ])
      expect(store.listMessages('other').at(-1)?.sourceKinds).toEqual(['tool'])
    } finally {
      store.close()
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('rereads the original transcript for legacy notes lacking verifiable content types', () => {
    const folder = mkdtempSync(join(tmpdir(), 'nyx-legacy-notes-'))
    const file = join(folder, 'agent.sqlite')
    let store = new AgentSessionStore(file)
    try {
      store.ensureSession(session)
      store.appendMessage('s', { role: 'user', content: 'Read.\n\n[Attached Document: report.txt]\n42' })
      store.notes.put('s', { from: 1, upTo: 1, parts: [[1, 1]], text: 'Unattributed 42', sourceKinds: ['document'] })
      store.close()
      const db = new DatabaseSync(file)
      db.exec('ALTER TABLE context_notes DROP COLUMN source_kinds')
      db.close()
      store = new AgentSessionStore(file)
      const rows = readStanding(partsFor(store), 's', undefined)
      expect(rows[0]?.content).not.toContain('Unattributed')
      expect(sourceKindsOf(rows)).toEqual(['document'])
    } finally {
      store.close()
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('removes old argument previews when reading edited messages, leaving the actual owner text intact', () => {
    const store = new AgentSessionStore()
    try {
      store.ensureSession(session)
      const content = 'This is a correction.'
      store.appendMessage('s', { role: 'user', content, context: 'Prior note.\n- Before the owner changed this message, you already used save, and that stays done: {"value":"private-marker"}\nNext note.' })
      const [row] = readStanding(partsFor(store), 's', undefined)
      expect(row?.content).toBe(content)
      expect(row?.context).toContain('you already used save')
      expect(row?.context).toContain('Next note.')
      expect(row?.context).not.toContain('private-marker')
    } finally { store.close() }
  })
})
