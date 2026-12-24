/**
 * @nyx-os/mesh — Cross-platform SSH/Tailscale/webhook device mesh,
 * Home Assistant IoT, live PC GPU bridge discovery, and A2A Protocol v1.0.0.
 * @module @nyx-os/mesh
 */

import { randomBytes, randomInt } from 'node:crypto'
import {
  BaseNyxService,
  defineTool,
  readBoundedBody,
  verifyHmacOrBearer,
  writeJson,
  type CredentialsVault,
  type Disposer,
  type NyxHttpServer,
  type NyxKernel,
  type SystemPromptRegistry,
  type ToolRegistry,
} from '@nyx-os/kernel'
import {
  A2ATaskHub,
  buildSovereignAgentCard,
  discoverA2APeer,
  sendA2AMessage,
  type A2AAgentCard,
  type A2AInboundHandler,
  type A2ATaskRecord,
} from './a2a.ts'
import {
  MeshError,
  dispatchSshCommand,
  dispatchWebhookDevice,
  executeHomeAssistant,
  verifyMeshHeartbeatAuth,
} from './dispatch.ts'
import { MeshStore } from './store.ts'
import type {
  IotControlInput,
  MeshNodeKind,
  MeshNodeRecord,
  MeshPlatform,
  MeshRegisterNodeInput,
  PcGpuNodeEndpoint,
} from './types.ts'

export type * from './types.ts'
export * from './a2a.ts'
export { MeshError, verifyMeshHeartbeatAuth } from './dispatch.ts'
export { MeshStore } from './store.ts'

export interface MeshPairingCode {
  readonly code: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly used: boolean
}

export interface NyxMeshOptions {
  readonly dbPath?: string
  readonly meshSecretRef?: string
  readonly fallbackSecretRef?: string
  readonly homeAssistantUrlRef?: string
  readonly homeAssistantTokenRef?: string
  readonly timeoutMs?: number
  readonly maxResponseBytes?: number
  readonly maxBodyBytes?: number
  readonly a2aPublicCard?: boolean
  readonly registerTools?: boolean
  readonly injectContext?: boolean
}

export class NyxMeshService extends BaseNyxService {
  private readonly opts: NyxMeshOptions
  private readonly disposers: Disposer[] = []
  private readonly a2aHub = new A2ATaskHub()
  private readonly pairingCodes = new Map<string, { createdAt: number; expiresAt: number; used: boolean }>()
  private wrongPairCodes = 0
  private readonly pairFailures = new Map<string, { count: number; resetAt: number }>()
  private storeInstance: MeshStore | undefined

  constructor(options: NyxMeshOptions = {}) {
    super('mesh')
    this.opts = options
  }

  /** Bind inbound A2A JSON-RPC `SendMessage` handler (typically wired to `agent.chat`). */
  setA2AInboundHandler(fn: A2AInboundHandler | undefined): void {
    this.a2aHub.setHandler(fn)
  }

  /** List recent inbound A2A peer tasks. */
  listA2ATasks(limit: number = 25): A2ATaskRecord[] {
    return this.a2aHub.listTasks(limit)
  }

  /** Cancel an inbound A2A peer task by id. */
  cancelA2ATask(taskId: string): A2ATaskRecord | undefined {
    return this.a2aHub.cancelTask(taskId)
  }

  /** Generate a single-use 6-digit PC pairing code and ensure `SOVEREIGN_MESH_SECRET` exists in Vault. */
  createPairingCode(ttlMs: number = 600_000): MeshPairingCode {
    const now = Date.now()
    for (const [k, v] of this.pairingCodes) {
      if (v.expiresAt <= now || v.used) this.pairingCodes.delete(k)
    }
    let meshSecret = this.resolveMeshSecret()
    if (!meshSecret) {
      meshSecret = randomBytes(32).toString('base64url')
      const vault = this.kernelRef?.get<CredentialsVault>('vault')
      if (vault !== undefined) {
        vault.setSecret(this.opts.meshSecretRef ?? 'SOVEREIGN_MESH_SECRET', meshSecret)
      }
    }
    let code = String(randomInt(100_000, 1_000_000))
    while (this.pairingCodes.has(code)) {
      code = String(randomInt(100_000, 1_000_000))
    }
    const entry = { createdAt: now, expiresAt: now + Math.max(30_000, ttlMs), used: false }
    this.pairingCodes.set(code, entry)
    this.wrongPairCodes = 0
    return { code, ...entry }
  }

