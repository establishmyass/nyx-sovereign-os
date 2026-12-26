/**
 * @nyx-os/mesh — Cross-platform SSH/Tailscale/webhook device mesh,
 * Home Assistant IoT, and live PC GPU bridge discovery.
 * @module @nyx-os/mesh
 */

import type { IncomingHttpHeaders } from 'node:http'
import { randomBytes, randomInt } from 'node:crypto'
import {
  BaseNyxService,
  Slot,
  defineTool,
  offerAbility,
  readBoundedBody,
  verifyHmacOrBearer,
  writeJson,
  type Ability,
  type AbilityRegistry,
  type CredentialsVault,
  type Disposer,
  type NyxHttpServer,
  type NyxKernel,
  type SystemPromptRegistry,
  type ToolRegistry,
} from '@nyx-os/kernel'
import { MODELS_SLOT, type ModelHosts } from '@nyx-os/slots'
import {
  MeshError,
  NO_HOME,
  dispatchSshCommand,
  dispatchWebhookDevice,
  executeHomeAssistant,
  verifyMeshHeartbeatAuth,
} from './dispatch.ts'
import { MeshStore, ONLY_TELLS } from './store.ts'
import type {
  IotControlInput,
  MeshNodeKind,
  MeshNodeRecord,
  MeshPlatform,
  MeshRegisterNodeInput,
  PcGpuNodeEndpoint,
} from './types.ts'

export type * from './types.ts'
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
  readonly registerTools?: boolean
  readonly injectContext?: boolean
}

/** Names the PC that sends a message, so that its own key can be found. */
const PC_HEADER = 'x-nyx-node'
/** The vault takes only letters, digits and `_` in a name. */
const pcKeyName = (id: string): string => `NYX_PC_KEY_${Buffer.from(id).toString('hex')}`

const HOW_TO_ADD = 'With the address that the owner gives you, mesh_register_node adds one: a computer that lets in the user who runs Nyx on the server over SSH, or a device that listens at a web address.'
const NO_NODE = `There is no computer or device on the list that takes commands. ${HOW_TO_ADD}`

export class NyxMeshService extends BaseNyxService {
  private readonly opts: NyxMeshOptions
  private readonly disposers: Disposer[] = []
  private readonly pairingCodes = new Map<string, { createdAt: number; expiresAt: number; used: boolean }>()
  private wrongPairCodes = 0
  private readonly pairFailures = new Map<string, { count: number; resetAt: number }>()
  private storeInstance: MeshStore | undefined
  private hosts: Slot<ModelHosts> | undefined

