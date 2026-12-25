/**
 * SQLite-backed daily token and USD spend ledger for `@nyx-os/router`.
 * @module @nyx-os/router/ledger
 */

import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { NyxError } from '@nyx-os/kernel'
import type { CustomProviderRecord, ProviderProtocol } from '@nyx-os/llm'
import {
  DEFAULT_ROLE_ROUTES,
  MODEL_ROLE_IDS,
  type BanditArmStats,
  type BanditSelection,
  type DailySpendSummary,
  type ModelRoleId,
  type ModelUsageRow,
  type RoleRouteEntry,
  type RoutingPriority,
  type RoutingProfileRecord,
} from './types.ts'

export type RoleRouteMap = Record<ModelRoleId, { primaryRoute: string; fallbackRoute: string; priority: RoutingPriority }>

export const BUILTIN_ROUTING_PROFILES: readonly Omit<RoutingProfileRecord, 'updatedAt'>[] = [
  {
    id: 'frontier-5-crown',
    name: '5-Crown Frontier',
    description: 'Claude Fable 5.2 / Opus 5.5 + GPT-6.2 Astra + Gemini 4 Neon + Grok 4.7 + DeepSeek Flash',
    builtIn: true,
    roles: {
      coordinator: { primaryRoute: 'anthropic/claude-opus-5-5', fallbackRoute: 'google/gemini-4-neon', priority: 'balanced' },
      architect: { primaryRoute: 'anthropic/claude-fable-5-2', fallbackRoute: 'openai-codex/gpt-6.2-astra', priority: 'quality' },
      coder: { primaryRoute: 'anthropic/claude-sonnet-5-5', fallbackRoute: 'openai-codex/gpt-6.2-sol', priority: 'balanced' },
      researcher: { primaryRoute: 'xai/grok-4.7', fallbackRoute: 'google/gemini-4-neon', priority: 'balanced' },
      'vision-gui': { primaryRoute: 'openai-codex/gpt-6.2-astra', fallbackRoute: 'google/gemini-4-neon', priority: 'balanced' },
      companion: { primaryRoute: 'google/gemini-4-neon', fallbackRoute: 'anthropic/claude-sonnet-5-5', priority: 'balanced' },
      'heartbeat-daemon': { primaryRoute: 'deepseek/deepseek-flash', fallbackRoute: 'google/gemini-3.8-flash', priority: 'cost' },
      'private-local': { primaryRoute: 'pc-gpu/local-model', fallbackRoute: 'pc-gpu/local-model', priority: 'sovereign-local' },
    },
  },
  {
    id: 'magpie-pool',
    name: 'Magpie Pool',
    description: 'Route everything through local Magpie subscription gateway (127.0.0.1:3425) with $0 pooling',
    builtIn: true,
    roles: {
      coordinator: { primaryRoute: 'magpie/group/smart', fallbackRoute: 'deepseek/deepseek-flash', priority: 'balanced' },
      architect: { primaryRoute: 'magpie/group/opus-anywhere', fallbackRoute: 'magpie/codex/gpt-6.2-astra', priority: 'quality' },
      coder: { primaryRoute: 'magpie/claude/claude-sonnet-5-5', fallbackRoute: 'magpie/codex/gpt-6.2-sol', priority: 'balanced' },
      researcher: { primaryRoute: 'magpie/google/gemini-4-neon', fallbackRoute: 'magpie/deepseek/deepseek-v4-pro', priority: 'balanced' },
      'vision-gui': { primaryRoute: 'magpie/codex/gpt-6.2-astra', fallbackRoute: 'magpie/google/gemini-4-neon', priority: 'balanced' },
      companion: { primaryRoute: 'magpie/google/gemini-4-neon', fallbackRoute: 'magpie/claude/claude-sonnet-5-5', priority: 'balanced' },
      'heartbeat-daemon': { primaryRoute: 'magpie/deepseek/deepseek-flash', fallbackRoute: 'deepseek/deepseek-flash', priority: 'cost' },
      'private-local': { primaryRoute: 'pc-gpu/local-model', fallbackRoute: 'pc-gpu/local-model', priority: 'sovereign-local' },
    },
  },
  {
    id: 'deepseek-sovereign',
    name: 'DeepSeek Economy',
    description: 'Single-key ultra-low-cost profile using DeepSeek V4.1 Flash 1017 & DeepSeek V4 Pro',
    builtIn: true,
    roles: {
      coordinator: { primaryRoute: 'deepseek/deepseek-flash', fallbackRoute: 'deepseek/deepseek-v4-pro', priority: 'cost' },
      architect: { primaryRoute: 'deepseek/deepseek-v4-pro', fallbackRoute: 'deepseek/deepseek-flash', priority: 'quality' },
      coder: { primaryRoute: 'deepseek/deepseek-flash', fallbackRoute: 'deepseek/deepseek-v4-pro', priority: 'balanced' },
      researcher: { primaryRoute: 'deepseek/deepseek-v4-pro', fallbackRoute: 'deepseek/deepseek-flash', priority: 'balanced' },
      'vision-gui': { primaryRoute: 'deepseek/deepseek-v4-flash-vision-exp', fallbackRoute: 'deepseek/deepseek-flash', priority: 'balanced' },
      companion: { primaryRoute: 'deepseek/deepseek-flash', fallbackRoute: 'deepseek/deepseek-v4-pro', priority: 'balanced' },
      'heartbeat-daemon': { primaryRoute: 'deepseek/deepseek-flash', fallbackRoute: 'deepseek/deepseek-flash', priority: 'cost' },
      'private-local': { primaryRoute: 'pc-gpu/local-model', fallbackRoute: 'pc-gpu/local-model', priority: 'sovereign-local' },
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
      'private-local': { primaryRoute: 'pc-gpu/local-model', fallbackRoute: 'pc-gpu/local-model', priority: 'sovereign-local' },
    },
  },
  {
    id: 'pc-gpu-zero-egress',
    name: 'PC GPU Zero-Egress',
    description: 'Prefer tunneled home PC GPU (Gemma 4 / Qwen 3.8) across all roles with strict private lock',
    builtIn: true,
    roles: {
      coordinator: { primaryRoute: 'pc-gpu/local-model', fallbackRoute: 'deepseek/deepseek-flash', priority: 'pc-gpu-preferred' },
      architect: { primaryRoute: 'pc-gpu/gemma-4-31b-it', fallbackRoute: 'pc-gpu/local-model', priority: 'pc-gpu-preferred' },
      coder: { primaryRoute: 'pc-gpu/qwen3.8-flash', fallbackRoute: 'pc-gpu/local-model', priority: 'pc-gpu-preferred' },
      researcher: { primaryRoute: 'pc-gpu/local-model', fallbackRoute: 'pc-gpu/local-model', priority: 'sovereign-local' },
      'vision-gui': { primaryRoute: 'pc-gpu/gemma-4-31b-it', fallbackRoute: 'pc-gpu/local-model', priority: 'sovereign-local' },
      companion: { primaryRoute: 'pc-gpu/local-model', fallbackRoute: 'pc-gpu/local-model', priority: 'sovereign-local' },
      'heartbeat-daemon': { primaryRoute: 'pc-gpu/local-model', fallbackRoute: 'deepseek/deepseek-flash', priority: 'pc-gpu-preferred' },
      'private-local': { primaryRoute: 'pc-gpu/local-model', fallbackRoute: 'pc-gpu/local-model', priority: 'sovereign-local' },
    },
  },
]

