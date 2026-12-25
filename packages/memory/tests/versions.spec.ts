import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NyxKernel, ToolRegistry, type Change } from '@nyx-os/kernel'
import { NyxMemoryService } from '../src/index.ts'

const OWNER: Change = { by: 'owner' }

describe('a memory that can be taken back', () => {
  let folder: string
  let kernel: NyxKernel
  let memory: NyxMemoryService
  let tools: ToolRegistry
  const start = async (): Promise<void> => {
    kernel = new NyxKernel()
    tools = new ToolRegistry(kernel)
    kernel.provide('tools', tools)
    memory = await kernel.mount(new NyxMemoryService({ path: join(folder, 'memory.sqlite') }))
  }
  const use = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const { ok, output } = await tools.invoke(name, args, { sessionId: 'c1', actor: 'owner' })
    return ok ? JSON.parse(output) : output
  }
  const known = (): string[] => memory.listRecent().map(item => item.content).sort()

  beforeEach(async () => { folder = mkdtempSync(join(tmpdir(), 'nyx-versions-')); await start() })
  afterEach(async () => { await kernel.shutdown(); rmSync(folder, { recursive: true, force: true }) })

  it('keeps its place when the owner writes it anew, and what it said before', () => {
    const { id } = memory.remember({ content: 'Likes tea', category: 'preference', key: 'drink' })
    const saved = memory.remember({ id, content: 'Likes coffee', category: 'preference' }, OWNER)
    expect(saved).toMatchObject({ id, key: 'drink', content: 'Likes coffee' })
    expect(memory.earlier(id)).toMatchObject([{ id, by: 'nyx', state: { content: 'Likes tea' } }])
    expect(memory.bringBack(id, memory.earlier(id)[0]!.n, OWNER)).toMatchObject({ id, content: 'Likes tea' })
    // Going back is a change like any other, so nothing is lost by it.
    expect(memory.earlier(id).map(version => version.state.content)).toEqual(['Likes coffee', 'Likes tea'])
    expect(() => memory.remember({ id: 'mem_gone', content: 'x y z', category: 'preference' }, OWNER)).toThrow('gone')
  })

  it('hides a forgotten one from her, and gives it back to the owner for 30 days', async () => {
    const { id } = memory.remember({ content: 'The code of the bike lock is on the blue note', category: 'knowledge' })
    expect(await use('memory_forget', { idOrKey: id })).toMatchObject({ deleted: true, note: expect.stringContaining('30 days') })
    expect(known()).toEqual([])
    for (const answer of [await use('memory_recall', { query: 'bike lock' }), await use('memory_history'), await use('memory_history', { id })]) expect(JSON.stringify(answer)).not.toContain('bike lock')
    expect(memory.listGone()).toMatchObject([{ id, by: 'nyx', last: { content: 'The code of the bike lock is on the blue note' } }])
    memory.bringBack(id, memory.listGone()[0]!.n, OWNER)
    expect(memory.recall({ query: 'bike lock' }).map(hit => hit.record.id)).toEqual([id])
    expect(memory.listGone()).toEqual([])

    memory.forget(id, OWNER)
    memory.tidy(Date.now() + 31 * 86_400_000)
    expect(memory.listGone()).toEqual([])
    await kernel.shutdown()
    const db = new DatabaseSync(join(folder, 'memory.sqlite'))
    expect(JSON.stringify(db.prepare('SELECT * FROM versions').all())).not.toContain('blue note')
    db.close()
    await start()
  })

  it('deletes one for good only when it is deleted already', () => {
    const { id } = memory.remember({ content: 'Old address', category: 'knowledge' })
    expect(() => { memory.forgetForGood(id) }).toThrow('Delete it first.')
    memory.forget(id, OWNER)
    memory.forgetForGood(id)
    expect(memory.listGone()).toEqual([])
    expect(() => memory.bringBack(id, 1, OWNER)).toThrow('This version is gone.')
  })

  it('lets one count again whose place another one took', () => {
    const old = memory.remember({ content: 'Works at Miller', category: 'identity', key: 'work' })
    const next = memory.supersedeMemory(old.id, { content: 'Works at Schmidt', category: 'identity', key: 'work' })
    expect(memory.earlier(next.id)).toMatchObject([{ id: old.id, state: { content: 'Works at Miller' } }])
    memory.bringBack(old.id, memory.earlier(next.id)[0]!.n, OWNER)
    expect(memory.listRecent()).toMatchObject([{ id: old.id, key: 'work', content: 'Works at Miller' }])
    // And back once more.
    memory.bringBack(next.id, memory.earlier(old.id).find(version => version.id === next.id)!.n, OWNER)
    expect(memory.listRecent()).toMatchObject([{ id: next.id, key: 'work', content: 'Works at Schmidt' }])
  })

  it('lets her take back her own change, and nothing that the owner did', async () => {
    const { id } = memory.remember({ content: 'The meeting is on Monday', category: 'routine' }, OWNER)
    await use('memory_supersede', { oldIdOrKey: id, category: 'routine', content: 'The meeting is on Tuesday' })
    const { yourChanges: [change] } = await use('memory_history')
    expect(change).toMatchObject({ memory: 'The meeting is on Tuesday' })
    const { before: [first] } = await use('memory_history', { id: change.id })
    expect(first).toMatchObject({ id, by: 'owner', memory: 'The meeting is on Monday' })
    expect(await use('memory_history', { id: first.id, version: first.version })).toMatchObject({ id, takenBack: true, now: 'The meeting is on Monday' })
    expect(known()).toEqual(['The meeting is on Monday'])

    memory.remember({ id, content: 'The meeting is on Friday', category: 'routine' }, OWNER)
    expect(await use('memory_history', { id, version: first.version })).toContain('The owner changed it since then')
    expect(known()).toEqual(['The meeting is on Friday'])
  })

  it('doesn\'t let her put aside what the owner made of her new one', async () => {
    const old = memory.remember({ content: 'Drives a red car', category: 'identity' })
    const next = memory.supersedeMemory(old.id, { content: 'Drives a green car', category: 'identity' })
    const { n } = memory.earlier(next.id)[0]!
    memory.remember({ id: next.id, content: 'Drives a green car, a small one', category: 'identity' }, OWNER)
    expect(await use('memory_history', { id: old.id, version: n })).toContain('The owner changed it since then')
    expect(known()).toEqual(['Drives a green car, a small one'])
  })

  it('keeps the versions of a rule', async () => {
    const { record } = memory.learned.keep({ rule: 'Write short answers', from: 'said', quote: 'shorter please' })
    memory.learned.change(record.id, { rule: 'Write short answers, with the total first', from: 'corrected' })
    const { before: [first] } = await use('memory_history', { id: record.id })
    expect(first).toMatchObject({ rule: 'Write short answers' })
    expect(await use('memory_history', { id: record.id, version: first.version })).toMatchObject({ now: 'Write short answers' })
    memory.learned.switch(record.id, false, OWNER)
    expect(await use('memory_history', { id: record.id, version: first.version })).toContain('The owner changed it since then')
    memory.learned.bringBack(record.id, first.version, OWNER)
    expect(memory.learned.always()).toMatchObject([{ id: record.id, rule: 'Write short answers' }])
  })

  it('puts only the very same words together at night', () => {
    memory.remember({ content: 'Aunt Mai lives in Hue', category: 'relationship' })
    memory.remember({ content: 'aunt mai  lives in Hue', category: 'relationship', pinned: true })
    memory.remember({ content: 'Aunt Mai lives in Hue since 2019', category: 'relationship' })
    memory.tidy(Date.now())
    expect(known()).toHaveLength(2)
    expect(known()).toContain('Aunt Mai lives in Hue since 2019')
    expect(memory.listPinned()).toHaveLength(1)
    expect(memory.listGone()).toMatchObject([{ by: 'tidying' }])
  })

  it('finds what an older Nyx changed and deleted', async () => {
    const kept = memory.remember({ content: 'Plays chess on Sundays', category: 'routine' })
    const lost = memory.remember({ content: 'Plays cards on Fridays', category: 'routine' })
    await kernel.shutdown()
    const db = new DatabaseSync(join(folder, 'memory.sqlite'))
    db.prepare('UPDATE memories SET content = ? WHERE id = ?').run('Plays chess on Mondays', kept.id)
    db.prepare('DELETE FROM memories WHERE id = ?').run(lost.id)
    db.close()
    await start()
    expect(memory.listGone()).toMatchObject([{ id: lost.id, by: 'found' }])
    memory.remember({ id: kept.id, content: 'Plays chess on Tuesdays', category: 'routine' }, OWNER)
    expect(memory.earlier(kept.id).map(({ by, state }) => [by, state.content])).toEqual([['found', 'Plays chess on Mondays'], ['nyx', 'Plays chess on Sundays']])
  })
})
