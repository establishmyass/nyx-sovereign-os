/**
 * Feishu, and Lark, its version outside of China: sending through an app or a group's webhook, and reading what comes in.
 * @module @nyx-os/channels/feishu
 */

import { createDecipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { ChatProblem, readFileFrom, sessionIn, type ChatFile, type ChatMessage } from './chat.ts'
import { sendPieces } from './pieces.ts'

export const FEISHU_API = 'https://open.feishu.cn'
export const LARK_API = 'https://open.larksuite.com'

/** Feishu event subscriptions sign the original request bytes. This is separate from a custom bot's outgoing HMAC. */
export function verifyFeishuCall(raw: Buffer, key: string, timestamp: string, nonce: string, signature: string, now = Date.now()): boolean {
  if (!key || !/^\d{10}$/.test(timestamp) || Math.abs(now - Number(timestamp) * 1000) > 300_000 ||
      !nonce || nonce.length > 256 || !/^[a-f\d]{64}$/i.test(signature)) return false
  const expected = createHash('sha256').update(timestamp).update(nonce).update(key).update(raw).digest()
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'))
}

/** Open only a verified envelope. Feishu prefixes the ciphertext with a 16-byte IV. */
export function openFeishuEvent(encrypted: unknown, key: string): Buffer | undefined {
  if (typeof encrypted !== 'string' || !key) return undefined
  try {
    const bytes = Buffer.from(encrypted, 'base64')
    if (bytes.length < 32 || bytes.length % 16 !== 0) return undefined
    const cipher = createDecipheriv('aes-256-cbc', createHash('sha256').update(key).digest(), bytes.subarray(0, 16))
    return Buffer.concat([cipher.update(bytes.subarray(16)), cipher.final()])
  } catch { return undefined }
}

/** How she reaches the owner's app at Feishu. */
export interface FeishuWay {
  readonly api: string
  readonly appId: string
  readonly appSecret: string
  readonly fetchFn: typeof fetch
}

export interface FeishuWebhookOutcome {
  readonly kind: 'challenge' | 'message' | 'ignored' | 'unauthorized'
  readonly challenge?: string
  readonly message?: ChatMessage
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
  readonly api?: string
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
    let token: string
    try { token = await feishuToken({ api: input.api ?? FEISHU_API, appId: input.appId, appSecret: input.appSecret, fetchFn: fetchImpl }) } catch (error) {
      return { ok: false, status: 0, error: error instanceof Error ? error.message : String(error) }
    }
    const idType = input.receiveId.startsWith('oc_') ? 'chat_id' : input.receiveId.startsWith('on_') ? 'union_id' : input.receiveId.startsWith('ou_') ? 'open_id' : 'user_id'
    const msgRes = await fetchImpl(
      `${input.api ?? FEISHU_API}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(idType)}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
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

/** Sign in as the owner's app. */
export async function feishuToken({ api, appId, appSecret, fetchFn }: FeishuWay): Promise<string> {
  const res = await fetchFn(`${api}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }), signal: AbortSignal.timeout(15_000),
  })
  const { tenant_access_token: token, msg = '' } = await res.json().catch(() => ({})) as { tenant_access_token?: string, msg?: string }
  if (token === undefined || token === '') throw new ChatProblem(`Feishu didn't let her in: ${msg.slice(0, 160) || `HTTP ${res.status}`}`, { isFinal: res.status < 500 })
  return token
}

/**
 * Read a challenge or a message that Feishu sent to her address, checking the verification token. That route is public,
 * so the token must always be given.
 */
export function handleFeishuWebhookPayload(body: Record<string, unknown>, expectedVerifyToken: string, way: FeishuWay): FeishuWebhookOutcome {
  const header = (typeof body.header === 'object' && body.header !== null ? body.header : {}) as Record<string, unknown>
  const token = typeof body.token === 'string' ? body.token : typeof header.token === 'string' ? header.token : ''
  const [given, expected] = [Buffer.from(token), Buffer.from(expectedVerifyToken)]
  if (expected.length === 0 || given.length !== expected.length || !timingSafeEqual(given, expected)) return { kind: 'unauthorized' }
  if (body.type === 'url_verification' && typeof body.challenge === 'string') return { kind: 'challenge', challenge: body.challenge }
  const message = readFeishuEvent(body, way)
  return message === undefined ? { kind: 'ignored' } : { kind: 'message', message }
}

interface FeishuContent { readonly text?: string, readonly title?: string, readonly content?: readonly (readonly { tag?: string, text?: string, href?: string, image_key?: string }[])[], readonly image_key?: string, readonly file_key?: string, readonly file_name?: string }

/** The message in an event, or nothing when it is about something else. */
export function readFeishuEvent(body: Record<string, unknown>, way: FeishuWay): ChatMessage | undefined {
  const { header, event } = body as { header?: { event_type?: string }, event?: { sender?: { sender_type?: string, sender_id?: Record<string, unknown> }, message?: Record<string, unknown> } }
  const msg = event?.message
  if (header?.event_type !== 'im.message.receive_v1' || msg === undefined || event?.sender?.sender_type === 'app') return undefined
  let content: FeishuContent = {}
  try { content = (JSON.parse(String(msg.content)) ?? {}) as FeishuContent } catch { /* It stays empty, and she says that she can't read it. */ }
  const messageId = String(msg.message_id ?? '')
  const load = (key: string, type: 'image' | 'file') => async (): Promise<Buffer> => readFileFrom(await way.fetchFn(
    `${way.api}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}?type=${type}`,
    { headers: { authorization: `Bearer ${await feishuToken(way)}` }, redirect: 'error', signal: AbortSignal.timeout(60_000) },
  ))
  const image = (key: string): ChatFile => ({ kind: 'image', mimeType: 'image/jpeg', load: load(key, 'image') })
  // Several messages that were passed on together come with a word in this place, and without what they say.
  const written: NonNullable<FeishuContent['content']> = Array.isArray(content.content) ? content.content : []
  const parts = written.flat()
  const files: ChatFile[] = [
    ...(content.image_key === undefined ? [] : [image(content.image_key)]),
    ...parts.flatMap(part => part.image_key === undefined ? [] : [image(part.image_key)]),
    ...(content.file_key === undefined ? [] : [msg.message_type === 'audio'
      ? { kind: 'audio' as const, mimeType: 'audio/ogg', load: load(content.file_key, 'file') }
      : { kind: 'document' as const, mimeType: 'application/octet-stream', filename: content.file_name ?? 'file', load: load(content.file_key, 'file') }]),
  ]
  // A longer text with a format comes in lines of parts.
  const lines = written.map(line => line.map(part => part.tag === 'a' ? `${part.text ?? ''} (${part.href ?? ''})` : part.text ?? '').join(''))
  const { open_id, user_id, union_id } = event?.sender?.sender_id ?? {}
  const senderIds = [open_id, user_id, union_id].filter((id): id is string => typeof id === 'string' && id !== '')
  const isPrivate = msg.chat_type === 'p2p'
  return {
    channel: 'feishu', messageId, sessionId: sessionIn('feishu', String(msg.chat_id ?? '') || (senderIds[0] ?? ''), isPrivate), senderIds, isPrivate,
    text: (content.text ?? [content.title ?? '', ...lines].join('\n')).replace(/@_(?:user_\d+|all)\s*/g, '').trim(), files,
  }
}
