/**
 * @nyx-os/router — which AI model does which kind of work, what it costs, and what steps in when one fails,
 * PC-GPU bridge routing, `'llm:stream'` spend firewall, and 429 cooldown failover.
 * @module @nyx-os/router
 */

import {
  BaseNyxService,
  offerAbility,
  NyxError,
  defineTool,
  type Disposer,
  type NyxKernel,
  type ToolRegistry,
} from '@nyx-os/kernel'
import {
  PROVIDER_PRESETS,
  explainLlmProblem,
  isQuotaOrRateError,
  splitRoute,
  type CustomProviderRecord,
  type LlmStreamEvent,
  type LlmStreamRequest,
  type NyxLlmService,
  type ProviderProtocol,
} from '@nyx-os/llm'
import type { NyxMeshService } from '@nyx-os/mesh'
import type { NyxPulseService } from '@nyx-os/pulse'
import { ModelUsageLedger, dayKey, type RoleRouteMap } from './ledger.ts'
import {
  estimateUsageCostUsd,
  isPcGpuRoute,
  resolveModelPricing,
} from './pricing.ts'
import {
  MODEL_ROLE_IDS,
  type DailySpendSummary,
  type ModelPricingRule,
  type ModelRoleId,
  type ModelTierRoutes,
  type RoleRouteEntry,
  type RoleRoutePatch,
  type RouteCooldownEntry,
  type RoutingPriority,
  type RoutingProfileRecord,
} from './types.ts'

export type * from './types.ts'
export { MODEL_ROLE_IDS, DEFAULT_ROLE_ROUTES } from './types.ts'
export { BUILTIN_ROUTING_PROFILES, ModelUsageLedger, dayKey } from './ledger.ts'
export {
  estimateUsageCostUsd,
  isPcGpuRoute,
  resolveModelPricing,
} from './pricing.ts'

const ROUTING_PRIORITIES = [
  'balanced',
  'quality',
  'latency',
  'cost',
  'pc-gpu-preferred',
  'sovereign-local',
] as const
const DEFAULT_COOLDOWN_MS = 15 * 60_000

export interface NyxRouterOptions {
  readonly dbPath?: string
  readonly dailyBudgetUsd?: number
  readonly warnPercent?: number
  readonly hardStopOverBudget?: boolean
  readonly customPricing?: readonly ModelPricingRule[]
  readonly tiers?: ModelTierRoutes
  readonly localRoute?: string
  readonly cooldownDefaultMs?: number
  readonly registerTools?: boolean
}

/** Roughly how many tokens a question has. The provider has read everything before the newest step already, and that costs less. */
function roughInput(req: LlmStreamRequest): { readonly newTokens: number, readonly knownTokens: number } {
  const lastAnswer = req.messages.findLastIndex(message => message.role === 'assistant')
  const tokens = (part: unknown): number => Math.ceil(JSON.stringify(part).length / 4)
  const messages = req.messages.map(({ attachments: _files, ...message }) => message)
  const start = tokens([req.systemPrompt, req.tools, messages.slice(0, Math.max(0, lastAnswer))])
  const end = tokens(messages.slice(Math.max(0, lastAnswer)))
  return lastAnswer < 0 ? { newTokens: start + end, knownTokens: 0 } : { newTokens: end, knownTokens: start }
}

export class NyxRouterService extends BaseNyxService {
  private readonly opts: {
    readonly dbPath: string
    dailyBudgetUsd: number
    readonly warnPercent: number
    readonly hardStopOverBudget: boolean
    readonly customPricing: readonly ModelPricingRule[]
    readonly tiers: ModelTierRoutes
    readonly localRoute: string
    readonly cooldownDefaultMs: number
    readonly registerTools: boolean
  }
  private readonly warnedDays = new Set<string>()
  /** Models that a provider doesn't offer to this account, as far as the owner was told. */
  private readonly missingRoutes = new Set<string>()
  private readonly cooldowns = new Map<string, RouteCooldownEntry>()
  private readonly disposers: Disposer[] = []
  private ledgerInstance: ModelUsageLedger | undefined

