import { afterEach, describe, expect, it, vi } from 'vitest'
import { NyxKernel, ToolRegistry } from '@nyx-os/kernel'
import { LlmHttpError, NyxLlmService } from '@nyx-os/llm'
import {
  DEFAULT_ROLE_ROUTES,
  NyxRouterService,
  estimateUsageCostUsd,
  isSubscriptionCovered,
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

  it('counts what the model read again at its own price, and starts the day at midnight where the owner lives', async () => {
    kernel = new NyxKernel()
    kernel.provide('agent', { name: 'agent', ownerTimeZone: () => 'America/Chicago' } as never)
    const llm = await kernel.mount(new NyxLlmService())
    const router = await kernel.mount(new NyxRouterService({ dbPath: ':memory:', dailyBudgetUsd: 1, subscriptions: [] }))
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-25T02:30:00Z') })
    try {
      // DeepSeek counts all that it read, and beside it how much of that it knew already.
      const sse = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1_000_000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 900_000 } } })}\n\ndata: [DONE]\n\n`
      vi.stubEnv('DEEPSEEK_API_KEY', 'a-key')
      vi.stubGlobal('fetch', async () => new Response(sse, { headers: { 'content-type': 'text/event-stream' } }))
      await llm.complete({ route: 'deepseek/deepseek-flash', messages: [{ role: 'user', content: 'Hi' }] })
      const today = router.dailySummary()
      expect(today).toMatchObject({ day: '2026-12-24', totalInputTokens: 100_000, totalCacheReadTokens: 900_000 })
      expect(today.totalCostUsd).toBeCloseTo(0.1 * 0.15 + 0.9 * 0.003, 5)
      vi.setSystemTime(new Date('2026-12-25T06:01:00Z'))
      expect(router.dailySummary()).toMatchObject({ day: '2026-12-25', totalCostUsd: 0 })
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
    }
  })

  it('tracks $0 subscription savings, enforces budget, cools down 429s, and persists Declarative Model Role Matrix', async () => {
    kernel = new NyxKernel()
    const tools = new ToolRegistry(kernel)
    kernel.provide('tools', tools)

    const llm = await kernel.mount(new NyxLlmService())
    const router = await kernel.mount(new NyxRouterService({
      dbPath: ':memory:',
      dailyBudgetUsd: 0.001,
      subscriptions: ['claude-max', 'chatgpt-pro', 'gemini-ultra', 'x-premium'],
    }))
    expect(tools.list().length).toBe(7)
    expect(router.listRoleRoutes()).toHaveLength(DEFAULT_ROLE_ROUTES.length)

    llm.setDriver('anthropic', async function* () {
      yield { type: 'usage', usage: { inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 0 } }
      yield { type: 'text-delta', delta: 'hello' }
      yield { type: 'done', stopReason: 'end_turn', routeUsed: 'anthropic/claude-opus-5-5' }
    })
    const out = await llm.complete({
      route: 'anthropic/claude-opus-5-5',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(out.text).toBe('hello')
    const sum = router.dailySummary()
    expect(sum.totalCostUsd).toBe(0)
    expect(sum.subscriptionSavedUsd).toBeGreaterThan(0)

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
    expect(router.resolveRolePlan('vision-gui').cooledDownFallback).toBe(true)
    expect(router.resolveRolePlan('vision-gui').primaryRoute).toBe('google/gemini-4-neon')

    const arm = router.recordFeedback('anthropic/claude-opus-5-5', 0.95, 120)
    expect(arm.pulls).toBe(1)
    expect(router.selectBanditRoute(['anthropic/claude-opus-5-5', 'google/gemini-4-neon']).selectedRoute)
      .toBe('google/gemini-4-neon')
  })

  it('skips both cooled-down primary and fallback crowns, covers openai alias, prices cacheWriteTokens & Magpie $0, and manages profiles', async () => {
    kernel = new NyxKernel()
    const llm = await kernel.mount(new NyxLlmService())
    const router = await kernel.mount(new NyxRouterService({
      dbPath: ':memory:',
      subscriptions: ['claude-max', 'chatgpt-pro', 'gemini-ultra', 'x-premium', 'magpie-pool'],
    }))

    expect(isSubscriptionCovered('openai', 'gpt-6.2-astra', ['chatgpt-pro'])).toBe(true)
    expect(resolveModelPricing('magpie', 'claude/claude-opus-5-5').inputPerMillion).toBe(0)
    expect(resolveModelPricing('deepseek', 'deepseek-v4-pro').inputPerMillion).toBe(0.66)

    const rule = resolveModelPricing('anthropic', 'claude-opus-5-5')
    const baseCost = estimateUsageCostUsd(rule, 1_000_000, 0, 0, 0)
    const writeCost = estimateUsageCostUsd(rule, 0, 0, 0, 1_000_000)
    expect(writeCost).toBeCloseTo(baseCost * 1.25, 5)

    router.setRoleRoute('architect', {
      primaryRoute: 'anthropic/claude-opus-5-5',
      fallbackRoute: 'google/gemini-4-neon',
    })
    router.markRouteCooldown('anthropic', 60_000, '429')
    router.markRouteCooldown('google', 60_000, '429')

    const plan = router.resolveRolePlan('architect')
    expect(plan.cooledDownFallback).toBe(true)
    expect(plan.primaryRoute.startsWith('anthropic/')).toBe(false)
    expect(plan.primaryRoute.startsWith('google/')).toBe(false)
    expect(plan.fallbackRoute).not.toBe(plan.primaryRoute)

    // Built-in + custom routing profiles
    const applied = router.applyRoutingProfile('magpie-pool')
    expect(applied.roles.find(r => r.role === 'coordinator')?.primaryRoute).toBe('magpie/group/smart')
    const savedProfile = router.saveCurrentRoutingProfile({ name: 'My Snapshot', description: 'test' })
    expect(router.listRoutingProfiles().some(p => p.id === savedProfile.id)).toBe(true)
    expect(router.deleteRoutingProfile(savedProfile.id)).toBe(true)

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
      subscriptions: ['claude-max', 'chatgpt-pro', 'gemini-ultra', 'x-premium'],
    }))

    const coord = router.resolveRolePlan('coordinator')
    expect(coord.cooledDownFallback).toBe(true)
    expect(coord.primaryRoute.startsWith('deepseek/')).toBe(true)
    expect(coord.fallbackRoute.startsWith('deepseek/')).toBe(true)
  })
})
