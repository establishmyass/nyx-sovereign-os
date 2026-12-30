/**
 * @nyx-os/router — which AI model does which kind of work, what it costs, and what steps in when one fails,
 * `'llm:stream'` spend firewall, and 429 cooldown failover.
 * @module @nyx-os/router
 */

import {
  BaseNyxService,
  offerAbility,
  NyxError,
  defineTool,
  type Disposer,
  type NyxKernel,
  type SettingsStore,
  type ToolRegistry,
} from '@nyx-os/kernel'
import {
  PROVIDER_PRESETS,
  InferenceBlocked,
  type InferenceAttempt,
  LlmAnswerError,
  LlmHttpError,
  explainLlmProblem,
  findCatalogModel,
  findProviderPreset,
  isQuotaOrRateError,
  providerLabel,
  readInferencePolicy,
  splitRoute,
  type CustomProviderRecord,
  type LlmStreamEvent,
  type LlmStreamRequest,
  type NyxLlmService,
  type ProviderProtocol,
  type ReasoningEffort,
  type DiscoveredModelsResult,
} from '@nyx-os/llm'
import type { NyxPulseService } from '@nyx-os/pulse'
import { ENOUGH, armKey, chooseArm, evaluateArms, type Arm, type Reason } from './learning.ts'
import { ModelUsageLedger, dayKey, type GoalAllowance, type RoleRouteMap, type SpendHold } from './ledger.ts'
import { LiveModels, familyOf, isOlder } from './live-models.ts'
import {
  cacheWriteRate,
  estimateUsageCostUsd,
  isOwnServerRoute,
  ratesForInput,
  resolveModelPricing,
} from './pricing.ts'
import { RunBook, type RunEnd, type RunOutcome, type RunVerdict } from './run-book.ts'
import { EFFORTS, USUAL_EFFORT, isHard, mayTryOut, type WorkKind } from './work.ts'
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
  type RoutingWorkInsight,
} from './types.ts'

export type * from './types.ts'
export { MODEL_ROLE_IDS, DEFAULT_ROLE_ROUTES } from './types.ts'
export type { RunEnd, RunOutcome, RunVerdict } from './run-book.ts'
export { EFFORTS, USUAL_EFFORT, type WorkKind } from './work.ts'
export { familyOf } from './live-models.ts'
export { BUILTIN_ROUTING_PROFILES, ModelUsageLedger, dayKey } from './ledger.ts'
export {
  meteredModel,
  estimateUsageCostUsd,
  isOwnServerRoute,
  ratesForInput,
  resolveModelPricing,
} from './pricing.ts'

const ROUTING_PRIORITIES = [
  'balanced',
  'quality',
  'latency',
  'cost',
] as const
const DEFAULT_COOLDOWN_MS = 15 * 60_000
const ONCE_A_DAY_MS = 86_400_000
/** A provider that gave no list is asked again after this. */
const ASK_AGAIN_MS = 3_600_000
/** The owner's switch for learning from what became of her work. */
const LEARNS = 'learnsModels'

const WHY = {
  'chat': 'You chose it for this chat.',
  'by-hand': 'You chose it for this work.',
  'usual': 'The usual one for this work.',
  'stands-in': 'The usual one rests or has no key.',
  'repair': 'A stronger one, because the last try fell short.',
  'enough': 'The cheapest one that did this work well enough.',
  'strongest': 'The strongest one, because the others fell short lately.',
  'try': 'A rare try, to learn whether this one is enough.',
} as const satisfies Record<Reason | 'chat' | 'by-hand' | 'stands-in' | 'repair', string>

/** A piece of work that is about to begin. */
export interface WorkAhead {
  readonly kind: WorkKind
  readonly role: ModelRoleId
  readonly runId: string
  readonly sessionId: string
  /** What she is asked. */
  readonly words: string
  /** A model that was chosen for this conversation. */
  readonly route?: string
  /** What the caller wants, before everything else. */
  readonly effort?: ReasoningEffort
  readonly isAgain?: boolean
}

export interface ModelChoice {
  readonly route: string
  readonly fallbackRoute?: string
  readonly effort: ReasoningEffort
  /** One line for the owner. */
  readonly why: string
}