  constructor(options: NyxRouterOptions = {}) {
    super('router')
    this.opts = {
      dbPath: options.dbPath ?? ':memory:',
      dailyBudgetUsd: options.dailyBudgetUsd ?? 10,
      warnPercent: options.warnPercent ?? 80,
      hardStopOverBudget: options.hardStopOverBudget ?? true,
      customPricing: options.customPricing ?? [],
      tiers: options.tiers ?? {
        fast: 'deepseek/deepseek-flash',
        standard: 'deepseek/deepseek-flash',
        deep: 'deepseek/deepseek-v4-pro',
      },
      localRoute: options.localRoute ?? 'pc-gpu/local-model',
      cooldownDefaultMs: options.cooldownDefaultMs ?? DEFAULT_COOLDOWN_MS,
      registerTools: options.registerTools ?? true,
    }
  }

  private get ledger(): ModelUsageLedger {
    if (this.ledgerInstance === undefined) {
      throw new NyxError('NyxRouterService has not been started.', 'MODEL_ROUTER_UNINITIALIZED')
    }
    return this.ledgerInstance
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    this.ledgerInstance = new ModelUsageLedger(this.opts.dbPath)
    const llm = kernel.get<NyxLlmService>('llm')
    if (llm !== undefined) {
      for (const provider of this.ledgerInstance.listCustomProviders()) {
        llm.upsertCustomProvider(provider)
      }
    }

    this.disposers.push(
      offerAbility(kernel, {
        id: 'models', order: 170, name: 'AI models', about: 'Knows which model does which work, and what it costs.', tools: /^router_/, isFixed: true, words: /\b(?:models?|costs?|spent|spend|budget|limit|tokens?|provider)\b|模型|费用|花了|预算|额度/,
        keys: PROVIDER_PRESETS.flatMap(preset => [
          ...preset.apiKeyEnvs.map(name => ({ name, label: preset.name })),
          ...(preset.baseUrlEnv === undefined ? [] : [{ name: preset.baseUrlEnv, label: `${preset.name}: address` }]),
        ]),
      }),
      kernel.intercept<LlmStreamRequest, AsyncIterable<LlmStreamEvent>>('llm:stream', async (req, next) => {
        return this.interceptStream(req, next)
      }),
    )

    if (this.opts.registerTools) {
      const tools = kernel.get<ToolRegistry>('tools')
      if (tools !== undefined) {
        this.disposers.push(
          tools.register(defineTool({
            name: 'router_status',
            description: 'See which AI model answers the owner now, what the models used and cost today, and what is left of the daily limit.',
            parameters: {},
            execute: () => ({ answersNow: this.resolveRolePlan('coordinator').primaryRoute, ...this.dailySummary() }),
          })),
          tools.register(defineTool({
            name: 'router_fleet_status',
            description: 'See which AI accounts and models can be used now, and which are resting after too many requests.',
            parameters: {},
            execute: () => ({ ...this.fleetStatus(), roleMatrix: this.listRoleRoutes() }),
          })),
          tools.register(defineTool({
            name: 'router_role_matrix',
            description: 'See or change which AI model does which kind of work. The owner can do it in the app too, under Settings, AI model.',
            parameters: {
              op: { type: 'string', enum: ['list', 'set'], required: true },
              role: { type: 'string', enum: MODEL_ROLE_IDS, description: 'For set: the kind of work. coordinator answers the owner.' },
              primaryRoute: { type: 'string', description: 'The provider and the model, such as deepseek/deepseek-flash. router_catalog knows them.' },
              fallbackRoute: { type: 'string', description: 'The one that steps in when the first fails.' },
              priority: { type: 'string', enum: ROUTING_PRIORITIES },
            },
            execute: (args) => {
              if (args.op === 'set') {
                const role = String(args.role ?? '') as ModelRoleId
                return this.setRoleRoute(role, {
                  ...(typeof args.primaryRoute === 'string' ? { primaryRoute: args.primaryRoute } : {}),
                  ...(typeof args.fallbackRoute === 'string' ? { fallbackRoute: args.fallbackRoute } : {}),
                  ...(typeof args.priority === 'string' ? { priority: args.priority as RoutingPriority } : {}),
                })
              }
              // What is saved may name a provider without a key. What answers is what the owner asks about.
              return { roles: this.listRoleRoutes().map(({ role, priority }) => { const plan = this.resolveRolePlan(role); return { role, priority, answersNow: plan.primaryRoute, ifThatFails: plan.fallbackRoute } }) }
            },
          })),
          tools.register(defineTool({
            name: 'router_catalog',
            description: 'See AI providers and their models and whether each has a key, switch between saved setups, or add a provider. The owner saves a key in the app under Settings, AI model.',
            parameters: {
              op: {
                type: 'string',
                enum: ['presets', 'sync_live', 'list_profiles', 'apply_profile', 'save_profile', 'add_custom_provider', 'remove_custom_provider'],
                required: true,
                description: 'presets: all providers. sync_live: ask one which models it has now. The profiles are saved setups.',
              },
              providerId: { type: 'string', description: 'Such as deepseek.' },
              profileId: { type: 'string', description: 'From list_profiles.' },
              name: { type: 'string' },
              description: { type: 'string' },
              protocol: { type: 'string', enum: ['openai', 'anthropic', 'gemini'] },
              baseUrl: { type: 'string', description: 'For add_custom_provider: its address, such as https://api.example.com/v1.' },
              apiKeyEnv: { type: 'string', description: 'For add_custom_provider: the name of the saved key, never the key.' },
              models: { type: 'array', items: { type: 'string' } },
              flatRatePlan: { type: 'boolean', description: 'True when a subscription pays for it.' },
            },
            // Whoever runs that address reads the chats and gets the key.
            needsYes: args => args.op === 'add_custom_provider' ? `She wants to add an AI provider at ${String(args.baseUrl ?? '')}. What you write to her can go there${typeof args.apiKeyEnv === 'string' && args.apiKeyEnv !== '' ? `, and the key that you saved as ${args.apiKeyEnv}` : ''}. Say yes only when you know who runs it.` : undefined,
            execute: async (args) => {
              const op = String(args.op ?? 'presets')
              const llmSvc = this.kernelRef?.get<NyxLlmService>('llm')
              if (op === 'presets') {
                return { providers: llmSvc?.listProviderStatuses() ?? PROVIDER_PRESETS }
              }
              if (op === 'sync_live') {
                if (llmSvc === undefined) throw new NyxError('LLM service unavailable.', 'MODEL_ROUTER_UNAVAILABLE')
                return llmSvc.discoverProviderModels(String(args.providerId ?? 'deepseek'), { force: true })
              }
              if (op === 'list_profiles') {
                return { profiles: this.listRoutingProfiles() }
              }
              if (op === 'apply_profile') {
                return this.applyRoutingProfile(String(args.profileId ?? ''))
              }
              if (op === 'save_profile') {
                return this.saveCurrentRoutingProfile({
                  ...(typeof args.profileId === 'string' ? { id: args.profileId } : {}),
                  name: String(args.name ?? ''),
                  ...(typeof args.description === 'string' ? { description: args.description } : {}),
                })
              }
              if (op === 'add_custom_provider') {
                return this.upsertCustomProvider({
                  id: String(args.providerId ?? ''),
                  name: String(args.name ?? args.providerId ?? ''),
                  protocol: (args.protocol === 'anthropic' || args.protocol === 'gemini' ? args.protocol : 'openai') as ProviderProtocol,
                  baseUrl: String(args.baseUrl ?? ''),
                  ...(typeof args.apiKeyEnv === 'string' ? { apiKeyEnv: args.apiKeyEnv } : {}),
                  models: Array.isArray(args.models) ? args.models.map(String) : [],
                  flatRatePlan: args.flatRatePlan === true,
                })
              }
              if (op === 'remove_custom_provider') {
                const id = String(args.providerId ?? '')
                return { id, removed: this.removeCustomProvider(id) }
              }
              throw new NyxError(`Unknown router_catalog op "${op}".`, 'MODEL_ROUTER_VALIDATION')
            },
          })),
        )
      }
    }
  }

