/**
 * SQLite-backed daily token and USD spend ledger for `@nyx-os/router`.
 * @module @nyx-os/router/ledger
 */

import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { openPrivateDatabase, NyxError, atOnce } from '@nyx-os/kernel'
import type { CustomProviderRecord, ProviderProtocol, ReasoningEffort } from '@nyx-os/llm'
import {
  DEFAULT_ROLE_ROUTES,
  MODEL_ROLE_IDS,
  type DailySpendSummary,
  type ModelRoleId,
  type ModelUsageRow,
  type RoleRouteEntry,
  type RoleRoutePatch,
  type RoutingPriority,
  type RoutingProfileRecord,
} from './types.ts'

export type RoleRouteMap = Record<ModelRoleId, { primaryRoute: string; fallbackRoute: string; priority: RoutingPriority }>

export const BUILTIN_ROUTING_PROFILES: readonly Omit<RoutingProfileRecord, 'updatedAt'>[] = [
  {
    id: 'frontier-5-crown',
    name: '5-Crown Frontier',
    description: 'Claude Fable 5.2 / Opus 5.6 + GPT-6.3 Astra + Gemini 4 Neon + Grok 4.7 + DeepSeek Flash',
    builtIn: true,
    roles: {
      coordinator: { primaryRoute: 'anthropic/claude-opus-5-6', fallbackRoute: 'google/gemini-4-neon', priority: 'balanced' },
      architect: { primaryRoute: 'anthropic/claude-fable-5-2', fallbackRoute: 'openai-codex/gpt-6.3-astra', priority: 'quality' },
      coder: { primaryRoute: 'anthropic/claude-sonnet-5-6', fallbackRoute: 'openai-codex/gpt-6.2-sol', priority: 'balanced' },
      researcher: { primaryRoute: 'xai/grok-4.7', fallbackRoute: 'google/gemini-4-neon', priority: 'balanced' },
      'vision-gui': { primaryRoute: 'openai-codex/gpt-6.3-astra', fallbackRoute: 'google/gemini-4-neon', priority: 'balanced' },
      companion: { primaryRoute: 'google/gemini-4-neon', fallbackRoute: 'anthropic/claude-sonnet-5-6', priority: 'balanced' },
      'heartbeat-daemon': { primaryRoute: 'deepseek/deepseek-flash', fallbackRoute: 'google/gemini-helium', priority: 'cost' },
    },
  },
  {
    id: 'deepseek-sovereign',
    name: 'DeepSeek Economy',
    description: 'Single-key ultra-low-cost profile using DeepSeek V4.1 Flash & DeepSeek V4 Pro',
    builtIn: true,
    roles: {
      coordinator: { primaryRoute: 'deepseek/deepseek-flash', fallbackRoute: 'deepseek/deepseek-v4-pro', priority: 'cost' },
      architect: { primaryRoute: 'deepseek/deepseek-v4-pro', fallbackRoute: 'deepseek/deepseek-flash', priority: 'quality' },
      coder: { primaryRoute: 'deepseek/deepseek-flash', fallbackRoute: 'deepseek/deepseek-v4-pro', priority: 'balanced' },
      researcher: { primaryRoute: 'deepseek/deepseek-v4-pro', fallbackRoute: 'deepseek/deepseek-flash', priority: 'balanced' },
      'vision-gui': { primaryRoute: 'deepseek/deepseek-flash', fallbackRoute: 'deepseek/deepseek-flash', priority: 'balanced' },
      companion: { primaryRoute: 'deepseek/deepseek-flash', fallbackRoute: 'deepseek/deepseek-v4-pro', priority: 'balanced' },
      'heartbeat-daemon': { primaryRoute: 'deepseek/deepseek-flash', fallbackRoute: 'deepseek/deepseek-flash', priority: 'cost' },
    },
  },
  {
    id: 'coding-plans-cn',
    name: 'CN Coding Plans',
    description: 'Flat-rate GLM Coding Plan + Kimi Code Plan + Qwen Token Plan + Volcengine Ark Plan',
    builtIn: true,
    roles: {
      coordinator: { primaryRoute: 'kimi-code/kimi-k3.1-pro', fallbackRoute: 'glm-coding/glm-5.4', priority: 'balanced' },
      architect: { primaryRoute: 'kimi-code/kimi-k3.1-pro', fallbackRoute: 'qwen-token-plan/qwen4-max', priority: 'quality' },
      coder: { primaryRoute: 'glm-coding/glm-5.4', fallbackRoute: 'volcengine-coding/ark-code-latest', priority: 'balanced' },
      researcher: { primaryRoute: 'qwen-token-plan/qwen4-max', fallbackRoute: 'kimi-code/kimi-k3.1-pro', priority: 'balanced' },
      'vision-gui': { primaryRoute: 'glm-coding/glm-5.4', fallbackRoute: 'qwen-token-plan/qwen4-max', priority: 'balanced' },
      companion: { primaryRoute: 'kimi-code/kimi-k3.1-pro', fallbackRoute: 'glm-coding/glm-5.3-flash', priority: 'balanced' },
      'heartbeat-daemon': { primaryRoute: 'glm-coding/glm-5.3-flash', fallbackRoute: 'deepseek/deepseek-flash', priority: 'cost' },
    },
  },
]