export interface NyxRouterOptions {
  readonly dbPath?: string
  readonly dailyBudgetUsd?: number
  readonly warnPercent?: number
  readonly hardStopOverBudget?: boolean
  readonly customPricing?: readonly ModelPricingRule[]
  readonly tiers?: ModelTierRoutes
  readonly cooldownDefaultMs?: number
  readonly registerTools?: boolean
  /** How often she looks whether a provider should be asked for its models. 0 for never. */
  readonly modelsEveryMs?: number
  /** For a test that plays through what chance does. */
  readonly random?: () => number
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
    readonly cooldownDefaultMs: number
    readonly registerTools: boolean
    readonly modelsEveryMs: number
    readonly random: () => number
  }
  private kept: { readonly live: LiveModels, readonly book: RunBook } | undefined
  /** When a provider was last asked in vain. */
  private readonly askedInVain = new Map<string, number>()
  /** The address and the key that each provider was last looked at with. Only in memory. */
  private readonly askedWith = new Map<string, string>()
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
      dailyBudgetUsd: options.dailyBudgetUsd ?? 0,
      warnPercent: options.warnPercent ?? 80,
      hardStopOverBudget: options.hardStopOverBudget ?? true,
      customPricing: options.customPricing ?? [],
      tiers: options.tiers ?? {
        fast: 'deepseek/deepseek-flash',
        standard: 'deepseek/deepseek-flash',
        deep: 'deepseek/deepseek-v4-pro',
      },
      cooldownDefaultMs: options.cooldownDefaultMs ?? DEFAULT_COOLDOWN_MS,
      registerTools: options.registerTools ?? true,
      modelsEveryMs: options.modelsEveryMs ?? 0,
      random: options.random ?? Math.random,
    }
  }

  private get ledger(): ModelUsageLedger {
    if (this.ledgerInstance === undefined) {
      throw new NyxError('NyxRouterService has not been started.', 'MODEL_ROUTER_UNINITIALIZED')
    }
    return this.ledgerInstance
  }

  private get on(): { readonly live: LiveModels, readonly book: RunBook } {
    if (this.kept === undefined) throw new NyxError('NyxRouterService has not been started.', 'MODEL_ROUTER_UNINITIALIZED')
    return this.kept
  }
  private get llm(): NyxLlmService | undefined { return this.kernelRef?.get<NyxLlmService>('llm') }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    this.ledgerInstance = new ModelUsageLedger(this.opts.dbPath)
    const llm = kernel.get<NyxLlmService>('llm')
    if (llm !== undefined) {
      for (const provider of this.ledgerInstance.listCustomProviders()) {
        llm.upsertCustomProvider(provider)
      }
    }
    const live = new LiveModels(this.opts.dbPath)
    this.kept = { live, book: new RunBook(this.opts.dbPath) }
    for (const { provider, models, at } of live.all()) llm?.knowModels(provider, models, at)
    if (this.opts.modelsEveryMs > 0) {
      const timer = setInterval(() => { void this.askForModels().catch(() => undefined) }, this.opts.modelsEveryMs)
      timer.unref()
      this.disposers.push(() => { clearInterval(timer) })
    }

    this.disposers.push(
      kernel.on<InferenceAttempt>('llm:attempt', event => { if (this.recordOrigins) this.kept?.book.recordAttempt(event) }),
      kernel.on<{ sessionId: string, origin: string }>('llm:destination', ({ sessionId, origin }) => { if (this.recordOrigins) this.kept?.book.noteDestination(sessionId, origin) }),
      kernel.on<DiscoveredModelsResult>('llm:models', ({ provider, fetchedAt, told = [] }) => { this.kept?.live.keep({ provider, at: fetchedAt, models: told }) }),
      offerAbility(kernel, {
        id: 'models', order: 170, name: 'AI models', about: 'Knows which model does which work, and what it costs.', tools: /^router_/, isFixed: true, words: /\b(?:models?|costs?|spent|spend|budget|limit|tokens?|provider)\b|模型|费用|花了|预算|额度/,
        keys: PROVIDER_PRESETS.flatMap(preset => [
          ...preset.apiKeyEnvs.map(name => ({ name, label: preset.name })),
          ...(preset.baseUrlEnv === undefined ? [] : [{ name: preset.baseUrlEnv, label: `${preset.name}: address` }]),
        ]),
      }),
      kernel.intercept<LlmStreamRequest, AsyncIterable<LlmStreamEvent>>('llm:stream', async (req, next) => this.interceptStream(req, next)),
      kernel.intercept<LlmStreamRequest & { readonly local?: boolean }, AsyncIterable<LlmStreamEvent>>('llm:trial', async (req, next) => this.interceptStream(req, next, true, req.local === true)),
    )

    if (this.opts.registerTools) {
      const tools = kernel.get<ToolRegistry>('tools')
      if (tools !== undefined) {
        this.disposers.push(
          tools.register(defineTool({
            name: 'router_status',
            description: 'See which AI model answers the owner now, what the models used and cost today, what is left of the daily limit, and why a model was chosen for recent tasks.',
            parameters: {},
            execute: () => ({
              answersNow: this.resolveRolePlan('coordinator').primaryRoute,
              ...this.dailySummary(),
              lately: this.recentRuns(8).map(({ at, kind, route, effort, why, costUsd, verdict }) => ({ at: new Date(at).toISOString(), work: kind, route, effort, why, costUsd, verdict })),
              insights: this.routingInsights().filter(item => item.judged > 0),
            }),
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
            needsYes: args => args.op === 'add_custom_provider' ? `Nyx wants to add an AI provider at ${String(args.baseUrl ?? '')}. Your messages may be sent there${typeof args.apiKeyEnv === 'string' && args.apiKeyEnv !== '' ? `, and the key that you saved as ${args.apiKeyEnv}` : ''}. Say yes only when you know who runs it.` : undefined,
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
    this.kept?.live.close()
    this.kept?.book.close()
    this.kept = undefined
    this.ledgerInstance?.close()
    this.ledgerInstance = undefined
    super.stop()
  }

  /** What the provider says that it costs, or else what the table says. */
  private priceOf(provider: string, model: string): ModelPricingRule {
    const known = resolveModelPricing(provider, model, this.opts.customPricing)
    const { inputPerMillion, outputPerMillion, cacheReadPerMillion, cacheWritePerMillion } = this.llm?.toldAbout(`${provider}/${model}`) ?? {}
    if (inputPerMillion === undefined || outputPerMillion === undefined || findProviderPreset(provider)?.flatRatePlan === true || this.opts.customPricing.includes(known)) return known
    // A missing price can appear as a pair of zeroes. Only a known free plan is free.
    if (inputPerMillion + outputPerMillion === 0) return known
    return {
      pattern: `${provider}/${model}`, inputPerMillion, outputPerMillion, cacheReadPerMillion: cacheReadPerMillion ?? inputPerMillion,
      ...(cacheWritePerMillion === undefined ? {} : { cacheWritePerMillion }),
      ...(known.longContext === undefined ? {} : { longContext: known.longContext }),
    }
  }

  /** A server of the owner's own, and plans with a key where one more question costs nothing. */
  private isFree(provider: string, model: string): boolean {
    const price = this.priceOf(provider, model)
    const own = provider.startsWith('own-') ? this.llm?.listCustomProviders().find(item => item.id === provider) : undefined
    if (own !== undefined && !own.apiKeyEnv && !own.headers && ['127.0.0.1', 'localhost', '[::1]'].includes(URL.parse(own.baseUrl)?.hostname ?? '')) return true
    if (price.inputPerMillion !== 0 || price.outputPerMillion !== 0 || price.cacheReadPerMillion !== 0 || cacheWriteRate(price) !== 0) return false
    // A paid custom route can't become free by naming its model "local" or appending ":free".
    return findProviderPreset(provider)?.flatRatePlan === true || this.opts.customPricing.includes(price)
      || provider === 'openrouter' && model.endsWith(':free') || isOwnServerRoute(provider, '')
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
    this.ledger.recordUsage({ day, provider, model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd }, this.goalAllowance(sessionId) ?? undefined)
    this.kept?.book.addCost(sessionId, costUsd)
    this.kernelRef?.emit('router:usage', { sessionId, costUsd })
    this.warnOnce(day)
    return !this.isUsedUp()
  }

  /** undefined for ordinary sessions, null for a task whose policy cannot be verified. */
  private goalAllowance(sessionId = ''): GoalAllowance | undefined | null {
    if (!sessionId.startsWith('goal:')) return undefined
    const id = /^goal:([^:]+):/.exec(sessionId)?.[1]
    if (!id) return null
    try {
      const goal = this.kernelRef?.get<BaseNyxService & { get(id: string): GoalAllowance | undefined }>('goals')?.get(id)
      if (goal?.id !== id || !Number.isFinite(goal.limitUsd) || goal.limitUsd < 0 || !Number.isFinite(goal.usedUsd) || goal.usedUsd < 0) return null
      return goal
    } catch {
      return null
    }
  }

  /** Programs outside the streaming gateway cannot promise a maximum per request. */
  hasHardLimit(sessionId: string): boolean {
    const goal = this.goalAllowance(sessionId)
    return goal === null || (goal !== undefined && goal.limitUsd > 0) || (this.opts.hardStopOverBudget && this.opts.dailyBudgetUsd > 0)
  }

  /** Whether nothing more may be spent today. */
  isUsedUp(): boolean {
    const { dailyBudgetUsd, totalCostUsd, heldUsd } = this.dailySummary()
    return this.opts.hardStopOverBudget && dailyBudgetUsd > 0 && totalCostUsd + heldUsd >= dailyBudgetUsd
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

  /** A choice stands for the newest model of its kind. When the provider offers this account only an older one, that one works, and the owner hears it. */
  private sayOlder(providerId: string): void {
    const used = new Map(this.listRoleRoutes().map(({ role, primaryRoute }) => [role, primaryRoute]))
    for (const { role, primaryRoute: wanted, isByHand } of this.ledger.listRoleRoutes()) {
      const { provider, model } = splitRoute(wanted)
      const route = used.get(role) ?? wanted
      if (isByHand || this.llm?.providerId(provider) !== providerId || !isOlder(route, wanted) || this.missingRoutes.has(wanted)) continue
      this.missingRoutes.add(wanted)
      void this.kernelRef?.get<NyxPulseService>('pulse')?.notify({ title: 'An AI model can\'t be used', body: `${providerLabel(provider)} doesn't offer the model ${model} to you. Until it does, ${splitRoute(route).model} answers.`, urgency: 'high', source: 'router', tags: ['models'] })
    }
  }

  /** A single recipient across every role. Explicit speech services and connection probes
   * use their own endpoints and still pass the independent inference privacy policy. */
  private fixedRoute(roles: readonly RoleRouteEntry[]): string | undefined {
    const route = roles[0]?.primaryRoute
    return roles.length === MODEL_ROLE_IDS.length && roles.every(role =>
      role.isByHand && role.primaryRoute === route && role.fallbackRoute === route) ? route : undefined
  }

  private interceptStream(
    req: LlmStreamRequest,
    next: (override?: LlmStreamRequest) => Promise<AsyncIterable<LlmStreamEvent>>,
    isTrial = false,
    isLocalTrial = false,
  ): AsyncIterable<LlmStreamEvent> {
    const day = this.today()
    const { provider, model } = splitRoute(req.route)
    const isFree = isLocalTrial || this.isFree(provider, model)

    const isBackground = req.purpose === 'auxiliary' || req.purpose === 'transcription'
    const dailyLimit = this.opts.hardStopOverBudget || isBackground ? this.opts.dailyBudgetUsd : 0
    const goal = this.goalAllowance(req.sessionId)
    if (goal === null) throw new NyxError("I couldn't verify this task's spending settings. Try resuming it.", 'GOAL_BUDGET_EXCEEDED')
    const ledger = this.ledger
    let hold: SpendHold | undefined
    let request = req
    if (!isFree && (dailyLimit > 0 || (goal !== undefined && goal.limitUsd > 0))) {
      // An average token/character ratio is not an upper bound. A model's entire input window is.
      // Leave unknown paid routes out of limited work, even when a similarly named model has a price.
      const spec = findCatalogModel(provider, model)
      const live = this.llm?.toldAbout(req.route)
      const price = this.priceOf(provider, model)
      const window = Math.max(spec?.contextWindow ?? 0, live?.contextWindow ?? 0)
      const livePrice = live?.inputPerMillion !== undefined && live.outputPerMillion !== undefined && live.inputPerMillion + live.outputPerMillion > 0
      const priced = this.opts.customPricing.includes(price) || (spec !== undefined && spec.inputPerMillion + spec.outputPerMillion > 0) || livePrice
      const ceiling = ratesForInput(price, window)
      const rates = [ceiling.inputPerMillion, ceiling.cacheReadPerMillion, cacheWriteRate(ceiling), ceiling.outputPerMillion]
      const tier = price.longContext
      if (tier && (!Number.isSafeInteger(tier.fromInputTokens) || tier.fromInputTokens < 1
        || ![tier.inputAndCache, tier.output].every(rate => Number.isFinite(rate) && rate >= 1))) {
        throw new NyxError(`Invalid long-context prices for ${req.route}.`, 'MODEL_PRICE_UNKNOWN')
      }
      if (!priced || !Number.isSafeInteger(window) || window <= 0 || rates.some(rate => !Number.isFinite(rate) || rate < 0)) {
        throw new NyxError(`I can't verify the maximum price of ${req.route}. Choose a model with a known price and context size for this limit.`, 'MODEL_PRICE_UNKNOWN')
      }
      const maxBilledOutputTokens = Math.min(spec?.maxOutputTokens ?? 32_000, req.maxTokens === undefined ? 32_000 : Math.max(1, Math.floor(req.maxTokens) + 8000))
      const inputRate = Math.max(ceiling.inputPerMillion, ceiling.cacheReadPerMillion, cacheWriteRate(ceiling), spec?.cacheWritePerMillion ?? 0)
      const usd = Math.ceil(window * inputRate + maxBilledOutputTokens * ceiling.outputPerMillion) / 1_000_000
      hold = ledger.reserve(day, usd, dailyLimit, goal)
      request = { ...req, maxBilledOutputTokens, maxRetries: 0 }
    }
    /** What it cost, by the model that answered. A provider may know the one that was asked for under another name. */
    const count = (route: string, inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number): void => {
      const answered = splitRoute(route)
      const wasFree = isLocalTrial || this.isFree(answered.provider, answered.model)
      const costUsd = wasFree ? 0 : estimateUsageCostUsd(this.priceOf(answered.provider, answered.model), inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens)
      const usage = { day, ...answered, inputTokens, outputTokens, cacheReadTokens, costUsd }
      if (hold === undefined) ledger.recordUsage(usage, goal)
      else ledger.settle(hold, usage)
      book?.addCost(req.sessionId, costUsd)
      kernelRef?.emit('router:usage', { sessionId: req.sessionId, costUsd })
      if (!wasFree) this.warnOnce(day)
    }
    const sayMissing = (error: unknown): void => { this.sayMissing(req, error) }
    const cooldownMs = this.opts.cooldownDefaultMs
    const kernelRef = this.kernelRef
    const book = this.kept?.book
    // A previous role plan can outlive its destination. Read the current pin again at
    // dispatch, including when a driver retries after the owner changed settings.
    const roles = ledger.listRoleRoutes()
    if (!isTrial && req.purpose !== 'transcription') {
      request = { ...request, mayDispatch: () => {
        const current = this.fixedRoute(ledger.listRoleRoutes())
        return (current === undefined || current === req.route) && req.mayDispatch?.() !== false
      } }
    }
    const pinned = this.fixedRoute(roles) === req.route ? roles[0] : undefined
    if (req.fallbackRoute === req.route && roles.some(role => role.isByHand && role.primaryRoute === req.route && role.fallbackRoute === req.route)) {
      request = { ...request, exactModel: true }
    }
    const asked = pinned ? { ...request, exactModel: true, ...(pinned.effort && roles.every(role => role.effort === pinned.effort) ? { reasoningEffort: pinned.effort } : {}) }
      : isBackground && req.reasoningEffort === undefined ? { ...request, reasoningEffort: USUAL_EFFORT.notes } : request
    const markCooldown = (reason: string): void => {
      this.markRouteCooldown(provider, cooldownMs, reason)
    }

    async function* tracked(): AsyncGenerator<LlmStreamEvent> {
      let inputTokens = 0
      let outputTokens = 0
      let cacheReadTokens = 0
      let cacheWriteTokens = 0
      let hasUsage = false
      let began = false
      let unsent = false
      let refusedKey = false
      let finished = false
      let received = 0
      let answeredBy = req.route
      try {
        const inner = await next(asked)
        for await (const event of inner) {
          began = true
          if ('delta' in event) received += event.delta.length
          if (event.type === 'usage') {
            hasUsage = true
            inputTokens += event.usage.inputTokens
            outputTokens += event.usage.outputTokens
            cacheReadTokens += event.usage.cacheReadTokens
            cacheWriteTokens += event.usage.cacheWriteTokens ?? 0
          } else if (event.type === 'done') {
            answeredBy = event.routeUsed
            finished = true
          }
          yield event
        }
      } catch (error) {
        // A missing key or an explicit pre-stream authentication rejection cannot buy any
        // inference. Timeouts, ambiguous failures, and even a 401 after output keep the hold.
        unsent = !began && error instanceof InferenceBlocked && error.beforeTransport
        refusedKey = !began && ((error instanceof LlmAnswerError && error.kind === 'no-key')
          || (error instanceof LlmHttpError && error.status === 401))
        if (!isTrial && isQuotaOrRateError(error)) {
          markCooldown('rate-limit-429')
        }
        if (!isTrial) sayMissing(error)
        throw error
      } finally {
        // An answer that is stopped in the middle never says what it cost. It still costs, so count it roughly.
        if (!hasUsage && received > 0) {
          ({ newTokens: inputTokens, knownTokens: cacheReadTokens } = roughInput(req))
          outputTokens = Math.ceil(received / 4)
        }
        // Several drivers synthesize zeroes when the usage block is absent. That isn't a receipt.
        const valid = finished && hasUsage && inputTokens + cacheReadTokens + cacheWriteTokens > 0
          && [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens].every(n => Number.isSafeInteger(n) && n >= 0)
        // A local denial belongs in the privacy log only. Never count a provider
        // call or release an ambiguous hold after an earlier transport attempt.
        if (unsent) {
          if (hold !== undefined) ledger.cancelUnsent(hold)
        } else if (hold === undefined || valid || refusedKey) count(answeredBy, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens)
      }
    }

    return tracked()
  }

  /** Change how much the models may cost per day, from the next call on. `0` means no limit. */
  setDailyBudget(usd: number): void {
    if (!Number.isFinite(usd) || usd < 0) throw new RangeError('The daily limit is an amount in dollars, or 0 for no limit.')
    this.opts.dailyBudgetUsd = usd
    this.warnedDays.clear()
    if (this.opts.hardStopOverBudget && usd > 0) this.kernelRef?.emit('router:hard-limit', { usd })
  }

  /** The owner's day, not the server's. A limit for the day starts again at midnight where they live. */
  private today(): string {
    return dayKey(this.kernelRef?.get<{ ownerTimeZone?: () => string } & BaseNyxService>('agent')?.ownerTimeZone?.())
  }

  goalSpend(id: string): { chargedUsd: number, heldUsd: number } { return this.ledger.goalSpend(id) }

  dailySummary(day: string = this.today()): DailySpendSummary {
    return this.ledger.dailySummary(this.opts.dailyBudgetUsd, day)
  }

  /** What the owner didn't choose by name follows the newest version of its model. */
  listRoleRoutes(): RoleRouteEntry[] {
    return this.ledger.listRoleRoutes().map((entry) => {
      if (entry.isByHand) return entry
      const [primaryRoute, fallbackRoute] = this.newestPair(entry.primaryRoute, entry.fallbackRoute)
      return { ...entry, primaryRoute, fallbackRoute }
    })
  }

  /** The newest versions of two models, by what their provider offers now. Of two versions of the same model only the newer one moves on. */
  newestPair(a: string, b: string): [string, string] {
    const { live } = this.on
    const newest = (route: string): string => live.newest(route, provider => this.llm?.providerId(provider) ?? provider)
    const [first, second] = [familyOf(a), familyOf(b)]
    if (a === b || first === undefined || first.name !== second?.name) return [newest(a), newest(b)]
    const isFirstNewer = first.version.map((part, at) => part - (second.version[at] ?? 0)).find(part => part !== 0) ?? 0
    return isFirstNewer > 0 ? [newest(a), b] : [a, newest(b)]
  }

  /** Routes from an earlier version, of which nobody knows yet whether the owner chose them one by one. */
  hasUnsettledRoutes(): boolean { return this.ledger.hasUnsettledRoutes() }
  settleRoutes(): void { this.ledger.settleRoutes() }

  /** Ask every provider with a key which models it has: once a day, and soon after a key was added. */
  async askForModels(now: number = Date.now()): Promise<void> {
    const { llm, kept } = this
    if (llm === undefined || kept === undefined) return
    await Promise.all(llm.listProviderStatuses().map(async ({ id, configured, supportsLiveModels }) => {
      if (!configured) {
        // With the next key it is asked at once.
        this.askedInVain.delete(id)
        const last = kept.live.all().find(({ provider }) => provider === id)
        if (last !== undefined && last.at > 0) kept.live.keep({ ...last, at: 0 })
        return
      }
      if (!supportsLiveModels) return
      const { baseUrl, apiKey = '' } = await llm.resolveEndpoint(`${id}/_list`)
      const access = `${baseUrl} ${apiKey}`
      // A key that was put in the place of another one can use other models.
      const isOther = (this.askedWith.get(id) ?? access) !== access
      this.askedWith.set(id, access)
      if (!isOther && (now - kept.live.at(id) < ONCE_A_DAY_MS || now - (this.askedInVain.get(id) ?? 0) < ASK_AGAIN_MS)) return
      this.askedInVain.set(id, now)
      const { source } = await llm.discoverProviderModels(id, { force: true })
      if (source !== 'live') return
      this.askedInVain.delete(id)
      this.sayOlder(id)
    }))
  }

  // Which model does a piece of work, how hard it thinks, and what became of it.

  /** @returns the owner's choice for this work, or the usual effort. */
  effortOf(kind: WorkKind, role?: ModelRoleId): ReasoningEffort {
    const own = this.ledger.listRoleRoutes().find(entry => entry.role === (role ?? (kind === 'picture' ? 'vision-gui' : undefined)))?.effort
    return own ?? (kind === 'helper' && role !== undefined && isHard(role) ? 'high' : USUAL_EFFORT[kind])
  }

  get learns(): boolean { return this.kernelRef?.get<SettingsStore>('settings')?.get(LEARNS) !== false }
  setLearns(isOn: boolean): void { this.kernelRef?.get<SettingsStore>('settings')?.set(LEARNS, isOn) }

  /** Choose for the work that begins now, and open its row. In a conversation the first choice stays, because another one empties the provider's cache. */
  chooseFor(work: WorkAhead, now: number = Date.now()): ModelChoice {
    const { book } = this.on
    const { kind, sessionId } = work
    const usual = this.usualFor(work)
    const begun = book.begunWith(sessionId, kind, now)
    // What was only tried ends where the talk turns to money, messages or a deadline.
    const isRisky = begun?.why === WHY.try && !mayTryOut(work.words)
    const isStill = begun !== undefined && !isRisky && work.route === undefined && begun.usualRoute === usual.route && !usual.hasOwnEffort && !this.isRouteCooling(begun.route) && (begun.route === usual.route || (usual.isFree && this.learns))
    const arm: Arm & { readonly why: string } = isStill ? begun : this.learnedFor(work, usual, now) ?? usual
    const effort = work.effort ?? (isStill || usual.hasOwnEffort ? arm.effort : book.effortIn(sessionId, arm.route, now) ?? arm.effort)
    const { why } = arm
    book.keepBegun(sessionId, kind, { usualRoute: usual.route, route: arm.route, effort, why }, now)
    book.begin({ runId: work.runId, sessionId, kind, route: arm.route, effort, why, words: work.words, isAgain: work.isAgain === true }, now)
    const fallbackRoute = arm.route === usual.route ? usual.fallbackRoute : usual.route
    return { route: arm.route, ...(fallbackRoute === undefined ? {} : { fallbackRoute }), effort, why }
  }

  /** What does this work as long as nothing speaks for another one. */
  private usualFor({ kind, role, route }: WorkAhead): Arm & { readonly fallbackRoute?: string, readonly priority: RoutingPriority, readonly why: string, readonly isFree: boolean, readonly hasOwnEffort: boolean } {
    const entry = this.ledger.listRoleRoutes().find(item => item.role === role)
    const hasOwnEffort = entry?.effort !== undefined
    if (route !== undefined) return { route, priority: entry?.priority ?? 'balanced', effort: this.effortOf(kind, role), why: WHY.chat, isFree: false, hasOwnEffort }
    const isByHand = entry?.isByHand === true
    // A model that the owner named for this work does the second try too, and only thinks harder.
    const plan = this.resolveRolePlan(kind === 'repair' && !isByHand ? 'architect' : role)
    const why = plan.cooledDownFallback ? WHY['stands-in'] : kind === 'repair' && !isByHand ? WHY.repair : isByHand ? WHY['by-hand'] : WHY.usual
    return { route: plan.primaryRoute, fallbackRoute: plan.fallbackRoute, priority: plan.priority, effort: kind === 'repair' && !hasOwnEffort ? USUAL_EFFORT.repair : this.effortOf(kind, role), why, isFree: !isByHand && !hasOwnEffort && !plan.cooledDownFallback, hasOwnEffort }
  }

  /** Configured, non-cooling candidate routes allowed by the inference privacy policy. */
  private adaptiveCandidates(usual: ReturnType<NyxRouterService['usualFor']>, strongest: Arm): string[] {
    const routes = [usual.route]
    const seen = new Set<string>(routes)
    const configured = this.listConfiguredProviders()
    const policy = readInferencePolicy(this.kernelRef?.get<SettingsStore>('settings'))
    const origins = policy.restricted
      ? new Map((this.llm?.listProviderStatuses() ?? []).map(item => [item.id, URL.parse(item.baseUrl)?.origin ?? '']))
      : undefined
    const allowedOrigin = (route: string): boolean => {
      if (!policy.restricted || !origins) return true
      const provider = splitRoute(route).provider
      const origin = origins.get(provider) ?? origins.get(this.llm?.providerId(provider) ?? provider) ?? ''
      return origin !== '' && policy.origins.includes(origin)
    }
    const push = (route: string | undefined): void => {
      if (!route || seen.has(route) || routes.length >= 4) return
      if (!this.isRouteUsable(route, configured) || !allowedOrigin(route)) return
      seen.add(route)
      routes.push(route)
    }
    if (allowedOrigin(strongest.route) && !seen.has(strongest.route)) {
      seen.add(strongest.route)
      routes.push(strongest.route)
    }
    push(usual.fallbackRoute)
    if (configured.size > 0) {
      for (const entry of this.listRoleRoutes()) {
        if (!entry.isByHand) push(entry.primaryRoute)
      }
      push(this.opts.tiers.fast)
      push(this.opts.tiers.standard)
      push(this.opts.tiers.deep)
    }
    return routes
  }

  private armsFor(kind: WorkKind, usual: Arm, strongest: Arm, routes: readonly string[]): Arm[] {
    const list: Arm[] = kind === 'chat'
      ? [usual, ...routes.filter(route => route !== usual.route && route !== strongest.route).map(route => ({ route, effort: usual.effort })), strongest]
      : routes.flatMap(route => EFFORTS.map(level => ({ route, effort: level })))
    const unique: Arm[] = []
    const seen = new Set<string>()
    for (const arm of list) {
      const key = armKey(arm)
      if (!seen.has(key)) { seen.add(key); unique.push(arm) }
    }
    return unique
  }

  /**
   * Another model or effort, when what became of earlier work speaks for it. Only the second look says that work was
   * good. In a chat silence proves little, so there effort is never lowered below usual: another configured route or
   * the strong model steps in when long-term results speak for it.
   */
  private learnedFor({ kind, words, effort }: WorkAhead, usual: ReturnType<NyxRouterService['usualFor']>, now: number): Arm & { readonly why: string } | undefined {
    const learnable: readonly WorkKind[] = ['goal', 'chat', 'helper', 'plan', 'check']
    if (!learnable.includes(kind) || !usual.isFree || effort !== undefined || !this.learns) return undefined
    if (this.fixedRoute(this.ledger.listRoleRoutes()) !== undefined) return undefined
    const strong = this.resolveRolePlan('architect')
    const strongest: Arm = { route: strong.cooledDownFallback ? usual.route : strong.primaryRoute, effort: 'high' }
    const routes = this.adaptiveCandidates(usual, strongest)
    const { arm, reason } = chooseArm({
      usual, strongest, now,
      priority: usual.priority,
      arms: this.armsFor(kind, usual, strongest, routes),
      runs: this.on.book.judged(kind),
      priceOf: ({ route }) => { const { provider, model } = splitRoute(route); const price = this.priceOf(provider, model); return price.inputPerMillion + price.outputPerMillion },
      mayTry: mayTryOut(words),
      random: this.opts.random,
    })
    return reason === 'usual' ? undefined : { ...arm, why: WHY[reason] }
  }

  /** Long-term adaptive routing evaluation across learnable work kinds. */
  routingInsights(now: number = Date.now()): RoutingWorkInsight[] {
    const pairs: readonly (readonly [WorkKind, ModelRoleId])[] = [
      ['goal', 'coder'],
      ['chat', 'coordinator'],
      ['helper', 'companion'],
      ['plan', 'heartbeat-daemon'],
      ['check', 'architect'],
    ]
    const strong = this.resolveRolePlan('architect')
    return pairs.map(([kind, role]) => {
      const usual = this.usualFor({ kind, role, runId: '', sessionId: '', words: '' })
      const strongest: Arm = { route: strong.cooledDownFallback ? usual.route : strong.primaryRoute, effort: 'high' }
      const routes = usual.isFree && this.fixedRoute(this.ledger.listRoleRoutes()) === undefined
        ? this.adaptiveCandidates(usual, strongest)
        : [usual.route]
      const arms = this.armsFor(kind, usual, strongest, routes)
      const evaluated = evaluateArms({
        usual, strongest, arms, now,
        priority: usual.priority,
        runs: this.on.book.judged(kind),
        priceOf: ({ route }) => { const { provider, model } = splitRoute(route); const price = this.priceOf(provider, model); return price.inputPerMillion + price.outputPerMillion },
      })
      return {
        kind,
        judged: evaluated.judged,
        needed: ENOUGH,
        ready: evaluated.ready,
        priority: usual.priority,
        selected: { route: evaluated.best.route, effort: evaluated.best.effort, reason: WHY[evaluated.reason] },
        arms: evaluated.insights.filter(item => item.samples > 0),
      }
    })
  }

  /** The work in this conversation ended. */
  noteEnd(sessionId: string, end: { readonly ended: RunEnd, readonly route?: string, readonly steps: number, readonly ms: number, readonly verdict?: RunVerdict }): void { this.kept?.book.end(sessionId, end) }
  /** What the second look or the owner says about the newest work in a conversation. */
  noteVerdict(sessionId: string, verdict: RunVerdict): void { this.kept?.book.judge(sessionId, verdict) }
  get recordOrigins(): boolean { return this.kernelRef?.get<SettingsStore>('settings')?.get('modelOriginHistory') !== false }
  setOriginHistory(enabled: boolean): void { this.kernelRef?.require<SettingsStore>('settings').set('modelOriginHistory', enabled) }
  clearOriginHistory(): void { this.on.book.clearAttempts() }

  modelActivity(): ReturnType<RunBook['activity']> { return this.on.book.activity() }

  recentRuns(limit: number = 20, sessionId?: string): RunOutcome[] { return this.on.book.recent(limit, sessionId) }

  /** A verified single-model selection, including background and vision work. */
  useOnly(route: string, effort: ReasoningEffort | ''): void {
    this.ledger.useOnly(route, effort)
    this.llm?.invalidateRoutes()
  }

  setRoleRoute(role: ModelRoleId, patch: RoleRoutePatch): RoleRouteEntry {
    if (!MODEL_ROLE_IDS.includes(role)) {
      throw new NyxError(`Unknown model role "${role}".`, 'MODEL_ROUTER_VALIDATION')
    }
    const primary = patch.primaryRoute?.trim()
    const fixed = primary && !patch.fallbackRoute?.trim() && patch.isByHand !== false
    const entry = this.ledger.upsertRoleRoute(role, fixed ? { ...patch, fallbackRoute: primary } : patch)
    if (primary || patch.fallbackRoute || patch.isByHand !== undefined) this.llm?.invalidateRoutes()
    return entry
  }

  /**
   * Resolve the live primary & fallback routes for a declarative cognitive role,
   * respecting active 429 cooldowns.
   */
  resolveRolePlan(role: ModelRoleId): {
    role: ModelRoleId
    primaryRoute: string
    fallbackRoute: string
    priority: RoutingPriority
    cooledDownFallback: boolean
  } {
    const entry = this.listRoleRoutes().find(r => r.role === role)
    const primaryDefault = entry?.primaryRoute ?? this.opts.tiers.standard
    const fallbackDefault = entry?.fallbackRoute ?? this.opts.tiers.deep
    const priority = entry?.priority ?? 'balanced'

    // Explicitly choosing the same route twice means this is the only recipient.
    // A missing key, exhausted account or cooldown must never widen that choice.
    if (entry?.isByHand && primaryDefault === fallbackDefault) {
      return { role, primaryRoute: primaryDefault, fallbackRoute: primaryDefault, priority, cooledDownFallback: false }
    }
    const configured = this.listConfiguredProviders()
    const isPrimaryUsable = this.isRouteUsable(primaryDefault, configured)
    // A manual pair also defines the complete recipient list. An unavailable
    // alternate must never recruit a third provider from automatic routing.
    if (entry?.isByHand) {
      const canSubstitute = this.isRouteUsable(fallbackDefault, configured)
      const primaryRoute = !isPrimaryUsable && canSubstitute ? fallbackDefault : primaryDefault
      return {
        role, primaryRoute, fallbackRoute: canSubstitute ? fallbackDefault : primaryRoute,
        priority, cooledDownFallback: primaryRoute !== primaryDefault,
      }
    }
    if (!isPrimaryUsable) {
      const promotedPrimary = this.isRouteUsable(fallbackDefault, configured)
        ? fallbackDefault
        : this.pickHealthyBackupRoute(primaryDefault, configured, isHard(role))
      const secondaryFallback = this.pickHealthyBackupRoute(promotedPrimary, configured)
      return {
        role,
        primaryRoute: promotedPrimary,
        fallbackRoute: secondaryFallback,
        priority,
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

  private pickHealthyBackupRoute(excludeRoute: string, configured: ReadonlySet<string>, needsStrong: boolean = false): string {
    if (configured.size > 0) {
      const configuredCandidates = [
        ...(needsStrong ? [this.opts.tiers.deep, this.opts.tiers.fast] : [this.opts.tiers.fast, this.opts.tiers.deep]),
        'openai/gpt-6.2-sol',
        'anthropic/claude-sonnet-5-6',
        'google/gemini-4-neon',
        'xai/grok-4.7',
        'openrouter/openrouter/auto',
        'moonshot/kimi-k3.1-pro',
        'zai/glm-5.4',
        'minimax/MiniMax-M3.1-Flash',
        'qwen/qwen4-max',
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
    cooldowns: RouteCooldownEntry[]
    elasticFallback: string
  } {
    return {
      cooldowns: this.listActiveCooldowns(now),
      elasticFallback: this.opts.tiers.deep,
    }
  }

  listRoutingProfiles(): RoutingProfileRecord[] {
    return this.ledger.listRoutingProfiles()
  }

  applyRoutingProfile(id: string): { profile: RoutingProfileRecord; roles: RoleRouteEntry[] } {
    const result = this.ledger.applyRoutingProfile(id)
    this.llm?.invalidateRoutes()
    return result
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
    const before = this.ledger.listCustomProviders()
    const saved = this.ledger.upsertCustomProvider(input)
    // Another address has other models, also after the next start.
    if (before.some(({ id, baseUrl }) => id === saved.id && baseUrl !== saved.baseUrl)) {
      this.kept?.live.forget(saved.id)
      this.askedInVain.delete(saved.id)
    }
    this.llm?.upsertCustomProvider(saved)
    return saved
  }

  removeCustomProvider(id: string): boolean {
    const removed = this.ledger.removeCustomProvider(id)
    if (removed) {
      this.llm?.removeCustomProvider(id)
      this.kept?.live.forget(id.trim().toLowerCase())
    }
    return removed
  }
}
