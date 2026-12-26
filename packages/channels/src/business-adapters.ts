/**
 * Concrete 3-Layer External Business Channel Adapters for `PluggableChannelBus`:
 * - L1 Native APIs: Telegram, Discord, Feishu, WhatsApp Cloud, SMS (Twilio), X API v2
 * - L2 Standard Bridges: QQ (OneBot v11), macOS Companion iMessage, Generic Webhook
 * - L3 Visual/Desktop Fallback: WeChat Desktop, Unpaid X Browser/Desktop
 * @module @nyx-os/channels/business-adapters
 */

import {
  PluggableChannelBus,
  type ChannelBusAdapter,
  type ChannelLayer,
  type ChannelOutboundRequest,
  type ChannelPlatform,
  type ChannelSendResult,
} from './channel-bus.ts'

export type SecretLookup = (name: string) => string | undefined
export type HttpPostFn = (url: string, headers: Readonly<Record<string, string>>, body: string) => Promise<{ ok: boolean; status: number; text: string }>
export type VisualDispatchFn = (platform: ChannelPlatform, targetId: string, text: string) => Promise<{ ok: boolean; id?: string; error?: string }>

const defaultHttpPost: HttpPostFn = async (url, headers, body) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...headers },
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
  })
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {})
    return { ok: false, status: res.status, text: 'Redirect blocked to prevent credential leakage.' }
  }
  const text = (await res.text()).slice(0, 4096)
  return { ok: res.ok, status: res.status, text }
}

