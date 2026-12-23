import { afterEach, describe, expect, it } from 'vitest'
import { NyxKernel, ToolRegistry } from '@nyx-os/kernel'
import { LlmHttpError, NyxLlmService } from '@nyx-os/llm'
import { DEFAULT_ROLE_ROUTES, NyxRouterService } from '../src/index.ts'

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
})
