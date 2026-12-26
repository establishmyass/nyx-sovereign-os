/**
 * 3-Layer Pluggable Channel Bus for External Business Tentacles:
 * - L1 Native API adapters (Telegram, Discord, Feishu, WhatsApp, SMS, X)
 * - L2 Standard Bridge protocols (QQ OneBot, macOS Companion native iMessage, Webhook/MCP)
 * - L3 Browser (`ego-linux`) & Desktop (`packages/computer`) visual fallback (WeChat, unpaid X, etc.)
 * Strictly decoupled from the Sovereign Control Plane (Web / Desktop / Android).
 * @module @nyx-os/channels/channel-bus
 */

export type ChannelLayer = 'L1-native-api' | 'L2-bridge' | 'L3-visual-fallback'

export type ChannelPlatform =
  | 'telegram'
  | 'discord'
  | 'feishu'
  | 'whatsapp'
  | 'sms'
  | 'x'
  | 'qq-onebot'
  | 'imessage-companion'
  | 'wechat-visual'
  | 'webhook'

export interface ChannelInboundMessage {
  readonly id: string
  readonly platform: ChannelPlatform
  readonly layer: ChannelLayer
  readonly threadId: string
  readonly senderId: string
  readonly senderName?: string
  readonly text: string
  readonly receivedAt: number
}

export interface ChannelOutboundRequest {
  readonly platform: ChannelPlatform
  readonly targetId: string
  readonly text: string
  readonly replyToId?: string
  readonly mediaPaths?: readonly string[]
}

export interface ChannelSendResult {
  readonly ok: boolean
  readonly messageId?: string
  readonly layerUsed: ChannelLayer
  readonly error?: string
}

export interface ChannelBusAdapter {
  readonly platform: ChannelPlatform
  readonly layer: ChannelLayer
  readonly label: string
  isConfigured(): boolean
  send(request: ChannelOutboundRequest): Promise<ChannelSendResult>
}

const LAYER_ORDER: readonly ChannelLayer[] = ['L1-native-api', 'L2-bridge', 'L3-visual-fallback']

export class PluggableChannelBus {
  private readonly adapters = new Map<ChannelPlatform, Map<ChannelLayer, ChannelBusAdapter>>()
  private readonly inboundListeners = new Set<(msg: ChannelInboundMessage) => void>()

  register(adapter: ChannelBusAdapter): void {
    let byLayer = this.adapters.get(adapter.platform)
    if (byLayer === undefined) {
      byLayer = new Map()
      this.adapters.set(adapter.platform, byLayer)
    }
    byLayer.set(adapter.layer, adapter)
  }

  unregister(platform: ChannelPlatform, layer?: ChannelLayer): boolean {
    if (layer === undefined) return this.adapters.delete(platform)
    const byLayer = this.adapters.get(platform)
    if (byLayer === undefined) return false
    const removed = byLayer.delete(layer)
    if (byLayer.size === 0) this.adapters.delete(platform)
    return removed
  }

  listAdapters(): readonly {
    readonly platform: ChannelPlatform
    readonly layer: ChannelLayer
    readonly label: string
    readonly configured: boolean
  }[] {
    const out: {
      readonly platform: ChannelPlatform
      readonly layer: ChannelLayer
      readonly label: string
      readonly configured: boolean
    }[] = []
    for (const byLayer of this.adapters.values()) {
      for (const layer of LAYER_ORDER) {
        const a = byLayer.get(layer)
        if (a === undefined) continue
        let configured = false
        try {
          configured = Boolean(a.isConfigured())
        } catch {
          configured = false
        }
        out.push({
          platform: a.platform,
          layer: a.layer,
          label: a.label,
          configured,
        })
      }
    }
    return out
  }

  onInbound(listener: (msg: ChannelInboundMessage) => void): () => void {
    this.inboundListeners.add(listener)
    return () => { this.inboundListeners.delete(listener) }
  }

  dispatchInbound(msg: ChannelInboundMessage): void {
    for (const fn of Array.from(this.inboundListeners)) {
      try {
        fn(msg)
      } catch {
        // Isolate faulty listeners so sibling handlers still receive inbound events.
      }
    }
  }

  async send(request: ChannelOutboundRequest): Promise<ChannelSendResult> {
    if (typeof request.targetId !== 'string' || request.targetId.trim() === '' || request.targetId.length > 256 || /\p{Cc}/u.test(request.targetId)) {
      return {
        ok: false,
        layerUsed: 'L1-native-api',
        error: 'Invalid channel targetId.',
      }
    }
    if (typeof request.text !== 'string' || request.text.trim() === '' || request.text.length > 16_000) {
      return {
        ok: false,
        layerUsed: 'L1-native-api',
        error: 'Invalid channel message text (must be 1..16000 chars).',
      }
    }
    if (request.mediaPaths !== undefined && (!Array.isArray(request.mediaPaths) || request.mediaPaths.some(p => typeof p !== 'string' || p.trim() === '' || p.includes('\0')))) {
      return {
        ok: false,
        layerUsed: 'L1-native-api',
        error: 'Invalid channel mediaPaths.',
      }
    }

    const byLayer = this.adapters.get(request.platform)
    if (byLayer === undefined || byLayer.size === 0) {
      return {
        ok: false,
        layerUsed: 'L1-native-api',
        error: `No channel adapter registered for platform "${request.platform}".`,
      }
    }

    let lastFailure: ChannelSendResult | undefined
    let firstAdapter: ChannelBusAdapter | undefined

    for (const layer of LAYER_ORDER) {
      const adapter = byLayer.get(layer)
      if (adapter === undefined) continue
      firstAdapter ??= adapter
      let configured = false
      try {
        configured = Boolean(adapter.isConfigured())
      } catch {
        configured = false
      }
      if (!configured) continue
      try {
        const result = await adapter.send(request)
        if (result.ok) return result
        lastFailure = result
      } catch (err) {
        lastFailure = {
          ok: false,
          layerUsed: adapter.layer,
          error: err instanceof Error ? err.message : String(err),
        }
      }
    }

    if (lastFailure !== undefined) return lastFailure
    const fallback = firstAdapter!
    return {
      ok: false,
      layerUsed: fallback.layer,
      error: `Channel adapter "${fallback.label}" (${fallback.platform}) is not configured.`,
    }
  }
}