type SqlRow = Record<string, SQLOutputValue>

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

function rowToBanditArm(row: SqlRow): BanditArmStats {
  const pulls = asNumber(row.pulls)
  const rewardSum = asNumber(row.reward_sum)
  return {
    route: asString(row.route),
    pulls,
    rewardSum: Number(rewardSum.toFixed(4)),
    meanReward: pulls > 0 ? Number((rewardSum / pulls).toFixed(4)) : 0,
    avgLatencyMs: Number(asNumber(row.avg_latency_ms).toFixed(2)),
    updatedAt: asNumber(row.updated_at),
  }
}

/** Durable per-day, per-model usage ledger and UCB1 bandit arm store backed by `node:sqlite`. */
export class ModelUsageLedger {
  private readonly db: DatabaseSync
  private closed = false

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
    }
    this.db = new DatabaseSync(dbPath)
    if (dbPath !== ':memory:') {
      chmodSync(dbPath, 0o600)
    }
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

      CREATE TABLE IF NOT EXISTS model_bandit_arms (
        route TEXT PRIMARY KEY,
        pulls INTEGER NOT NULL DEFAULT 0,
        reward_sum REAL NOT NULL DEFAULT 0,
        avg_latency_ms REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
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
    this.seedDefaultRoleRoutes()
  }

  private seedDefaultRoleRoutes(): void {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO role_routes (role, primary_route, fallback_route, priority, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `)
    const now = Date.now()
    for (const entry of DEFAULT_ROLE_ROUTES) {
      stmt.run(entry.role, entry.primaryRoute, entry.fallbackRoute, entry.priority, now)
    }
    this.db.prepare(`
      UPDATE role_routes SET primary_route = 'openai-codex/gpt-6.2-astra', updated_at = ?
      WHERE primary_route = 'openai-codex/gpt-6.3-astra'
    `).run(now)
    this.db.prepare(`
      UPDATE role_routes SET fallback_route = 'openai-codex/gpt-6.2-astra', updated_at = ?
      WHERE fallback_route = 'openai-codex/gpt-6.3-astra'
    `).run(now)
  }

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

  /**
   * Accumulate one model request's token usage, marginal cash USD spend, and subscription value saved.
   * @param entry - usage metrics to add.
   */
  recordUsage(entry: {
    readonly day?: string
    readonly provider: string
    readonly model: string
    readonly inputTokens: number
    readonly outputTokens: number
    readonly cacheReadTokens: number
    readonly costUsd: number
    readonly savedUsd?: number
  }): void {
    this.ensureOpen()
    const day = entry.day ?? dayKey()
    const savedUsd = Math.max(0, entry.savedUsd ?? 0)
    this.db.prepare(`
      INSERT INTO usage_ledger (
        day, provider, model, calls, input_tokens, output_tokens, cache_read_tokens, cost_usd, saved_usd
      )
      VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)
      ON CONFLICT(day, provider, model) DO UPDATE SET
        calls = calls + 1,
        input_tokens = input_tokens + excluded.input_tokens,
        output_tokens = output_tokens + excluded.output_tokens,
        cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
        cost_usd = cost_usd + excluded.cost_usd,
        saved_usd = saved_usd + excluded.saved_usd
    `).run(day, entry.provider, entry.model, entry.inputTokens, entry.outputTokens, entry.cacheReadTokens, entry.costUsd, savedUsd)
  }

  /**
   * Summarize all calls, marginal cash spend, and subscription value saved for one day.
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
    const totalCostUsd = Number(models.reduce((acc, row) => acc + row.costUsd, 0).toFixed(6))
    const subscriptionSavedUsd = Number(rows.reduce((acc, row) => acc + asNumber(row.saved_usd), 0).toFixed(6))
    const totalCalls = models.reduce((acc, row) => acc + row.calls, 0)
    const totalInputTokens = models.reduce((acc, row) => acc + row.inputTokens, 0)
    const totalOutputTokens = models.reduce((acc, row) => acc + row.outputTokens, 0)
    const totalCacheReadTokens = models.reduce((acc, row) => acc + row.cacheReadTokens, 0)
    const remainingUsd = dailyBudgetUsd > 0 ? Number(Math.max(0, dailyBudgetUsd - totalCostUsd).toFixed(6)) : null
    return {
      day,
      dailyBudgetUsd,
      totalCostUsd,
      subscriptionSavedUsd,
      remainingUsd,
      totalCalls,
      totalInputTokens,
      totalOutputTokens,
      totalCacheReadTokens,
      models,
    }
  }

  /**
   * Return aggregate spend totals for recent UTC days.
   * @param limit - max days returned (1-90).
   * @returns daily totals sorted newest first.
   */
  recentDays(limit: number = 14): { day: string; calls: number; costUsd: number }[] {
    this.ensureOpen()
    const clamped = Math.max(1, Math.min(90, Math.trunc(limit)))
    const rows = this.db.prepare(`
      SELECT day, SUM(calls) AS calls, SUM(cost_usd) AS cost_usd
      FROM usage_ledger
      GROUP BY day
      ORDER BY day DESC
      LIMIT ?
    `).all(clamped) as SqlRow[]
    return rows.map(row => ({
      day: asString(row.day),
      calls: asNumber(row.calls),
      costUsd: Number(asNumber(row.cost_usd).toFixed(6)),
    }))
  }

  /**
   * Record an empirical quality-per-dollar reward in `[0, 1]` for one model route arm.
   * @param route - model route identifier (e.g. `deepseek-official/deepseek-flash`).
   * @param reward - normalized reward score in `[0, 1]`.
   * @param latencyMs - optional observed latency in milliseconds.
   * @returns updated bandit arm statistics.
   */
  recordBanditFeedback(route: string, reward: number, latencyMs: number = 0): BanditArmStats {
    this.ensureOpen()
    const trimmed = route.trim()
    if (trimmed.length === 0) {
      throw new NyxError('Bandit route cannot be empty.', 'MODEL_ROUTER_VALIDATION')
    }
    const clampedReward = Math.max(0, Math.min(1, reward))
    const boundedLatency = Math.max(0, latencyMs)
    const now = Date.now()
    const existing = this.db.prepare('SELECT * FROM model_bandit_arms WHERE route = ?').get(trimmed) as SqlRow | undefined
    if (existing === undefined) {
      this.db.prepare(`
        INSERT INTO model_bandit_arms (route, pulls, reward_sum, avg_latency_ms, updated_at)
        VALUES (?, 1, ?, ?, ?)
      `).run(trimmed, clampedReward, boundedLatency, now)
    } else {
      const nextPulls = asNumber(existing.pulls) + 1
      const nextRewardSum = asNumber(existing.reward_sum) + clampedReward
      const prevLatency = asNumber(existing.avg_latency_ms)
      const nextLatency = prevLatency === 0 ? boundedLatency : prevLatency * 0.7 + boundedLatency * 0.3
      this.db.prepare(`
        UPDATE model_bandit_arms
        SET pulls = ?, reward_sum = ?, avg_latency_ms = ?, updated_at = ?
        WHERE route = ?
      `).run(nextPulls, nextRewardSum, nextLatency, now, trimmed)
    }
    const row = this.db.prepare('SELECT * FROM model_bandit_arms WHERE route = ?').get(trimmed) as SqlRow
    return rowToBanditArm(row)
  }

  /**
   * List all recorded UCB1 bandit arms sorted by highest mean reward.
   * @returns bandit arm statistics.
   */
  listBanditArms(): BanditArmStats[] {
    this.ensureOpen()
    const rows = this.db.prepare('SELECT * FROM model_bandit_arms ORDER BY updated_at DESC').all() as SqlRow[]
    return rows.map(rowToBanditArm).sort((a, b) => b.meanReward - a.meanReward || b.pulls - a.pulls)
  }

  /**
   * Select a model route among `candidates` using the Upper Confidence Bound (UCB1) formula.
   * Unexplored routes are selected first in candidate order.
   * @param candidates - ordered candidate route names.
   * @param explorationC - exploration multiplier (default `0.7`).
   * @returns selected route, UCB score, rationale, and observed candidate arms.
   */
  selectBanditRoute(candidates: readonly string[], explorationC: number = 0.7): BanditSelection {
    this.ensureOpen()
    const unique = [...new Set(candidates.map(c => c.trim()).filter(c => c.length > 0))]
    if (unique.length === 0) {
      throw new NyxError('At least one candidate route is required for UCB1 selection.', 'MODEL_ROUTER_VALIDATION')
    }
    const armMap = new Map(this.listBanditArms().map(arm => [arm.route, arm]))
    const candidateArms: BanditArmStats[] = unique.map(route => armMap.get(route) ?? {
      route,
      pulls: 0,
      rewardSum: 0,
      meanReward: 0,
      avgLatencyMs: 0,
      updatedAt: 0,
    })

    const unexplored = candidateArms.find(arm => arm.pulls === 0)
    if (unexplored !== undefined) {
      return {
        selectedRoute: unexplored.route,
        ucbScore: 1,
        reason: `Exploration: "${unexplored.route}" has 0 pulls.`,
        arms: candidateArms,
      }
    }

    const totalPulls = candidateArms.reduce((acc, arm) => acc + arm.pulls, 0)
    let best = candidateArms[0] as BanditArmStats
    let bestUcb = -Infinity
    for (const arm of candidateArms) {
      const ucb = arm.meanReward + explorationC * Math.sqrt(Math.log(totalPulls + 1) / arm.pulls)
      if (ucb > bestUcb) {
        bestUcb = ucb
        best = arm
      }
    }
    return {
      selectedRoute: best.route,
      ucbScore: Number(bestUcb.toFixed(4)),
      reason: `UCB1 selected "${best.route}" (mean=${best.meanReward}, pulls=${best.pulls}, ucb=${bestUcb.toFixed(4)}).`,
      arms: candidateArms,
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
      })
    }
    return MODEL_ROLE_IDS
      .map(role => map.get(role))
      .filter((item): item is RoleRouteEntry => item !== undefined)
  }

  /** Update one cognitive role's primary route, fallback route, or routing priority. */
  upsertRoleRoute(
    role: ModelRoleId,
    patch: { readonly primaryRoute?: string; readonly fallbackRoute?: string; readonly priority?: RoutingPriority },
  ): RoleRouteEntry {
    this.ensureOpen()
    const current = this.listRoleRoutes().find(item => item.role === role)
    const fallbackDef = DEFAULT_ROLE_ROUTES.find(item => item.role === role)
    const primaryRoute = (patch.primaryRoute?.trim() || current?.primaryRoute || fallbackDef?.primaryRoute || 'deepseek/deepseek-flash')
    const fallbackRoute = (patch.fallbackRoute?.trim() || current?.fallbackRoute || fallbackDef?.fallbackRoute || 'deepseek/deepseek-v4-pro')
    const priority = patch.priority ?? current?.priority ?? fallbackDef?.priority ?? 'balanced'
    const updatedAt = Date.now()
    this.db.prepare(`
      INSERT INTO role_routes (role, primary_route, fallback_route, priority, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(role) DO UPDATE SET
        primary_route = excluded.primary_route,
        fallback_route = excluded.fallback_route,
        priority = excluded.priority,
        updated_at = excluded.updated_at
    `).run(role, primaryRoute, fallbackRoute, priority, updatedAt)
    return { role, primaryRoute, fallbackRoute, priority, updatedAt }
  }

  /** List built-in and saved custom routing profiles ("方案"). */
  listRoutingProfiles(): RoutingProfileRecord[] {
    this.ensureOpen()
    const builtIns: RoutingProfileRecord[] = BUILTIN_ROUTING_PROFILES.map(p => ({ ...p, updatedAt: 0 }))
    const rows = this.db.prepare('SELECT * FROM routing_profiles ORDER BY updated_at DESC').all() as SqlRow[]
    const custom: RoutingProfileRecord[] = []
    for (const row of rows) {
      try {
        const roles = JSON.parse(asString(row.roles_json)) as RoleRouteMap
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

  /** Delete a custom routing profile by id. Built-in profiles cannot be deleted. */
  deleteRoutingProfile(id: string): boolean {
    this.ensureOpen()
    const trimmed = id.trim()
    if (BUILTIN_ROUTING_PROFILES.some(p => p.id === trimmed)) return false
    const res = this.db.prepare('DELETE FROM routing_profiles WHERE id = ?').run(trimmed)
    return Number(res.changes) > 0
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