/** What earlier versions wrote into a new home, as far as it was something else than today: the kind of work and its two models. */
const EARLIER_ROLE_ROUTES: readonly (readonly [ModelRoleId, string, string])[] = [
  ['coordinator', 'anthropic/claude-opus-5-5', 'google/gemini-4-neon'],
  ['architect', 'anthropic/claude-fable-5-2', 'openai-codex/gpt-6.2-astra'],
  ['coder', 'anthropic/claude-sonnet-5-5', 'openai-codex/gpt-6.2-sol'],
  ['vision-gui', 'openai-codex/gpt-6.2-astra', 'google/gemini-4-neon'],
  ['companion', 'google/gemini-4-neon', 'anthropic/claude-sonnet-5-5'],
  ['heartbeat-daemon', 'deepseek/deepseek-flash', 'google/gemini-3.8-flash'],
  // The very first version.
  ['coordinator', 'anthropic/claude-opus-5-5', 'google/gemini-4-carbon'],
  ['architect', 'anthropic/claude-opus-5-5', 'openai-codex/gpt-6.2-astra'],
  ['researcher', 'xai/grok-4.7', 'google/gemini-4-carbon'],
  ['vision-gui', 'openai-codex/gpt-6.2-astra', 'google/gemini-4-carbon'],
  ['companion', 'google/gemini-4-carbon', 'anthropic/claude-sonnet-5-5'],
]

type SqlRow = Record<string, SQLOutputValue>
type RoleRoute = RoleRouteMap[ModelRoleId]

/** A model on the owner's computer, from when she could use one there. */
const isAtHome = (route: string): boolean => route.startsWith('pc-gpu/')

/** Routes from before. What pointed to the owner's computer goes to the model that talks with them, or else to the usual one for its work. */
export function withoutHomeModels(roles: Partial<RoleRouteMap>): RoleRouteMap {
  const { coordinator } = roles
  const talks = coordinator === undefined ? undefined : [coordinator.primaryRoute, coordinator.fallbackRoute].find(route => !isAtHome(route))
  return Object.fromEntries(DEFAULT_ROLE_ROUTES.flatMap(({ role, ...usual }): [ModelRoleId, RoleRoute][] => {
    const saved = roles[role]
    if (saved === undefined) return []
    const { primaryRoute, fallbackRoute, priority } = saved
    const first = [primaryRoute, fallbackRoute].find(route => !isAtHome(route)) ?? talks ?? usual.primaryRoute
    return [[role, {
      primaryRoute: first,
      fallbackRoute: isAtHome(fallbackRoute) ? first === usual.fallbackRoute ? usual.primaryRoute : usual.fallbackRoute : fallbackRoute,
      priority: /^(?:pc-gpu-preferred|sovereign-local)$/.test(priority) ? usual.priority : priority,
    }]]
  })) as RoleRouteMap
}

function asString(value: SQLOutputValue | undefined): string {
  return typeof value === 'string' ? value : ''
}

function asNumber(value: SQLOutputValue | undefined): number {
  return typeof value === 'number' ? value : 0
}

/** The day (`2026-12-24`) on a clock in this time zone. */
export function dayKey(timeZone: string = 'UTC', date: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
}

function rowToUsage(row: SqlRow): ModelUsageRow {
  return {
    day: asString(row.day),
    provider: asString(row.provider),
    model: asString(row.model),
    calls: asNumber(row.calls),
    inputTokens: asNumber(row.input_tokens),
    outputTokens: asNumber(row.output_tokens),
    cacheReadTokens: asNumber(row.cache_read_tokens),
    costUsd: Number(asNumber(row.cost_usd).toFixed(6)),
  }
}