/** L1: WhatsApp Cloud API adapter. */
export class WhatsAppCloudAdapter implements ChannelBusAdapter {
  readonly platform: ChannelPlatform = 'whatsapp'
  readonly layer: ChannelLayer = 'L1-native-api'
  readonly label = 'WhatsApp Cloud API'
  constructor(private readonly secret: SecretLookup, private readonly post: HttpPostFn = defaultHttpPost) {}
  isConfigured(): boolean { return Boolean(this.secret('WHATSAPP_ACCESS_TOKEN') && this.secret('WHATSAPP_PHONE_NUMBER_ID')) }
  async send(req: ChannelOutboundRequest): Promise<ChannelSendResult> {
    const token = this.secret('WHATSAPP_ACCESS_TOKEN') ?? ''
    const phoneId = this.secret('WHATSAPP_PHONE_NUMBER_ID') ?? ''
    const res = await this.post(
      `https://graph.facebook.com/v22.0/${encodeURIComponent(phoneId)}/messages`,
      { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      JSON.stringify({ messaging_product: 'whatsapp', to: req.targetId, type: 'text', text: { body: req.text } }),
    )
    return res.ok ? { ok: true, messageId: `wa_${Date.now()}`, layerUsed: this.layer } : { ok: false, layerUsed: this.layer, error: `HTTP ${res.status}: ${res.text.slice(0, 160)}` }
  }
}

/** L1: X (Twitter) API v2 adapter (posts & DMs). */
export class XApiAdapter implements ChannelBusAdapter {
  readonly platform: ChannelPlatform = 'x'
  readonly layer: ChannelLayer = 'L1-native-api'
  readonly label = 'X API v2'
  constructor(private readonly secret: SecretLookup, private readonly post: HttpPostFn = defaultHttpPost) {}
  isConfigured(): boolean { return Boolean(this.secret('X_BEARER_TOKEN')) }
  async send(req: ChannelOutboundRequest): Promise<ChannelSendResult> {
    const token = this.secret('X_BEARER_TOKEN') ?? ''
    const isDm = req.targetId !== 'timeline' && req.targetId !== ''
    const url = isDm
      ? `https://api.x.com/2/dm_conversations/with/${encodeURIComponent(req.targetId)}/messages`
      : 'https://api.x.com/2/tweets'
    const res = await this.post(
      url,
      { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      JSON.stringify({ text: req.text }),
    )
    return res.ok ? { ok: true, messageId: `x_${Date.now()}`, layerUsed: this.layer } : { ok: false, layerUsed: this.layer, error: `HTTP ${res.status}: ${res.text.slice(0, 160)}` }
  }
}

/** L1: SMS via Twilio-compatible REST API. */
export class SmsTwilioAdapter implements ChannelBusAdapter {
  readonly platform: ChannelPlatform = 'sms'
  readonly layer: ChannelLayer = 'L1-native-api'
  readonly label = 'SMS (Twilio)'
  constructor(private readonly secret: SecretLookup, private readonly post: HttpPostFn = defaultHttpPost) {}
  isConfigured(): boolean { return Boolean(this.secret('TWILIO_ACCOUNT_SID') && this.secret('TWILIO_AUTH_TOKEN') && this.secret('TWILIO_FROM_NUMBER')) }
  async send(req: ChannelOutboundRequest): Promise<ChannelSendResult> {
    const sid = this.secret('TWILIO_ACCOUNT_SID') ?? ''
    const tok = this.secret('TWILIO_AUTH_TOKEN') ?? ''
    const from = this.secret('TWILIO_FROM_NUMBER') ?? ''
    const auth = Buffer.from(`${sid}:${tok}`).toString('base64')
    const body = new URLSearchParams({ To: req.targetId, From: from, Body: req.text }).toString()
    const res = await this.post(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`,
      { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${auth}` },
      body,
    )
    return res.ok ? { ok: true, messageId: `sms_${Date.now()}`, layerUsed: this.layer } : { ok: false, layerUsed: this.layer, error: `HTTP ${res.status}: ${res.text.slice(0, 160)}` }
  }
}

/** L2: QQ via OneBot v11 HTTP bridge. */
export class QqOneBotAdapter implements ChannelBusAdapter {
  readonly platform: ChannelPlatform = 'qq-onebot'
  readonly layer: ChannelLayer = 'L2-bridge'
  readonly label = 'QQ (OneBot v11)'
  constructor(private readonly secret: SecretLookup, private readonly post: HttpPostFn = defaultHttpPost) {}
  isConfigured(): boolean { return Boolean(this.secret('ONEBOT_API_URL')) }
  async send(req: ChannelOutboundRequest): Promise<ChannelSendResult> {
    const base = (this.secret('ONEBOT_API_URL') ?? '').replace(/\/+$/, '')
    const token = this.secret('ONEBOT_ACCESS_TOKEN')
    const isGroup = req.targetId.startsWith('group:')
    const stripped = req.targetId.replace(/^(?:group|private):/, '').trim()
    if (!/^\d+$/.test(stripped)) {
      return { ok: false, layerUsed: this.layer, error: `Invalid QQ numeric targetId "${req.targetId}".` }
    }
    const numericId = Number(stripped)
    if (!Number.isSafeInteger(numericId) || numericId <= 0) {
      return { ok: false, layerUsed: this.layer, error: `QQ targetId "${req.targetId}" exceeds safe integer bounds.` }
    }
    const endpoint = isGroup ? `${base}/send_group_msg` : `${base}/send_private_msg`
    const payload = isGroup ? { group_id: numericId, message: req.text } : { user_id: numericId, message: req.text }
    const res = await this.post(
      endpoint,
      { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      JSON.stringify(payload),
    )
    return res.ok ? { ok: true, messageId: `qq_${Date.now()}`, layerUsed: this.layer } : { ok: false, layerUsed: this.layer, error: `HTTP ${res.status}: ${res.text.slice(0, 160)}` }
  }
}

/** L2: macOS Native iMessage via paired Local Companion Daemon. */
export class MacOsIMessageCompanionAdapter implements ChannelBusAdapter {
  readonly platform: ChannelPlatform = 'imessage-companion'
  readonly layer: ChannelLayer = 'L2-bridge'
  readonly label = 'iMessage (macOS Companion)'
  constructor(private readonly dispatch?: VisualDispatchFn) {}
  isConfigured(): boolean { return this.dispatch !== undefined }
  async send(req: ChannelOutboundRequest): Promise<ChannelSendResult> {
    if (!this.dispatch) return { ok: false, layerUsed: this.layer, error: 'macOS Local Companion is not paired.' }
    const out = await this.dispatch(this.platform, req.targetId, req.text)
    return out.ok ? { ok: true, messageId: out.id ?? `imsg_${Date.now()}`, layerUsed: this.layer } : { ok: false, layerUsed: this.layer, error: out.error ?? 'iMessage dispatch failed' }
  }
}

/** L2: Generic outbound Webhook adapter. */
export class GenericWebhookAdapter implements ChannelBusAdapter {
  readonly platform: ChannelPlatform = 'webhook'
  readonly layer: ChannelLayer = 'L2-bridge'
  readonly label = 'Generic Webhook'
  constructor(private readonly secret: SecretLookup, private readonly post: HttpPostFn = defaultHttpPost) {}
  isConfigured(): boolean { return Boolean(this.secret('NYX_OUTBOUND_WEBHOOK_URL')) }
  async send(req: ChannelOutboundRequest): Promise<ChannelSendResult> {
    const url = (this.secret('NYX_OUTBOUND_WEBHOOK_URL') ?? '').trim()
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return { ok: false, layerUsed: this.layer, error: 'Configured webhook URL is invalid.' }
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, layerUsed: this.layer, error: 'Configured webhook URL must use http or https.' }
    }
    const res = await this.post(
      parsed.href,
      { 'content-type': 'application/json' },
      JSON.stringify({ targetId: req.targetId, text: req.text, replyToId: req.replyToId }),
    )
    return res.ok ? { ok: true, messageId: `wh_${Date.now()}`, layerUsed: this.layer } : { ok: false, layerUsed: this.layer, error: `HTTP ${res.status}` }
  }
}

