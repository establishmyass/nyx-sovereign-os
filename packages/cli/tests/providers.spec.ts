import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startClaude, startGemini, startOpenAi, type Json, type Reply, type Standin } from '../../llm/tests/support/strict-standins.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

const TOKEN = 'providers-0123456789abcdef0123456789abcdef'

/** Three steps with a tool, each thought over, and then the answer. */
const threeSteps = (_body: Json, index: number): Reply => index < 3
  ? { thinks: true, text: `Looking into file ${index}.`, calls: [{ name: 'fs_read', arguments: { path: `file${index}.txt` } }] }
  : { thinks: true, text: 'The three files say: one, two, three.' }

describe('every provider, with tools, in the whole program', () => {
  let folder = ''
  let standin: Standin | undefined
  let os: NyxOsInstance

  async function boot(env: Record<string, string>): Promise<void> {
    os = await createNyxOs({ homeDir: join(folder, 'home'), workspaceRoot: folder, port: 0, env: { ...env, SOVEREIGN_DAILY_BUDGET_USD: '0' }, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0, authToken: TOKEN })
    await os.http.listen()
  }
  const call = async (path: string, body?: object): Promise<Json> => await (await fetch(os.http.baseUrl + path, {
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  })).json() as Json
  const say = async (message: string, routeOverride?: string): Promise<string> => (await os.agent.chat({ sessionId: routeOverride ?? 's', message, actor: 'owner', ...(routeOverride === undefined ? {} : { routeOverride }) })).text

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-providers-'))
    for (const [index, word] of ['one', 'two', 'three'].entries()) writeFileSync(join(folder, `file${index}.txt`), word)
  })
  afterEach(async () => {
    await os.shutdown()
    await standin?.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('limits inference before the first byte and preserves the policy across restarts', async () => {
    standin = await startOpenAi(() => ({ text: 'Ready' }))
    const env = { OPENAI_BASE_URL: standin.url + '/v1', OPENAI_API_KEY: 'sk-test' }
    await boot(env)
    const { privacy } = await call('/api/models')
    const policy = { restricted: true, origins: [standin.url], noAttachments: false, noToolResults: true }
    expect(await call('/api/models/privacy', { previous: privacy, policy })).toMatchObject({ ok: true, policy })
    expect(await call('/api/models/privacy', { previous: privacy, policy: privacy })).toMatchObject({ ok: false })
    const denied = { route:'openai/gpt-6.3-astra', fallbackRoute: 'deepseek/deepseek-flash', messages: [{ role:'tool' as const, content:'private-fixture', toolCallId:'t' }] }
    os.router.setDailyBudget(100)
    await expect(os.llm.complete(denied)).rejects.toMatchObject({ code:'MODEL_PRIVACY_BLOCKED' })
    expect(standin.asked).toHaveLength(0)
    expect(os.router.dailySummary().heldUsd).toBe(0)
    const view = await call('/api/models')
    expect(view.activity).toMatchObject({ attempts:[{ blocked:true, origin:standin.url, kinds:['text','tool'] }] })
    expect(JSON.stringify(view.activity)).not.toContain('private-fixture')
    expect(await call('/api/models/history',{previous:false,enabled:true})).toMatchObject({ok:false})
    expect(await call('/api/models/history',{previous:true,enabled:false})).toMatchObject({enabled:false})
    expect(await call('/api/models/history',{clear:true})).toMatchObject({ok:true})
    await os.shutdown()
    await boot(env)
    expect((await call('/api/models')).privacy).toEqual(policy)
    await os.llm.complete({ route:denied.route, messages:[{role:'user',content:'Ready?'}] })
    expect(standin.asked).toHaveLength(1)
    expect(await call('/api/models/privacy', { previous:policy,policy:{...policy,origins:[]} })).toMatchObject({ ok:true })
    await expect(os.llm.complete({ route:denied.route,messages:[{role:'user',content:'Ready?'}] })).rejects.toMatchObject({code:'MODEL_PRIVACY_BLOCKED'})
    expect(standin.asked).toHaveLength(1)
    expect(await call('/api/models')).toMatchObject({recordOrigins:false,activity:{attempts:[]}})
  })

  it('does not replace a manually split model selection when adding or rotating a provider key', async () => {
    standin = await startOpenAi(() => ({ text: 'Ready.' }))
    await boot({ OPENAI_BASE_URL: standin.url + '/v1' })
    const route = 'deepseek/deepseek-flash'
    os.router.useOnly(route, 'max')
    os.router.setRoleRoute('coder', { primaryRoute: 'openai/gpt-6-luna', fallbackRoute: 'openai/gpt-6-luna', effort: 'high' })
    const before = os.router.listRoleRoutes()
    const candidate = { name: 'OPENAI_API_KEY', value: 'sk-test' }
    for (const body of [candidate, { ...candidate, saveOnly: true, recipient: standin.url }]) {
      expect(await call('/api/setup/key', body)).toMatchObject({ ok: true, step: { state: 'works' } })
      expect(os.router.listRoleRoutes()).toEqual(before)
      expect(os.router.resolveRolePlan('coordinator').primaryRoute).toBe(route)
    }
    expect(standin.asked).toHaveLength(2)
  })

  it('OpenAI: saves the key in the setup, and works through a turn with tools', async () => {
    standin = await startOpenAi((body, index) => index === 0 ? { text: 'I am ready.' } : threeSteps(body, index - 1))
    await boot({ OPENAI_BASE_URL: `${standin.url}/v1` })
    expect(await call('/api/setup/key', { name: 'OPENAI_API_KEY', value: 'sk-test' })).toMatchObject({ ok: true, step: { state: 'works', said: 'I am ready.' } })
    // The test asks with a tool, because a real question has some.
    expect(standin.asked[0]?.body.tools).toHaveLength(1)

    expect(await say('What do the files say?')).toBe('The three files say: one, two, three.')
    expect(standin.refusals).toEqual([])
    expect(standin.asked.every(({ path }) => path === '/v1/responses')).toBe(true)
    const last = standin.asked.at(-1)?.body.input as Json[]
    expect(last.filter(item => item.type === 'reasoning').map(item => item.encrypted_content)).toEqual(['sealed-1', 'sealed-2', 'sealed-3'])
    expect(last.filter(item => item.type === 'function_call_output')).toHaveLength(3)

    // The next turn starts without what was sealed in this one.
    await say('Thank you')
    expect(JSON.stringify(standin.asked.at(-1)?.body.input)).not.toContain('sealed-')
  })

  it('says in the setup when a key works without tools and not with them', async () => {
    standin = await startOpenAi(body => (body.tools ?? []).length > 0 ? { status: 400, message: 'This project may not use function calling.' } : { text: 'Ready.' })
    await boot({ OPENAI_BASE_URL: `${standin.url}/v1` })
    expect(await call('/api/setup/key', { name: 'OPENAI_API_KEY', value: 'sk-test' })).toMatchObject({ step: { state: 'broken', words: expect.stringContaining('may not use function calling') } })
  })

  it('says where an address of the owner\'s own wants to send the key, and saves nothing', async () => {
    await boot({})
    const server = createServer((_req, res) => { res.writeHead(308, { location: 'https://elsewhere.example/v1/models' }).end() })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    try {
      const { error } = await call('/api/models/own', { name: 'My box', address: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, key: 'the-secret-key' })
      expect(error).toMatch(/^The address of My box redirected to https:\/\/elsewhere\.example\. Nyx stopped, because your key would have gone along/)
      expect(os.router.listCustomProviders()).toEqual([])
    } finally {
      server.close()
    }
  })

  it('Gemini: sends each signature back with its call', async () => {
    standin = await startGemini(threeSteps)
    await boot({ GEMINI_API_KEY: 'k', GEMINI_BASE_URL: standin.url })
    expect(await say('What do the files say?')).toBe('The three files say: one, two, three.')
    expect(standin.refusals).toEqual([])
  })

  it('Claude: keeps its thinking for the turn, and reads the conversation from its cache', async () => {
    standin = await startClaude(threeSteps)
    await boot({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: standin.url })
    expect(await say('What do the files say?', 'anthropic/claude-opus-5-6')).toBe('The three files say: one, two, three.')
    expect(standin.refusals).toEqual([])
    const last = standin.asked.at(-1)?.body ?? {}
    expect((last.messages as Json[]).flatMap(message => message.content as Json[]).filter(block => block.type === 'thinking')).toHaveLength(3)
    expect(standin.dropped.count).toBe(0)
    const { totalInputTokens, totalCacheReadTokens } = os.router.dailySummary()
    expect(totalInputTokens).toBe(0)
    expect(totalCacheReadTokens).toBeGreaterThan(3000)
  })

  it('Claude: goes on without the thinking that no longer fits, when she finds another tool in the middle', async () => {
    standin = await startClaude((_body, index) => index === 0
      ? { thinks: true, calls: [{ name: 'tool_search', arguments: { query: 'router_status' } }] }
      : index === 1 ? { thinks: true, calls: [{ name: 'fs_read', arguments: { path: 'file0.txt' } }] } : { text: 'Done.' })
    await boot({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: standin.url })
    expect(await say('Look something up', 'anthropic/claude-fable-5-2')).toBe('Done.')
    expect(standin.refusals).toEqual([])
    expect(standin.asked[1]?.body.tools.length).toBeGreaterThan(standin.asked[0]?.body.tools.length)
    expect(standin.dropped.count).toBeGreaterThan(0)
  })

  it.each([
    ['OpenAI', 'openai/gpt-6.3-astra', startOpenAi, (url: string) => ({ OPENAI_API_KEY: 'k', OPENAI_BASE_URL: `${url}/v1` })],
    ['Claude', 'anthropic/claude-opus-5-6', startClaude, (url: string) => ({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: url })],
    ['Gemini', 'google/gemini-4-neon', startGemini, (url: string) => ({ GEMINI_API_KEY: 'k', GEMINI_BASE_URL: url })],
  ] as const)('%s: takes every step of a turn that is so long that older steps become notes', async (_name, route, start, envFor) => {
    const steps = 16
    let step = 0
    let notes = 0
    const isForNotes = (body: Json): boolean => JSON.stringify(body).includes('You are taking notes on a part')
    standin = await start((body) => {
      if (isForNotes(body)) { notes += 1; return { text: `Note ${notes}: the files so far hold only the letter x.` } }
      step += 1
      return step > steps ? { thinks: true, text: 'All read.' } : { thinks: true, text: `File ${step}: ${Array.from({ length: 800 }, (_, word) => `${step}-${word * word}`).join(' ')}`, calls: [{ name: 'fs_read', arguments: { path: `long${step}.txt` } }] }
    })
    for (let i = 1; i <= steps; i += 1) writeFileSync(join(folder, `long${i}.txt`), `${i} x y z \n`.repeat(3000))
    await boot(envFor(standin.url))
    const { provider, model } = { provider: route.split('/')[0]!, model: route.split('/')[1]! }
    os.llm.knowModels(provider, [{ id: model, contextWindow: 60_000 }], Date.now())
    expect(await say('Read them all', route)).toBe('All read.')
    expect(standin.refusals).toEqual([])
    expect(notes).toBeGreaterThan(0)
    // The newest thoughts still go back to whoever sealed them.
    expect(JSON.stringify(standin.asked.findLast(({ body }) => !isForNotes(body))?.body)).toMatch(/sealed-\d|"signature":"|c2VhbGVk\d/)
  })

  it.each([
    ['OpenAI', 'openai/gpt-6.3-astra', startOpenAi, (url: string) => ({ OPENAI_API_KEY: 'k', OPENAI_BASE_URL: `${url}/v1` })],
    ['Claude', 'anthropic/claude-opus-5-6', startClaude, (url: string) => ({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: url })],
    ['Gemini', 'google/gemini-4-neon', startGemini, (url: string) => ({ GEMINI_API_KEY: 'k', GEMINI_BASE_URL: url })],
  ] as const)('%s: takes what the owner adds and what other work brings in the middle of a turn', async (_name, route, start, envFor) => {
    let added: Promise<unknown> | undefined
    standin = await start((body, index) => {
      if (index === 1) {
        added = os.agent.chat({ sessionId: route, message: 'Also the third one', actor: 'web-app:me' })
        os.agent.tellInChat(route, 'The flight is booked.', { fromWork: 'goal_1', marks: 'project:goal_1' })
      }
      return threeSteps(body, index)
    })
    await boot(envFor(standin.url))
    await os.agent.chat({ sessionId: route, message: 'What do the files say?', actor: 'web-app:me', routeOverride: route })
    await added
    expect(standin.refusals).toEqual([])
    const last = JSON.stringify(standin.asked.at(-1)?.body)
    expect(last).toContain('Also the third one')
    expect(last).toMatch(/not from the owner[^"]*The flight is booked/)
  })

  it('keeps what was sealed out of the app, the search and other providers, and forgets it with the turn', async () => {
    standin = await startOpenAi((body, index) => index < 1 ? threeSteps(body, 0) : { status: 500, message: 'The server had an error' })
    const second = await startGemini(() => ({ text: 'Then I do it.' }))
    try {
      await boot({ OPENAI_API_KEY: 'k', OPENAI_BASE_URL: `${standin.url}/v1`, GEMINI_API_KEY: 'k', GEMINI_BASE_URL: second.url })
      os.router.setRoleRoute('coordinator', { primaryRoute: 'openai/gpt-6.3-astra', fallbackRoute: 'google/gemini-4-neon' })
      // The first step is OpenAI's, and then Gemini has to go on with its call.
      expect(await say('What does the file say?')).toBe('Then I do it.')
      expect(second.refusals).toEqual([])
      expect(JSON.stringify(second.asked)).not.toContain('sealed-0')

      const rows = (): Json[] => {
        const db = new DatabaseSync(join(folder, 'home', 'state', 'agent.sqlite'), { readOnly: true })
        try { return db.prepare("SELECT provider_parts FROM messages WHERE provider_parts <> ''").all() as Json[] } finally { db.close() }
      }
      expect(JSON.stringify(rows())).toContain('sealed-0')
      const shown = await call('/api/conversation?sessionId=s')
      expect(JSON.stringify(shown)).toContain('Looking into file 0.')
      expect(JSON.stringify(shown)).not.toMatch(/sealed-0|providerParts/)
      expect(os.agent.searchSessions('sealed')).toEqual([])
      await say('And now?')
      expect(JSON.stringify(rows())).not.toContain('sealed-0')
    } finally {
      await second.close()
    }
  })

  it('says it when the account can\'t use a model, instead of taking an older one', async () => {
    standin = await startClaude(body => body.model === 'claude-opus-5-6' ? { status: 404, message: 'model: claude-opus-5-6 was not found' }
      : body.model === 'claude-fable-5-2' ? { status: 400, message: 'This model requires 30-day data retention.' } : { text: 'Hi.' })
    await boot({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: standin.url })
    await expect(say('Hi', 'anthropic/claude-opus-5-6')).rejects.toThrow('Anthropic doesn\'t offer the model claude-opus-5-6 to you.')
    expect(standin.asked.map(({ body }) => body.model)).toEqual(['claude-opus-5-6'])

    // With a second route she goes on, says so once, and the setup shows it for as long as that model is chosen.
    await call('/api/nyx/model', { provider: 'anthropic', choice: 'best' })
    expect(await say('Hi')).toBe('Hi.')
    expect(await say('Hi again')).toBe('Hi.')
    const told = os.pulse.recentPulses(20).filter(({ title }) => title === 'An AI model can\'t be used')
    expect(told).toHaveLength(1)
    os.router.setRoleRoute('coordinator', { primaryRoute: 'anthropic/claude-fable-5-2', fallbackRoute: 'anthropic/claude-sonnet-5-6' })
    expect(await say('Hi')).toBe('Hi.')
    expect(os.pulse.recentPulses(20).filter(({ body }) => body.includes('30-day data retention'))).toHaveLength(1)
    await call('/api/nyx/model', { provider: 'anthropic', choice: 'best' })
    expect(await say('Hi')).toBe('Hi.')
    const model = async (): Promise<Json> => ((await call('/api/setup')).steps as Json[]).find(step => step.id === 'model') as Json
    expect(await model()).toMatchObject({ state: 'broken', words: expect.stringContaining('claude-opus-5-6') })
    await call('/api/nyx/model', { provider: 'anthropic', choice: 'fast' })
    expect((await model()).state).not.toBe('broken')
    // Only the one that answered costs something.
    expect(os.router.dailySummary().models.filter(({ costUsd }) => costUsd > 0).map(({ model: name }) => name)).toEqual(['claude-sonnet-5-6'])
  })
})