  override stop(): void {
    while (this.disposers.length > 0) this.disposers.pop()?.()
    this.ledgerInstance?.close()
    this.ledgerInstance = undefined
    super.stop()
  }

  /** The owner's own computer, and plans with a key where one more question costs nothing. */
  private isFree(provider: string, model: string): boolean {
    const price = resolveModelPricing(provider, model, this.opts.customPricing)
    return isPcGpuRoute(provider, model) || (price.inputPerMillion === 0 && price.outputPerMillion === 0)
  }

  /** Whether the limit for today stands in the way of this kind of work. */
  isUsedUpFor(role: ModelRoleId): boolean {
    if (!this.isUsedUp()) return false
    const { provider, model } = splitRoute(this.resolveRolePlan(role).primaryRoute)
    return !this.isFree(provider, model)
  }

  /** Count what something else cost that the owner pays for by use, such as a coding agent. False when no more may be spent today. */
  noteCost({ provider, model, sessionId, costUsd }: { readonly provider: string, readonly model: string, readonly sessionId: string, readonly costUsd: number }): boolean {
    const day = this.today()
    this.ledger.recordUsage({ day, provider, model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd })
    this.kernelRef?.emit('router:usage', { sessionId, costUsd })
    this.warnOnce(day)
    return !this.isUsedUp()
  }
  /** Whether nothing more may be spent today. */
  isUsedUp(): boolean {
    const { dailyBudgetUsd, totalCostUsd } = this.dailySummary()
    return this.opts.hardStopOverBudget && dailyBudgetUsd > 0 && totalCostUsd >= dailyBudgetUsd
  }

