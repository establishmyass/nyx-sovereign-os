/**
 * Q4 2026 Frontier HTTP API routes mounted on `NyxWebService`:
 * - Non-blocking Background Workers & Mid-Run Steering (`/api/workers/*`)
 * - Family Shared-Home Sub-Bots (`/api/family/bots`)
 * - Git+Markdown Hierarchical Memory Tree (`/api/memory-tree/*`)
 * - 3-Layer Pluggable Channel Bus (`/api/channels/bus/*`)
 * - Local Companion Daemon Control (`/api/companion/*`)
 * - 4-Tier Autonomy Presets (`/api/autonomy/presets`)
 * @module @nyx-os/web/frontier-routes
 */

import type { FamilyWorkerOrchestrator } from '@nyx-os/agent'
import type { PluggableChannelBus, ChannelPlatform } from '@nyx-os/channels'
import {
  readBoundedBody,
  writeJson,
  type Disposer,
  type NyxHttpServer,
  type NyxKernel,
  type SettingsStore,
} from '@nyx-os/kernel'
import type { GitMarkdownMemoryTree, MemoryScope } from '@nyx-os/memory'
import {
  AUTONOMY_PRESETS,
  readOwnChoices,
  readPolicy,
  resolveAutonomyPreset,
  type NyxSentinelService,
} from '@nyx-os/sentinel'

interface CompanionLike {
  snapshot(): unknown
  emergencyStop?(reason?: string, now?: number): unknown
  onEscapeKey(ts: number): unknown
}

interface ComputerStoppable {
  closeAll(): Promise<void>
}

const VALID_MEMORY_SCOPE = /^(?:shared|private:[a-zA-Z0-9._-]+|team:[a-zA-Z0-9._-]+(?:\+[a-zA-Z0-9._-]+)*)$/
const VALID_COMMIT_HASH = /^[a-f0-9]{7,64}$/i

type ParsedBody =
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly status: 400 | 413; readonly error: 'invalid_json' | 'payload_too_large' }

async function readJsonBody(req: Parameters<typeof readBoundedBody>[0], maxBytes: number): Promise<ParsedBody> {
  const raw = await readBoundedBody(req, maxBytes)
  if (raw === undefined) return { ok: false, status: 413, error: 'payload_too_large' }
  const text = raw.toString('utf8').trim()
  if (text === '') return { ok: true, body: {} }
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'invalid_json' }
    }
    return { ok: true, body: parsed as Record<string, unknown> }
  } catch {
    return { ok: false, status: 400, error: 'invalid_json' }
  }
}

