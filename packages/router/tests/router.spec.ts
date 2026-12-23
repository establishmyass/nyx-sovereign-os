import { afterEach, describe, expect, it } from 'vitest'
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
    expect(tools.list().length).toBe(6)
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
      throw new LlmHttpError('openai-codex', 'gpt-6.3-astra', 429, 'rate limit')
    })
    llm.setDriver('google', async function* () {
      yield { type: 'text-delta', delta: 'from-gemini' }
      yield { type: 'done', stopReason: 'stop', routeUsed: 'google/gemini-4-carbon' }
    })
    const failover = await llm.complete({
      route: 'openai-codex/gpt-6.3-astra',
      fallbackRoute: 'google/gemini-4-carbon',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'test' }],
    })
    expect(failover.text).toBe('from-gemini')
    expect(router.listActiveCooldowns().some(c => c.providerOrRoute === 'openai-codex')).toBe(true)

    const updated = router.setRoleRoute('coder', { primaryRoute: 'google/gemini-4-carbon' })
    expect(updated.primaryRoute).toBe('google/gemini-4-carbon')
    expect(router.resolveRolePlan('vision-gui').cooledDownFallback).toBe(true)
    expect(router.resolveRolePlan('vision-gui').primaryRoute).toBe('google/gemini-4-carbon')

    const arm = router.recordFeedback('anthropic/claude-opus-5-5', 0.95, 120)
    expect(arm.pulls).toBe(1)
    expect(router.selectBanditRoute(['anthropic/claude-opus-5-5', 'google/gemini-4-carbon']).selectedRoute)
      .toBe('google/gemini-4-carbon')
  })

  it('skips both cooled-down primary and fallback crowns, covers openai alias, and prices cacheWriteTokens', async () => {
    kernel = new NyxKernel()
    const router = await kernel.mount(new NyxRouterService({
      dbPath: ':memory:',
      subscriptions: ['claude-max', 'chatgpt-pro', 'gemini-ultra', 'x-premium'],
    }))

    expect(isSubscriptionCovered('openai', 'gpt-6.3', ['chatgpt-pro'])).toBe(true)

    const rule = resolveModelPricing('anthropic', 'claude-opus-5-5')
    const baseCost = estimateUsageCostUsd(rule, 1_000_000, 0, 0, 0)
    const writeCost = estimateUsageCostUsd(rule, 0, 0, 0, 1_000_000)
    expect(writeCost).toBeCloseTo(baseCost * 1.25, 5)

    router.setRoleRoute('architect', {
      primaryRoute: 'anthropic/claude-opus-5-5',
      fallbackRoute: 'google/gemini-4-carbon',
    })
    router.markRouteCooldown('anthropic', 60_000, '429')
    router.markRouteCooldown('google', 60_000, '429')

    const plan = router.resolveRolePlan('architect')
    expect(plan.cooledDownFallback).toBe(true)
    expect(plan.primaryRoute.startsWith('anthropic/')).toBe(false)
    expect(plan.primaryRoute.startsWith('google/')).toBe(false)
    expect(plan.fallbackRoute).not.toBe(plan.primaryRoute)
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
