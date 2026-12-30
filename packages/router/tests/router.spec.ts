import { afterEach, describe, expect, it, vi } from 'vitest'
import { NyxKernel, SettingsStore, ToolRegistry } from '@nyx-os/kernel'
import { LlmHttpError, NyxLlmService, saveInferencePolicy } from '../../llm/src/index.ts'
import {
  DEFAULT_ROLE_ROUTES,
  NyxRouterService,
  estimateUsageCostUsd,
  resolveModelPricing,
} from '../src/index.ts'

describe('@nyx-os/router', () => {
  let kernel: NyxKernel | undefined

  afterEach(async () => {
    if (kernel !== undefined) {
      await kernel.shutdown()
      kernel = undefined
    }
  })

  it.each([0, 1])('separates a preflight privacy denial from paid usage with a $%s budget', async dailyBudgetUsd => {
    kernel = new NyxKernel()
    const settings = new SettingsStore()
    kernel.provide('settings', settings)
    const llm = await kernel.mount(new NyxLlmService())
    const router = await kernel.mount(new NyxRouterService({ dbPath: ':memory:', dailyBudgetUsd }))
    const send = vi.fn(async () => new Response('Unexpected'))
    llm.setDynamicEndpointResolver('deepseek', model => ({
      provider: 'deepseek', model, baseUrl: 'https://example.org', apiKey: 'fixture', fetchFn: send,
    }))
    const usage = vi.fn()
    kernel.on('router:usage', usage)
    saveInferencePolicy(settings, { restricted: false, origins: [], noToolResults: false, noAttachments: true })
    await expect(llm.complete({ route: 'deepseek/deepseek-flash', messages: [{ role: 'user', content: 'Hi' }],
      sourceKinds: ['document'] })).rejects.toMatchObject({ code: 'MODEL_PRIVACY_BLOCKED', beforeTransport: true })
    expect(send).not.toHaveBeenCalled()
    expect(usage).not.toHaveBeenCalled()
    expect(router.dailySummary()).toMatchObject({ heldUsd: 0, totalCalls: 0, totalCostUsd: 0 })
    expect(router.modelActivity().attempts).toContainEqual(expect.objectContaining({ blocked: true, kinds: ['document', 'text'] }))
  })

  it('prices the whole request at the documented threshold, including reads and cache writes', () => {
    const astra = resolveModelPricing('openai', 'gpt-6.3-astra')
    expect(estimateUsageCostUsd(astra, 271_990, 20, 5, 5)).toBeCloseTo((271_990 * 8 + 20 * 40 + 5 * 0.4 + 5 * 10) / 1e6, 10)
    expect(estimateUsageCostUsd(astra, 271_990, 20, 5, 6)).toBeCloseTo((271_990 * 16 + 20 * 60 + 5 * 0.8 + 6 * 20) / 1e6, 10)
    const grok = resolveModelPricing('xai', 'grok-4.7')
    expect(estimateUsageCostUsd(grok, 199_999, 1, 0)).toBeCloseTo((199_999 * 2 + 6) / 1e6, 10)
    expect(estimateUsageCostUsd(grok, 199_999, 1, 1)).toBeCloseTo((199_999 * 4 + 12 + 1) / 1e6, 10)
    const haiku = resolveModelPricing('anthropic', 'claude-haiku-5-5')
    expect(estimateUsageCostUsd(haiku, 0, 10, 100_000)).toBeCloseTo(0.001005, 10)
    expect(estimateUsageCostUsd(haiku, 0, 10, 100_001)).toBeCloseTo(0.00502505, 10)
  })

  it('counts what the model read again at its own price, and starts the day at midnight where the owner lives', async () => {
    kernel = new NyxKernel()
    kernel.provide('agent', { name: 'agent', ownerTimeZone: () => 'America/Chicago' } as never)
    const llm = await kernel.mount(new NyxLlmService())
    const router = await kernel.mount(new NyxRouterService({ dbPath: ':memory:', dailyBudgetUsd: 1 }))
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-25T02:30:00Z') })
    try {
      // DeepSeek counts all that it read, and beside it how much of that it knew already.
      const sse = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1_000_000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 900_000 } } })}\n\ndata: [DONE]\n\n`
      vi.stubEnv('DEEPSEEK_API_KEY', 'a-key')
      vi.stubGlobal('fetch', async () => new Response(sse, { headers: { 'content-type': 'text/event-stream' } }))
      await llm.complete({ route: 'deepseek/deepseek-flash', messages: [{ role: 'user', content: 'Hi' }] })
      const today = router.dailySummary()
      expect(today).toMatchObject({ day: '2026-12-24', totalInputTokens: 100_000, totalCacheReadTokens: 900_000 })
      expect(today.totalCostUsd).toBeCloseTo(0.1 * 0.3 + 0.9 * 0.006, 5)
      vi.setSystemTime(new Date('2026-12-25T06:01:00Z'))
      expect(router.dailySummary()).toMatchObject({ day: '2026-12-25', totalCostUsd: 0 })
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
    }
  })

  it('counts an answer that was stopped in the middle, and what the model had read before at its own price', async () => {
    kernel = new NyxKernel()
    const llm = await kernel.mount(new NyxLlmService())
    const router = await kernel.mount(new NyxRouterService({ dbPath: ':memory:' }))
    llm.setDriver('deepseek', async function* () {
      yield { type: 'text-delta', delta: 'x'.repeat(400) }
      yield { type: 'text-delta', delta: 'never read' }
    })
    const first = { role: 'user', content: 'y'.repeat(40_000) } as const
    const ask = async (messages: Parameters<typeof llm.stream>[0]['messages']): Promise<void> => {
      for await (const _event of llm.stream({ route: 'deepseek/deepseek-flash', messages })) break
    }
    await ask([first])
    const one = router.dailySummary()
    expect(one.totalOutputTokens).toBe(100)
    expect(one.totalCacheReadTokens).toBe(0)
    expect(one.totalInputTokens).toBeGreaterThan(10_000)
    await ask([first, { role: 'assistant', content: 'Go on.' }, { role: 'user', content: 'And?' }])
    const two = router.dailySummary()
    expect(two.totalInputTokens - one.totalInputTokens).toBeLessThan(100)
    expect(two.totalCacheReadTokens).toBeGreaterThan(10_000)
  })

  it('bills a private trial without chat context and never cools the live provider on rejected credentials', async () => {
    kernel = new NyxKernel()
    const llm = await kernel.mount(new NyxLlmService())
    const router = await kernel.mount(new NyxRouterService({ dbPath: ':memory:', dailyBudgetUsd: 2 }))
    kernel.intercept('llm:stream', async () => { throw new Error('A trial must not borrow chat state.') })
    let body = ''
    let heldAtSend = 0
    const route = 'deepseek/deepseek-flash'
    const result = await llm.tryRoute(route, { endpoint: {
      provider: 'deepseek', model: 'deepseek-flash', apiKey: 'private-key', baseUrl: 'https://model.invalid',
      fetchFn: async (_url, options) => {
        heldAtSend = router.dailySummary().heldUsd
        body = String(options?.body)
        return new Response('rate limit', { status: 429 })
      },
    } })
    expect(result).toMatchObject({ works: false, problem: { kind: 'busy' } })
    expect(JSON.parse(body)).toMatchObject({ messages: [{ role: 'user', content: 'Say in one short, friendly sentence that you are ready.' }], max_tokens: 8256 })
    expect(body).not.toContain('private-key')
    expect(llm.problemOf(route)).toBeUndefined()
    expect(router.listActiveCooldowns()).toEqual([])
    expect(heldAtSend).toBeGreaterThan(0)
    expect(router.dailySummary().heldUsd).toBe(heldAtSend)
  })

  it('tracks uncapped tasks without requiring a known price, reserving money or changing retries', async () => {
    kernel = new NyxKernel()
    const goal = { id: 'one', limitUsd: 0, usedUsd: 0 }
    kernel.provide('goals', { name: 'goals', get: () => goal } as never)
    const llm = await kernel.mount(new NyxLlmService())
    const router = await kernel.mount(new NyxRouterService({ dbPath: ':memory:' }))
    const sessionId = 'goal:one:turn:1'
    const usage = vi.fn()
    kernel.on('router:usage', usage)
    expect(router.hasHardLimit(sessionId)).toBe(false)
    llm.setDriver('deepseek', async function* (_endpoint, req) {
      expect(req.maxRetries).toBe(2)
      expect(req.maxBilledOutputTokens).toBeUndefined()
      expect(router.dailySummary().heldUsd).toBe(0)
      yield { type: 'text-delta', delta: 'Hi' }
      yield { type: 'usage', usage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 0 } }
      yield { type: 'done', routeUsed: req.route, stopReason: 'end_turn' }
    })
    const ask = { route: 'deepseek/unknown', messages: [], sessionId, maxRetries: 2 }
    await llm.complete(ask)
    await llm.complete({ ...ask, route: 'deepseek/deepseek-flash' })
    router.noteCost({ provider: 'coding', model: 'custom', sessionId, costUsd: 0.25 })
    const total = router.dailySummary()
    expect(total.totalCalls).toBe(3)
    expect(total.totalCostUsd).toBeGreaterThan(0.25)
    expect(usage).toHaveBeenCalledTimes(3)
    expect(router.goalSpend(goal.id).chargedUsd).toBeCloseTo(total.totalCostUsd, 10)
    goal.limitUsd = 0.1
    expect(router.hasHardLimit(sessionId)).toBe(true)
    await expect(llm.complete(ask)).rejects.toMatchObject({ code: 'MODEL_PRICE_UNKNOWN' })
    await expect(llm.complete({ ...ask, route: 'deepseek/deepseek-flash' })).rejects.toMatchObject({ code: 'GOAL_BUDGET_EXCEEDED' })
  })

  it('enforces the daily limit independently of an uncapped task', async () => {
    kernel = new NyxKernel()
    kernel.provide('goals', { name: 'goals', get: (id: string) => ({ id, limitUsd: 0, usedUsd: 0 }) } as never)
    const llm = await kernel.mount(new NyxLlmService())
    const router = await kernel.mount(new NyxRouterService({ dbPath: ':memory:', dailyBudgetUsd: 1 }))
    const ask = { route: 'deepseek/deepseek-flash', messages: [], sessionId: 'goal:one:turn:1:sub:two' }
    expect(router.hasHardLimit(ask.sessionId)).toBe(true)
    llm.setDriver('deepseek', async function* () {
      expect(router.dailySummary().heldUsd).toBeGreaterThan(0)
      yield { type: 'text-delta', delta: 'Hi' }
      yield { type: 'usage', usage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 0 } }
      yield { type: 'done', routeUsed: ask.route, stopReason: 'end_turn' }
    })
    await expect(llm.complete({ ...ask, route: 'deepseek/unknown' })).rejects.toMatchObject({ code: 'MODEL_PRICE_UNKNOWN' })
    await llm.complete(ask)
    const { chargedUsd, heldUsd } = router.goalSpend('one')
    expect(heldUsd).toBe(0)
    expect(chargedUsd).toBeGreaterThan(0)
    expect(chargedUsd).toBeCloseTo(router.dailySummary().totalCostUsd, 10)
    router.setDailyBudget(chargedUsd)
    await expect(llm.complete(ask)).rejects.toMatchObject({ code: 'MODEL_BUDGET_EXCEEDED' })
    expect(router.dailySummary().totalCalls).toBe(1)
    router.setDailyBudget(0)
    expect(router.hasHardLimit(ask.sessionId)).toBe(false)
  })

  it('does not mistake an unavailable task policy for an uncapped task', async () => {
    kernel = new NyxKernel()
    const llm = await kernel.mount(new NyxLlmService())
    const router = await kernel.mount(new NyxRouterService({ dbPath: ':memory:' }))
    const ask = { route: 'deepseek/deepseek-flash', messages: [], sessionId: 'goal:missing:turn:1' }
    const denied = async (): Promise<void> => {
      expect(router.hasHardLimit(ask.sessionId)).toBe(true)
      await expect(llm.complete(ask)).rejects.toMatchObject({ code: 'GOAL_BUDGET_EXCEEDED' })
      expect(router.dailySummary().totalCalls).toBe(0)
    }
    await denied()
    const get = vi.fn()
    kernel.provide('goals', { name: 'goals', get } as never)
    await denied()
    get.mockImplementation(() => { throw new Error('Unavailable') })
    await denied()
    get.mockReturnValue({ id: 'missing', usedUsd: 0, limitUsd: Number.NaN })
    await denied()
  })

  it('shares one allowance across a goal turn, its helpers, checks and retries before any answer arrives', async () => {
    kernel = new NyxKernel()
    kernel.provide('goals', { name: 'goals', get: (id: string) => ({ id, limitUsd: 0.5, usedUsd: 0 }) } as never)
    const llm = await kernel.mount(new NyxLlmService())
    const router = await kernel.mount(new NyxRouterService({ dbPath: ':memory:' }))
    let calls = 0
    const route = 'deepseek/deepseek-flash'
    llm.setDriver('deepseek', async function* () {
      calls += 1
      yield { type: 'text-delta', delta: 'Hi' }
      yield { type: 'usage', usage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 0 } }
      yield { type: 'done', routeUsed: route, stopReason: 'end_turn' }
    })
    const one = llm.stream({ route, messages: [], sessionId: 'goal:one:turn:1' })
    await one.next()
    const blocked = await Promise.allSettled(['turn:1:sub:one', 'check:1', 'turn:2'].map(end => llm.complete({ route, messages: [], sessionId: `goal:one:${end}` })))
    expect(blocked).toEqual(Array.from({ length: 3 }, () => ({ status: 'rejected', reason: expect.objectContaining({ code: 'GOAL_BUDGET_EXCEEDED' }) })))
    expect(calls).toBe(1)
    for await (const _ of one) { /* finish */ }
    expect(router.goalSpend('one').heldUsd).toBe(0)
    expect(router.goalSpend('one').chargedUsd).toBeGreaterThan(0)
    await llm.complete({ route, messages: [], sessionId: 'goal:one:check:1' })
    expect(calls).toBe(2)
  })

  it('reserves the long-context ceiling even when a live price lists only the base rates', async () => {
    kernel = new NyxKernel()
    const llm = await kernel.mount(new NyxLlmService())
    await kernel.mount(new NyxRouterService({ dbPath: ':memory:', dailyBudgetUsd: 1.5 }))
    llm.knowModels('xai', [{ id: 'grok-4.7', inputPerMillion: 2, outputPerMillion: 6 }], Date.now())
    let sent = false
    llm.setDriver('xai', async function* () { sent = true; yield { type: 'text-delta', delta: 'x' } })
    await expect(llm.complete({ route: 'xai/grok-4.7', messages: [] })).rejects.toMatchObject({ code: 'MODEL_BUDGET_EXCEEDED' })
    expect(sent).toBe(false)
  })

  it('reserves before sending and keeps an interrupted bill across competing turns', async () => {
    kernel = new NyxKernel()
    const llm = await kernel.mount(new NyxLlmService())
    const router = await kernel.mount(new NyxRouterService({ dbPath: ':memory:', dailyBudgetUsd: 0.55 }))
    let sent = 0
    llm.setDriver('deepseek', async function* (_endpoint, request) {
      sent += 1
      expect(request.maxRetries).toBe(0)
      expect(request.maxBilledOutputTokens).toBeGreaterThan(0)
      yield { type: 'text-delta', delta: 'x' }
    })
    const ask = { route: 'deepseek/deepseek-flash', messages: [] }
    const first = llm.stream(ask)[Symbol.asyncIterator]()
    await first.next()
    const held = router.dailySummary().heldUsd
    expect(held).toBeGreaterThan(0.275)
    await expect(llm.complete(ask)).rejects.toMatchObject({ code: 'MODEL_BUDGET_EXCEEDED' })
    await first.return?.()
    expect(router.dailySummary().heldUsd).toBe(held)
    await expect(llm.complete({ ...ask, route: 'deepseek/unknown' })).rejects.toMatchObject({ code: 'MODEL_PRICE_UNKNOWN' })
    expect(sent).toBe(1)
  })

  it('stops at the daily limit, but not a plan with a flat rate, and leaves a provider alone after too many requests', async () => {
    kernel = new NyxKernel()
    const tools = new ToolRegistry(kernel)
    kernel.provide('tools', tools)

    const llm = await kernel.mount(new NyxLlmService())
    const router = await kernel.mount(new NyxRouterService({
      dbPath: ':memory:',
      dailyBudgetUsd: 0.001,
    }))
    expect(tools.list().length).toBe(4)
    expect(router.listRoleRoutes()).toHaveLength(DEFAULT_ROLE_ROUTES.length)

    for (const provider of ['kimi-code', 'anthropic']) {
      llm.setDriver(provider, async function* (_endpoint, { route }) {
        yield { type: 'usage', usage: { inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 0 } }
        yield { type: 'text-delta', delta: 'hello' }
        yield { type: 'done', stopReason: 'end_turn', routeUsed: route }
      })
    }
    const say = async (route: string): Promise<string> => (await llm.complete({ route, messages: [{ role: 'user', content: 'hi' }] })).text
    expect(await say('kimi-code/kimi-k3.1-pro')).toBe('hello')
    expect(router.dailySummary()).toMatchObject({ totalCostUsd: 0, totalCalls: 1 })
    await expect(say('anthropic/claude-opus-5-5')).rejects.toThrow(/limit for the AI model is used up/)
    expect(router.dailySummary()).toMatchObject({ totalCostUsd: 0, totalCalls: 1, heldUsd: 0 })
    expect(await say('kimi-code/kimi-k3.1-pro')).toBe('hello')
    router.setDailyBudget(0)

    // The price is that of the model that answered.
    llm.setDriver('anthropic', async function* () {
      yield { type: 'usage', usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0 } }
      yield { type: 'done', stopReason: 'end_turn', routeUsed: 'anthropic/claude-sonnet-5-6' }
    })
    await say('anthropic/claude-fable-5-2')
    expect(router.dailySummary().models.filter(row => /fable|sonnet/.test(row.model)).map(({ model, costUsd }) => [model, costUsd])).toEqual([['claude-sonnet-5-6', 2]])

    llm.setDriver('openai-codex', async function* () {
      yield* []
      throw new LlmHttpError('openai-codex', 'gpt-6.2-astra', 429, 'rate limit')
    })
    llm.setDriver('google', async function* () {
      yield { type: 'text-delta', delta: 'from-gemini' }
      yield { type: 'done', stopReason: 'stop', routeUsed: 'google/gemini-4-neon' }
    })
    const failover = await llm.complete({
      route: 'openai-codex/gpt-6.2-astra',
      fallbackRoute: 'google/gemini-4-neon',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'test' }],
    })
    expect(failover.text).toBe('from-gemini')
    expect(router.listActiveCooldowns().some(c => c.providerOrRoute === 'openai-codex')).toBe(true)

    const updated = router.setRoleRoute('coder', { primaryRoute: 'google/gemini-4-neon' })
    expect(updated.primaryRoute).toBe('google/gemini-4-neon')
    expect(updated.fallbackRoute).toBe(updated.primaryRoute)
    expect(router.resolveRolePlan('coder').fallbackRoute).toBe(updated.primaryRoute)
    expect(router.resolveRolePlan('vision-gui').cooledDownFallback).toBe(true)
    expect(router.resolveRolePlan('vision-gui').primaryRoute).toBe('google/gemini-4-neon')
  })

  it('skips a route and its substitute when both rest, knows the prices, and keeps profiles', async () => {
    kernel = new NyxKernel()
    const llm = await kernel.mount(new NyxLlmService())
    const router = await kernel.mount(new NyxRouterService({
      dbPath: ':memory:',
    }))

    expect(resolveModelPricing('glm-coding', 'glm-5.4').inputPerMillion).toBe(0)
    expect(resolveModelPricing('deepseek', 'deepseek-v4-pro').inputPerMillion).toBe(1.32)

    expect(resolveModelPricing('anthropic', 'claude-opus-5-6')).toMatchObject({ inputPerMillion: 4, outputPerMillion: 20 })
    // One that nobody knows costs as much as the most expensive of its provider. Variants and dates are the same model.
    expect(resolveModelPricing('anthropic', 'claude-opus-5-7')).toMatchObject({ inputPerMillion: 8, outputPerMillion: 40 })
    expect(resolveModelPricing('openrouter', 'anthropic/claude-sonnet-5.6')).toMatchObject({ inputPerMillion: 2 })
    expect(resolveModelPricing('openrouter', 'deepseek/deepseek-v4.1-flash-1301')).toMatchObject({ inputPerMillion: 0.15 })
    // OpenAI's own list has each model a second time, with its date.
    expect(resolveModelPricing('openai', 'gpt-6-luna-2026-09-22')).toMatchObject({ inputPerMillion: 0.1 })
    expect(resolveModelPricing('anthropic', 'claude-haiku-5-5-20261007')).toMatchObject({ inputPerMillion: 0.1 })
    expect(resolveModelPricing('moonshot', 'kimi-k3.2-flash')).toMatchObject({ inputPerMillion: 4 })
    expect(resolveModelPricing('openai', 'gpt-6-cyber')).toMatchObject({ inputPerMillion: 20 })
    expect(resolveModelPricing('openrouter', 'some/model:free').inputPerMillion).toBe(0)
    expect(resolveModelPricing('stepfun', 'step-9').inputPerMillion).toBe(0)
    expect(resolveModelPricing('my-own-server', 'my-model')).toMatchObject({ inputPerMillion: 1, outputPerMillion: 3 })

    const rule = resolveModelPricing('anthropic', 'claude-opus-5-5')
    const baseCost = estimateUsageCostUsd(rule, 1_000_000, 0, 0, 0)
    const writeCost = estimateUsageCostUsd(rule, 0, 0, 0, 1_000_000)
    expect(rule.cacheWritePerMillion).toBe(5)
    expect(writeCost).toBe(5)
    expect(estimateUsageCostUsd({ ...rule, cacheWritePerMillion: 0 }, 0, 0, 0, 1_000_000)).toBe(0)
    const noWritePrice = { pattern: 'custom', inputPerMillion: baseCost, outputPerMillion: 0, cacheReadPerMillion: 0 }
    expect(estimateUsageCostUsd(noWritePrice, 0, 0, 0, 1_000_000)).toBeCloseTo(baseCost * 1.25, 5)

    router.setRoleRoute('architect', {
      primaryRoute: 'anthropic/claude-opus-5-5',
      fallbackRoute: 'google/gemini-4-neon',
    })
    router.markRouteCooldown('anthropic', 60_000, '429')
    router.markRouteCooldown('google', 60_000, '429')

    expect(router.resolveRolePlan('architect')).toMatchObject({
      primaryRoute: 'anthropic/claude-opus-5-5', fallbackRoute: 'anthropic/claude-opus-5-5',
    })
    router.setRoleRoute('architect', { isByHand: false })
    const plan = router.resolveRolePlan('architect')
    expect(plan.cooledDownFallback).toBe(true)
    expect(plan.primaryRoute.startsWith('anthropic/')).toBe(false)
    expect(plan.primaryRoute.startsWith('google/')).toBe(false)
    expect(plan.fallbackRoute).not.toBe(plan.primaryRoute)

    // Built-in + custom routing profiles
    const applied = router.applyRoutingProfile('deepseek-sovereign')
    expect(applied.roles.find(r => r.role === 'coordinator')?.primaryRoute).toBe('deepseek/deepseek-flash')
    const savedProfile = router.saveCurrentRoutingProfile({ name: 'My Snapshot', description: 'test' })
    expect(router.listRoutingProfiles().some(p => p.id === savedProfile.id)).toBe(true)

    // Custom provider persisted and synced into NyxLlmService
    router.upsertCustomProvider({
      id: 'private-relay',
      name: 'Private Relay',
      protocol: 'openai',
      baseUrl: 'https://relay.example.test/v1',
      models: ['custom-v1'],
      flatRatePlan: true,
    })
    expect(llm.listCustomProviders().some(p => p.id === 'private-relay')).toBe(true)
    expect(router.removeCustomProvider('private-relay')).toBe(true)
    expect(llm.listCustomProviders().some(p => p.id === 'private-relay')).toBe(false)
  })

  it('automatically routes roles to DEEPSEEK_API_KEY when it is the only configured provider', async () => {
    const { CredentialsVault } = await import('@nyx-os/kernel')
    kernel = new NyxKernel()
    const vault = new CredentialsVault({
      homeDir: '/tmp/nyx-router-cred-only-none',
      env: { DEEPSEEK_API_KEY: 'sk-ds-only' },
    })
    kernel.provide('vault', vault)
    await kernel.mount(new NyxLlmService())
    const router = await kernel.mount(new NyxRouterService({
      dbPath: ':memory:',
    }))

    const coord = router.resolveRolePlan('coordinator')
    expect(coord.cooledDownFallback).toBe(true)
    expect(coord.primaryRoute.startsWith('deepseek/')).toBe(true)
    expect(coord.fallbackRoute.startsWith('deepseek/')).toBe(true)
    // Hard work gets the stronger of the two, or the turn after one that fell short would run on the same model again.
    expect(router.resolveRolePlan('architect').primaryRoute).toBe('deepseek/deepseek-v4-pro')
  })

  it('leads away from a model on the owner\'s computer, also in setups that were saved', async () => {
    const { ModelUsageLedger } = await import('../src/index.ts')
    const { DatabaseSync } = await import('node:sqlite')
    const { mkdtempSync, rmSync } = await import('node:fs')
    const folder = mkdtempSync(`${(await import('node:os')).tmpdir()}/nyx-router-`)
    const path = `${folder}/router.sqlite`
    const routes = (ledger: InstanceType<typeof ModelUsageLedger>): Record<string, unknown> => Object.fromEntries(ledger.listRoleRoutes().map(({ role, primaryRoute, fallbackRoute, priority }) => [role, [primaryRoute, fallbackRoute, priority]]))
    try {
      new ModelUsageLedger(path).close()
      const db = new DatabaseSync(path)
      const set = db.prepare('INSERT OR REPLACE INTO role_routes (role, primary_route, fallback_route, priority, updated_at) VALUES (?, ?, ?, ?, 1)')
      set.run('coordinator', 'deepseek/deepseek-flash', 'deepseek/deepseek-v4-pro', 'cost')
      set.run('companion', 'pc-gpu/qwen4-32b', 'pc-gpu/qwen4-32b', 'sovereign-local')
      set.run('coder', 'pc-gpu/qwen4-32b', 'zai/glm-5.4', 'pc-gpu-preferred')
      set.run('private-local', 'pc-gpu/qwen4-32b', 'pc-gpu/qwen4-32b', 'sovereign-local')
      db.prepare("INSERT INTO routing_profiles (id, name, roles_json, updated_at) VALUES ('mine', 'Mine', ?, 1)").run(JSON.stringify({ coordinator: { primaryRoute: 'pc-gpu/a', fallbackRoute: 'xai/grok-4.7', priority: 'pc-gpu-preferred' }, 'private-local': { primaryRoute: 'pc-gpu/a', fallbackRoute: 'pc-gpu/a', priority: 'sovereign-local' } }))
      db.close()
      const ledger = new ModelUsageLedger(path)
      const now = routes(ledger)
      expect(now.coordinator).toEqual(['deepseek/deepseek-flash', 'deepseek/deepseek-v4-pro', 'cost'])
      expect(now.companion).toEqual(['deepseek/deepseek-flash', 'anthropic/claude-sonnet-5-6', 'balanced'])
      expect(now.coder).toEqual(['zai/glm-5.4', 'zai/glm-5.4', 'balanced'])
      expect(Object.keys(now)).not.toContain('private-local')
      ledger.applyRoutingProfile('mine')
      expect(routes(ledger)).toEqual({ ...now, coordinator: ['xai/grok-4.7', 'xai/grok-4.7', 'balanced'] })
      expect(JSON.stringify(ledger.listRoutingProfiles())).not.toMatch(/pc-gpu|private-local|sovereign-local/)
      ledger.close()
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})
