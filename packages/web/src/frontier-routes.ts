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
interface CompanionLike { snapshot(): unknown; onEscapeKey(ts: number): unknown }
import {
  readBoundedBody,
  writeJson,
  type Disposer,
  type NyxHttpServer,
  type NyxKernel,
  type SettingsStore,
} from '@nyx-os/kernel'
import type { GitMarkdownMemoryTree, MemoryScope } from '@nyx-os/memory'
import { AUTONOMY_PRESETS, resolveAutonomyPreset } from '@nyx-os/sentinel'

const VALID_MEMORY_SCOPE = /^(?:shared|(?:private|team):[a-zA-Z0-9._+-]+)$/

async function readJsonBody(req: Parameters<typeof readBoundedBody>[0], maxBytes: number): Promise<Record<string, unknown> | null> {
  const raw = await readBoundedBody(req, maxBytes)
  if (raw === undefined) return {}
  const text = raw.toString('utf8').trim()
  if (text === '') return {}
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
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
        const active = typeof settings?.get('autonomyPreset') === 'string'
          ? String(settings.get('autonomyPreset'))
          : (settings?.get('outsideSteps') === 'go' ? 'turbo' : 'ask-first')
        writeJson(res, 200, { ok: true, active, presets: AUTONOMY_PRESETS })
      },
    }),
    http.register({
      kind: 'exact',
      method: 'POST',
      path: '/api/autonomy/preset',
      auth: 'required',
      handler: async (req, res) => {
        const body = await readJsonBody(req, maxBodyBytes)
        if (body === null) { writeJson(res, 400, { ok: false, error: 'invalid_json' }); return }
        const id = typeof body.id === 'string' ? body.id : ''
        const preset = resolveAutonomyPreset(id)
        if (!preset) {
          writeJson(res, 400, { ok: false, error: 'unknown_autonomy_preset' })
          return
        }
        const settings = kernel.get<SettingsStore>('settings')
        settings?.set('autonomyPreset', preset.id)
        settings?.set('outsideSteps', preset.id === 'turbo' || preset.id === 'full-access' ? 'go' : 'ask')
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
        const body = await readJsonBody(req, maxBodyBytes)
        if (body === null) { writeJson(res, 400, { ok: false, error: 'invalid_json' }); return }
        const workerId = typeof body.workerId === 'string' ? body.workerId : ''
        const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : ''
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
        const body = await readJsonBody(req, maxBodyBytes)
        if (body === null) { writeJson(res, 400, { ok: false, error: 'invalid_json' }); return }
        const workerId = typeof body.workerId === 'string' ? body.workerId : ''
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
        writeJson(res, 200, { ok: true, bots: orch?.listSubBots() ?? [] })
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
        const body = await readJsonBody(req, maxBodyBytes)
        if (body === null) { writeJson(res, 400, { ok: false, error: 'invalid_json' }); return }
        const rawScope = typeof body.scope === 'string' ? body.scope.trim() : 'shared'
        if (!VALID_MEMORY_SCOPE.test(rawScope)) { writeJson(res, 400, { ok: false, error: 'invalid_memory_scope' }); return }
        try {
          const node = tree.retain({
            uri: typeof body.uri === 'string' ? body.uri : '',
            scope: rawScope as MemoryScope,
            l0Abstract: typeof body.l0Abstract === 'string' ? body.l0Abstract : '',
            l1Overview: typeof body.l1Overview === 'string' ? body.l1Overview : '',
            l2Detail: typeof body.l2Detail === 'string' ? body.l2Detail : '',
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
        const body = await readJsonBody(req, maxBodyBytes)
        if (body === null) { writeJson(res, 400, { ok: false, error: 'invalid_json' }); return }
        const hash = typeof body.hash === 'string' ? body.hash.trim() : ''
        if (!/^[a-f0-9]{7,40}$/i.test(hash)) { writeJson(res, 400, { ok: false, error: 'invalid_commit_hash' }); return }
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
        const body = await readJsonBody(req, maxBodyBytes)
        if (body === null) { writeJson(res, 400, { ok: false, error: 'invalid_json' }); return }
        const platform = typeof body.platform === 'string' ? body.platform.trim() : ''
        const targetId = typeof body.targetId === 'string' ? body.targetId.trim() : ''
        const text = typeof body.text === 'string' ? body.text.trim() : ''
        if (!platform || !targetId || !text) { writeJson(res, 400, { ok: false, error: 'missing_channel_send_fields' }); return }
        const result = await bus.send({
          platform: platform as ChannelPlatform,
          targetId,
          text,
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
      handler: (_req, res) => {
        const companion = kernel.get<CompanionLike>('companion')
        if (!companion) { writeJson(res, 503, { ok: false, error: 'companion_unavailable' }); return }
        companion.onEscapeKey(1000)
        const snap = companion.onEscapeKey(1100)
        writeJson(res, 200, { ok: true, companion: snap })
      },
    }),
  )

  return disposers
}