export function registerFrontierRoutes(kernel: NyxKernel, http: NyxHttpServer, maxBodyBytes: number): Disposer[] {
  const disposers: Disposer[] = []

  // --- 4-Tier Autonomy Presets ---
  disposers.push(
    http.register({
      kind: 'exact',
      method: 'GET',
      path: '/api/autonomy/presets',
      auth: 'required',
      handler: (_req, res) => {
        const settings = kernel.get<SettingsStore>('settings')
        const rawPreset = typeof settings?.get('autonomyPreset') === 'string' ? String(settings.get('autonomyPreset')) : ''
        const active = resolveAutonomyPreset(rawPreset)?.id
          ?? (settings?.get('outsideSteps') === 'go' ? 'turbo' : 'ask-first')
        writeJson(res, 200, { ok: true, active, presets: AUTONOMY_PRESETS })
      },
    }),
    http.register({
      kind: 'exact',
      method: 'POST',
      path: '/api/autonomy/preset',
      auth: 'required',
      handler: async (req, res) => {
        const parsed = await readJsonBody(req, maxBodyBytes)
        if (!parsed.ok) { writeJson(res, parsed.status, { ok: false, error: parsed.error }); return }
        const id = typeof parsed.body.id === 'string' ? parsed.body.id : ''
        const preset = resolveAutonomyPreset(id)
        if (!preset) {
          writeJson(res, 400, { ok: false, error: 'unknown_autonomy_preset' })
          return
        }
        const settings = kernel.get<SettingsStore>('settings')
        if (!settings) { writeJson(res, 503, { ok: false, error: 'settings_unavailable' }); return }
        const own = readOwnChoices(settings.get('policy'))
        const preserved = own['own-requests'] === 'deny' ? { 'own-requests': 'deny' } : {}
        settings.set('policy', preserved)
        settings.set('autonomyPreset', preset.id)
        settings.set('outsideSteps', preset.id === 'turbo' || preset.id === 'full-access' ? 'go' : 'ask')
        writeJson(res, 200, { ok: true, active: preset.id, preset })
      },
    }),
  )

  // --- Non-Blocking Background Workers & Family Sub-Bots ---
  disposers.push(
    http.register({
      kind: 'exact',
      method: 'GET',
      path: '/api/workers',
      auth: 'required',
      handler: (_req, res) => {
        const orch = kernel.get<FamilyWorkerOrchestrator>('workers')
        writeJson(res, 200, { ok: true, workers: orch?.listWorkers() ?? [] })
      },
    }),
    http.register({
      kind: 'exact',
      method: 'POST',
      path: '/api/workers/steer',
      auth: 'required',
      handler: async (req, res) => {
        const orch = kernel.get<FamilyWorkerOrchestrator>('workers')
        if (!orch) { writeJson(res, 503, { ok: false, error: 'workers_unavailable' }); return }
        const parsed = await readJsonBody(req, maxBodyBytes)
        if (!parsed.ok) { writeJson(res, parsed.status, { ok: false, error: parsed.error }); return }
        const workerId = typeof parsed.body.workerId === 'string' ? parsed.body.workerId : ''
        const instruction = typeof parsed.body.instruction === 'string' ? parsed.body.instruction.trim() : ''
        if (!workerId || !instruction) { writeJson(res, 400, { ok: false, error: 'missing_worker_or_instruction' }); return }
        try {
          const updated = orch.steerWorker(workerId, instruction)
          writeJson(res, 200, { ok: true, worker: updated })
        } catch (err) {
          writeJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) })
        }
      },
    }),
    http.register({
      kind: 'exact',
      method: 'POST',
      path: '/api/workers/cancel',
      auth: 'required',
      handler: async (req, res) => {
        const orch = kernel.get<FamilyWorkerOrchestrator>('workers')
        if (!orch) { writeJson(res, 503, { ok: false, error: 'workers_unavailable' }); return }
        const parsed = await readJsonBody(req, maxBodyBytes)
        if (!parsed.ok) { writeJson(res, parsed.status, { ok: false, error: parsed.error }); return }
        const workerId = typeof parsed.body.workerId === 'string' ? parsed.body.workerId : ''
        if (!workerId) { writeJson(res, 400, { ok: false, error: 'missing_worker_id' }); return }
        try {
          const updated = orch.cancelWorker(workerId)
          writeJson(res, 200, { ok: true, worker: updated })
        } catch (err) {
          writeJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) })
        }
      },
    }),
    http.register({
      kind: 'exact',
      method: 'GET',
      path: '/api/family/bots',
      auth: 'required',
      handler: (_req, res) => {
        const orch = kernel.get<FamilyWorkerOrchestrator>('workers')
        const bots = (orch?.listSubBots() ?? []).map((bot) => {
          if (bot.capabilityToken === undefined) return bot
          const { signature: _redacted, ...safeToken } = bot.capabilityToken
          return { ...bot, capabilityToken: safeToken }
        })
        writeJson(res, 200, { ok: true, bots })
      },
    }),
  )

  // --- Git+Markdown Hierarchical Memory Tree ---
  disposers.push(
    http.register({
      kind: 'exact',
      method: 'GET',
      path: '/api/memory-tree',
      auth: 'required',
      handler: (_req, res, url) => {
        const tree = kernel.get<GitMarkdownMemoryTree>('memoryTree')
        const prefix = url.searchParams.get('prefix') ?? 'nyx://'
        writeJson(res, 200, {
          ok: true,
          nodes: tree?.listPrefix(prefix) ?? [],
          history: tree?.history(20) ?? [],
        })
      },
    }),
    http.register({
      kind: 'exact',
      method: 'POST',
      path: '/api/memory-tree/retain',
      auth: 'required',
      handler: async (req, res) => {
        const tree = kernel.get<GitMarkdownMemoryTree>('memoryTree')
        if (!tree) { writeJson(res, 503, { ok: false, error: 'memory_tree_unavailable' }); return }
        const parsed = await readJsonBody(req, maxBodyBytes)
        if (!parsed.ok) { writeJson(res, parsed.status, { ok: false, error: parsed.error }); return }
        const rawScope = typeof parsed.body.scope === 'string' ? parsed.body.scope.trim() : 'shared'
        if (!VALID_MEMORY_SCOPE.test(rawScope)) { writeJson(res, 400, { ok: false, error: 'invalid_memory_scope' }); return }
        try {
          const node = tree.retain({
            uri: typeof parsed.body.uri === 'string' ? parsed.body.uri : '',
            scope: rawScope as MemoryScope,
            l0Abstract: typeof parsed.body.l0Abstract === 'string' ? parsed.body.l0Abstract : '',
            l1Overview: typeof parsed.body.l1Overview === 'string' ? parsed.body.l1Overview : '',
            l2Detail: typeof parsed.body.l2Detail === 'string' ? parsed.body.l2Detail : '',
          })
          writeJson(res, 200, { ok: true, node })
        } catch (err) {
          writeJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) })
        }
      },
    }),
    http.register({
      kind: 'exact',
      method: 'POST',
      path: '/api/memory-tree/rollback',
      auth: 'required',
      handler: async (req, res) => {
        const tree = kernel.get<GitMarkdownMemoryTree>('memoryTree')
        if (!tree) { writeJson(res, 503, { ok: false, error: 'memory_tree_unavailable' }); return }
        const parsed = await readJsonBody(req, maxBodyBytes)
        if (!parsed.ok) { writeJson(res, parsed.status, { ok: false, error: parsed.error }); return }
        const hash = typeof parsed.body.hash === 'string' ? parsed.body.hash.trim() : ''
        if (!VALID_COMMIT_HASH.test(hash)) { writeJson(res, 400, { ok: false, error: 'invalid_commit_hash' }); return }
        try {
          tree.rollback(hash)
          writeJson(res, 200, { ok: true, rolledBackTo: hash })
        } catch (err) {
          writeJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) })
        }
      },
    }),
  )

  // --- 3-Layer Channel Bus & Local Companion Daemon ---
  disposers.push(
    http.register({
      kind: 'exact',
      method: 'GET',
      path: '/api/channels/bus',
      auth: 'required',
      handler: (_req, res) => {
        const bus = kernel.get<PluggableChannelBus>('channelBus')
        writeJson(res, 200, { ok: true, adapters: bus?.listAdapters() ?? [] })
      },
    }),
    http.register({
      kind: 'exact',
      method: 'POST',
      path: '/api/channels/bus/send',
      auth: 'required',
      handler: async (req, res) => {
        const bus = kernel.get<PluggableChannelBus>('channelBus')
        if (!bus) { writeJson(res, 503, { ok: false, error: 'channel_bus_unavailable' }); return }
        const parsed = await readJsonBody(req, maxBodyBytes)
        if (!parsed.ok) { writeJson(res, parsed.status, { ok: false, error: parsed.error }); return }
        const platform = typeof parsed.body.platform === 'string' ? parsed.body.platform.trim() : ''
        const targetId = typeof parsed.body.targetId === 'string' ? parsed.body.targetId.trim() : ''
        const text = typeof parsed.body.text === 'string' ? parsed.body.text.trim() : ''
        if (!platform || !targetId || !text) { writeJson(res, 400, { ok: false, error: 'missing_channel_send_fields' }); return }

        const sentinel = kernel.get<NyxSentinelService>('sentinel')
        const settings = kernel.get<SettingsStore>('settings')
        const actor = http.principalOf(req)?.name ?? 'web-owner'
        if (settings !== undefined) {
          const choices = Object.fromEntries(
            readPolicy(settings, sentinel?.isWorkspaceSeparate() === true).map(c => [c.id, c.choice]),
          )
          if (choices.messages === 'deny' || (platform === 'sms' && choices.money === 'deny')) {
            sentinel?.recordAudit({
              sessionId: 'web:channel-bus',
              toolName: 'channel_bus_send',
              decision: 'deny',
              actor,
              reason: `Blocked outbound ${platform} send by Sentinel policy.`,
              argsPreview: `platform=${platform} target=${targetId.slice(0, 64)}`,
            })
            writeJson(res, 403, { ok: false, error: 'blocked_by_sentinel_policy' })
            return
          }
        }
        const result = await bus.send({
          platform: platform as ChannelPlatform,
          targetId,
          text,
        })
        sentinel?.recordAudit({
          sessionId: 'web:channel-bus',
          toolName: 'channel_bus_send',
          decision: result.ok ? 'allow' : 'error',
          actor,
          reason: result.ok ? `Sent via ${platform} (${result.layerUsed})` : (result.error ?? 'channel_send_failed'),
          argsPreview: `platform=${platform} target=${targetId.slice(0, 64)}`,
        })
        writeJson(res, result.ok ? 200 : 400, result)
      },
    }),
    http.register({
      kind: 'exact',
      method: 'GET',
      path: '/api/companion/status',
      auth: 'required',
      handler: (_req, res) => {
        const companion = kernel.get<CompanionLike>('companion')
        writeJson(res, 200, { ok: true, companion: companion?.snapshot() ?? null })
      },
    }),
    http.register({
      kind: 'exact',
      method: 'POST',
      path: '/api/companion/stop',
      auth: 'required',
      handler: async (req, res) => {
        const companion = kernel.get<CompanionLike>('companion')
        if (!companion) { writeJson(res, 503, { ok: false, error: 'companion_unavailable' }); return }
        const now = Date.now()
        const snap = typeof companion.emergencyStop === 'function'
          ? companion.emergencyStop('Emergency stopped by owner via control plane.', now)
          : (companion.onEscapeKey(now), companion.onEscapeKey(now + 100))
        const workersCancelled = kernel.get<FamilyWorkerOrchestrator>('workers')?.cancelAllActive('Emergency stop triggered', now) ?? 0
        await kernel.get<ComputerStoppable>('computer')?.closeAll().catch(() => {})
        kernel.get<NyxSentinelService>('sentinel')?.recordAudit({
          sessionId: 'web:companion',
          toolName: 'companion_emergency_stop',
          decision: 'allow',
          actor: http.principalOf(req)?.name ?? 'web-owner',
          reason: `Emergency stop triggered (cancelled ${workersCancelled} active workers).`,
        })
        writeJson(res, 200, { ok: true, companion: snap, workersCancelled })
      },
    }),
  )

  return disposers
}
