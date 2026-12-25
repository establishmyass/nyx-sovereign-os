/**
 * @nyx-os/router — 5-Crown subscription orchestrator, Declarative Model Role Matrix,
 * PC-GPU bridge routing, `'llm:stream'` spend firewall, 429 cooldown failover,
 * vLLM Semantic Router heuristics, and UCB1 bandit adaptation.
 * @module @nyx-os/router
 */

import {
  BaseNyxService,
  NyxError,
  defineTool,
  type Disposer,
  type NyxKernel,
  type ToolRegistry,
} from '@nyx-os/kernel'
import {
  PROVIDER_PRESETS,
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
  SUBSCRIPTION_CROWN_CATALOG,
  classifyWorkloadTier,
  detectWorkloadSpecialty,
  estimateTaskComplexity,
  estimateUsageCostUsd,
  isPcGpuRoute,
  isSubscriptionCovered,
  resolveModelPricing,
} from './pricing.ts'
import {
  MODEL_ROLE_IDS,
  type BanditArmStats,
  type BanditSelection,
  type CascadePlan,
  type DailySpendSummary,
  type FleetRecommendation,
  type ModelPricingRule,
  type ModelRoleId,
  type ModelTierRoutes,
  type RoleRouteEntry,
  type RoleRoutePatch,
  type RouteCooldownEntry,
  type RoutingPriority,
  type RoutingProfileRecord,
  type SubscriptionCrownStatus,
  type SubscriptionPlanId,
  type TierRecommendation,
  type WorkloadSpecialty,
} from './types.ts'