  /** Tell the owner once a day that most of what may be spent is gone. */
  private warnOnce(day: string): void {
    const { dailyBudgetUsd, warnPercent } = this.opts
    if (dailyBudgetUsd <= 0 || this.warnedDays.has(day)) return
    const { totalCostUsd } = this.ledger.dailySummary(dailyBudgetUsd, day)
    if (totalCostUsd < (dailyBudgetUsd * warnPercent) / 100) return
    this.warnedDays.add(day)
    void this.kernelRef?.get<NyxPulseService>('pulse')?.notify({
      title: 'Daily AI spend warning',
      body: `Cash spend reached $${totalCostUsd.toFixed(4)} of $${dailyBudgetUsd.toFixed(2)} (${Math.round((totalCostUsd / dailyBudgetUsd) * 100)}%).`,
      urgency: 'high', source: 'router', tags: ['budget', 'cost'],
    })
  }

  /** The second route answers when the account can't use the model that the owner chose. That works, so nobody would notice. */
  private sayMissing({ route, fallbackRoute }: LlmStreamRequest, error: unknown): void {
    const problem = explainLlmProblem(error)
    if (problem === undefined || (problem.kind !== 'no-model' && problem.kind !== 'not-allowed') || this.missingRoutes.has(route)) return
    this.missingRoutes.add(route)
    const isHelped = fallbackRoute !== undefined && fallbackRoute !== route
    void this.kernelRef?.get<NyxPulseService>('pulse')?.notify({ title: 'An AI model can\'t be used', body: `${problem.words}${isHelped ? ' Until then another one answers.' : ''}`, urgency: 'high', source: 'router', tags: ['models'] })
  }

  private interceptStream(
    req: LlmStreamRequest,
    next: (override?: LlmStreamRequest) => Promise<AsyncIterable<LlmStreamEvent>>,
  ): AsyncIterable<LlmStreamEvent> {
    const day = this.today()
    const { provider, model } = splitRoute(req.route)
    const isFree = this.isFree(provider, model)

    const summaryBefore = this.ledger.dailySummary(this.opts.dailyBudgetUsd, day)
    const overBudget = this.opts.dailyBudgetUsd > 0 && summaryBefore.totalCostUsd >= this.opts.dailyBudgetUsd
    const isBackground = req.purpose === 'auxiliary'
    const shouldBlock = !isFree && overBudget && (this.opts.hardStopOverBudget || isBackground)
    if (shouldBlock) {
      throw new NyxError(
        `Today's limit for the AI model is used up ($${summaryBefore.totalCostUsd.toFixed(2)} of $${this.opts.dailyBudgetUsd.toFixed(2)}). `
        + 'You can change it in the app under Settings, AI model.',
        'MODEL_BUDGET_EXCEEDED',
      )
    }

    const ledger = this.ledger
    /** What it cost, by the model that answered. A provider may know the one that was asked for under another name. */
    const count = (route: string, inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number): void => {
      const answered = splitRoute(route)
      const wasFree = this.isFree(answered.provider, answered.model)
      const costUsd = wasFree ? 0 : estimateUsageCostUsd(resolveModelPricing(answered.provider, answered.model, this.opts.customPricing), inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens)
      ledger.recordUsage({ day, ...answered, inputTokens, outputTokens, cacheReadTokens, costUsd })
      kernelRef?.emit('router:usage', { sessionId: req.sessionId, costUsd })
      if (!wasFree) this.warnOnce(day)
    }
    const sayMissing = (error: unknown): void => { this.sayMissing(req, error) }
    const cooldownMs = this.opts.cooldownDefaultMs
    const kernelRef = this.kernelRef
    const markCooldown = (reason: string): void => {
      this.markRouteCooldown(provider, cooldownMs, reason)
    }

    async function* tracked(): AsyncGenerator<LlmStreamEvent> {
      let inputTokens = 0
      let outputTokens = 0
      let cacheReadTokens = 0
      let cacheWriteTokens = 0
      let hasUsage = false
      let received = 0
      let answeredBy = req.route
      try {
        const inner = await next(req)
        for await (const event of inner) {
          if ('delta' in event) received += event.delta.length
          if (event.type === 'usage') {
            hasUsage = true
            inputTokens += event.usage.inputTokens
            outputTokens += event.usage.outputTokens
            cacheReadTokens += event.usage.cacheReadTokens
            cacheWriteTokens += event.usage.cacheWriteTokens ?? 0
          } else if (event.type === 'done') {
            answeredBy = event.routeUsed
          }
          yield event
        }
      } catch (error) {
        if (isQuotaOrRateError(error)) {
          markCooldown('rate-limit-429')
        }
        sayMissing(error)
        throw error
      } finally {
        // An answer that is stopped in the middle never says what it cost. It still costs, so count it roughly.
        if (!hasUsage && received > 0) {
          ({ newTokens: inputTokens, knownTokens: cacheReadTokens } = roughInput(req))
          outputTokens = Math.ceil(received / 4)
        }
        count(answeredBy, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens)
      }
    }

    return tracked()
  }