/** A bill outlives its stream. A missing final usage report must not restore spending power. */
export interface SpendHold {
  readonly id: string
  readonly day: string
  readonly goalId: string
  readonly usd: number
}

export interface GoalAllowance {
  readonly id: string
  readonly usedUsd: number
  /** Zero disables the task limit. Any daily limit still applies. */
  readonly limitUsd: number
}

/** Durable per-day, per-model usage ledger backed by `node:sqlite`. */
export class ModelUsageLedger {
  private readonly db: DatabaseSync
  private closed = false

  constructor(dbPath: string) {
    this.db = openPrivateDatabase(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS usage_ledger (
        day TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        calls INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        saved_usd REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (day, provider, model)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS spend_holds (
        id TEXT PRIMARY KEY,
        day TEXT NOT NULL,
        goal_id TEXT NOT NULL,
        usd REAL NOT NULL CHECK (usd > 0)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS holds_by_day ON spend_holds(day);
      CREATE INDEX IF NOT EXISTS holds_by_goal ON spend_holds(goal_id);
      CREATE TABLE IF NOT EXISTS goal_charges (
        id TEXT PRIMARY KEY,
        usd REAL NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS role_routes (
        role TEXT PRIMARY KEY,
        primary_route TEXT NOT NULL,
        fallback_route TEXT NOT NULL,
        priority TEXT NOT NULL DEFAULT 'balanced',
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS custom_providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        protocol TEXT NOT NULL DEFAULT 'openai',
        base_url TEXT NOT NULL,
        api_key_env TEXT,
        models_json TEXT NOT NULL DEFAULT '[]',
        headers_json TEXT,
        flat_rate_plan INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS routing_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        roles_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
    `)
    this.ensureSavedUsdColumn()
    this.ensureChoiceColumns()
    this.seedDefaultRoleRoutes()
    this.leaveHomeModels()
  }

  private leaveHomeModels(): void {
    const saved = Object.fromEntries(this.listRoleRoutes().map(entry => [entry.role, entry]))
    for (const [role, route] of Object.entries(withoutHomeModels(saved)) as [ModelRoleId, RoleRoute][]) {
      const { primaryRoute, fallbackRoute, priority } = saved[role] ?? route
      if (primaryRoute !== route.primaryRoute || fallbackRoute !== route.fallbackRoute || priority !== route.priority) this.upsertRoleRoute(role, { ...route, isByHand: saved[role]?.isByHand ?? false })
    }
  }

  private seedDefaultRoleRoutes(): void {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO role_routes (role, primary_route, fallback_route, priority, updated_at, by_hand)
      VALUES (?, ?, ?, ?, ?, 0)
    `)
    const now = Date.now()
    for (const entry of DEFAULT_ROLE_ROUTES) {
      stmt.run(entry.role, entry.primaryRoute, entry.fallbackRoute, entry.priority, now)
    }
  }

  /** In a file from before nobody knows who chose a route. Only what stands there from the first day is surely no choice. */
  private ensureChoiceColumns(): void {
    const columns = new Set((this.db.prepare('PRAGMA table_info(role_routes)').all() as SqlRow[]).map(column => asString(column.name)))
    if (!columns.has('effort')) this.db.exec("ALTER TABLE role_routes ADD COLUMN effort TEXT NOT NULL DEFAULT ''")
    if (columns.has('by_hand')) return
    atOnce(this.db, () => {
      this.db.exec('ALTER TABLE role_routes ADD COLUMN by_hand INTEGER')
      const set = this.db.prepare('UPDATE role_routes SET by_hand = 0 WHERE role = ? AND primary_route = ? AND fallback_route = ?')
      for (const { role, primaryRoute, fallbackRoute } of DEFAULT_ROLE_ROUTES) set.run(role, primaryRoute, fallbackRoute)
      for (const row of EARLIER_ROLE_ROUTES) set.run(...row)
    })
  }

  /** Routes from before, of which nobody knows yet whether the owner chose them one by one. */
  hasUnsettledRoutes(): boolean {
    return this.db.prepare('SELECT 1 FROM role_routes WHERE by_hand IS NULL').get() !== undefined
  }

  /** What is still open now counts as chosen by hand, and nobody asks again. */
  settleRoutes(): void { this.db.exec('UPDATE role_routes SET by_hand = 1 WHERE by_hand IS NULL') }

  private ensureSavedUsdColumn(): void {
    const columns = this.db.prepare('PRAGMA table_info(usage_ledger)').all() as SqlRow[]
    if (!columns.some(col => asString(col.name) === 'saved_usd')) {
      this.db.exec('ALTER TABLE usage_ledger ADD COLUMN saved_usd REAL NOT NULL DEFAULT 0')
    }
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new NyxError('Model usage ledger is closed.', 'MODEL_LEDGER_CLOSED')
    }
  }

  goalSpend(id: string): { chargedUsd: number, heldUsd: number } {
    const chargedUsd = asNumber(this.db.prepare('SELECT usd FROM goal_charges WHERE id = ?').get(id)?.usd)
    const heldUsd = asNumber(this.db.prepare('SELECT SUM(usd) AS usd FROM spend_holds WHERE goal_id = ?').get(id)?.usd)
    return { chargedUsd, heldUsd }
  }

  /** One writer lock covers BOTH checks and the hold. Goal charges survive midnight and a crash before router:usage. */
  reserve(day: string, usd: number, dailyLimitUsd: number, goal?: GoalAllowance): SpendHold {
    if (!Number.isFinite(usd) || usd <= 0) throw new Error('Invalid model reservation.')
    return atOnce(this.db, () => {
      if (dailyLimitUsd > 0) {
        const spent = asNumber(this.db.prepare('SELECT SUM(cost_usd) AS spent FROM usage_ledger WHERE day = ?').get(day)?.spent)
        const pending = asNumber(this.db.prepare('SELECT SUM(usd) AS usd FROM spend_holds WHERE day = ?').get(day)?.usd)
        if (spent + pending + usd > dailyLimitUsd) {
          throw new NyxError(`Today's limit for the AI model is used up or too small to reserve $${usd} for this call. $${spent} spent, $${pending} pending. Check Settings, AI model.`, 'MODEL_BUDGET_EXCEEDED')
        }
      }
      if (goal !== undefined) {
        const { chargedUsd, heldUsd } = this.goalSpend(goal.id)
        const spent = Math.max(chargedUsd, goal.usedUsd)
        if (goal.limitUsd !== 0 && spent + heldUsd + usd > goal.limitUsd) {
          throw new NyxError(`I paused before calling the model. Its maximum cost is $${usd} including the full context and answer. $${spent} spent, $${heldUsd} pending, $${goal.limitUsd} limit.`, 'GOAL_BUDGET_EXCEEDED')
        }
        this.saveGoalCharge(goal.id, spent)
      }
      const hold = { id: randomUUID(), day, goalId: goal?.id ?? '', usd }
      this.db.prepare('INSERT INTO spend_holds (id, day, goal_id, usd) VALUES (?, ?, ?, ?)').run(hold.id, day, hold.goalId, usd)
      return hold
    })
  }

  /** Cancel only when the privacy gate confirms nothing reached the transport. */
  cancelUnsent(hold: SpendHold): void { this.consume(hold) }

  private consume(hold: SpendHold): void {
    this.ensureOpen()
    const deleted = this.db.prepare('DELETE FROM spend_holds WHERE id = ? AND day = ? AND goal_id = ? AND usd = ?').run(hold.id, hold.day, hold.goalId, hold.usd)
    if (deleted.changes !== 1) throw new Error('Unknown model reservation.')
  }

  /** A submitted reservation is released exactly once with a final bill on its original day. */
  settle(hold: SpendHold, usage: Parameters<ModelUsageLedger['recordUsage']>[0]): void {
    atOnce(this.db, () => {
      this.consume(hold)
      this.recordUsage({ ...usage, day: hold.day })
      if (hold.goalId !== '') this.db.prepare('UPDATE goal_charges SET usd = usd + ? WHERE id = ?').run(usage.costUsd, hold.goalId)
    })
  }

  private saveGoalCharge(id: string, usd: number): void {
    this.db.prepare('INSERT INTO goal_charges (id, usd) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET usd = excluded.usd').run(id, usd)
  }

  /**
   * Accumulate one model request's token usage, and what it cost.
   * @param entry - usage metrics to add.
   * @param goal - task to charge when there was no reservation.
   */
  recordUsage(entry: {
    readonly day?: string
    readonly provider: string
    readonly model: string
    readonly inputTokens: number
    readonly outputTokens: number
    readonly cacheReadTokens: number
    readonly costUsd: number
  }, goal?: GoalAllowance): void {
    this.ensureOpen()
    if (goal === undefined) return this.addDailyUsage(entry)
    // Keep both totals durable even if the process stops before router:usage.
    atOnce(this.db, () => {
      this.addDailyUsage(entry)
      const { chargedUsd } = this.goalSpend(goal.id)
      this.saveGoalCharge(goal.id, Math.max(chargedUsd, goal.usedUsd) + entry.costUsd)
    })
  }

  private addDailyUsage(entry: Parameters<ModelUsageLedger['recordUsage']>[0]): void {
    const day = entry.day ?? dayKey()
    this.db.prepare(`
      INSERT INTO usage_ledger (
        day, provider, model, calls, input_tokens, output_tokens, cache_read_tokens, cost_usd
      )
      VALUES (?, ?, ?, 1, ?, ?, ?, ?)
      ON CONFLICT(day, provider, model) DO UPDATE SET
        calls = calls + 1,
        input_tokens = input_tokens + excluded.input_tokens,
        output_tokens = output_tokens + excluded.output_tokens,
        cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
        cost_usd = cost_usd + excluded.cost_usd
    `).run(day, entry.provider, entry.model, entry.inputTokens, entry.outputTokens, entry.cacheReadTokens, entry.costUsd)
  }

  /**
   * Summarize all calls, and what they cost, for one day.
   * @param dailyBudgetUsd - configured daily spend cap (`0` disables remaining calculation).
   * @param day - the day to look at (`YYYY-MM-DD`).
   * @returns aggregated summary.
   */
  dailySummary(dailyBudgetUsd: number, day: string = dayKey()): DailySpendSummary {
    this.ensureOpen()
    const rows = this.db.prepare(
      'SELECT * FROM usage_ledger WHERE day = ? ORDER BY cost_usd DESC, calls DESC',
    ).all(day) as SqlRow[]
    const models = rows.map(rowToUsage)
    const totalCostUsd = Number(rows.reduce((acc, row) => acc + asNumber(row.cost_usd), 0).toFixed(12))
    const totalCalls = models.reduce((acc, row) => acc + row.calls, 0)
    const totalInputTokens = models.reduce((acc, row) => acc + row.inputTokens, 0)
    const totalOutputTokens = models.reduce((acc, row) => acc + row.outputTokens, 0)
    const totalCacheReadTokens = models.reduce((acc, row) => acc + row.cacheReadTokens, 0)
    const heldUsd = asNumber(this.db.prepare('SELECT SUM(usd) AS usd FROM spend_holds WHERE day = ?').get(day)?.usd)
    const remainingUsd = dailyBudgetUsd > 0 ? Number(Math.max(0, dailyBudgetUsd - totalCostUsd - heldUsd).toFixed(6)) : null
    return {
      day,
      dailyBudgetUsd,
      totalCostUsd,
      heldUsd,
      remainingUsd,
      totalCalls,
      totalInputTokens,
      totalOutputTokens,
      totalCacheReadTokens,
      models,
    }
  }

  /** List all persisted Declarative Model Role Matrix entries in canonical order. */
  listRoleRoutes(): RoleRouteEntry[] {
    this.ensureOpen()
    const rows = this.db.prepare('SELECT * FROM role_routes').all() as SqlRow[]
    const map = new Map<string, RoleRouteEntry>()
    for (const row of rows) {
      const role = asString(row.role) as ModelRoleId
      if (!MODEL_ROLE_IDS.includes(role)) continue
      map.set(role, {
        role,
        primaryRoute: asString(row.primary_route),
        fallbackRoute: asString(row.fallback_route),
        priority: (asString(row.priority) || 'balanced') as RoutingPriority,
        updatedAt: asNumber(row.updated_at),
        isByHand: row.by_hand !== 0,
        ...(asString(row.effort) === '' ? {} : { effort: asString(row.effort) as ReasoningEffort }),
      })
    }
    return MODEL_ROLE_IDS
      .map(role => map.get(role))
      .filter((item): item is RoleRouteEntry => item !== undefined)
  }

  useOnly(route: string, effort: ReasoningEffort | ''): void {
    this.ensureOpen()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const role of MODEL_ROLE_IDS) {
        this.upsertRoleRoute(role, { primaryRoute: route, fallbackRoute: route, effort, isByHand: true })
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Update one cognitive role's primary route, fallback route, or routing priority. */
  upsertRoleRoute(
    role: ModelRoleId,
    patch: RoleRoutePatch,
  ): RoleRouteEntry {
    this.ensureOpen()
    const current = this.listRoleRoutes().find(item => item.role === role)
    const fallbackDef = DEFAULT_ROLE_ROUTES.find(item => item.role === role)
    const primaryRoute = (patch.primaryRoute?.trim() || current?.primaryRoute || fallbackDef?.primaryRoute || 'deepseek/deepseek-flash')
    const fallbackRoute = (patch.fallbackRoute?.trim() || current?.fallbackRoute || fallbackDef?.fallbackRoute || 'deepseek/deepseek-v4-pro')
    const priority = patch.priority ?? current?.priority ?? fallbackDef?.priority ?? 'balanced'
    const isByHand = patch.isByHand ?? (patch.primaryRoute !== undefined || (current?.isByHand ?? false))
    const effort = patch.effort ?? current?.effort ?? ''
    const updatedAt = Date.now()
    this.db.prepare(`
      INSERT INTO role_routes (role, primary_route, fallback_route, priority, updated_at, by_hand, effort)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(role) DO UPDATE SET
        primary_route = excluded.primary_route,
        fallback_route = excluded.fallback_route,
        priority = excluded.priority,
        updated_at = excluded.updated_at,
        by_hand = excluded.by_hand,
        effort = excluded.effort
    `).run(role, primaryRoute, fallbackRoute, priority, updatedAt, isByHand ? 1 : 0, effort)
    return { role, primaryRoute, fallbackRoute, priority, updatedAt, isByHand, ...(effort === '' ? {} : { effort }) }
  }

  /** List built-in and saved custom routing profiles ("方案"). */
  listRoutingProfiles(): RoutingProfileRecord[] {
    this.ensureOpen()
    const builtIns: RoutingProfileRecord[] = BUILTIN_ROUTING_PROFILES.map(p => ({ ...p, updatedAt: 0 }))
    const rows = this.db.prepare('SELECT * FROM routing_profiles ORDER BY updated_at DESC').all() as SqlRow[]
    const custom: RoutingProfileRecord[] = []
    for (const row of rows) {
      try {
        const roles = withoutHomeModels(JSON.parse(asString(row.roles_json)) as Partial<RoleRouteMap>)
        custom.push({
          id: asString(row.id),
          name: asString(row.name),
          description: asString(row.description),
          builtIn: false,
          roles,
          updatedAt: asNumber(row.updated_at),
        })
      } catch {
        // Skip malformed profile JSON row.
      }
    }
    return [...builtIns, ...custom]
  }

  /** Save or update a custom routing profile ("方案"). */
  saveRoutingProfile(input: {
    readonly id?: string
    readonly name: string
    readonly description?: string
    readonly roles: RoleRouteMap
  }): RoutingProfileRecord {
    this.ensureOpen()
    const name = input.name.trim()
    if (name.length === 0) {
      throw new NyxError('Profile name cannot be empty.', 'MODEL_ROUTER_VALIDATION')
    }
    const slug = (input.id?.trim() || name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '')) || `profile-${Date.now()}`
    if (BUILTIN_ROUTING_PROFILES.some(p => p.id === slug)) {
      throw new NyxError(`Cannot overwrite built-in routing profile "${slug}".`, 'MODEL_ROUTER_VALIDATION')
    }
    const description = input.description?.trim() ?? ''
    const updatedAt = Date.now()
    this.db.prepare(`
      INSERT INTO routing_profiles (id, name, description, roles_json, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        roles_json = excluded.roles_json,
        updated_at = excluded.updated_at
    `).run(slug, name, description, JSON.stringify(input.roles), updatedAt)
    return { id: slug, name, description, builtIn: false, roles: input.roles, updatedAt }
  }


  /** Apply one built-in or custom routing profile across all cognitive roles. */
  applyRoutingProfile(id: string): { profile: RoutingProfileRecord; roles: RoleRouteEntry[] } {
    this.ensureOpen()
    const target = this.listRoutingProfiles().find(p => p.id === id.trim())
    if (target === undefined) {
      throw new NyxError(`Unknown routing profile "${id}".`, 'MODEL_ROUTER_VALIDATION')
    }
    for (const role of MODEL_ROLE_IDS) {
      const rule = target.roles[role]
      if (rule !== undefined) {
        this.upsertRoleRoute(role, rule)
      }
    }
    return { profile: target, roles: this.listRoleRoutes() }
  }

  /** List all persisted custom LLM provider definitions. */
  listCustomProviders(): CustomProviderRecord[] {
    this.ensureOpen()
    const rows = this.db.prepare('SELECT * FROM custom_providers ORDER BY updated_at DESC').all() as SqlRow[]
    const out: CustomProviderRecord[] = []
    for (const row of rows) {
      let models: string[] = []
      let headers: Record<string, string> | undefined
      try {
        const parsedModels = JSON.parse(asString(row.models_json)) as unknown
        if (Array.isArray(parsedModels)) models = parsedModels.map(String).filter(Boolean)
      } catch {
        models = []
      }
      const rawHeaders = asString(row.headers_json)
      if (rawHeaders.length > 0) {
        try {
          const parsedHeaders = JSON.parse(rawHeaders) as unknown
          if (typeof parsedHeaders === 'object' && parsedHeaders !== null && !Array.isArray(parsedHeaders)) {
            headers = parsedHeaders as Record<string, string>
          }
        } catch {
          headers = undefined
        }
      }
      const apiKeyEnv = asString(row.api_key_env)
      out.push({
        id: asString(row.id),
        name: asString(row.name),
        protocol: (asString(row.protocol) || 'openai') as ProviderProtocol,
        baseUrl: asString(row.base_url),
        ...(apiKeyEnv.length > 0 ? { apiKeyEnv } : {}),
        models,
        ...(headers === undefined ? {} : { headers }),
        flatRatePlan: asNumber(row.flat_rate_plan) === 1,
        updatedAt: asNumber(row.updated_at),
      })
    }
    return out
  }

  /** Insert or update a custom LLM provider definition. */
  upsertCustomProvider(input: Omit<CustomProviderRecord, 'updatedAt'>): CustomProviderRecord {
    this.ensureOpen()
    const id = input.id.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '')
    if (id.length === 0) throw new NyxError('Provider id is required.', 'MODEL_ROUTER_VALIDATION')
    const name = input.name.trim() || id
    const baseUrl = input.baseUrl.trim()
    if (!/^https?:\/\//i.test(baseUrl)) {
      throw new NyxError('Provider baseUrl must start with http:// or https://.', 'MODEL_ROUTER_VALIDATION')
    }
    const protocol: ProviderProtocol = input.protocol === 'anthropic' || input.protocol === 'gemini' ? input.protocol : 'openai'
    const apiKeyEnv = input.apiKeyEnv?.trim() || undefined
    const models = [...new Set(input.models.map(item => item.trim()).filter(Boolean))]
    const headers = input.headers
    const flatRatePlan = input.flatRatePlan === true
    const updatedAt = Date.now()
    this.db.prepare(`
      INSERT INTO custom_providers (id, name, protocol, base_url, api_key_env, models_json, headers_json, flat_rate_plan, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        protocol = excluded.protocol,
        base_url = excluded.base_url,
        api_key_env = excluded.api_key_env,
        models_json = excluded.models_json,
        headers_json = excluded.headers_json,
        flat_rate_plan = excluded.flat_rate_plan,
        updated_at = excluded.updated_at
    `).run(
      id,
      name,
      protocol,
      baseUrl,
      apiKeyEnv ?? null,
      JSON.stringify(models),
      headers === undefined ? null : JSON.stringify(headers),
      flatRatePlan ? 1 : 0,
      updatedAt,
    )
    return {
      id,
      name,
      protocol,
      baseUrl,
      ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
      models,
      ...(headers === undefined ? {} : { headers }),
      flatRatePlan,
      updatedAt,
    }
  }

  /** Remove a custom LLM provider definition by id. */
  removeCustomProvider(id: string): boolean {
    this.ensureOpen()
    const res = this.db.prepare('DELETE FROM custom_providers WHERE id = ?').run(id.trim().toLowerCase())
    return Number(res.changes) > 0
  }

  /** Close the underlying SQLite connection. Idempotent. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
