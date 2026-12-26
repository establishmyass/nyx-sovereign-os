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

export class PluggableChannelBus {
  private readonly adapters = new Map<ChannelPlatform, ChannelBusAdapter>()
  private readonly inboundListeners = new Set<(msg: ChannelInboundMessage) => void>()

  register(adapter: ChannelBusAdapter): void {
    this.adapters.set(adapter.platform, adapter)
  }

  unregister(platform: ChannelPlatform): boolean {
    return this.adapters.delete(platform)
  }

  listAdapters(): readonly {
    readonly platform: ChannelPlatform
    readonly layer: ChannelLayer
    readonly label: string
    readonly configured: boolean
  }[] {
    return [...this.adapters.values()].map(a => ({
      platform: a.platform,
      layer: a.layer,
      label: a.label,
      configured: a.isConfigured(),
    }))
  }

  onInbound(listener: (msg: ChannelInboundMessage) => void): () => void {
    this.inboundListeners.add(listener)
    return () => { this.inboundListeners.delete(listener) }
  }

  dispatchInbound(msg: ChannelInboundMessage): void {
    for (const fn of this.inboundListeners) fn(msg)
  }

  async send(request: ChannelOutboundRequest): Promise<ChannelSendResult> {
    const adapter = this.adapters.get(request.platform)
    if (adapter === undefined) {
      return {
        ok: false,
        layerUsed: 'L1-native-api',
        error: `No channel adapter registered for platform "${request.platform}".`,
      }
    }
    if (!adapter.isConfigured()) {
      return {
        ok: false,
        layerUsed: adapter.layer,
        error: `Channel adapter "${adapter.label}" (${adapter.platform}) is not configured.`,
      }
    }
    return await adapter.send(request)
  }
}