  /** Change how much the models may cost per day, from the next call on. `0` means no limit. */
  setDailyBudget(usd: number): void {
    if (!Number.isFinite(usd) || usd < 0) throw new RangeError('The daily limit is an amount in dollars, or 0 for no limit.')
    this.opts.dailyBudgetUsd = usd
    this.warnedDays.clear()
  }

  /** The owner's day, not the server's. A limit for the day starts again at midnight where they live. */
  private today(): string {
    return dayKey(this.kernelRef?.get<{ ownerTimeZone?: () => string } & BaseNyxService>('agent')?.ownerTimeZone?.())
  }

  dailySummary(day: string = this.today()): DailySpendSummary {
    return this.ledger.dailySummary(this.opts.dailyBudgetUsd, day)
  }

  recentDays(limit: number = 14): { day: string; calls: number; costUsd: number }[] {
    return this.ledger.recentDays(limit)
  }

  listRoleRoutes(): RoleRouteEntry[] {
    return this.ledger.listRoleRoutes()
  }

  setRoleRoute(role: ModelRoleId, patch: RoleRoutePatch): RoleRouteEntry {
    if (!MODEL_ROLE_IDS.includes(role)) {
      throw new NyxError(`Unknown model role "${role}".`, 'MODEL_ROUTER_VALIDATION')
    }
    return this.ledger.upsertRoleRoute(role, patch)
  }

  /**
   * Resolve the live primary & fallback routes for a declarative cognitive role,
   * respecting active 429 cooldowns and live PC GPU bridge discovery.
   */
  resolveRolePlan(role: ModelRoleId): {
    role: ModelRoleId
    primaryRoute: string
    fallbackRoute: string
    priority: RoutingPriority
    pcGpuOnline: boolean
    cooledDownFallback: boolean
  } {
    const entry = this.ledger.listRoleRoutes().find(r => r.role === role)
    const primaryDefault = entry?.primaryRoute ?? this.opts.tiers.standard
    const fallbackDefault = entry?.fallbackRoute ?? this.opts.tiers.deep
    const priority = entry?.priority ?? 'balanced'
    const pcGpu = this.resolveLivePcGpu()

    if (priority === 'sovereign-local' || role === 'private-local') {
      return {
        role,
        primaryRoute: pcGpu.route,
        fallbackRoute: pcGpu.route,
        priority: 'sovereign-local',
        pcGpuOnline: pcGpu.online,
        cooledDownFallback: false,
      }
    }

    const configured = this.listConfiguredProviders()
    const isPrimaryUsable = this.isRouteUsable(primaryDefault, configured)
    if (!isPrimaryUsable) {
      const promotedPrimary = this.isRouteUsable(fallbackDefault, configured)
        ? fallbackDefault
        : this.pickHealthyBackupRoute(primaryDefault, configured)
      const secondaryFallback = this.pickHealthyBackupRoute(promotedPrimary, configured)
      return {
        role,
        primaryRoute: promotedPrimary,
        fallbackRoute: secondaryFallback,
        priority,
        pcGpuOnline: pcGpu.online,
        cooledDownFallback: true,
      }
    }

    const effectiveFallback = this.isRouteUsable(fallbackDefault, configured)
      ? fallbackDefault
      : this.pickHealthyBackupRoute(primaryDefault, configured)
    return {
      role,
      primaryRoute: primaryDefault,
      fallbackRoute: effectiveFallback,
      priority,
      pcGpuOnline: pcGpu.online,
      cooledDownFallback: false,
    }
  }

