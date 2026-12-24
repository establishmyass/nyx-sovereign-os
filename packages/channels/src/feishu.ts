/**
 * Zero-dependency Feishu (Lark) Custom Bot Webhook, HMAC verification,
 * OpenAPI App Bot sender, webhook event receiver, and optional WebSocket listener.
 * @module @nyx-os/channels/feishu
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { sendPieces } from './pieces.ts'

export interface FeishuInboundMessage {
  readonly messageId: string
  readonly chatId: string
  readonly senderId: string
  /** Every id Feishu gave for the sender. An allow list may hold any of them. */
  readonly senderIds: readonly string[]
  /** A one-to-one chat with Nyx. False when Feishu doesn't say so. */
  readonly isDm: boolean
  readonly text: string
}

export interface FeishuWebhookOutcome {
  readonly kind: 'challenge' | 'message' | 'ignored' | 'unauthorized'
  readonly challenge?: string
  readonly message?: FeishuInboundMessage
}

/** Compute Feishu Custom Bot HMAC-SHA256 signature (`timestamp + "\n" + secret`). */
export function computeFeishuSignature(timestampSec: string, secret: string): string {
  const stringToSign = `${timestampSec}\n${secret}`
  return createHmac('sha256', stringToSign).digest('base64')
}

interface SendFeishuInput {
  readonly text: string
  readonly webhookUrl?: string
  readonly webhookSecret?: string
  readonly appId?: string
  readonly appSecret?: string
  readonly receiveId?: string
  readonly receiveIdType?: 'chat_id' | 'open_id'
  readonly timeoutMs?: number
  readonly fetchFn?: typeof fetch
}

export async function sendFeishu(input: SendFeishuInput): Promise<{ ok: boolean; status: number; error?: string }> {
  return sendPieces(input.text, 4000, result => result.ok, text => sendFeishuPiece({ ...input, text }))
}

