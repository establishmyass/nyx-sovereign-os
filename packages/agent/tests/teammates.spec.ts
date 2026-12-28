import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentSessionStore } from '../src/session-store.ts'
import { TeammateStore } from '../src/teammates.ts'

describe('bot identity', () => {
  let folder: string
  let path: string
  const scout = { name: 'Scout', role: 'companion', personaPrompt: 'Look up trains.' } as const
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-bot-'))
    path = join(folder, 'agent.sqlite')
  })
  afterEach(() => { rmSync(folder, { recursive: true, force: true }) })

  it('never interprets a damaged tool or handoff list as unrestricted', () => {
    const bots = new TeammateStore(path, () => '2026-12-28')
    const id = bots.upsert(scout).id
    const db = new DatabaseSync(path)
    try {
      db.prepare('UPDATE teammates SET allowed_tools_json = ?, handoff_targets_json = ? WHERE id = ?').run('{broken', '[42]', id)
      expect(bots.get(id)).toMatchObject({ allowedTools: ['(invalid)'], handoffTargets: ['(invalid)'] })
    } finally { db.close(); bots.close() }
  })

  it('reserves a deleted ID across restarts and gives a namesake a separate workspace', () => {
    const original = new TeammateStore(path, () => '2026-12-28')
    const first = original.upsert(scout)
    expect(original.delete(first.id)).toBe(true)
    original.close()
    const bots = new TeammateStore(path, () => '2026-12-28')
    try {
      expect(() => bots.upsert({ ...scout, id: first.id })).toThrow('deleted')
      const next = bots.upsert(scout)
      expect(next.id).not.toBe(first.id)
      expect(next.workspaceSubdir).not.toBe(first.workspaceSubdir)
      expect(bots.upsert({ ...scout, id: next.id, name: 'Guide' }).id).toBe(next.id)
      expect(bots.delete(next.id)).toBe(true)
      expect([first.id, next.id]).not.toContain(bots.upsert(scout).id)
      expect(bots.upsert({ ...scout, name: 'Prímary' }).id).not.toBe('primary')
      expect(bots.upsert({ ...scout, name: 'Bot--A' }).id).not.toContain('--')
    } finally { bots.close() }
  })

  it('protects older deleted bot IDs found in a chat or attributed message during upgrade', () => {
    const chats = new AgentSessionStore(path)
    chats.ensureSession({ id: 'app-with-scout--main' })
    chats.ensureSession({ id: 'app-main' })
    chats.appendMessage('app-main', { role: 'assistant', content: 'Here it is.', helperId: 'guide' })
    chats.close()
    const bots = new TeammateStore(path, () => '2026-12-28')
    try {
      expect(bots.upsert(scout).id).not.toBe('scout')
      expect(bots.upsert({ ...scout, name: 'Guide' }).id).not.toBe('guide')
    } finally { bots.close() }
  })
})