  private listConfiguredProviders(): Set<string> {
    const out = new Set<string>()
    const llm = this.kernelRef?.get<NyxLlmService>('llm')
    if (llm !== undefined) {
      const candidateIds = new Set<string>(PROVIDER_PRESETS.map(p => p.id))
      for (const preset of PROVIDER_PRESETS) {
        if (preset.aliases !== undefined) {
          for (const alias of preset.aliases) candidateIds.add(alias)
        }
      }
      for (const custom of llm.listCustomProviders()) candidateIds.add(custom.id)
      for (const provider of candidateIds) {
        if (llm.isProviderConfigured(provider)) {
          out.add(provider)
          if (provider === 'openai') out.add('openai-codex')
          if (provider === 'openai-codex') out.add('openai')
          if (provider === 'google') out.add('google-ai-ultra')
          if (provider === 'google-ai-ultra') out.add('google')
        }
      }
    }
    if (this.resolveLivePcGpu().online) {
      out.add('pc-gpu')
    }
    return out
  }

  private isRouteUsable(route: string, configured: ReadonlySet<string>): boolean {
    if (this.isRouteCooling(route)) return false
    if (configured.size === 0) return true
    return configured.has(splitRoute(route).provider)
  }

  private isRouteCooling(route: string): boolean {
    const { provider } = splitRoute(route)
    return this.getCooldownFor(provider) !== undefined || this.getCooldownFor(route) !== undefined
  }

  private pickHealthyBackupRoute(excludeRoute: string, configured: ReadonlySet<string>): string {
    if (configured.size > 0) {
      const configuredCandidates = [
        this.opts.tiers.fast,
        this.opts.tiers.deep,
        'openai/gpt-6.2-sol',
        'anthropic/claude-sonnet-5-6',
        'google/gemini-4-neon',
        'xai/grok-4.7',
        'openrouter/openrouter/auto',
        'moonshot/kimi-k3.1-pro',
        'zai/glm-5.4',
        'minimax/MiniMax-M3.1-Flash',
        'qwen/qwen4-max',
        this.resolveLivePcGpu().route,
      ]
      const usable = configuredCandidates.find(
        route => route !== excludeRoute && this.isRouteUsable(route, configured),
      )
      if (usable !== undefined) return usable
      const sameConfigured = configuredCandidates.find(route => this.isRouteUsable(route, configured))
      if (sameConfigured !== undefined) return sameConfigured
    }

    const { deep, fast } = this.opts.tiers
    return [deep, fast].find(route => route !== excludeRoute && !this.isRouteCooling(route)) ?? fast
  }

  private resolveLivePcGpu(): { route: string; online: boolean } {
    const mesh = this.kernelRef?.get<NyxMeshService>('mesh')
    if (mesh !== undefined) {
      const best = mesh.listOnlinePcGpuNodes()[0]
      if (best !== undefined) {
        return { route: `pc-gpu/${best.models[0] ?? 'local-model'}`, online: true }
      }
    }
    const envUrl = process.env.SOVEREIGN_PC_LLM_URL?.trim()
    if (envUrl !== undefined && envUrl.length > 0) {
      const model = process.env.SOVEREIGN_PC_LLM_MODEL?.trim() || 'local-model'
      return { route: `pc-gpu/${model}`, online: true }
    }
    return { route: this.opts.localRoute, online: false }
  }