/** L3: WeChat Desktop visual/AXTree fallback via Local Companion Daemon. */
export class WeChatVisualAdapter implements ChannelBusAdapter {
  readonly platform: ChannelPlatform = 'wechat-visual'
  readonly layer: ChannelLayer = 'L3-visual-fallback'
  readonly label = 'WeChat (Desktop Companion)'
  constructor(private readonly dispatch?: VisualDispatchFn) {}
  isConfigured(): boolean { return this.dispatch !== undefined }
  async send(req: ChannelOutboundRequest): Promise<ChannelSendResult> {
    if (!this.dispatch) return { ok: false, layerUsed: this.layer, error: 'Desktop Companion is not paired for WeChat.' }
    const out = await this.dispatch(this.platform, req.targetId, req.text)
    return out.ok ? { ok: true, messageId: out.id ?? `wx_${Date.now()}`, layerUsed: this.layer } : { ok: false, layerUsed: this.layer, error: out.error ?? 'WeChat visual send failed' }
  }
}

/** Assemble a ready-to-use 3-layer PluggableChannelBus with all standard business adapters registered. */
export function createDefaultChannelBus(deps: {
  readonly resolveSecret: SecretLookup
  readonly post?: HttpPostFn
  readonly visualDispatch?: VisualDispatchFn
}): PluggableChannelBus {
  const bus = new PluggableChannelBus()
  const post = deps.post ?? defaultHttpPost
  bus.register(new WhatsAppCloudAdapter(deps.resolveSecret, post))
  bus.register(new XApiAdapter(deps.resolveSecret, post))
  bus.register(new SmsTwilioAdapter(deps.resolveSecret, post))
  bus.register(new QqOneBotAdapter(deps.resolveSecret, post))
  bus.register(new MacOsIMessageCompanionAdapter(deps.visualDispatch))
  bus.register(new GenericWebhookAdapter(deps.resolveSecret, post))
  bus.register(new WeChatVisualAdapter(deps.visualDispatch))
  return bus
}
