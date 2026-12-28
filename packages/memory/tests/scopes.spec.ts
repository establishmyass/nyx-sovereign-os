import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NyxKernel, SystemPromptRegistry, ToolRegistry } from '@nyx-os/kernel'
import { NyxMemoryService } from '../src/index.ts'

describe('who of the family knows what', () => {
  let folder: string
  let kernel: NyxKernel
  let memory: NyxMemoryService
  let tools: ToolRegistry
  let prompts: SystemPromptRegistry
  let crew: { id: string, name: string }[]
  /** One step of hers, or of a helper. */
  const use = async (helper: string | undefined, name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const { ok, output } = await tools.invoke(name, args, { sessionId: 'c1', actor: 'owner', ...(helper === undefined ? {} : { helperId: helper }) })
    return ok ? JSON.parse(output) : output
  }

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-scopes-'))
    crew = [{ id: 'scout', name: 'Scout' }, { id: 'editor', name: 'Editor' }]
    kernel = new NyxKernel()
    tools = new ToolRegistry(kernel)
    prompts = new SystemPromptRegistry()
    kernel.provide('tools', tools)
    kernel.provide('prompts', prompts)
    kernel.provide('agent', { listTeammates: () => crew, upsertTeammate: (input: { id: string, name: string }) => { crew = crew.map(item => item.id === input.id ? input : item) } })
    memory = await kernel.mount(new NyxMemoryService({ path: join(folder, 'memory.sqlite'), folder: join(folder, 'memory') }))
  })
  afterEach(async () => { await kernel.shutdown(); rmSync(folder, { recursive: true, force: true }) })

  it('defaults new memories to the writing bot, even when several bots choose the same key', async () => {
    for (const helper of [undefined, 'scout', 'editor']) {
      const { id } = await use(helper, 'memory_remember', { content: 'Private project for ' + (helper ?? 'Nyx'), key: 'project', category: 'project' })
      expect(memory.read(id)?.scope).toBe('private:' + (helper ?? 'primary'))
    }
    for (const helper of [undefined, 'scout', 'editor']) {
      expect((await use(helper, 'memory_recall', { address: 'project', full: true })).text).toBe('Private project for ' + (helper ?? 'Nyx'))
      expect((await use(helper, 'memory_recall', { query: 'Private project' })).found).toHaveLength(1)
    }
  })

  it('isolates commitments and relation history for identical names and hides unrelated names', async () => {
    const promise = await use('scout', 'memory_remember', { content: 'Send the itinerary', kind: 'promise', dueAt: Date.now() })
    const ref = memory.otherReference(promise.id)!
    expect(memory.resolveReference(ref, 'scout')).toBeDefined()
    expect(memory.resolveReference(ref, 'primary')).toBeUndefined()
    expect(await use('editor', 'memory_recall', { where: 'promises' })).toEqual([])
    expect(await use(undefined, 'memory_forget', { idOrKey: promise.id, isKeptPromise: true })).toMatchObject({ updated: false })
    expect(await use('scout', 'memory_recall', { where: 'promises' })).toMatchObject([{ title: 'Send the itinerary' }])
    expect(prompts.assemble().runtimeContext).not.toContain('Send the itinerary')
    const link = { from: 'Anna', relation: 'works for', to: 'Ben' }
    const scout = await use('scout', 'memory_remember', { ...link, content: 'secret directory' })
    expect(await use(undefined, 'memory_recall', { about: 'Anna' })).toBe(null)
    expect(await use('editor', 'memory_forget', link)).toMatchObject({ invalidated: false })
    await use('editor', 'memory_remember', { ...link, content: 'draft directory' })
    expect((await use('scout', 'memory_recall', { about: 'Anna' })).relations).toMatchObject([{ id: scout.id, note: 'secret directory' }])
    expect(await use('scout', 'memory_forget', link)).toMatchObject({ invalidated: true })
    await use('scout', 'memory_remember', { ...link, content: 'current directory' })
    expect((await use('editor', 'memory_recall', { about: 'Anna', includeSuperseded: true })).relations).toMatchObject([{ note: 'draft directory' }])
    expect((await use('scout', 'memory_recall', { about: 'Anna', includeSuperseded: true })).relations).toHaveLength(2)
    expect(memory.items('primary')).toHaveLength(0)
    expect(memory.items('scout')).toHaveLength(3)
    expect(memory.items('editor')).toHaveLength(1)
    expect(await use('scout', 'memory_forget', { idOrKey: promise.id, isKeptPromise: true })).toMatchObject({ updated: true })
    expect(memory.resolveReference(ref, 'scout')).toBeUndefined()
  })

  it('preserves shared records and shows the rest only to whom it is for', async () => {
    memory.remember({ content: 'The owner lives in Hue', category: 'identity', scope: 'shared' })
    const own = await use('scout', 'memory_remember', { content: 'The secret spring lies behind the old mill in Hue', category: 'knowledge', onlyFor: 'me', key: 'spring', pinned: true })
    await use(undefined, 'memory_remember', { content: 'The surprise party in Hue is on Friday', category: 'episodic', onlyFor: 'me, Editor' })
    const finds = async (helper?: string): Promise<string[]> => (await use(helper, 'memory_recall', { query: 'Hue' })).found.map((line: string) => /secret|surprise|lives/.exec(line)?.[0]).sort()
    expect(await finds('scout')).toEqual(['lives', 'secret'])
    expect(await finds('editor')).toEqual(['lives', 'surprise'])
    expect(await finds()).toEqual(['lives', 'surprise'])
    // The owner sees all of it, and so does whoever opens the folder.
    expect(memory.recall({ query: 'Hue' })).toHaveLength(3)
    expect(readdirSync(join(folder, 'memory')).sort()).toEqual(['bots', 'identity', 'teams'])
    expect(existsSync(join(folder, 'memory', 'teams', 'editor+primary', 'episodic'))).toBe(true)

    // Not in a prompt, not by its address, and nobody else changes or deletes it.
    expect(prompts.assemble({ id: 'scout', name: 'Scout', job: 'Finds things' }).runtimeContext).toContain('secret spring')
    expect(prompts.assemble().runtimeContext).not.toContain('secret spring')
    expect(memory.whatMatters('When is the surprise party on Friday?', 'scout')).toEqual([])
    expect(memory.whatMatters('When is the surprise party on Friday?')).toHaveLength(1)
    expect(await use('editor', 'memory_recall', { address: `nyx://bots/scout/knowledge/${own.id}`, full: true })).toEqual({ note: expect.stringContaining('There is nothing') })
    expect((await use('editor', 'memory_recall', { address: 'nyx://' })).folders).toEqual(['nyx://identity (1)', 'nyx://teams/editor+primary/episodic (1)'])
    expect(await use(undefined, 'memory_forget', { idOrKey: own.id })).toEqual({ deleted: false })
    expect(await use('editor', 'memory_supersede', { oldIdOrKey: 'spring', category: 'knowledge', content: 'There is no spring' })).toContain('no memory "spring"')
    // One bot doesn't take from the others what they know, by putting something of its own in the place.
    expect(await use('scout', 'memory_remember', { content: 'The owner lives in Rome', replaces: memory.recall({ query: 'lives' })[0]!.record.id, onlyFor: 'me' })).toContain('Others know the old one too')
    // The same name for something of their own is no way in either.
    await use('editor', 'memory_remember', { content: 'Spring is a good time to print', category: 'knowledge', key: 'spring', onlyFor: 'me' })
    expect(memory.read(own.id)?.content).toContain('old mill')
    expect(await use('scout', 'memory_recall', { address: 'spring', full: true })).toMatchObject({ text: 'The secret spring lies behind the old mill in Hue' })
  })

  it('doesn\'t show one what it was before, when that was for fewer', async () => {
    const { id } = await use(undefined, 'memory_remember', { content: 'The present is a red kite', category: 'episodic', onlyFor: 'me' })
    const next = await use(undefined, 'memory_supersede', { oldIdOrKey: id, category: 'episodic', content: 'There is a present for Friday', onlyFor: 'me, scout' })
    for (const args of [{}, { id: next.id }]) {
      expect(JSON.stringify(await use(undefined, 'memory_history', args))).toContain('red kite')
      expect(JSON.stringify(await use('scout', 'memory_history', args))).not.toContain('red kite')
    }
    expect(await use('scout', 'memory_history', { id: next.id, version: memory.earlier(next.id)[0]!.n })).toContain('isn\'t yours')
  })

  it('names nobody that there isn\'t', async () => {
    expect(await use(undefined, 'memory_remember', { content: 'x y z', onlyFor: 'Bob' })).toContain('There is no helper "Bob"')
  })

  it('changes a helper when the owner tells it something about itself, and not Nyx', async () => {
    expect(await use('editor', 'persona_tune', { agentName: 'Max', ownerTitle: 'Boss', avatarShape: 'cloud' })).toMatchObject({ you: 'Max', youCallTheOwner: 'Boss' })
    expect(crew).toMatchObject([{ id: 'scout', name: 'Scout' }, { id: 'editor', name: 'Max' }])
    expect(memory.getPersona()).toMatchObject({ agentName: 'Nyx', ownerTitle: '' })
    expect([memory.getBotAvatar('primary').shape, memory.getBotAvatar('editor').shape]).toEqual(['circle', 'cloud'])
    expect(prompts.assemble({ id: 'editor', name: 'Editor', job: 'Edits texts' }).runtimeContext).toContain('Call the owner Boss.')
    for (const reader of [undefined, { id: 'scout', name: 'Scout', job: 'Finds things' }]) expect(prompts.assemble(reader).runtimeContext).not.toContain('Boss')
    await use(undefined, 'persona_tune', { agentName: 'Luna' })
    expect(memory.getPersona().agentName).toBe('Luna')
  })

  it('shows a line for each, a short look, and all of it', async () => {
    const long = `The garden plan. ${'Roses stand by the wall. '.repeat(60)}`.trim()
    const { id } = await use(undefined, 'memory_remember', { content: long, category: 'project', key: 'garden' })
    const { found: [line] } = await use(undefined, 'memory_recall', { query: 'garden plan' })
    expect(line).toContain(`nyx://bots/primary/project/${id} The garden plan.`)
    expect(line.length).toBeLessThan(230)
    const short = await use(undefined, 'memory_recall', { address: `nyx://bots/primary/project/${id}` })
    expect(short).toMatchObject({ address: `nyx://bots/primary/project/${id}`, name: 'garden', note: expect.stringContaining('full: true') })
    expect(short.text.length).toBeLessThanOrEqual(400)
    expect((await use(undefined, 'memory_recall', { address: `nyx://bots/primary/project/${id}`, full: true })).text).toBe(long)
    expect(await use(undefined, 'memory_recall', { address: 'nyx://' })).toEqual({ folders: ['nyx://bots/primary/project (1)'] })
    expect((await use(undefined, 'memory_recall', { address: 'nyx://bots/primary/project/' })).found).toEqual([line])
  })

  it('hands back what a new memory may contradict, and takes its place in the same turn', async () => {
    const { id: old } = await use(undefined, 'memory_remember', { content: 'The owner lives in Berlin', category: 'identity' })
    await use(undefined, 'memory_remember', { content: 'Rides a bike to work', category: 'routine' })
    const next = await use(undefined, 'memory_remember', { content: 'The owner lives in Lisbon', category: 'identity' })
    expect(next.close).toEqual([expect.stringContaining(`nyx://bots/primary/identity/${old} The owner lives in Berlin`)])
    const saved = await use(undefined, 'memory_remember', { content: 'The owner lives in Lisbon', category: 'identity', replaces: `nyx://bots/primary/identity/${old}` })
    // It is the one that she wrote down a moment ago, and not a third.
    expect(saved.id).toBe(next.id)
    expect(memory.read(old)?.supersededBy).toBe(next.id)
    expect(memory.listRecent().map(item => item.content).sort()).toEqual(['Rides a bike to work', 'The owner lives in Lisbon'])
    expect(memory.read(next.id)?.accessCount).toBe(0)
  })
})