  constructor(options: NyxMeshOptions = {}) {
    super('mesh')
    this.opts = options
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

  /**
   * The paired computer that asks for a line of its own, by the key that it got for the six digits. The shared secret
   * from `.env` names no computer, so it isn't enough here.
   */
  computerBehind({ [PC_HEADER]: id, authorization }: IncomingHttpHeaders): { readonly id: string, readonly name: string } | undefined {
    const node = typeof id === 'string' ? this.store.getNode(id) : undefined
    const key = node === undefined ? undefined : this.resolveSecret(pcKeyName(node.id))
    return node !== undefined && verifyHmacOrBearer(key, Buffer.alloc(0), undefined, authorization) ? { id: node.id, name: node.name } : undefined
  }
  /** It is there right now. */
  saw(id: string): void { if (this.storeInstance?.getNode(id) !== undefined) this.store.recordHeartbeat({ id }) }

  private resolveMeshSecret(): string | undefined {
    const primary = this.resolveSecret(this.opts.meshSecretRef ?? 'SOVEREIGN_MESH_SECRET')
    if (primary !== undefined && primary.length > 0) return primary
    const fallback = this.resolveSecret(this.opts.fallbackSecretRef ?? 'SOVEREIGN_INBOUND_SECRET')
    return fallback !== undefined && fallback.length > 0 ? fallback : undefined
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    this.storeInstance = new MeshStore(this.opts.dbPath ?? ':memory:')

    this.hosts = new Slot<ModelHosts>({ id: MODELS_SLOT, secret: name => this.resolveSecret(name) }, [{
      id: 'paired-computers',
      name: 'your own computers',
      hosts: () => this.pairedHosts().map(({ nodeName, llmEndpoint, models }) => ({ name: nodeName, baseUrl: llmEndpoint, models })),
    }])
    for (const ability of this.abilities(this.hosts)) this.disposers.push(offerAbility(kernel, ability))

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
            description: 'Add a computer or device of the owner, so that mesh_dispatch reaches it: a computer that takes SSH, or a device that listens at a web address. One for an AI model at home the owner connects in the app under Connections, Connect a computer.',
            parameters: {
              id: { type: 'string', required: true, description: 'Small letters, digits, - and _, such as home-pc.' },
              name: { type: 'string', required: true },
              kind: { type: 'string', required: true, enum: ['ssh', 'tailscale-peer', 'webhook-device', 'iot-hub'], description: 'The first two take SSH, the last two a web address.' },
              platform: { type: 'string', required: true, enum: ['macos', 'linux', 'windows', 'ios', 'android', 'iot'] },
              endpoint: { type: 'string', required: true, description: 'For SSH user@host or user@host:22. Otherwise an address with http:// or https://.' },
              capabilities: { type: 'array', items: { type: 'string' }, description: 'What it can do, in a word or two each.' },
            },
            execute: args => this.registerNode({
              id: String(args.id),
              name: String(args.name),
              kind: args.kind as MeshNodeKind,
              platform: args.platform as MeshPlatform,
              endpoint: String(args.endpoint),
              ...(Array.isArray(args.capabilities) ? { capabilities: args.capabilities.map(String) } : {}),
            }),
          })),
          tools.register(defineTool({
            name: 'mesh_remove_node',
            description: 'Remove a computer or device from the list. Its key stops working at once.',
            parameters: { id: { type: 'string', required: true, description: 'From mesh_list_nodes.' } },
            execute: args => ({ id: String(args.id), removed: this.removeNode(String(args.id)) }),
          })),
          tools.register(defineTool({
            name: 'mesh_list_nodes',
            description: 'List the owner\'s other computers and devices, when each was last seen, and which AI models run there.',
            worksWith: () => this.listNodes().map(node => `${node.name} (${node.status}${this.takesCommands(node) ? '' : ', only for its AI model'})`).slice(0, 12).join(', ') || undefined,
            parameters: {},
            execute: () => ({ nodes: this.listNodes(), pcGpuNodes: this.listOnlinePcGpuNodes() }),
          })),
          tools.register(defineTool({
            name: 'mesh_dispatch',
            description: 'Run a command on a computer from mesh_list_nodes over SSH, or send an action to a device there. A computer has to let in the user who runs you on the server, with an SSH key. One that the owner connected for its AI model takes no commands. When it fails, `output` says why.',
            missing: () => this.listNodes().some(node => this.takesCommands(node)) ? undefined : NO_NODE,
            parameters: {
              nodeId: { type: 'string', required: true, description: 'From mesh_list_nodes.' },
              command: { type: 'string', description: 'For a computer the command, for a device the name of the action.' },
              payload: { type: 'object', description: 'For a device: what goes along with the action.' },
            },
            execute: async args => this.dispatch({
              nodeId: String(args.nodeId),
              ...(typeof args.command === 'string' ? { command: args.command } : {}),
              ...(typeof args.payload === 'object' && args.payload !== null ? { payload: args.payload as Record<string, unknown> } : {}),
            }),
          })),
          tools.register(defineTool({
            name: 'mesh_iot_control',
            description: 'See the smart home or change it through Home Assistant: turn lights on or off, set the heating, read sensors, lock doors. `list_states` shows what there is and how each thing is called.',
            missing: () => this.homeKeys().includes('') ? NO_HOME : undefined,
            parameters: {
              mode: { type: 'string', required: true, enum: ['list_states', 'get_state', 'call_service'], description: 'call_service changes something.' },
              domain: { type: 'string', description: 'For call_service: the kind of thing, such as light or climate.' },
              service: { type: 'string', description: 'For call_service: what to do, such as turn_on or set_temperature.' },
              entityId: { type: 'string', description: 'The thing, such as light.desk.' },
              data: { type: 'object', description: 'For call_service: more about it, such as {"brightness_pct": 40}.' },
            },
            execute: async args => this.controlIot({
              mode: args.mode as IotControlInput['mode'],
              ...(typeof args.domain === 'string' ? { domain: args.domain } : {}),
              ...(typeof args.service === 'string' ? { service: args.service } : {}),
              ...(typeof args.entityId === 'string' ? { entityId: args.entityId } : {}),
              ...(typeof args.data === 'object' && args.data !== null ? { data: args.data as Record<string, unknown> } : {}),
            }),
          })),
        )
      }
    }
  }

  /** All three start off: most people have none of this, and what is connected switches itself on. */
  private abilities(hosts: Slot<ModelHosts>): readonly Ability[] {
    return [
      { id: 'computers', order: 130, name: 'Your other computers', about: 'Runs commands on other computers and devices of yours.', tools: /^(?:ssh_|mesh_(?!iot_))/, words: /\b(?:ssh|my (?:pc|laptop|mac|computer|desktop|phone)|other computer)\b|我的电脑|另一台/, startsOff: true, isInUse: () => this.listNodes().some(node => this.takesCommands(node)) },
      {
        id: 'home', order: 140, name: 'Smart home', about: 'Sees and changes lights, heating, sensors and locks through Home Assistant.', tools: /^mesh_iot_control$/, words: /\b(?:lights?|lamps?|heating|thermostat|temperature|locks?|unlock|garage|blinds|sensors?|at home)\b|灯|暖气|空调|温度|门锁|窗帘|家里/, startsOff: true, isInUse: () => !this.homeKeys().includes(''),
        keys: [{ name: 'HOME_ASSISTANT_URL', label: 'Home Assistant: address' }, { name: 'HOME_ASSISTANT_TOKEN', label: 'Home Assistant: token' }],
      },
      {
        id: 'own-models', order: 150, name: 'AI models at home', about: 'Uses an AI model that runs on a computer of yours, so that nothing leaves your house.', startsOff: true, isInUse: () => this.listNodes().some(node => !this.takesCommands(node) || /"llmEndpoint":"[^"]/.test(node.telemetryJson)), slots: [hosts],
        keys: [{ name: 'SOVEREIGN_PC_STT_URL', label: 'Your own speech server: listens' }, { name: 'SOVEREIGN_TTS_URL', label: 'Your own speech server: speaks' }],
      },
    ]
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
    const isRemoved = this.store.removeNode(id)
    this.kernelRef?.emit('mesh:removed', { id })
    return isRemoved
  }

  listNodes(): MeshNodeRecord[] {
    return this.store.listNodes()
  }

  /** The owner's computers with an AI model that answer now. None, while that ability is off. */
  listOnlinePcGpuNodes(staleAfterMs: number = 600_000, now: number = Date.now()): PcGpuNodeEndpoint[] {
    return this.kernelRef?.get<AbilityRegistry>('abilities')?.isOn('own-models') === false ? [] : this.pairedHosts(staleAfterMs, now)
  }

  private pairedHosts(staleAfterMs: number = 600_000, now: number = Date.now()): PcGpuNodeEndpoint[] {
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
        lastSeenAt: node.lastSeenAt,
      })
    }
    return out
  }

  renderPresenceContext(): string {
    const abilities = this.kernelRef?.get<AbilityRegistry>('abilities')
    const nodes = this.store.listNodes().filter(node => abilities?.isOn(this.takesCommands(node) ? 'computers' : 'own-models') !== false)
    if (nodes.length === 0) return ''
    const lines = nodes.map(n => `- ${n.id} (${n.name}, ${n.platform}/${n.kind}, status: ${n.status})`)
    const gpus = this.listOnlinePcGpuNodes()
    const gpuNote = gpus.length > 0
      ? `\n[GPU LLM ready: ${gpus.map(g => `${g.models.join('/') || 'local-model'} @ ${g.llmEndpoint}`).join('; ')}]`
      : ''
    return `Paired Mesh Devices:\n${lines.join('\n')}${gpuNote}`
  }

  async dispatch(input: { nodeId: string; command?: string; payload?: Record<string, unknown> }): Promise<unknown> {
    const node = this.store.getNode(input.nodeId)
    if (node === undefined) throw new MeshError(`Mesh node "${input.nodeId}" not found.`, 'MESH_NODE_NOT_FOUND')
    if (!this.takesCommands(node)) throw new MeshError(`"${node.name}" is connected only for the AI model that runs there, so it takes no commands. ${HOW_TO_ADD}`, 'MESH_INVALID_INPUT')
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

  private takesCommands(node: MeshNodeRecord): boolean { return node.endpoint !== ONLY_TELLS }

  /** The address and the token of Home Assistant. Empty where there is none. */
  private homeKeys(): string[] {
    return [this.opts.homeAssistantUrlRef ?? 'HOME_ASSISTANT_URL', this.opts.homeAssistantTokenRef ?? 'HOME_ASSISTANT_TOKEN'].map(name => this.resolveSecret(name)?.trim() ?? '')
  }

  async controlIot(input: IotControlInput): Promise<unknown> {
    const [baseUrl, token] = this.homeKeys()
    return executeHomeAssistant(input, baseUrl, token, {
      timeoutMs: this.opts.timeoutMs ?? 20_000,
      maxResponseBytes: this.opts.maxResponseBytes ?? 32_768,
    })
  }
}
