import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { CredentialsVault, NyxKernel, SettingsStore } from '@nyx-os/kernel'
import { NyxLlmService, type LlmStreamRequest } from '@nyx-os/llm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NyxRouterService, familyOf, type NyxRouterOptions, type WorkAhead } from '../src/index.ts'

const DAY = 86_400_000
const HOUR = 3_600_000

describe('the choice of a model', { timeout: 15_000 }, () => {
  let folder: string
  let kernel: NyxKernel
  let llm: NyxLlmService
  let router: NyxRouterService
  let vault: CredentialsVault
  /** What each host answers when it is asked for its models. */
  let lists: Record<string, unknown>
  let asked: string[]
  let runs: number

  async function boot(options: NyxRouterOptions = {}): Promise<void> {
    kernel = new NyxKernel()
    vault = new CredentialsVault({ homeDir: folder, env: { ANTHROPIC_API_KEY: 'a-key' } })
    kernel.provide('vault', vault)
    kernel.provide('settings', new SettingsStore(join(folder, 'settings.json')))
    llm = await kernel.mount(new NyxLlmService())
    router = await kernel.mount(new NyxRouterService({ dbPath: join(folder, 'router.sqlite'), dailyBudgetUsd: 0, ...options }))
  }
  /** What the owner gets with "Mixed". */
  const mixed = (): void => {
    for (const role of ['coordinator', 'coder', 'companion', 'architect'] as const) {
      const [primaryRoute, fallbackRoute] = role === 'architect' ? ['anthropic/claude-opus-5-5', 'anthropic/claude-sonnet-5-5'] : ['anthropic/claude-sonnet-5-5', 'anthropic/claude-opus-5-5']
      router.setRoleRoute(role, { primaryRoute, fallbackRoute, isByHand: false })
    }
  }
  const choose = (work: Partial<WorkAhead> = {}, now?: number) => {
    const sessionId = work.sessionId ?? `goal:g:turn:${runs += 1}`
    return { sessionId, ...router.chooseFor({ kind: 'goal', role: 'coder', runId: `run-${runs += 1}`, words: 'Tidy the notes', ...work, sessionId }, now) }
  }
  /** So many turns for goals, each with a second look. */
  const work = (count: number, isGood: (index: number) => boolean, costUsd = 0.1): void => {
    for (let i = 0; i < count; i += 1) {
      const { sessionId } = choose({ words: 'Pay the invoice' })
      router.noteCost({ provider: 'anthropic', model: 'x', sessionId, costUsd })
      router.noteEnd(sessionId, { ended: 'done', steps: 3, ms: 1000 })
      router.noteVerdict(sessionId, isGood(i) ? 'met' : 'not-yet')
    }
  }

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-choice-'))
    lists = {}
    asked = []
    runs = 0
    vi.stubGlobal('fetch', async (url: string) => {
      const { host } = new URL(url)
      asked.push(url)
      if (lists[host] === undefined) throw new Error('This provider is away.')
      return Response.json(lists[host])
    })
    await boot()
  })
  afterEach(async () => {
    await kernel.shutdown()
    vi.unstubAllGlobals()
    rmSync(folder, { recursive: true, force: true })
  })

  it('asks each provider with a key once a day, and believes it before the catalog', async () => {
    mixed()
    lists['api.anthropic.com'] = { data: [
      { id: 'claude-opus-5-7', display_name: 'Claude Opus 5.7', max_input_tokens: 2_000_000, max_tokens: 128_000, capabilities: { image_input: { supported: false }, thinking: { supported: true } } },
      { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', max_input_tokens: 0, capabilities: null },
      { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5' },
    ] }
    const now = Date.now()
    await router.askForModels(now)
    expect(asked).toEqual(['https://api.anthropic.com/v1/models?limit=1000'])
    expect(llm.contextWindow('anthropic/claude-opus-5-7')).toBe(2_000_000)
    expect(llm.seesPictures('anthropic/claude-opus-5-7')).toBe(false)
    // What it left open comes from the catalog.
    expect(llm.contextWindow('anthropic/claude-opus-5-5')).toBe(1_000_000)
    expect(llm.seesPictures('anthropic/claude-opus-5-5')).toBe(true)
    expect(router.resolveRolePlan('architect').primaryRoute).toBe('anthropic/claude-opus-5-7')
    expect(router.resolveRolePlan('coder').primaryRoute).toBe('anthropic/claude-sonnet-5-5')
    // One that the owner named stays.
    router.setRoleRoute('architect', { primaryRoute: 'anthropic/claude-opus-5-5' })
    expect(router.resolveRolePlan('architect').primaryRoute).toBe('anthropic/claude-opus-5-5')

    await router.askForModels(now + HOUR)
    expect(asked).toHaveLength(1)
    // Another key can have other models, so then she asks at once.
    vault.setSecret('GROQ_API_KEY', 'one')
    lists['api.groq.com'] = { data: [{ id: 'm', context_window: 5000 }] }
    await router.askForModels(now + HOUR)
    vault.deleteSecret('GROQ_API_KEY')
    await router.askForModels(now + HOUR + 60_000)
    vault.setSecret('GROQ_API_KEY', 'two')
    await router.askForModels(now + HOUR + 120_000)
    expect(asked.filter(url => url.includes('groq'))).toHaveLength(2)
    vault.deleteSecret('GROQ_API_KEY')
    asked.splice(1)
    // It is away the next day. That changes nothing, and she asks again an hour later, not every minute.
    lists = {}
    await router.askForModels(now + DAY + 1000)
    await router.askForModels(now + DAY + 60_000)
    expect(asked).toHaveLength(2)
    await router.askForModels(now + DAY + HOUR + 1000)
    expect(asked).toHaveLength(3)
    expect(llm.contextWindow('anthropic/claude-opus-5-7')).toBe(2_000_000)
    expect((await llm.discoverProviderModels('anthropic', { force: true })).models).toHaveLength(3)

    // After a start it still counts, before anybody was asked.
    await kernel.shutdown()
    await boot()
    expect(llm.contextWindow('anthropic/claude-opus-5-7')).toBe(2_000_000)
    expect(router.resolveRolePlan('coordinator').fallbackRoute).toBe('anthropic/claude-opus-5-7')
  })

  it('says it when the account gets only an older version than the choice stands for', async () => {
    const told: string[] = []
    kernel.provide('pulse', { notify: async ({ body }: { body: string }) => { told.push(body) } })
    mixed()
    lists['api.anthropic.com'] = { data: [{ id: 'claude-opus-5-1' }, { id: 'claude-sonnet-5-6' }] }
    const now = Date.now()
    await router.askForModels(now)
    await router.askForModels(now + 2 * DAY)
    expect(router.resolveRolePlan('architect').primaryRoute).toBe('anthropic/claude-opus-5-1')
    expect(told).toEqual(['Anthropic doesn\'t offer the model claude-opus-5-5 to you. Until it does, claude-opus-5-1 answers.'])
  })

  it('asks soon after a key was added, and takes the price from a provider that tells it', async () => {
    lists['api.anthropic.com'] = { data: [{ id: 'claude-sonnet-5-5' }] }
    lists['openrouter.ai'] = { data: [
      { id: 'some/new-model', name: 'New', context_length: 64_000, architecture: { input_modalities: ['text', 'image'] }, pricing: { prompt: '0.000002', completion: '0.00001', input_cache_read: '0.0000005' } },
      { id: 'openrouter/auto', pricing: { prompt: '-1', completion: '-1' } },
    ] }
    const now = Date.now()
    await router.askForModels(now)
    expect(asked).toHaveLength(1)
    vault.setSecret('OPENROUTER_API_KEY', 'another')
    await router.askForModels(now + 60_000)
    expect(asked).toHaveLength(2)
    expect(llm.contextWindow('openrouter/some/new-model')).toBe(64_000)
    llm.setDriver('openrouter', async function* () {
      yield { type: 'usage', usage: { inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 200_000 } }
      yield { type: 'text-delta', delta: 'Hi' }
    })
    await llm.complete({ route: 'openrouter/some/new-model', messages: [{ role: 'user', content: 'Hi' }] })
    expect(router.dailySummary().totalCostUsd).toBeCloseTo(0.2 + 0.1 + 0.1, 6)
  })

  it('doesn\'t let an address of the owner\'s own make itself free, and forgets it when it is removed', async () => {
    lists['relay.example.test'] = { data: [{ id: 'm', context_length: 9000, pricing: { prompt: '0', completion: '0' } }] }
    router.upsertCustomProvider({ id: 'relay', name: 'Relay', protocol: 'openai', baseUrl: 'https://relay.example.test/v1', apiKeyEnv: 'ANTHROPIC_API_KEY', models: ['m'] })
    await llm.discoverProviderModels('relay')
    expect(llm.contextWindow('relay/m')).toBe(9000)
    llm.setDriver('relay', async function* () { yield { type: 'usage', usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0 } } })
    await llm.complete({ route: 'relay/m', messages: [] })
    expect(router.dailySummary().totalCostUsd).toBeGreaterThan(0)
    router.removeCustomProvider('relay')
    expect(llm.contextWindow('relay/m')).toBe(128_000)
  })

  it('uses a live cache write price both for the limit and for the final bill', async () => {
    lists['openrouter.ai'] = { data: [{
      id: 'some/model', context_length: 64_000,
      pricing: { prompt: '0.000002', completion: '0.00001', input_cache_write: '0.000007' },
    }] }
    vault.setSecret('OPENROUTER_API_KEY', 'another')
    await llm.discoverProviderModels('openrouter')
    let sent = 0
    const route = 'openrouter/some/model'
    vi.stubGlobal('fetch', async () => {
      sent += 1
      const usage = { prompt_tokens: 12_000, completion_tokens: 100, prompt_tokens_details: { cache_write_tokens: 10_000 } }
      const chunk = { choices: [{ delta: { content: 'Hi' }, finish_reason: 'stop' }], usage }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    })
    // This model could cost $0.448 for input plus $0.32 for output.
    router.setDailyBudget(0.55)
    await expect(llm.complete({ route, messages: [] })).rejects.toMatchObject({ code: 'MODEL_BUDGET_EXCEEDED' })
    expect(sent).toBe(0)
    router.setDailyBudget(1)
    await llm.complete({ route, messages: [] })
    expect(router.dailySummary()).toMatchObject({ totalInputTokens: 2000, totalCostUsd: 0.075, heldUsd: 0 })
  })

  it('tells versions of a model from its size, its date and its relatives', () => {
    expect(familyOf('claude-opus-5-6')).toEqual({ name: 'claude-opus-#', version: [5, 6] })
    expect(familyOf('anthropic/claude-opus-5.6')).toEqual({ name: 'anthropic/claude-opus-#', version: [5, 6] })
    expect(familyOf('claude-opus-5-6-20261221')?.name).toBe('claude-opus-#-20261221')
    expect(familyOf('gpt-6.2-astra')?.name).not.toBe(familyOf('gpt-6.2-astra-pro')?.name)
    expect(familyOf('mistral-medium-2604')).toBeUndefined()
    expect(familyOf('deepseek-flash')).toBeUndefined()
  })

  it('keeps fast and best apart where they are two versions of one model', async () => {
    vault.setSecret('XAI_API_KEY', 'a-key')
    lists['api.x.ai'] = { data: [{ id: 'grok-4.3' }, { id: 'grok-4.7' }, { id: 'grok-5' }] }
    await llm.discoverProviderModels('xai')
    expect(router.newestPair('xai/grok-4.3', 'xai/grok-4.7')).toEqual(['xai/grok-4.3', 'xai/grok-5'])
    expect(router.newestPair('xai/grok-4.7', 'xai/grok-4.3')).toEqual(['xai/grok-5', 'xai/grok-4.3'])
  })

  it('thinks as hard as the work asks, and doesn\'t change that within a conversation', () => {
    mixed()
    const now = Date.now()
    expect(choose({ kind: 'chat', role: 'coordinator', sessionId: 'talk' }, now)).toMatchObject({ route: 'anthropic/claude-sonnet-5-5', effort: 'medium', why: 'The usual one for this work.' })
    // A plan that comes into the same chat uses the same model, so it thinks as hard as that did.
    router.setRoleRoute('heartbeat-daemon', { primaryRoute: 'anthropic/claude-sonnet-5-5' })
    expect(choose({ kind: 'plan', role: 'heartbeat-daemon', sessionId: 'talk' }, now + 1).effort).toBe('medium')
    expect(choose({ kind: 'plan', role: 'heartbeat-daemon', sessionId: 'job:1' }, now + 1).effort).toBe('low')
    expect(choose({ kind: 'plan', role: 'heartbeat-daemon', sessionId: 'talk' }, now + 8 * HOUR).effort).toBe('low')
    // Hard work for a helper, and what the owner wants.
    expect(choose({ kind: 'helper', role: 'architect' }).effort).toBe('high')
    router.setRoleRoute('coordinator', { effort: 'low' })
    expect(choose({ kind: 'chat', role: 'coordinator', sessionId: 'talk' }, now + 2)).toMatchObject({ route: 'anthropic/claude-sonnet-5-5', effort: 'low' })
    router.setRoleRoute('coordinator', { effort: '' })
    expect(choose({ kind: 'chat', role: 'coordinator' }).effort).toBe('medium')
    expect(choose({ kind: 'chat', role: 'coordinator', route: 'anthropic/own' })).toMatchObject({ route: 'anthropic/own', why: 'You chose it for this chat.' })
  })

  it('gives her own small questions little thought, unless somebody says otherwise', async () => {
    const seen: LlmStreamRequest[] = []
    llm.setDriver('anthropic', async function* (_endpoint, request) { seen.push(request); yield { type: 'text-delta', delta: 'x' } })
    const ask = { route: 'anthropic/x', messages: [{ role: 'user' as const, content: 'Notes' }], purpose: 'auxiliary' as const }
    await llm.complete(ask)
    await llm.complete({ ...ask, reasoningEffort: 'high' })
    await llm.complete({ ...ask, purpose: 'interactive' })
    expect(seen.map(request => request.reasoningEffort)).toEqual(['low', 'high', undefined])
  })

  it('takes the strong model for the turn after one that fell short, but not in place of one that the owner named', () => {
    mixed()
    expect(choose({ kind: 'repair' })).toMatchObject({ route: 'anthropic/claude-opus-5-5', effort: 'high', why: 'A stronger one, because the last try fell short.' })
    router.setRoleRoute('coder', { primaryRoute: 'anthropic/claude-haiku-5-5' })
    expect(choose({ kind: 'repair' })).toMatchObject({ route: 'anthropic/claude-haiku-5-5', effort: 'high' })
  })

  it('writes one row for each piece of work, with what came of it', () => {
    mixed()
    const { sessionId } = choose()
    router.noteCost({ provider: 'anthropic', model: 'x', sessionId, costUsd: 0.25 })
    router.noteEnd(sessionId, { ended: 'done', steps: 4, ms: 900, route: 'anthropic/claude-opus-5-5' })
    // She is asked for her report in the same turn.
    choose({ sessionId })
    router.noteEnd(sessionId, { ended: 'done', steps: 1, ms: 100, route: 'anthropic/claude-opus-5-5' })
    router.noteVerdict(sessionId, 'not-yet')
    // The route is the one that answered.
    expect(router.recentRuns()).toMatchObject([{ kind: 'goal', route: 'anthropic/claude-opus-5-5', effort: 'medium', costUsd: 0.25, steps: 5, ms: 1000, ended: 'done', verdict: 'not-yet' }])

    const say = (words: string, isAgain = false): void => { choose({ kind: 'chat', role: 'coordinator', sessionId: 'talk', words, isAgain }); router.noteEnd('talk', { ended: 'done', steps: 1, ms: 1 }) }
    say('What is on today?')
    say('what is on today')
    say('And tomorrow?')
    say('And on Friday?', true)
    router.noteVerdict('talk', 'corrected')
    choose({ kind: 'chat', role: 'coordinator', sessionId: 'talk', words: 'Go' })
    router.noteEnd('talk', { ended: 'stopped', steps: 0, ms: 1, verdict: 'stopped' })
    expect(router.recentRuns(5).map(run => run.verdict).toReversed()).toEqual(['asked-again', 'went-on', 'asked-again', 'corrected', 'stopped'])
  })

  it('learns from the second look, never over the owner\'s own choice, and stops when they say so', async () => {
    mixed()
    let luck = 0.99
    await kernel.shutdown()
    await boot({ random: () => luck })
    work(60, index => index % 15 !== 0)
    expect(choose()).toMatchObject({ route: 'anthropic/claude-sonnet-5-5', effort: 'medium', why: 'The usual one for this work.' })
    luck = 0
    expect(choose()).toMatchObject({ effort: 'low', why: 'A rare try, to learn whether this one is enough.' })
    // Nothing is tried with money, messages or a deadline.
    for (const words of ['Pay the invoice', 'Send it to Ana', 'Ready by Friday', '明天之前写好', 'It is $40']) expect(choose({ words }).effort).toBe('medium')
    // In a chat silence proves little, so nothing cheaper is tried there.
    expect(choose({ kind: 'chat', role: 'coordinator' }).effort).toBe('medium')

    // The usual one gets worse.
    work(40, index => index % 2 === 0)
    luck = 0.99
    const strongest = { route: 'anthropic/claude-opus-5-5', effort: 'high', why: 'The strongest one, because the others fell short lately.' }
    expect(choose()).toMatchObject(strongest)
    router.setLearns(false)
    expect(choose()).toMatchObject({ route: 'anthropic/claude-sonnet-5-5', effort: 'medium' })
    router.setLearns(true)
    expect(choose()).toMatchObject(strongest)
    router.setRoleRoute('coder', { primaryRoute: 'anthropic/claude-sonnet-5-5' })
    expect(choose()).toMatchObject({ route: 'anthropic/claude-sonnet-5-5', effort: 'medium', why: 'You chose it for this work.' })
  })

  it('starts to learn after forty judged runs, and counts none that the owner broke off', async () => {
    mixed()
    await kernel.shutdown()
    await boot({ random: () => 0 })
    work(39, () => true)
    // Who puts a goal aside, or says that it is done, says nothing about the model.
    for (let i = 0; i < 10; i += 1) router.noteEnd(choose().sessionId, { ended: 'stopped', steps: 1, ms: 1, verdict: 'stopped' })
    expect(router.recentRuns(1)[0]?.verdict).toBe('stopped')
    expect(choose().why).toBe('The usual one for this work.')
    work(1, () => true)
    expect(choose()).toMatchObject({ effort: 'low', why: 'A rare try, to learn whether this one is enough.' })
  })

  it('ends a try in a chat as soon as it is about money', async () => {
    mixed()
    await kernel.shutdown()
    let luck = 0.99
    await boot({ random: () => luck })
    const say = (words: string, sessionId = 'talk') => {
      const choice = choose({ kind: 'chat', role: 'coordinator', sessionId, words })
      // The line broke each time, so none of these says anything about the model.
      router.noteEnd(sessionId, { ended: 'failed', steps: 1, ms: 1 })
      return choice
    }
    // The usual one gets worse until the strong one takes over. That costs more, so now and then the usual one gets another try.
    let isUsual = true
    for (let i = 0; isUsual && i < 100; i += 1) {
      const sessionId = `old:${i}`
      isUsual = choose({ kind: 'chat', role: 'coordinator', sessionId, words: 'Pay it' }).route === 'anthropic/claude-sonnet-5-5'
      router.noteCost({ provider: 'anthropic', model: 'x', sessionId, costUsd: 0.1 })
      router.noteEnd(sessionId, { ended: 'done', steps: 1, ms: 1 })
      if (isUsual) router.noteVerdict(sessionId, i < 40 ? 'went-on' : 'corrected')
    }
    expect(isUsual).toBe(false)
    luck = 0
    expect(say('Tell me a story')).toMatchObject({ route: 'anthropic/claude-sonnet-5-5', why: 'A rare try, to learn whether this one is enough.' })
    luck = 0.99
    expect(say('And another one').route).toBe('anthropic/claude-sonnet-5-5')
    expect(say('Now pay the invoice').route).toBe('anthropic/claude-opus-5-5')
  })

  it('asks again when another key takes the place of one, and forgets what an old address said', async () => {
    lists['api.anthropic.com'] = { data: [{ id: 'claude-sonnet-5-5' }] }
    lists['one.example.test'] = { data: [{ id: 'm', context_length: 9000 }] }
    const own = { id: 'relay', name: 'Relay', protocol: 'openai' as const, models: ['m'] }
    router.upsertCustomProvider({ ...own, baseUrl: 'https://one.example.test/v1', apiKeyEnv: 'ANTHROPIC_API_KEY' })
    const now = Date.now()
    await router.askForModels(now)
    expect(asked).toHaveLength(2)
    vault.setSecret('ANTHROPIC_API_KEY', 'another-key')
    await router.askForModels(now + 60_000)
    expect(asked).toHaveLength(4)
    await router.askForModels(now + 120_000)
    expect(asked).toHaveLength(4)
    expect(llm.contextWindow('relay/m')).toBe(9000)

    router.upsertCustomProvider({ ...own, baseUrl: 'https://two.example.test/v1', apiKeyEnv: 'ANTHROPIC_API_KEY' })
    expect(llm.contextWindow('relay/m')).toBe(32_768)
    await kernel.shutdown()
    await boot()
    expect(llm.contextWindow('relay/m')).toBe(32_768)
    await router.askForModels(now + 180_000)
    expect(asked.at(-1)).toBe('https://two.example.test/v1/models')
  })

  it('takes over the routes of an earlier version as chosen by hand, except those of the first day', async () => {
    await kernel.shutdown()
    const path = join(folder, 'router.sqlite')
    const db = new DatabaseSync(path)
    db.exec(`
      DROP TABLE role_routes;
      CREATE TABLE role_routes (role TEXT PRIMARY KEY, primary_route TEXT NOT NULL, fallback_route TEXT NOT NULL, priority TEXT NOT NULL DEFAULT 'balanced', updated_at INTEGER NOT NULL) STRICT;
      INSERT INTO role_routes VALUES ('coordinator', 'openai-codex/gpt-6.3-astra', 'xai/grok-4.7', 'balanced', 1), ('coder', 'anthropic/claude-sonnet-5-5', 'openai-codex/gpt-6.2-sol', 'balanced', 1);
    `)
    db.close()
    // Also when the first start was cut off in the middle of it.
    const prepare = DatabaseSync.prototype.prepare
    const cut = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.startsWith('UPDATE role_routes SET by_hand = 0')) throw new Error('The power went.')
      return prepare.call(this, sql)
    })
    await expect(boot()).rejects.toThrow('The power went.')
    cut.mockRestore()
    await boot()
    const routes = new Map(router.listRoleRoutes().map(entry => [entry.role, entry]))
    expect(routes.get('coordinator')).toMatchObject({ primaryRoute: 'openai-codex/gpt-6.3-astra', isByHand: true })
    expect(routes.get('coder')).toMatchObject({ isByHand: false })
    expect(router.hasUnsettledRoutes()).toBe(true)
  })

  it('learns across configured providers and extra work kinds while respecting inference privacy origins', async () => {
    await kernel.shutdown()
    await boot({ random: () => 0 })
    mixed()
    vault.setSecret('DEEPSEEK_API_KEY', 'ds-key')
    router.setRoleRoute('heartbeat-daemon', { primaryRoute: 'anthropic/claude-sonnet-5-5', fallbackRoute: 'deepseek/deepseek-flash', isByHand: false })
    for (let i = 0; i < 40; i += 1) {
      const sessionId = `plan-${i}`
      choose({ kind: 'plan', role: 'heartbeat-daemon', sessionId, words: 'Daily summary' })
      router.noteCost({ provider: 'anthropic', model: 'claude-sonnet-5-5', sessionId, costUsd: 0.08 })
      router.noteEnd(sessionId, { ended: 'done', steps: 1, ms: 800 })
      router.noteVerdict(sessionId, 'met')
    }
    const planChoice = choose({ kind: 'plan', role: 'heartbeat-daemon', sessionId: 'plan-next', words: 'Daily summary' })
    expect(planChoice).toMatchObject({ route: 'deepseek/deepseek-flash', why: 'A rare try, to learn whether this one is enough.' })
    // On goals, configured DeepSeek joins the candidate pool and is tried as a cheaper option.
    for (let i = 0; i < 40; i += 1) {
      const sessionId = `goal:g:turn:${i + 1}`
      choose({ kind: 'goal', role: 'coder', sessionId, words: 'Pay the invoice' })
      router.noteCost({ provider: 'anthropic', model: 'claude-sonnet-5-5', sessionId, costUsd: 0.12 })
      router.noteEnd(sessionId, { ended: 'done', steps: 2, ms: 1500 })
      router.noteVerdict(sessionId, 'met')
    }
    expect(choose({ kind: 'goal', role: 'coder', sessionId: 'goal:g:turn:99', words: 'Tidy the notes' }).route).toBe('deepseek/deepseek-flash')
    // Restricting origins excludes DeepSeek from automatic candidates immediately.
    kernel.require<SettingsStore>('settings').set('inferencePrivacy.v1', {
      restricted: true, origins: ['https://api.anthropic.com'], noAttachments: false, noToolResults: false,
    })
    expect(choose({ kind: 'goal', role: 'coder', sessionId: 'goal:g:turn:100', words: 'Tidy the notes' }).route).toBe('anthropic/claude-sonnet-5-5')
    const goalInsight = router.routingInsights().find(item => item.kind === 'goal')
    expect(goalInsight).toMatchObject({ kind: 'goal', ready: true, judged: 40 })
    expect(goalInsight?.arms.length).toBeGreaterThan(0)
  })
})