  /** List active unexpired pairing codes. */
  listPairingCodes(): MeshPairingCode[] {
    const now = Date.now()
    const out: MeshPairingCode[] = []
    for (const [code, v] of this.pairingCodes) {
      if (v.expiresAt <= now) {
        this.pairingCodes.delete(code)
        continue
      }
      out.push({ code, ...v })
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }

  private get store(): MeshStore {
    if (this.storeInstance === undefined) {
      throw new MeshError('NyxMeshService has not been started.')
    }
    return this.storeInstance
  }

  private resolveSecret(ref: string): string | undefined {
    const vault = this.kernelRef?.get<CredentialsVault>('vault')
    return vault !== undefined ? vault.resolve(ref) : process.env[ref]
  }

  private resolveMeshSecret(): string | undefined {
    const primary = this.resolveSecret(this.opts.meshSecretRef ?? 'SOVEREIGN_MESH_SECRET')
    if (primary !== undefined && primary.length > 0) return primary
    const fallback = this.resolveSecret(this.opts.fallbackSecretRef ?? 'SOVEREIGN_INBOUND_SECRET')
    return fallback !== undefined && fallback.length > 0 ? fallback : undefined
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    this.storeInstance = new MeshStore(this.opts.dbPath ?? ':memory:')

    const http = kernel.get<NyxHttpServer>('http')
    if (http !== undefined) {
      for (const routePath of ['/nyx/mesh/heartbeat', '/sovereign/mesh/heartbeat']) {
        this.disposers.push(http.register({
          kind: 'exact',
          method: 'POST',
          path: routePath,
          auth: 'anonymous',
          handler: async (req, res) => {
            const raw = await readBoundedBody(req, this.opts.maxBodyBytes ?? 65_536)
            if (raw === undefined) { writeJson(res, 413, { ok: false, error: 'payload_too_large' }); return }
            const sig = typeof req.headers['x-nyx-signature'] === 'string'
              ? req.headers['x-nyx-signature']
              : (typeof req.headers['x-sovereign-signature'] === 'string' ? req.headers['x-sovereign-signature'] : undefined)
            const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined
            const ok = verifyHmacOrBearer(this.resolveMeshSecret(), raw, sig, auth)
              || verifyMeshHeartbeatAuth(this.resolveMeshSecret(), raw, sig, auth)
            if (!ok) { writeJson(res, 401, { ok: false, error: 'unauthorized' }); return }
            let payload: Record<string, unknown>
            try {
              payload = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
            } catch {
              writeJson(res, 400, { ok: false, error: 'invalid_json' })
              return
            }
            const id = typeof payload.id === 'string' ? payload.id.trim() : ''
            if (id.length === 0) { writeJson(res, 400, { ok: false, error: 'missing_node_id' }); return }
            const node = this.store.recordHeartbeat({
              id,
              ...(typeof payload.name === 'string' ? { name: payload.name } : {}),
              ...(typeof payload.platform === 'string' ? { platform: payload.platform as MeshPlatform } : {}),
              status: payload.status === 'offline' ? 'offline' : 'online',
              ...(typeof payload.telemetry === 'object' && payload.telemetry !== null
                ? { telemetry: payload.telemetry as Record<string, unknown> }
                : {}),
            })
            writeJson(res, 200, { ok: true, node })
          },
        }))
      }

      this.disposers.push(http.register({
        kind: 'exact',
        method: 'GET',
        path: '/.well-known/agent-card.json',
        auth: this.opts.a2aPublicCard === true ? 'anonymous' : 'required',
        handler: (_req, res) => {
          writeJson(res, 200, this.agentCard())
        },
      }))

      this.disposers.push(http.register({
        kind: 'exact',
        method: 'POST',
        path: '/a2a/jsonrpc',
        auth: 'anonymous',
        handler: async (req, res) => {
          const raw = await readBoundedBody(req, this.opts.maxBodyBytes ?? 131_072)
          if (raw === undefined) { writeJson(res, 413, { ok: false, error: 'payload_too_large' }); return }
          const sig = typeof req.headers['x-nyx-signature'] === 'string'
            ? req.headers['x-nyx-signature']
            : (typeof req.headers['x-sovereign-signature'] === 'string' ? req.headers['x-sovereign-signature'] : undefined)
          const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined
          const meshOk = verifyHmacOrBearer(this.resolveMeshSecret(), raw, sig, auth)
          const adminOk = auth !== undefined && http.authenticate(req) !== undefined
          if (!meshOk && !adminOk) {
            writeJson(res, 401, { ok: false, error: 'unauthorized' })
            return
          }
          let body: unknown
          try {
            body = JSON.parse(raw.toString('utf8'))
          } catch {
            writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
            return
          }
          const vault = this.kernelRef?.get<CredentialsVault>('vault')
          const rpcOut = await this.a2aHub.handleJsonRpc(
            body,
            vault === undefined ? undefined : (text: string) => vault.redact(text),
          )
          writeJson(res, 200, rpcOut)
        },
      }))

      this.disposers.push(http.register({
        kind: 'exact',
        method: 'POST',
        path: '/nyx/mesh/pair',
        auth: 'anonymous',
        handler: async (req, res) => {
          const ip = http.clientIp(req)
          const now = Date.now()
          const failState = this.pairFailures.get(ip)
          if (failState !== undefined && failState.resetAt > now && failState.count >= 8) {
            writeJson(res, 429, { ok: false, error: 'too_many_attempts' })
            return
          }
          const raw = await readBoundedBody(req, 16_384)
          if (raw === undefined) { writeJson(res, 413, { ok: false, error: 'payload_too_large' }); return }
          let payload: Record<string, unknown>
          try {
            payload = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
          } catch {
            writeJson(res, 400, { ok: false, error: 'invalid_json' })
            return
          }
          const code = typeof payload.code === 'string' ? payload.code.trim() : ''
          const entry = this.pairingCodes.get(code)
          if (entry === undefined || entry.used || entry.expiresAt <= now) {
            const nextCount = (failState !== undefined && failState.resetAt > now ? failState.count : 0) + 1
            this.pairFailures.set(ip, { count: nextCount, resetAt: now + 60_000 })
            // Six digits can be guessed from many addresses at once, so after a few wrong tries every open code ends.
            this.wrongPairCodes += 1
            if (this.wrongPairCodes >= 25) {
              this.pairingCodes.clear()
              this.wrongPairCodes = 0
            }
            writeJson(res, 401, { ok: false, error: 'invalid_or_expired_pair_code' })
            return
          }
          entry.used = true
          this.pairingCodes.delete(code)
          this.pairFailures.delete(ip)
          const meshSecret = this.resolveMeshSecret()
          if (!meshSecret) {
            writeJson(res, 500, { ok: false, error: 'mesh_secret_unavailable' })
            return
          }
          const rawId = typeof payload.nodeId === 'string' && payload.nodeId.trim().length > 0
            ? payload.nodeId.trim().slice(0, 64)
            : `pc-${randomBytes(3).toString('hex')}`
          const nodeName = typeof payload.name === 'string' && payload.name.trim().length > 0
            ? payload.name.trim().slice(0, 80)
            : rawId
          const validPlatforms = new Set<MeshPlatform>(['macos', 'linux', 'windows', 'ios', 'android', 'iot'])
          const platform: MeshPlatform = typeof payload.platform === 'string' && validPlatforms.has(payload.platform as MeshPlatform)
            ? payload.platform as MeshPlatform
            : 'linux'
          const node = this.store.recordHeartbeat({
            id: rawId,
            name: nodeName,
            platform,
            status: 'online',
            telemetry: { pairedViaCode: true, pairedAt: now },
          })
          writeJson(res, 200, {
            ok: true,
            nodeId: node.id,
            meshSecret,
            heartbeatPath: '/nyx/mesh/heartbeat',
            skydiveBridgePath: '/nyx/skydive/bridge',
          })
        },
      }))
    }

    if (this.opts.injectContext !== false) {
      const prompts = kernel.get<SystemPromptRegistry>('prompts')
      if (prompts !== undefined) {
        this.disposers.push(prompts.registerContext({
          name: 'nyx:mesh-presence',
          order: 145,
          render: () => this.renderPresenceContext(),
        }))
      }
    }

    if (this.opts.registerTools !== false) {
      const tools = kernel.get<ToolRegistry>('tools')
      if (tools !== undefined) {
        this.disposers.push(
          tools.register(defineTool({
            name: 'mesh_register_node',
            description: 'Register a Mac, Linux, Windows, iOS, Android, or IoT device node in the Nyx Mesh.',
            parameters: {
              id: { type: 'string', required: true },
              name: { type: 'string', required: true },
              kind: { type: 'string', required: true, enum: ['ssh', 'tailscale-peer', 'webhook-device', 'iot-hub'] },
              platform: { type: 'string', required: true, enum: ['macos', 'linux', 'windows', 'ios', 'android', 'iot'] },
              endpoint: { type: 'string', required: true },
              secretRef: { type: 'string' },
              capabilities: { type: 'array', items: { type: 'string' } },
            },
            execute: args => this.registerNode({
              id: String(args.id),
              name: String(args.name),
              kind: args.kind as MeshNodeKind,
              platform: args.platform as MeshPlatform,
              endpoint: String(args.endpoint),
              ...(typeof args.secretRef === 'string' ? { secretRef: args.secretRef } : {}),
              ...(Array.isArray(args.capabilities) ? { capabilities: args.capabilities.map(String) } : {}),
            }),
          })),
          tools.register(defineTool({
            name: 'mesh_remove_node',
            description: 'Remove a paired device node from the Nyx Mesh.',
            parameters: { id: { type: 'string', required: true } },
            execute: args => ({ id: String(args.id), removed: this.removeNode(String(args.id)) }),
          })),
          tools.register(defineTool({
            name: 'mesh_list_nodes',
            description: 'List paired cross-platform devices and live PC GPU bridge status.',
            parameters: {},
            execute: () => ({ nodes: this.listNodes(), pcGpuNodes: this.listOnlinePcGpuNodes() }),
          })),
          tools.register(defineTool({
            name: 'mesh_dispatch',
            description: 'Dispatch an SSH command or signed webhook action to a paired mesh node.',
            parameters: {
              nodeId: { type: 'string', required: true },
              command: { type: 'string' },
              payload: { type: 'object' },
            },
            execute: async args => this.dispatch({
              nodeId: String(args.nodeId),
              ...(typeof args.command === 'string' ? { command: args.command } : {}),
              ...(typeof args.payload === 'object' && args.payload !== null ? { payload: args.payload as Record<string, unknown> } : {}),
            }),
          })),
          tools.register(defineTool({
            name: 'mesh_iot_control',
            description: 'Inspect or control Home Assistant smart-home entities.',
            parameters: {
              mode: { type: 'string', required: true, enum: ['list_states', 'get_state', 'call_service'] },
              domain: { type: 'string' },
              service: { type: 'string' },
              entityId: { type: 'string' },
              data: { type: 'object' },
            },
            execute: async args => this.controlIot({
              mode: args.mode as IotControlInput['mode'],
              ...(typeof args.domain === 'string' ? { domain: args.domain } : {}),
              ...(typeof args.service === 'string' ? { service: args.service } : {}),
              ...(typeof args.entityId === 'string' ? { entityId: args.entityId } : {}),
              ...(typeof args.data === 'object' && args.data !== null ? { data: args.data as Record<string, unknown> } : {}),
            }),
          })),
          tools.register(defineTool({
            name: 'mesh_a2a_discover',
            description: 'Fetch and validate a peer agent A2A v1.0.0 Agent Card.',
            parameters: { baseUrl: { type: 'string', required: true } },
            execute: async args => discoverA2APeer(String(args.baseUrl), {
              timeoutMs: this.opts.timeoutMs ?? 20_000,
              maxResponseBytes: this.opts.maxResponseBytes ?? 32_768,
            }),
          })),
          tools.register(defineTool({
            name: 'mesh_a2a_delegate',
            description: 'Delegate a task to a remote A2A v1.0.0 peer agent via JSON-RPC 2.0 SendMessage.',
            parameters: {
              rpcUrl: { type: 'string', required: true },
              messageText: { type: 'string', required: true },
              secretRef: { type: 'string' },
            },
            execute: async (args) => {
              const ref = typeof args.secretRef === 'string' && args.secretRef.trim().length > 0 ? args.secretRef.trim() : undefined
              const token = ref === undefined ? undefined : this.resolveSecret(ref)
              return sendA2AMessage({
                rpcUrl: String(args.rpcUrl),
                messageText: String(args.messageText),
                ...(token === undefined ? {} : { bearerToken: token }),
                timeoutMs: this.opts.timeoutMs ?? 20_000,
                maxResponseBytes: this.opts.maxResponseBytes ?? 32_768,
              })
            },
          })),
          tools.register(defineTool({
            name: 'mesh_a2a_tasks',
            description: 'List or cancel inbound A2A Protocol v1.0.0 peer tasks received on POST /a2a/jsonrpc.',
            parameters: {
              op: { type: 'string', required: true, enum: ['list', 'cancel'] },
              taskId: { type: 'string' },
              limit: { type: 'integer' },
            },
            execute: (args) => {
              if (args.op === 'cancel') {
                const taskId = typeof args.taskId === 'string' ? args.taskId : ''
                return { task: this.cancelA2ATask(taskId) ?? null }
              }
              const limit = typeof args.limit === 'number' ? args.limit : 25
              return { tasks: this.listA2ATasks(limit) }
            },
          })),
        )
      }
    }
  }

  override stop(): void {
    while (this.disposers.length > 0) this.disposers.pop()?.()
    this.storeInstance?.close()
    this.storeInstance = undefined
    super.stop()
  }

  registerNode(input: MeshRegisterNodeInput): MeshNodeRecord {
    return this.store.upsertNode(input)
  }

  removeNode(id: string): boolean {
    return this.store.removeNode(id)
  }

  listNodes(): MeshNodeRecord[] {
    return this.store.listNodes()
  }

  listOnlinePcGpuNodes(staleAfterMs: number = 600_000, now: number = Date.now()): PcGpuNodeEndpoint[] {
    const out: PcGpuNodeEndpoint[] = []
    for (const node of this.store.listNodes()) {
      if (node.status !== 'online') continue
      if (node.lastSeenAt <= 0 || now - node.lastSeenAt > staleAfterMs) continue
      let telemetry: Record<string, unknown> = {}
      try {
        telemetry = JSON.parse(node.telemetryJson || '{}') as Record<string, unknown>
      } catch {
        continue
      }
      if (telemetry.gpuAvailable !== true) continue
      const llmEndpoint = typeof telemetry.llmEndpoint === 'string' ? telemetry.llmEndpoint.trim() : ''
      if (llmEndpoint.length === 0) continue
      const models = Array.isArray(telemetry.llmModels)
        ? telemetry.llmModels.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
        : []
      out.push({
        nodeId: node.id,
        nodeName: node.name,
        platform: node.platform,
        llmEndpoint,
        models,
        ...(typeof telemetry.vramFreeMb === 'number' ? { vramFreeMb: telemetry.vramFreeMb } : {}),
        skydiveReady: telemetry.skydiveReady === true,
        lastSeenAt: node.lastSeenAt,
      })
    }
    return out
  }

  renderPresenceContext(): string {
    const nodes = this.store.listNodes()
    if (nodes.length === 0) return ''
    const lines = nodes.map(n => `- ${n.id} (${n.name}, ${n.platform}/${n.kind}, status: ${n.status})`)
    const gpus = this.listOnlinePcGpuNodes()
    const gpuNote = gpus.length > 0
      ? `\n[GPU LLM ready: ${gpus.map(g => `${g.models.join('/') || 'local-model'} @ ${g.llmEndpoint}`).join('; ')}]`
      : ''
    return `Paired Mesh Devices:\n${lines.join('\n')}${gpuNote}`
  }

  agentCard(): A2AAgentCard {
    const http = this.kernelRef?.get<NyxHttpServer>('http')
    return buildSovereignAgentCard({
      agentName: 'Nyx OS',
      baseUrl: http?.baseUrl ?? 'http://127.0.0.1:3080',
    })
  }

  async dispatch(input: { nodeId: string; command?: string; payload?: Record<string, unknown> }): Promise<unknown> {
    const node = this.store.getNode(input.nodeId)
    if (node === undefined) throw new MeshError(`Mesh node "${input.nodeId}" not found.`, 'MESH_NODE_NOT_FOUND')
    const opts = {
      timeoutMs: this.opts.timeoutMs ?? 20_000,
      maxResponseBytes: this.opts.maxResponseBytes ?? 32_768,
      resolveSecret: async (name: string) => this.resolveSecret(name),
    }
    if (node.kind === 'ssh' || node.kind === 'tailscale-peer') {
      return dispatchSshCommand(node, input.command ?? 'uname -a', opts)
    }
    return dispatchWebhookDevice(node, input.command ?? 'dispatch', input.payload ?? {}, opts)
  }

  async isHomeAssistantConfigured(): Promise<boolean> {
    const url = this.resolveSecret(this.opts.homeAssistantUrlRef ?? 'HOME_ASSISTANT_URL')
    const token = this.resolveSecret(this.opts.homeAssistantTokenRef ?? 'HOME_ASSISTANT_TOKEN')
    return Boolean(url && token)
  }

  async controlIot(input: IotControlInput): Promise<unknown> {
    const baseUrl = this.resolveSecret(this.opts.homeAssistantUrlRef ?? 'HOME_ASSISTANT_URL') ?? ''
    const token = this.resolveSecret(this.opts.homeAssistantTokenRef ?? 'HOME_ASSISTANT_TOKEN') ?? ''
    return executeHomeAssistant(input, baseUrl, token, {
      timeoutMs: this.opts.timeoutMs ?? 20_000,
      maxResponseBytes: this.opts.maxResponseBytes ?? 32_768,
    })
  }
}