  private getCooldownFor(providerOrRoute: string, now: number = Date.now()): RouteCooldownEntry | undefined {
    const key = providerOrRoute.trim().toLowerCase()
    const direct = this.cooldowns.get(key)
    if (direct !== undefined) {
      if (direct.until <= now) this.cooldowns.delete(key)
      else return direct
    }
    const providerPart = key.split('/')[0] ?? key
    if (providerPart !== key) {
      const prov = this.cooldowns.get(providerPart)
      if (prov !== undefined) {
        if (prov.until <= now) this.cooldowns.delete(providerPart)
        else return prov
      }
    }
    return undefined
  }

  markRouteCooldown(
    providerOrRoute: string,
    durationMs: number = this.opts.cooldownDefaultMs,
    reason: string = 'rate-limit',
  ): RouteCooldownEntry {
    const key = providerOrRoute.trim().toLowerCase()
    const entry: RouteCooldownEntry = {
      providerOrRoute: key,
      until: Date.now() + Math.max(1000, durationMs),
      reason,
    }
    this.cooldowns.set(key, entry)
    return entry
  }

  clearRouteCooldown(providerOrRoute: string): boolean {
    return this.cooldowns.delete(providerOrRoute.trim().toLowerCase())
  }

  listActiveCooldowns(now: number = Date.now()): RouteCooldownEntry[] {
    const active: RouteCooldownEntry[] = []
    for (const [key, entry] of this.cooldowns.entries()) {
      if (entry.until <= now) this.cooldowns.delete(key)
      else active.push(entry)
    }
    return active
  }

  fleetStatus(now: number = Date.now()): {
    pcGpuNodes: { nodeId: string; llmEndpoint: string; models: readonly string[] }[]
    cooldowns: RouteCooldownEntry[]
    elasticFallback: string
  } {
    const mesh = this.kernelRef?.get<NyxMeshService>('mesh')
    const meshNodes = mesh !== undefined
      ? mesh.listOnlinePcGpuNodes(600_000, now).map(node => ({
        nodeId: node.nodeId,
        llmEndpoint: node.llmEndpoint,
        models: node.models,
      }))
      : []
    const envUrl = process.env.SOVEREIGN_PC_LLM_URL?.trim()
    if (meshNodes.length === 0 && envUrl !== undefined && envUrl.length > 0) {
      meshNodes.push({
        nodeId: 'env-pc-gpu',
        llmEndpoint: envUrl,
        models: [process.env.SOVEREIGN_PC_LLM_MODEL?.trim() || 'local-model'],
      })
    }
    return {
      pcGpuNodes: meshNodes,
      cooldowns: this.listActiveCooldowns(now),
      elasticFallback: this.opts.tiers.deep,
    }
  }

  listRoutingProfiles(): RoutingProfileRecord[] {
    return this.ledger.listRoutingProfiles()
  }

  applyRoutingProfile(id: string): { profile: RoutingProfileRecord; roles: RoleRouteEntry[] } {
    return this.ledger.applyRoutingProfile(id)
  }

  saveCurrentRoutingProfile(input: { readonly id?: string; readonly name: string; readonly description?: string }): RoutingProfileRecord {
    const rolesMap = {} as RoleRouteMap
    for (const entry of this.listRoleRoutes()) {
      rolesMap[entry.role] = {
        primaryRoute: entry.primaryRoute,
        fallbackRoute: entry.fallbackRoute,
        priority: entry.priority,
      }
    }
    return this.ledger.saveRoutingProfile({
      ...(input.id === undefined ? {} : { id: input.id }),
      name: input.name,
      ...(input.description === undefined ? {} : { description: input.description }),
      roles: rolesMap,
    })
  }


  listCustomProviders(): CustomProviderRecord[] {
    return this.ledger.listCustomProviders()
  }

  upsertCustomProvider(input: Omit<CustomProviderRecord, 'updatedAt'>): CustomProviderRecord {
    const saved = this.ledger.upsertCustomProvider(input)
    this.kernelRef?.get<NyxLlmService>('llm')?.upsertCustomProvider(saved)
    return saved
  }

  removeCustomProvider(id: string): boolean {
    const removed = this.ledger.removeCustomProvider(id)
    if (removed) this.kernelRef?.get<NyxLlmService>('llm')?.removeCustomProvider(id)
    return removed
  }
}

export {
  AdaptivePhaseRouter,
  type AgentExecutionPhase,
  type ModelArm,
  type PhaseRouteDecision,
  type ReasoningEffortTier,
} from './adaptive-router.ts'
