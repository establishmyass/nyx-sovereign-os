import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NyxKernel, ToolRegistry, type Change } from '@nyx-os/kernel'
import { NyxMemoryService, type MeaningService } from '../src/index.ts'

const OWNER: Change = { by: 'owner' }

describe('a memory that can be taken back', () => {
  let folder: string
  let kernel: NyxKernel
  let memory: NyxMemoryService
  let tools: ToolRegistry
  let meaning: MeaningService | undefined
  const start = async (): Promise<void> => {
    kernel = new NyxKernel()
    tools = new ToolRegistry(kernel)
    kernel.provide('tools', tools)
    memory = await kernel.mount(new NyxMemoryService({ path: join(folder, 'memory.sqlite'), meaning: () => meaning }))
  }
  const use = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const { ok, output } = await tools.invoke(name, args, { sessionId: 'c1', actor: 'owner' })
    return ok ? JSON.parse(output) : output
  }
  /** All that lies on the disk. */
  const textInFile = (): string => readdirSync(folder).map(name => readFileSync(join(folder, name), 'latin1')).join('')
  const known = (): string[] => memory.listRecent().map(item => item.content).sort()

  beforeEach(async () => { meaning = undefined; folder = mkdtempSync(join(tmpdir(), 'nyx-versions-')); await start() })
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
    expect(textInFile()).not.toContain('blue note')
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
    const { id } = memory.remember({ content: 'The meeting is on Monday', category: 'routine', scope: 'private:primary' }, OWNER)
    await use('memory_supersede', { oldIdOrKey: id, category: 'routine', content: 'The meeting is on Tuesday' })
    const { yourChanges: [change] } = await use('memory_history')
    expect(change).toMatchObject({ memory: 'The meeting is on Tuesday' })
    const { before: [first] } = await use('memory_history', { id: change.id })
    expect(first).toMatchObject({ id, was: 'The meeting is on Monday' })
    expect(change.before).toEqual(first)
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
    expect(first).toMatchObject({ was: 'Write short answers' })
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
    // One that is always in mind stays, also beside one that is surer.
    memory.remember({ content: 'No sugar', category: 'preference', pinned: true, trustTier: 'agent-inferred' })
    memory.remember({ content: 'no sugar', category: 'preference', trustTier: 'owner-verified' })
    memory.tidy(Date.now())
    expect(memory.listPinned()).toHaveLength(2)
  })

  it('keeps what the owner wrote at night, whoever wrote the same', () => {
    const { id } = memory.remember({ content: 'Lives in Hue', category: 'identity' }, OWNER)
    memory.remember({ id, content: 'Lives in Hanoi', category: 'identity' }, OWNER)
    const hers = memory.remember({ content: 'lives in Hanoi', category: 'identity', importance: 9, trustTier: 'owner-verified' })
    memory.tidy(Date.now())
    expect(memory.listRecent().map(item => item.id)).toEqual([id])
    expect(memory.listGone().map(item => item.id)).toEqual([hers.id])
    expect(memory.earlier(id)).toHaveLength(1)
  })

  it('shows her nothing from before the owner\'s last change, so what they took out is out', async () => {
    const { id } = memory.remember({ content: 'Has a bad knee and lives in Hue', category: 'identity' })
    memory.remember({ id, content: 'Lives in Hue', category: 'identity' }, OWNER)
    for (const answer of [await use('memory_history'), await use('memory_history', { id }), await use('memory_history', { id, version: memory.earlier(id)[0]!.n })]) expect(JSON.stringify(answer)).not.toContain('knee')
    memory.forgetVersion(id, memory.earlier(id)[0]!.n)
    expect(memory.earlier(id)).toEqual([])
    expect(memory.read(id)?.content).toBe('Lives in Hue')
    expect(textInFile()).not.toContain('knee')
  })

  it('deletes older words with the memory that took their place, and brings both back', async () => {
    const first = memory.remember({ content: 'The alarm word is zebrastripe', category: 'knowledge' })
    const second = memory.supersedeMemory(first.id, { content: 'The alarm word is quokkasmile', category: 'knowledge' })
    const third = memory.supersedeMemory(second.id, { content: 'The alarm word is otterwave', category: 'knowledge' })
    expect(memory.earlier(third.id).map(version => version.state.content)).toEqual(['The alarm word is quokkasmile', 'The alarm word is zebrastripe'])
    memory.forget(third.id, OWNER)
    expect(memory.recall({ query: 'alarm word', includeSuperseded: true })).toEqual([])
    expect(memory.listGone()).toMatchObject([{ id: third.id }])
    memory.bringBack(third.id, memory.listGone()[0]!.n, OWNER)
    expect(known()).toEqual(['The alarm word is otterwave'])
    expect(new Set(memory.earlier(third.id).map(version => version.id))).toEqual(new Set([first.id, second.id, third.id]))
    // Back over both steps. Only one of the three counts then.
    memory.bringBack(first.id, memory.earlier(third.id).find(version => version.id === first.id)!.n, OWNER)
    expect(known()).toEqual(['The alarm word is zebrastripe'])
    memory.forget(first.id, OWNER)
    memory.forgetForGood(first.id)
    expect(memory.listGone()).toEqual([])
    expect(textInFile()).not.toMatch(/zebrastripe|quokkasmile|otterwave/)
  })

  it('lets one of several older words go, and keeps the way to the others', () => {
    const first = memory.remember({ content: 'Shoe size 40', category: 'identity' })
    const second = memory.supersedeMemory(first.id, { content: 'Shoe size 41', category: 'identity' })
    const third = memory.supersedeMemory(second.id, { content: 'Shoe size 42', category: 'identity' })
    memory.forgetVersion(second.id, memory.earlier(third.id).find(version => version.id === second.id)!.n)
    expect(memory.earlier(third.id).map(version => version.state.content)).toEqual(['Shoe size 40'])
    expect(memory.listGone()).toEqual([])
  })

  it('doesn\'t put a slow vector of the old words to the new ones', async () => {
    let answer = (_vector: Float32Array): void => {}
    meaning = { name: 'stand-in', embed: async text => text.includes('tea') ? new Promise((done) => { answer = done }) : new Float32Array([0, 1]) }
    memory.chooseMeaning()
    const { id } = memory.remember({ content: 'Likes tea', category: 'preference' })
    memory.remember({ id, content: 'Likes coffee', category: 'preference' }, OWNER)
    await new Promise(done => setTimeout(done, 5))
    answer(new Float32Array([1, 0]))
    await new Promise(done => setTimeout(done, 5))
    expect((await memory.recallAsync({ query: 'zzz' }))[0]?.semanticScore).toBeGreaterThan(0.9)
  })

  it('lets the service read the others when it can\'t read one, and keeps its work beside the command line', async () => {
    for (const content of ['Likes tea', 'Too long for it', 'Rides a bike']) { memory.remember({ content, category: 'preference' }); await new Promise(done => setTimeout(done, 2)) }
    let asked = 0
    let isThere = true
    meaning = { name: 'stand-in', embed: async (text) => { asked += 1; if (!isThere || text.includes('Too long')) throw new Error('no'); return new Float32Array([0, 1]) } }
    const inTable = (): unknown[] => { const db = new DatabaseSync(join(folder, 'memory.sqlite')); const rows = db.prepare('SELECT content FROM memories WHERE dense_embedding IS NOT NULL ORDER BY content').all().map(row => row.content); db.close(); return rows }
    memory.chooseMeaning()
    await expect.poll(inTable).toEqual(['Likes tea', 'Rides a bike'])
    // The command line knows nothing of the choice.
    const beside = new NyxKernel()
    const other = await beside.mount(new NyxMemoryService({ path: join(folder, 'memory.sqlite') }))
    other.rebuild()
    await beside.shutdown()
    expect(inTable()).toEqual(['Likes tea', 'Rides a bike'])
    // One that doesn't answer at all is asked once more, and then left in peace.
    ;[asked, isThere] = [0, false]
    memory.chooseMeaning()
    await new Promise(done => setTimeout(done, 5))
    expect(asked).toBe(2)
  })

  it('takes over what was there before there were versions, and lets go of old words that nobody could see', async () => {
    const [sure, first] = [memory.remember({ content: 'Rides a bike', category: 'routine' }), memory.remember({ content: 'Rides a horse', category: 'routine' })]
    const second = memory.supersedeMemory(first.id, { content: 'Rides a donkey', category: 'routine' })
    await kernel.shutdown()
    const db = new DatabaseSync(join(folder, 'memory.sqlite'))
    db.exec('DROP TABLE versions')
    db.prepare('DELETE FROM memories WHERE id = ?').run(second.id)
    db.close()
    await start()
    expect(memory.earlier(sure.id)).toEqual([])
    expect(memory.listGone()).toMatchObject([{ id: first.id, by: 'found', last: { content: 'Rides a horse' } }])
    expect(memory.recall({ query: 'horse', includeSuperseded: true }).map(hit => hit.record.id)).not.toContain(first.id)
    // Then an older Nyx deletes one that this one never changed.
    await kernel.shutdown()
    const again = new DatabaseSync(join(folder, 'memory.sqlite'))
    again.prepare('DELETE FROM memories WHERE id = ?').run(sure.id)
    again.close()
    await start()
    expect(memory.listGone().map(item => item.id)).toContain(sure.id)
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
    expect(memory.earlier(kept.id).map(({ by, state }) => [by, state.content])).toEqual([['nyx', 'Plays chess on Sundays']])
    expect(await use('memory_history', { id: kept.id, version: memory.earlier(kept.id)[0]!.n })).toContain('The owner changed it since then')
    memory.remember({ id: kept.id, content: 'Plays chess on Tuesdays', category: 'routine' }, OWNER)
    expect(memory.earlier(kept.id).map(({ by, state }) => [by, state.content])).toEqual([['found', 'Plays chess on Mondays'], ['nyx', 'Plays chess on Sundays']])
  })
})
