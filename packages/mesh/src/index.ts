/**
 * @nyx-os/mesh — Cross-platform SSH/Tailscale/webhook device mesh,
 * Home Assistant IoT, live PC GPU bridge discovery, and A2A Protocol v1.0.0.
 * @module @nyx-os/mesh
 */

import type { IncomingHttpHeaders } from 'node:http'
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

/** Names the PC that sends a message, so that its own key can be found. */
const PC_HEADER = 'x-nyx-node'
/** The vault takes only letters, digits and `_` in a name. */
const pcKeyName = (id: string): string => `NYX_PC_KEY_${Buffer.from(id).toString('hex')}`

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

  /** Make a 6-digit code that pairs one PC, once. */
  createPairingCode(ttlMs: number = 600_000): MeshPairingCode {
    const now = Date.now()
    for (const [k, v] of this.pairingCodes) {
      if (v.expiresAt <= now || v.used) this.pairingCodes.delete(k)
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

  /**
   * Check a message from the program on a PC. A PC that paired with a code has a key of its own, so that the owner can
   * remove one PC without touching the others. The shared secret from `.env` works too, for whoever set one.
   * @returns the id of the PC with a key of its own, `''` for the shared secret, and undefined for everybody else
   */
  authorizePc(raw: Buffer, headers: IncomingHttpHeaders): string | undefined {
    const read = (name: string): string | undefined => { const value = headers[name]; return typeof value === 'string' ? value : undefined }
    const signature = read('x-nyx-signature') ?? read('x-sovereign-signature')
    const authorization = read('authorization')
    const id = read(PC_HEADER)
    const ownKey = id === undefined ? undefined : this.resolveSecret(pcKeyName(id))
    if (id !== undefined && ownKey !== undefined) return verifyMeshHeartbeatAuth(ownKey, raw, signature, authorization) ? id : undefined
    const shared = this.resolveMeshSecret()
    return verifyHmacOrBearer(shared, raw, signature, authorization) || verifyMeshHeartbeatAuth(shared, raw, signature, authorization) ? '' : undefined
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
            const pc = this.authorizePc(raw, req.headers)
            if (pc === undefined) { writeJson(res, 401, { ok: false, error: 'unauthorized' }); return }
            let payload: Record<string, unknown>
            try {
              payload = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
            } catch {
              writeJson(res, 400, { ok: false, error: 'invalid_json' })
              return
            }
            const id = typeof payload.id === 'string' ? payload.id.trim() : ''
            if (id.length === 0) { writeJson(res, 400, { ok: false, error: 'missing_node_id' }); return }
            // A PC speaks only for itself.
            if (pc !== '' && pc !== id) { writeJson(res, 403, { ok: false, error: 'another_node' }); return }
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
          const vault = this.kernelRef?.get<CredentialsVault>('vault')
          if (vault === undefined) {
            writeJson(res, 500, { ok: false, error: 'vault_unavailable' })
            return
          }
          const wantedId = typeof payload.nodeId === 'string' && payload.nodeId.trim().length > 0
            ? payload.nodeId.trim().slice(0, 64)
            : `pc-${randomBytes(3).toString('hex')}`
          const nodeName = typeof payload.name === 'string' && payload.name.trim().length > 0
            ? payload.name.trim().slice(0, 80)
            : wantedId
          // Every PC suggests the same id by itself. A second one gets another, or it would push the first one out.
          const sameId = this.store.listNodes().find(node => node.id === wantedId)
          const rawId = sameId === undefined || sameId.name === nodeName ? wantedId : `${wantedId.slice(0, 58)}-${randomBytes(2).toString('hex')}`
          const meshSecret = randomBytes(32).toString('base64url')
          vault.setSecret(pcKeyName(rawId), meshSecret)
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
            description: 'Add a computer or device of the owner.',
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
            description: 'Remove a computer or device of the owner.',
            parameters: { id: { type: 'string', required: true } },
            execute: args => ({ id: String(args.id), removed: this.removeNode(String(args.id)) }),
          })),
          tools.register(defineTool({
            name: 'mesh_list_nodes',
            description: 'List the owner\'s other computers and devices, and which are online.',
            parameters: {},
            execute: () => ({ nodes: this.listNodes(), pcGpuNodes: this.listOnlinePcGpuNodes() }),
          })),
          tools.register(defineTool({
            name: 'mesh_dispatch',
            description: 'Run a command on one of the owner\'s other computers, or trigger an action of a device.',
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
            description: 'See or switch the smart home through Home Assistant: lights, heating, sensors, locks.',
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
            description: 'Look up another AI agent on the network and what it can do.',
            parameters: { baseUrl: { type: 'string', required: true } },
            execute: async args => discoverA2APeer(String(args.baseUrl), {
              timeoutMs: this.opts.timeoutMs ?? 20_000,
              maxResponseBytes: this.opts.maxResponseBytes ?? 32_768,
            }),
          })),
          tools.register(defineTool({
            name: 'mesh_a2a_delegate',
            description: 'Give a task to another AI agent on the network.',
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
            description: 'List or cancel tasks that other AI agents gave to you.',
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
    this.kernelRef?.get<CredentialsVault>('vault')?.deleteSecret(pcKeyName(id))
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