export type * from './types.ts'
export { MODEL_ROLE_IDS, DEFAULT_ROLE_ROUTES } from './types.ts'
export { BUILTIN_ROUTING_PROFILES, ModelUsageLedger, dayKey } from './ledger.ts'
export {
  DEFAULT_PRICING_RULES,
  SUBSCRIPTION_CROWN_CATALOG,
  classifyWorkloadTier,
  detectWorkloadSpecialty,
  estimateTaskComplexity,
  estimateUsageCostUsd,
  isPcGpuRoute,
  isSubscriptionCovered,
  resolveModelPricing,
  type SubscriptionCrownSpec,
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
  readonly subscriptions?: readonly SubscriptionPlanId[]
  readonly cooldownDefaultMs?: number
  readonly registerTools?: boolean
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
    subscriptions: readonly SubscriptionPlanId[]
    readonly cooldownDefaultMs: number
    readonly registerTools: boolean
  }
  private readonly warnedDays = new Set<string>()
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
      subscriptions: options.subscriptions ?? ['claude-max', 'chatgpt-pro', 'gemini-ultra', 'x-premium'],
      cooldownDefaultMs: options.cooldownDefaultMs ?? DEFAULT_COOLDOWN_MS,
      registerTools: options.registerTools ?? true,
    }
  }

  setSubscriptions(subscriptions: readonly SubscriptionPlanId[]): void {
    this.opts.subscriptions = [...subscriptions]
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
            name: 'router_recommend',
            description: 'Get a suggestion which AI model fits a request.',
            parameters: { task: { type: 'string', required: true } },
            execute: args => this.recommendTier(String(args.task ?? '')),
          })),
          tools.register(defineTool({
            name: 'router_plan_cascade',
            description: 'Plan which AI model to try first and which after it, for quality, speed or cost.',
            parameters: {
              task: { type: 'string', required: true },
              priority: { type: 'string', enum: ROUTING_PRIORITIES },
            },
            execute: args => this.planCascade(
              String(args.task ?? ''),
              (typeof args.priority === 'string' ? args.priority : 'balanced') as RoutingPriority,
            ),
          })),
          tools.register(defineTool({
            name: 'router_record_feedback',
            description: 'Note how good an AI model\'s answer was, so that the choice gets better.',
            parameters: {
              route: { type: 'string', required: true },
              reward: { type: 'number', required: true },
              latencyMs: { type: 'number' },
            },
            execute: args => this.recordFeedback(
              String(args.route ?? ''),
              Number(args.reward ?? 0),
              typeof args.latencyMs === 'number' ? args.latencyMs : 0,
            ),
          })),
          tools.register(defineTool({
            name: 'router_fleet_status',
            description: 'See which AI accounts and models can be used now, and which are resting after too many requests.',
            parameters: {},
            execute: () => ({ ...this.fleetStatus(), roleMatrix: this.listRoleRoutes() }),
          })),
          tools.register(defineTool({
            name: 'router_role_matrix',
            description: 'See or change which AI model does which kind of work.',
            parameters: {
              op: { type: 'string', enum: ['list', 'set'], required: true },
              role: { type: 'string', enum: MODEL_ROLE_IDS },
              primaryRoute: { type: 'string' },
              fallbackRoute: { type: 'string' },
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
            description: 'See AI providers and their models, switch between saved setups, or add a provider.',
            parameters: {
              op: {
                type: 'string',
                enum: ['presets', 'sync_live', 'list_profiles', 'apply_profile', 'save_profile', 'add_custom_provider', 'remove_custom_provider'],
                required: true,
              },
              providerId: { type: 'string' },
              profileId: { type: 'string' },
              name: { type: 'string' },
              description: { type: 'string' },
              protocol: { type: 'string', enum: ['openai', 'anthropic', 'gemini'] },
              baseUrl: { type: 'string' },
              apiKeyEnv: { type: 'string' },
              models: { type: 'array' },
              flatRatePlan: { type: 'boolean' },
            },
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

  private interceptStream(
    req: LlmStreamRequest,
    next: (override?: LlmStreamRequest) => Promise<AsyncIterable<LlmStreamEvent>>,
  ): AsyncIterable<LlmStreamEvent> {
    const day = this.today()
    const { provider, model } = splitRoute(req.route)
    const coveredBySub = isSubscriptionCovered(provider, model, this.opts.subscriptions)
    const isLocalPcGpu = isPcGpuRoute(provider, model)
    const zeroCashMarginal = coveredBySub || isLocalPcGpu

    const summaryBefore = this.ledger.dailySummary(this.opts.dailyBudgetUsd, day)
    const overBudget = this.opts.dailyBudgetUsd > 0 && summaryBefore.totalCostUsd >= this.opts.dailyBudgetUsd
    const isBackground = req.purpose === 'auxiliary'
    const shouldBlock = !zeroCashMarginal && overBudget && (this.opts.hardStopOverBudget || isBackground)
    if (shouldBlock) {
      throw new NyxError(
        `Today's limit for the AI model is used up ($${summaryBefore.totalCostUsd.toFixed(2)} of $${this.opts.dailyBudgetUsd.toFixed(2)}). `
        + 'You can change it in the app under Settings, AI model.',
        'MODEL_BUDGET_EXCEEDED',
      )
    }

    const ledger = this.ledger
    const customPricing = this.opts.customPricing
    const dailyBudgetUsd = this.opts.dailyBudgetUsd
    const warnPercent = this.opts.warnPercent
    const warnedDays = this.warnedDays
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
      try {
        const inner = await next(req)
        for await (const event of inner) {
          if (event.type === 'usage') {
            inputTokens += event.usage.inputTokens
            outputTokens += event.usage.outputTokens
            cacheReadTokens += event.usage.cacheReadTokens
            cacheWriteTokens += event.usage.cacheWriteTokens ?? 0
          }
          yield event
        }
      } catch (error) {
        if (isQuotaOrRateError(error)) {
          markCooldown('rate-limit-429')
        }
        throw error
      } finally {
        const rule = resolveModelPricing(provider, model, customPricing)
        const retailUsd = estimateUsageCostUsd(rule, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens)
        const costUsd = zeroCashMarginal ? 0 : retailUsd
        const savedUsd = coveredBySub ? retailUsd : 0
        ledger.recordUsage({
          day,
          provider,
          model,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          costUsd,
          savedUsd,
        })
        kernelRef?.emit('router:usage', { sessionId: req.sessionId, costUsd })
        if (!zeroCashMarginal && dailyBudgetUsd > 0 && !warnedDays.has(day)) {
          const updated = ledger.dailySummary(dailyBudgetUsd, day)
          const threshold = (dailyBudgetUsd * warnPercent) / 100
          if (updated.totalCostUsd >= threshold) {
            warnedDays.add(day)
            const pulse = kernelRef?.get<NyxPulseService>('pulse')
            if (pulse !== undefined) {
              void pulse.notify({
                title: 'Daily AI spend warning',
                body: `Cash spend reached $${updated.totalCostUsd.toFixed(4)} of $${dailyBudgetUsd.toFixed(2)} `
                  + `(${Math.round((updated.totalCostUsd / dailyBudgetUsd) * 100)}%).`,
                urgency: 'high',
                source: 'router',
                tags: ['budget', 'cost'],
              })
            }
          }
        }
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

  recommendTier(taskDescription: string): TierRecommendation {
    return classifyWorkloadTier(taskDescription, this.opts.tiers)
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
    const healthySubs = this.fleetStatus().subscriptions
      .filter(sub => sub.healthy && sub.primaryRoute !== excludeRoute && this.isRouteUsable(sub.primaryRoute, configured))
      .sort((a, b) => b.quotaMultiplier - a.quotaMultiplier)
    const bestSub = healthySubs[0]
    if (bestSub !== undefined) return bestSub.primaryRoute

    if (configured.size > 0) {
      const configuredCandidates = [
        this.opts.tiers.fast,
        this.opts.tiers.deep,
        'magpie/group/smart',
        'openai/gpt-6.2-sol',
        'anthropic/claude-sonnet-5-5',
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

    return !this.isRouteCooling(this.opts.tiers.deep) ? this.opts.tiers.deep : this.opts.tiers.fast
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
    subscriptions: SubscriptionCrownStatus[]
    pcGpuNodes: { nodeId: string; llmEndpoint: string; models: readonly string[] }[]
    cooldowns: RouteCooldownEntry[]
    elasticFallback: string
  } {
    const activeSubs = new Set<SubscriptionPlanId>(this.opts.subscriptions)
    const subscriptions: SubscriptionCrownStatus[] = SUBSCRIPTION_CROWN_CATALOG
      .filter(spec => activeSubs.has(spec.plan))
      .map((spec) => {
        const cd = this.getCooldownFor(spec.provider, now)
        return {
          plan: spec.plan,
          label: spec.label,
          provider: spec.provider,
          primaryRoute: spec.primaryRoute,
          fastRoute: spec.fastRoute,
          specialty: spec.specialty,
          quotaMultiplier: spec.quotaMultiplier,
          ...(cd === undefined ? {} : { cooldownUntil: cd.until, cooldownReason: cd.reason }),
          healthy: cd === undefined,
        }
      })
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
      subscriptions,
      pcGpuNodes: meshNodes,
      cooldowns: this.listActiveCooldowns(now),
      elasticFallback: this.opts.tiers.deep,
    }
  }

  recommendFleetRoute(taskDescription: string, priority: RoutingPriority = 'balanced'): FleetRecommendation {
    const specialty = detectWorkloadSpecialty(taskDescription)
    const pcGpu = this.resolveLivePcGpu()
    const fleet = this.fleetStatus()
    const healthySubs = fleet.subscriptions.filter(sub => sub.healthy)

    if (priority === 'sovereign-local') {
      return {
        specialty: 'private-pc-gpu',
        selectedRoute: pcGpu.route,
        fallbackRoute: pcGpu.route,
        billingMode: 'pc-gpu',
        pcGpuOnline: pcGpu.online,
        rationale: pcGpu.online
          ? 'Sovereign-local zero-egress lock: routed to online home PC GPU bridge.'
          : 'Sovereign-local lock: PC GPU bridge is offline/asleep; wake your home PC to run zero-egress inference.',
      }
    }
    if ((priority === 'pc-gpu-preferred' || specialty === 'private-pc-gpu') && pcGpu.online) {
      return {
        specialty: 'private-pc-gpu',
        selectedRoute: pcGpu.route,
        fallbackRoute: healthySubs[0]?.primaryRoute ?? this.opts.tiers.deep,
        billingMode: 'pc-gpu',
        pcGpuOnline: true,
        rationale: 'Home PC GPU bridge is awake; routing locally at $0 with cloud failover ready.',
      }
    }
    if (specialty === 'elastic-daemon') {
      return {
        specialty,
        selectedRoute: this.opts.tiers.fast,
        fallbackRoute: this.opts.tiers.deep,
        billingMode: 'pay-per-token',
        pcGpuOnline: pcGpu.online,
        rationale: 'Background daemon/heartbeat task routed to low-cost elastic DeepSeek API to save subscription quota.',
      }
    }

    const preferredSub = healthySubs.find(sub => sub.specialty === specialty)
    if (preferredSub !== undefined) {
      const selectedRoute = priority === 'latency' || priority === 'cost'
        ? preferredSub.fastRoute
        : preferredSub.primaryRoute
      const secondary = healthySubs.find(sub => sub.plan !== preferredSub.plan)
      return {
        specialty,
        selectedRoute,
        fallbackRoute: secondary?.primaryRoute ?? this.opts.tiers.deep,
        billingMode: 'subscription',
        pcGpuOnline: pcGpu.online,
        rationale: `Matched ${specialty} specialty to healthy ${preferredSub.label} subscription ($0 marginal cash).`,
      }
    }
    if (healthySubs.length > 0) {
      const backupSub = [...healthySubs].sort((a, b) => b.quotaMultiplier - a.quotaMultiplier)[0]
      if (backupSub !== undefined) {
        return {
          specialty,
          selectedRoute: priority === 'latency' || priority === 'cost' ? backupSub.fastRoute : backupSub.primaryRoute,
          fallbackRoute: this.opts.tiers.deep,
          billingMode: 'subscription',
          pcGpuOnline: pcGpu.online,
          rationale: `Preferred crown cooling down or unavailable; elastic failover to ${backupSub.label} (${backupSub.quotaMultiplier}x).`,
        }
      }
    }
    return {
      specialty,
      selectedRoute: priority === 'latency' || priority === 'cost' ? this.opts.tiers.fast : this.opts.tiers.standard,
      fallbackRoute: this.opts.tiers.deep,
      billingMode: 'pay-per-token',
      pcGpuOnline: pcGpu.online,
      rationale: pcGpu.online
        ? 'All subscription crowns cooling down; falling back to elastic DeepSeek API.'
        : 'No active subscription crown available (PC GPU asleep); routed to elastic DeepSeek API.',
    }
  }

  planCascade(taskDescription: string, priority: RoutingPriority = 'balanced'): CascadePlan {
    const assessment = estimateTaskComplexity(taskDescription)
    const summary = this.dailySummary()
    const remainingRatio = this.opts.dailyBudgetUsd > 0 && summary.remainingUsd !== null
      ? summary.remainingUsd / this.opts.dailyBudgetUsd
      : 1
    const budgetConstrained = this.opts.dailyBudgetUsd > 0 && remainingRatio < 0.2
    const pcGpu = this.resolveLivePcGpu()
    const specialty: WorkloadSpecialty = detectWorkloadSpecialty(taskDescription)

    if (priority === 'sovereign-local') {
      return {
        taskComplexity: assessment.score,
        signals: assessment.signals,
        primaryTier: 'fast',
        primaryRoute: pcGpu.route,
        escalationRoute: pcGpu.route,
        budgetConstrained,
        priority,
        specialty: 'private-pc-gpu',
        billingMode: 'pc-gpu',
        pcGpuOnline: pcGpu.online,
        rationale: pcGpu.online
          ? 'Sovereign-local lock: zero external egress, routed to online home PC GPU bridge.'
          : 'Sovereign-local lock: home PC GPU bridge is asleep/offline; wake your PC to run zero-egress inference.',
      }
    }

    if (priority === 'pc-gpu-preferred') {
      if (pcGpu.online) {
        return {
          taskComplexity: assessment.score,
          signals: assessment.signals,
          primaryTier: 'fast',
          primaryRoute: pcGpu.route,
          escalationRoute: this.opts.subscriptions.length > 0
            ? this.recommendFleetRoute(taskDescription, 'quality').selectedRoute
            : this.opts.tiers.deep,
          budgetConstrained,
          priority,
          specialty: 'private-pc-gpu',
          billingMode: 'pc-gpu',
          pcGpuOnline: true,
          rationale: 'Home PC GPU bridge online: starting locally at $0 with cloud escalation fallback.',
        }
      }
      const fallback = this.recommendFleetRoute(taskDescription, 'balanced')
      return {
        taskComplexity: assessment.score,
        signals: assessment.signals,
        primaryTier: assessment.tier,
        primaryRoute: fallback.selectedRoute,
        escalationRoute: fallback.fallbackRoute,
        budgetConstrained,
        priority,
        specialty: fallback.specialty,
        billingMode: fallback.billingMode,
        pcGpuOnline: false,
        rationale: `Home PC GPU asleep/offline; seamlessly failed over to ${fallback.selectedRoute}.`,
      }
    }

    if (this.opts.subscriptions.length > 0 && (priority === 'balanced' || priority === 'quality')) {
      const fleetRec = this.recommendFleetRoute(taskDescription, priority)
      return {
        taskComplexity: assessment.score,
        signals: assessment.signals,
        primaryTier: assessment.tier,
        primaryRoute: fleetRec.selectedRoute,
        escalationRoute: fleetRec.fallbackRoute,
        budgetConstrained,
        priority,
        specialty: fleetRec.specialty,
        billingMode: fleetRec.billingMode,
        pcGpuOnline: fleetRec.pcGpuOnline,
        rationale: fleetRec.rationale,
      }
    }

    if (priority === 'quality') {
      return {
        taskComplexity: assessment.score,
        signals: assessment.signals,
        primaryTier: assessment.tier === 'fast' ? 'standard' : 'deep',
        primaryRoute: assessment.tier === 'fast' ? this.opts.tiers.standard : this.opts.tiers.deep,
        escalationRoute: this.opts.tiers.deep,
        budgetConstrained,
        priority,
        specialty,
        billingMode: 'pay-per-token',
        pcGpuOnline: pcGpu.online,
        rationale: 'Quality priority escalates toward deep frontier reasoning tier.',
      }
    }

    if (priority === 'latency' || priority === 'cost') {
      return {
        taskComplexity: assessment.score,
        signals: assessment.signals,
        primaryTier: assessment.tier === 'deep' && priority === 'cost' ? 'standard' : 'fast',
        primaryRoute: assessment.tier === 'deep' && priority === 'cost' ? this.opts.tiers.standard : this.opts.tiers.fast,
        escalationRoute: assessment.tier === 'deep' ? this.opts.tiers.deep : this.opts.tiers.standard,
        budgetConstrained,
        priority,
        specialty,
        billingMode: 'pay-per-token',
        pcGpuOnline: pcGpu.online,
        rationale: `${priority} priority starts on the cheapest/fastest route before escalating.`,
      }
    }

    if (assessment.tier === 'deep') {
      return {
        taskComplexity: assessment.score,
        signals: assessment.signals,
        primaryTier: 'deep',
        primaryRoute: this.opts.tiers.deep,
        escalationRoute: this.opts.tiers.deep,
        budgetConstrained,
        priority,
        specialty,
        billingMode: 'pay-per-token',
        pcGpuOnline: pcGpu.online,
        rationale: 'High complexity routes straight to deep reasoning tier.',
      }
    }

    if (budgetConstrained && assessment.tier === 'standard') {
      return {
        taskComplexity: assessment.score,
        signals: assessment.signals,
        primaryTier: 'fast',
        primaryRoute: this.opts.tiers.fast,
        escalationRoute: this.opts.tiers.standard,
        budgetConstrained: true,
        priority,
        specialty,
        billingMode: 'pay-per-token',
        pcGpuOnline: pcGpu.online,
        rationale: `Budget conservation (${Math.round(remainingRatio * 100)}% left): start fast and escalate only on failure.`,
      }
    }

    return {
      taskComplexity: assessment.score,
      signals: assessment.signals,
      primaryTier: assessment.tier,
      primaryRoute: assessment.tier === 'fast' ? this.opts.tiers.fast : this.opts.tiers.standard,
      escalationRoute: assessment.tier === 'fast' ? this.opts.tiers.standard : this.opts.tiers.deep,
      budgetConstrained,
      priority,
      specialty,
      billingMode: 'pay-per-token',
      pcGpuOnline: pcGpu.online,
      rationale: 'Balanced task routed across default elastic tiers.',
    }
  }

  recordFeedback(route: string, reward: number, latencyMs: number = 0): BanditArmStats {
    return this.ledger.recordBanditFeedback(route, reward, latencyMs)
  }

  listBanditArms(): BanditArmStats[] {
    return this.ledger.listBanditArms()
  }

  selectBanditRoute(candidates: readonly string[], explorationC: number = 0.7): BanditSelection {
    return this.ledger.selectBanditRoute(candidates, explorationC)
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

  deleteRoutingProfile(id: string): boolean {
    return this.ledger.deleteRoutingProfile(id)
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
