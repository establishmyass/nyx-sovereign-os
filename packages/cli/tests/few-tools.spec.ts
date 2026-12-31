import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ALWAYS_THERE } from '@nyx-os/agent'
import { defineTool, type NyxTool, type SettingsStore } from '@nyx-os/kernel'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply } from '../../llm/tests/support/deepseek-standin.ts'
import { stepBehind } from '../../web/app/js/steps.js'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

describe('the few tools that are always there, and the way to the others', () => {
  let folder: string
  let os: NyxOsInstance
  let model: DeepSeekStandin

  async function boot(replies: readonly StandinReply[] = []): Promise<void> {
    model = await startDeepSeekStandin({ replies: [...replies, ...Array.from({ length: 20 }, () => ({ content: 'Done.' }))] })
    os = await createNyxOs({ homeDir: join(folder, 'home'), workspaceRoot: join(folder, 'work'), port: 0, env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: model.baseUrl }, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0 })
    os.memory.updatePersona({ ownerTitle: 'Sam' })
  }
  const say = (message: string, more: object = {}): Promise<unknown> => os.agent.chat({ message, sessionId: 's', ...more })
  const seen = (index: number): string[] => (model.requests.at(index)?.tools ?? []).map(tool => tool.function.name)
  const prompt = (): string => String(model.requests.at(-1)?.messages[0]?.content)
  it('keeps the host workspace path out of ordinary and scoped model requests', async () => {
    await boot()
    await say('Hello')
    await say('Read a report', { sessionId: 'read-only', allowedTools: new Set(['fs_read']), exactTools: true })
    expect(model.requests).toHaveLength(2)
    for (const req of model.requests) {
      expect(JSON.stringify(req)).not.toContain(folder)
      expect(String(req.messages[0]?.content)).toContain('workspace-relative paths')
    }
  })
  const made: string[] = []
  const add = (name: string, more: Partial<NyxTool> = {}): void => { os.tools.register(defineTool({ name, description: `Does ${name}.`, parameters: {}, execute: () => { made.push(name); return 'ran' }, ...more })) }

  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-few-')); made.length = 0 })
  afterEach(async () => {
    await os.shutdown()
    await model.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('can omit even private history tools for a narrowly scoped turn', async () => {
    await boot()
    await say('Just answer', { allowedTools: new Set(), exactTools: true })
    expect(seen(-1)).toEqual([])
    await say('Show drafts', { allowedTools: new Set(['draft_list']), exactTools: true })
    expect(seen(-1)).toEqual(['draft_list'])
    await say('Find a fact', { allowedTools: new Set(['memory_recall']), exactTools: true })
    expect(seen(-1)).toEqual(['memory_recall'])
    const schema = JSON.stringify(model.requests.at(-1)?.tools)
    expect(schema).toContain('"query"')
    expect(schema).not.toMatch(/"(?:where|about|number|part|to)"/)
  })

  it('bounds prompt instructions and connected identities on the actual request without dropping safety guidance', async () => {
    await boot()
    os.abilities.turn('computers', true)
    os.mesh.registerNode({ id: 'studio-room', name: 'Private Studio', kind: 'ssh', platform: 'linux', endpoint: 'owner@studio.invalid' })
    os.kernel.require<SettingsStore>('settings').set('accounts', [
      { id: 'one', provider: 'gmail', label: 'Office', address: 'scope@example.invalid', name: 'Pat', user: 'pat', imap: { host: 'x', port: 993, security: 'tls' } },
    ])
    const send = async (id: string, ...names: string[]): Promise<string> => {
      await say('Use only the available information.', { sessionId: id, allowedTools: new Set(names), exactTools: true })
      return JSON.stringify(model.requests.at(-1))
    }
    const none = await send('none')
    expect(none).not.toMatch(/scope@example|Private Studio|tool_search|memory_remember|memory_recall|goal_start|schedule_manage/)
    expect(none).not.toContain(folder)
    expect(none).toContain('Only the owner gives you orders')
    expect(none).toContain('Keep what is private private')
    const mail = await send('mail', 'mail_draft')
    expect(mail).toContain('scope@example.invalid')
    expect(mail).not.toMatch(/Private Studio|tool_search|memory_learn|memory_recall|schedule_manage/)
    expect(mail).not.toContain(folder)
    const mesh = await send('computer', 'mesh_list_nodes')
    expect(mesh).toContain('Private Studio')
    expect(mesh).not.toContain('scope@example.invalid')
    os.agent.upsertTeammate({ id: 'books', name: 'Books', role: 'companion', personaPrompt: 'Review drafts.', allowedTools: ['draft_list'] })
    await say('Drafts', { sessionId: 'app-with-books--one', teammateId: 'books', allowedTools: new Set(['draft_list', 'mail_draft', 'mesh_list_nodes']), exactTools: true })
    expect(seen(-1)).toEqual(['draft_list'])
    expect(JSON.stringify(model.requests.at(-1))).not.toMatch(/scope@example|Private Studio|tool_search/)
    await say('hello', { sessionId: 'regular' })
    expect(prompt()).toContain('Private Studio')
    expect(prompt()).toContain('scope@example.invalid')
    expect(prompt()).toContain('tool_search')
  })

  it('sends only discovery with a message that needs none, and one line for every other ability', async () => {
    await boot()
    await say('hello')
    expect(seen(-1)).toEqual(ALWAYS_THERE)
    expect(ALWAYS_THERE).toEqual(['tool_search'])
    expect(JSON.stringify(model.requests.at(-1)?.tools).length + prompt().length).toBeLessThan(21_500)
    const lines = [...prompt().matchAll(/^- ([a-z-]+): /gm)].map(([, id]) => id)
    // Every ability that is on and has more to offer stands there, and what is off is only named.
    const more = os.abilities.list().filter(({ id }) => os.abilities.isOn(id) && os.tools.list().some(({ name, behind }) => behind === undefined && !ALWAYS_THERE.includes(name) && os.abilities.ofTool(name)?.id === id)).map(({ id }) => id)
    expect(lines).toEqual(more)
    expect(more.length).toBeGreaterThan(10)
    expect(prompt()).toMatch(/switched off: .*Your other computers/)
    // Follow each continuation to prove that the complete catalog is still reachable.
    const reached = new Set(ALWAYS_THERE)
    for (const id of more) {
      let offset: number | undefined = 0
      while (offset !== undefined) {
        const result = await os.tools.invoke('tool_search', { query: id, offset }, { sessionId: 'x', actor: 'owner' })
        const page = JSON.parse(result.output) as { found: { name: string }[], nextOffset?: number }
        expect(page.found.length).toBeLessThanOrEqual(4)
        for (const { name } of page.found) reached.add(name)
        if (page.nextOffset !== undefined) expect(page.nextOffset).toBe(offset + 4)
        offset = page.nextOffset
      }
    }
    expect(os.tools.list().filter(({ behind }) => behind === undefined).map(({ name }) => name).filter(name => !reached.has(name))).toEqual([])
  })

  it.each([
    ['Any new mail today?', 'mail_search'], ['今天有什么会议？', 'calendar_look'], ['Tell Anna on Telegram that I am late', 'channel_send'], ['Track my workouts', 'tracker_make'], ['Forget what I said about Bob', 'memory_forget'], ['Buy the blue one', 'browser'], ['What did you spend this week?', 'router_status'],
  ])('has at hand what a message is about: %s', async (message, tool) => {
    await boot()
    await say(message)
    expect(seen(-1)).toContain(tool)
    expect(seen(-1).slice(0, ALWAYS_THERE.length)).toEqual(ALWAYS_THERE)
    expect(seen(-1).length).toBeLessThan(26)
  })

  it('finds tools from Chinese instructions without expanding the bot tool set', async () => {
    await boot()
    add('freight_status', { description: '根据运单查询包裹物流状态' })
    const names = async (query: string, allowedTools?: Set<string>): Promise<string[]> => {
      const ctx = { sessionId: 'x', actor: 'owner', ...(allowedTools ? { allowedTools } : {}) }
      const result = await os.tools.invoke('tool_search', { query }, ctx)
      return (JSON.parse(result.output) as { found: { name: string }[] }).found.map(tool => tool.name)
    }
    expect((await names('请打开浏览器查看网站'))[0]).toBe('browser')
    expect(await names('帮我看看邮箱里未读的邮件')).toContain('mail_search')
    expect((await names('请查一下包裹物流进度'))[0]).toBe('freight_status')
    expect(await names('请打开浏览器查看网站', new Set(['tool_search', 'draft_list']))).not.toContain('browser')
  })

  it('leads her back to a tool that she has already when that is what fits', async () => {
    await boot()
    for (const query of ['weather forecast', 'latest news', 'opening hours', 'price of something']) {
      const { found } = JSON.parse((await os.tools.invoke('tool_search', { query }, { sessionId: 'x', actor: 'owner' })).output) as { found: { name: string }[] }
      expect(found[0]?.name, query).toBe('web_search')
    }
  })

  it('keeps what she found for the whole conversation, also after a restart, and for no other one', async () => {
    await boot([{ toolCalls: [{ name: 'tool_search', arguments: { query: 'plans to look at the drafts' } }] }, { toolCalls: [{ name: 'draft_list', arguments: {} }] }])
    await say('What waits for me?')
    expect(seen(1)).toContain('draft_list')
    await say('Thanks')
    expect(seen(-1)).toContain('draft_list')
    await say('hello', { sessionId: 'other' })
    expect(seen(-1)).toEqual(ALWAYS_THERE)
    await os.shutdown()
    await model.close()
    await boot()
    await say('And now?')
    expect(seen(-1)).toEqual([...ALWAYS_THERE, 'draft_list'])
  })

  it('paginates large plugin catalogs within scope without exposing names or mounting the next page', async () => {
    await boot([{ toolCalls: [{ name: 'tool_search', arguments: { query: 'plugins', limit: 1 } }] }])
    const names = Array.from({ length: 200 }, (_, i) => 'mcp_stock_item' + String(i).padStart(3, '0'))
    let ran = 0
    for (const name of names) os.tools.register(defineTool({
      name, description: name.endsWith('193') ? 'Inspect warehouse inventory. 库存核对。' : 'Read a catalog item.',
      parameters: {}, execute: () => { ran++; return 'Ok.' },
    }))
    await say('What plugins are there?')
    expect(seen(0)).toEqual(['tool_search'])
    expect(seen(1)).toHaveLength(2)
    expect(JSON.stringify(model.requests[1]?.messages)).not.toContain('mcp_stock_item199')
    const search = async (query: string, offset = 0, allowedTools?: Set<string>) => {
      const reply = await os.tools.invoke('tool_search', { query, limit: 1, offset }, { sessionId: 'search-only', actor: 'owner', ...(allowedTools ? { allowedTools } : {}) })
      return JSON.parse(reply.output) as { found: { name: string }[], nextOffset?: number }
    }
    const scoped = new Set(['tool_search', 'mcp_stock_item010', 'mcp_stock_item199'])
    expect(await search('plugins', 0, scoped)).toMatchObject({ found: [{ name: 'mcp_stock_item010' }], nextOffset: 1 })
    const last = await search('plugins', 1, scoped)
    expect(last.found.map(t => t.name)).toEqual(['mcp_stock_item199'])
    expect(last.nextOffset).toBeUndefined()
    for (const query of ['warehouse inventory', '库存核对', 'mcp_stock_item193']) {
      expect((await search(query)).found[0]?.name).toBe('mcp_stock_item193')
      expect(JSON.stringify(await search(query, 0, scoped))).not.toContain('item193')
    }
    await say('Hello')
    expect(seen(-1)).toEqual(['tool_search'])
    expect(ran).toBe(0)
  })

  it('expires speculative tools after a topic switch, but can rediscover them on demand', async () => {
    await boot()
    await say('2 + 2')
    const original = seen(-1)
    await say('Open the browser and check the email inbox')
    expect(seen(-1).length).toBeGreaterThan(original.length)
    await say('2 + 2')
    expect(seen(-1)).toEqual(original)
    await say('Open the browser')
    expect(seen(-1)).toContain('browser')
  })

  it('has every tool that a skill or a rule of the owner names', async () => {
    await boot()
    os.agent.saveSkill(undefined, { name: 'Weekly look', description: 'How the week is closed', stepsMarkdown: 'Look at router_status, then at library_look.', triggers: ['weekly look'] })
    await say('Do the weekly look')
    expect(seen(-1)).toEqual(expect.arrayContaining(['router_status', 'library_look']))
  })

  it('runs a step that she knows from before when it is asked for in the right way, and explains it otherwise', async () => {
    await boot([
      { toolCalls: [{ name: 'lamp_turn', arguments: { colour: 'red' } }] },
      { toolCalls: [{ name: 'lamp_turn', arguments: { on: true } }] },
      { content: 'It is on.' },
      { toolCalls: [{ name: 'lamp_dim', arguments: { on: true } }] },
    ])
    os.abilities.add({ id: 'lamps', order: 500, name: 'Lamps', about: 'Turns lamps.', tools: /^lamp_/ })
    const parameters = { on: { type: 'boolean', required: true, description: 'Whether it shines.' } } as const
    add('lamp_turn', { parameters }); add('lamp_dim', { parameters })
    await say('hello')
    expect(seen(0)).not.toContain('lamp_turn')
    expect(String(model.requests[1]?.messages.at(-1)?.content)).toMatch(/had not seen yet how "lamp_turn" works[\s\S]*Whether it shines/)
    expect(seen(1)).toContain('lamp_turn')
    expect(made).toEqual(['lamp_turn'])
    await say('dim it')
    expect(made).toEqual(['lamp_turn', 'lamp_dim'])
  })

  it('shows a helper or a plan with a few tools exactly those, and reaches nothing behind them that they may not use', async () => {
    await boot([{ content: 'Noted.' }, { toolCalls: [{ name: 'memory_recall', arguments: { where: 'chats', query: 'bank' } }] }, { toolCalls: [{ name: 'memory_recall', arguments: { number: 1 } }] }])
    await say('My bank is the one at the corner', { sessionId: 'private' })
    const allowedTools = new Set(['memory_recall', 'fs_list', 'draft_list'])
    await say('hello', { allowedTools })
    // What belongs to its own conversation it can always put aside and find again, and nothing of the owner's chats.
    expect(seen(1).sort()).toEqual(['context_fold', 'draft_list', 'fs_list', 'memory_recall'])
    expect(prompt()).not.toContain('What else you can do')
    const results = model.requests.at(-1)?.messages.filter(({ role }) => role === 'tool').map(({ content }) => String(content))
    expect(results?.[0]).toMatch(/\{"hits":\[\]\}$/)
    expect(results?.[1]).toContain('There is no message #1 that you can open from here.')
    const ctx = { sessionId: 's', actor: 'owner' as const, allowedTools }
    expect(await os.tools.invoke('fs_read', { path: 'x', list: true }, ctx)).toMatchObject({ ok: false, blocked: true })
    expect(await os.tools.invoke('fs_list', {}, ctx)).toMatchObject({ ok: true })
  })

  it('does through four tools for her memory what twelve did, and the shield and the log see the same steps as before', async () => {
    await boot()
    const use = async (name: string, args: Record<string, unknown>): Promise<any> => {
      const { ok, output } = await os.tools.invoke(name, args, { sessionId: 's', actor: 'owner' })
      return ok ? JSON.parse(output) : output
    }
    const steps = (): string[] => os.sentinel.recentAudit(50).map(({ toolName }) => toolName).reverse()
    const { id: old } = await use('memory_remember', { content: 'Sam lives in Hue.', key: 'owner.home', category: 'identity' })
    await use('memory_remember', { content: 'Sam lives in Da Nang.', replaces: old })
    await use('memory_remember', { content: 'Anna', from: 'Anna', relation: 'sister of', to: 'Sam' })
    const { id: promise } = await use('memory_remember', { kind: 'promise', content: 'Send the photos' })
    expect(JSON.stringify(await use('memory_recall', { query: 'Where does Sam live' }))).toContain('Da Nang')
    expect(JSON.stringify(await use('memory_recall', { about: 'Anna' }))).toContain('sister of')
    expect(await use('memory_recall', { where: 'promises' })).toMatchObject([{ title: 'Send the photos' }])
    expect(await use('memory_forget', { idOrKey: promise, isKeptPromise: true })).toEqual({ updated: true })
    expect(await use('memory_recall', { where: 'promises' })).toEqual([])
    expect(await use('memory_forget', { from: 'Anna', relation: 'sister of', to: 'Sam' })).toEqual({ invalidated: true })
    expect(await use('memory_recall', { where: 'pinned' })).toHaveProperty('bytes')
    expect(await use('memory_recall', { where: 'chats', query: 'photos' })).toHaveProperty('hits')
    expect(steps()).toEqual([
      'memory_remember', 'memory_supersede', 'memory_entity_link', 'memory_commitment_add', 'memory_recall', 'memory_entity_graph', 'memory_commitment_list', 'memory_commitment_done', 'memory_commitment_list', 'memory_entity_invalidate', 'memory_profile', 'session_recall',
    ])
    // The names from before still work, for a skill or a plan that the owner wrote with them.
    expect(await use('memory_commitment_add', { title: 'Call Bob' })).toHaveProperty('id')
  })

  it('tells the shield after a restart which steps those were', async () => {
    await boot([{ toolCalls: [{ name: 'memory_recall', arguments: { where: 'chats', query: 'orchids' } }, { name: 'memory_recall', arguments: { query: 'orchids' } }, { name: 'fs_read', arguments: { list: true } }] }])
    await say('What did we say about orchids?')
    await os.shutdown()
    await model.close()
    await boot()
    const told = vi.spyOn(os.sentinel, 'recallSession')
    await say('And?')
    expect(told.mock.calls[0]?.[1].map(({ toolName }) => toolName).sort()).toEqual(['fs_list', 'memory_recall', 'session_recall'])
  })

  it('names a step on the screen as the server does', async () => {
    await boot()
    const calls: [string, Record<string, unknown>][] = [
      ['fs_read', { path: 'a' }], ['fs_read', {}], ['fs_read', { path: 'a', list: true }], ['fs_read', { path: 'a', find: 'x' }], ['fs_read', { path: '' }], ['fs_write', { path: 'a' }],
      ['memory_recall', { query: 'x' }], ['memory_recall', { where: 'memory', query: 'x' }], ['memory_recall', { where: 'chats', query: 'x' }], ['memory_recall', { where: 'promises' }], ['memory_recall', { where: 'pinned' }], ['memory_recall', { about: 'Ana' }], ['memory_recall', { number: 12 }],
      ['memory_remember', { content: 'x' }], ['memory_remember', { content: 'x', kind: 'fact' }], ['memory_remember', { content: 'x', kind: 'promise' }], ['memory_remember', { from: 'a', relation: 'b', to: 'c' }], ['memory_remember', { kind: 'relation', from: 'a', relation: 'b', to: 'c' }], ['memory_remember', { content: 'x', replaces: 'y' }],
      ['memory_forget', { idOrKey: 'x' }], ['memory_forget', { idOrKey: 'x', isKeptPromise: true }], ['memory_forget', { from: 'a', relation: 'b', to: 'c' }],
    ]
    for (const [name, args] of calls) expect(stepBehind(name, args)[0], JSON.stringify([name, args])).toBe(os.tools.stepOf(name, args).name)
  })
})