async function sendFeishuPiece(input: SendFeishuInput): Promise<{ ok: boolean; status: number; error?: string }> {
  const fetchImpl = input.fetchFn ?? fetch
  const timeoutMs = input.timeoutMs ?? 10_000

  // Prefer Custom Bot webhook when webhookUrl is supplied without explicit receiveId override.
  if (input.webhookUrl && !input.receiveId) {
    const body: Record<string, unknown> = {
      msg_type: 'text',
      content: { text: input.text },
    }
    if (input.webhookSecret) {
      const ts = String(Math.floor(Date.now() / 1000))
      body.timestamp = ts
      body.sign = computeFeishuSignature(ts, input.webhookSecret)
    }
    const res = await fetchImpl(input.webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const json = await res.json().catch(() => ({})) as { code?: number; msg?: string }
    const ok = res.ok && (json.code === undefined || json.code === 0)
    return {
      ok,
      status: res.status,
      ...(ok ? {} : { error: json.msg ?? `Feishu HTTP ${res.status}` }),
    }
  }

  if (input.appId && input.appSecret && input.receiveId) {
    const tokRes = await fetchImpl('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: input.appId, app_secret: input.appSecret }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const tokJson = await tokRes.json().catch(() => ({})) as { tenant_access_token?: string; msg?: string }
    if (!tokRes.ok || !tokJson.tenant_access_token) {
      return { ok: false, status: tokRes.status, error: tokJson.msg ?? 'Failed to obtain Feishu tenant token' }
    }
    const idType = input.receiveIdType ?? (input.receiveId.startsWith('oc_') ? 'chat_id' : 'open_id')
    const msgRes = await fetchImpl(
      `https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(idType)}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${tokJson.tenant_access_token}`,
        },
        body: JSON.stringify({
          receive_id: input.receiveId,
          msg_type: 'text',
          content: JSON.stringify({ text: input.text }),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      },
    )
    const msgJson = await msgRes.json().catch(() => ({})) as { code?: number; msg?: string }
    const ok = msgRes.ok && (msgJson.code === undefined || msgJson.code === 0)
    return {
      ok,
      status: msgRes.status,
      ...(ok ? {} : { error: msgJson.msg ?? `Feishu message HTTP ${msgRes.status}` }),
    }
  }

  return { ok: false, status: 400, error: 'Feishu webhookUrl or (appId + appSecret + receiveId) required.' }
}

/**
 * Extract a challenge or `im.message.receive_v1` text event, checking the verification token when one is given.
 * Public HTTP callers must always pass `expectedVerifyToken`. Only `FeishuWsBridge` may omit it, because its
 * connection is already authenticated with the app secret.
 */
export function handleFeishuWebhookPayload(
  body: Record<string, unknown>,
  expectedVerifyToken?: string,
): FeishuWebhookOutcome {
  const header = (typeof body.header === 'object' && body.header !== null ? body.header : {}) as Record<string, unknown>
  const token = typeof body.token === 'string'
    ? body.token
    : (typeof header.token === 'string' ? header.token : undefined)

  if (expectedVerifyToken && expectedVerifyToken.length > 0) {
    if (!token) return { kind: 'unauthorized' }
    const a = Buffer.from(token)
    const b = Buffer.from(expectedVerifyToken)
    if (a.length !== b.length || !timingSafeEqual(a, b)) return { kind: 'unauthorized' }
  }

  if (body.type === 'url_verification' && typeof body.challenge === 'string') {
    return { kind: 'challenge', challenge: body.challenge }
  }

  if (header.event_type === 'im.message.receive_v1' && typeof body.event === 'object' && body.event !== null) {
    const ev = body.event as Record<string, unknown>
    const msg = (typeof ev.message === 'object' && ev.message !== null ? ev.message : {}) as Record<string, unknown>
    const sender = (typeof ev.sender === 'object' && ev.sender !== null ? ev.sender : {}) as Record<string, unknown>
    const senderIdObj = (typeof sender.sender_id === 'object' && sender.sender_id !== null ? sender.sender_id : {}) as Record<string, unknown>
    if (msg.message_type !== 'text' || typeof msg.content !== 'string') return { kind: 'ignored' }
    try {
      const parsed = JSON.parse(msg.content) as { text?: string }
      const text = typeof parsed.text === 'string' ? parsed.text.replace(/@_user_\d+\s*/g, '').trim() : ''
      if (!text) return { kind: 'ignored' }
      const senderIds = [senderIdObj.open_id, senderIdObj.user_id, senderIdObj.union_id]
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
      return {
        kind: 'message',
        message: {
          messageId: String(msg.message_id ?? ''),
          chatId: String(msg.chat_id ?? ''),
          senderId: senderIds[0] ?? '',
          senderIds,
          isDm: msg.chat_type === 'p2p',
          text,
        },
      }
    } catch {
      return { kind: 'ignored' }
    }
  }
  return { kind: 'ignored' }
}

/** Optional zero-public-IP Feishu outbound WebSocket bridge placeholder/lifecycle manager. */
export class FeishuWsBridge {
  private readonly appId: string
  private readonly appSecret: string
  private readonly onMessage: (msg: FeishuInboundMessage) => Promise<string>
  private ws: WebSocket | undefined
  private stopped = false

  constructor(options: {
    readonly appId: string
    readonly appSecret: string
    readonly onMessage: (msg: FeishuInboundMessage) => Promise<string>
  }) {
    this.appId = options.appId
    this.appSecret = options.appSecret
    this.onMessage = options.onMessage
  }

  async start(fetchFn: typeof fetch = fetch): Promise<boolean> {
    if (this.stopped || typeof WebSocket === 'undefined') return false
    try {
      const res = await fetchFn('https://open.feishu.cn/callback/ws/endpoint', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ AppID: this.appId, AppSecret: this.appSecret }),
        signal: AbortSignal.timeout(8_000),
      })
      const json = await res.json().catch(() => ({})) as { data?: { URL?: string } }
      const wsUrl = json.data?.URL
      if (!res.ok || !wsUrl) return false
      const ws = new WebSocket(wsUrl)
      ws.addEventListener('message', (ev) => {
        void (async () => {
          try {
            const raw = typeof ev.data === 'string' ? ev.data : String(ev.data)
            const body = JSON.parse(raw) as Record<string, unknown>
            const out = handleFeishuWebhookPayload(body)
            if (out.kind === 'message' && out.message !== undefined) {
              const reply = await this.onMessage(out.message)
              if (reply.trim().length > 0 && out.message.chatId) {
                await sendFeishu({
                  appId: this.appId,
                  appSecret: this.appSecret,
                  receiveId: out.message.chatId,
                  receiveIdType: 'chat_id',
                  text: reply,
                  fetchFn,
                })
              }
            }
          } catch {
            // Keep WS alive on binary protobuf/heartbeat frames.
          }
        })()
      })
      this.ws = ws
      return true
    } catch {
      return false
    }
  }

  stop(): void {
    this.stopped = true
    this.ws?.close()
    this.ws = undefined
  }
}
