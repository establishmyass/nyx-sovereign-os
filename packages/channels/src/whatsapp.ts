/**
 * Zero-dependency WhatsApp Business Cloud API webhook verifier, parser, and outbound sender.
 * Supports Meta `GET` hub challenge verification, `X-Hub-Signature-256` HMAC-SHA256 validation,
 * owner phone allowlist enforcement, and text/image/audio message extraction.
 * @module @nyx-os/channels/whatsapp
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { sendPieces } from './pieces.ts'

export interface WhatsAppInboundMessage {
  readonly from: string
  readonly messageId: string
  readonly kind: 'text' | 'image' | 'audio' | 'document'
  readonly text: string
  readonly mediaId?: string
  readonly mimeType?: string
}

export function verifyWhatsAppSignature(
  appSecret: string | undefined,
  rawBody: Buffer,
  signatureHeader: string | undefined,
): boolean {
  if (!appSecret || !signatureHeader || !signatureHeader.startsWith('sha256=')) return false
  const expectedHex = createHmac('sha256', appSecret).update(rawBody).digest('hex')
  const providedHex = signatureHeader.slice(7).trim()
  const a = Buffer.from(expectedHex, 'utf8')
  const b = Buffer.from(providedHex, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export function parseWhatsAppAllowlist(raw: string | undefined): Set<string> {
  if (!raw) return new Set()
  return new Set(
    raw
      .split(',')
      .map(s => s.replace(/[^\d+]/g, '').replace(/^\+/, ''))
      .filter(Boolean),
  )
}

export function extractWhatsAppMessages(payload: unknown): WhatsAppInboundMessage[] {
  const root = typeof payload === 'object' && payload !== null ? payload as Record<string, unknown> : {}
  const entries = Array.isArray(root.entry) ? root.entry : []
  const out: WhatsAppInboundMessage[] = []
  for (const entry of entries) {
    const eObj = typeof entry === 'object' && entry !== null ? entry as Record<string, unknown> : {}
    const changes = Array.isArray(eObj.changes) ? eObj.changes : []
    for (const change of changes) {
      const cObj = typeof change === 'object' && change !== null ? change as Record<string, unknown> : {}
      const val = typeof cObj.value === 'object' && cObj.value !== null ? cObj.value as Record<string, unknown> : {}
      const msgs = Array.isArray(val.messages) ? val.messages : []
      for (const rawMsg of msgs) {
        if (typeof rawMsg !== 'object' || rawMsg === null) continue
        const m = rawMsg as Record<string, unknown>
        const from = typeof m.from === 'string' ? m.from.replace(/^\+/, '') : ''
        const messageId = typeof m.id === 'string' ? m.id : ''
        if (!from || !messageId) continue
        const type = typeof m.type === 'string' ? m.type : 'text'
        if (type === 'text') {
          const textObj = typeof m.text === 'object' && m.text !== null ? m.text as { body?: string } : {}
          out.push({ from, messageId, kind: 'text', text: textObj.body ?? '' })
        } else if (type === 'image') {
          const img = typeof m.image === 'object' && m.image !== null ? m.image as { id?: string; mime_type?: string; caption?: string } : {}
          out.push({
            from,
            messageId,
            kind: 'image',
            text: img.caption ?? '[Image]',
            ...(img.id ? { mediaId: img.id } : {}),
            ...(img.mime_type ? { mimeType: img.mime_type } : {}),
          })
        } else if (type === 'audio' || type === 'voice') {
          const aud = typeof m.audio === 'object' && m.audio !== null ? m.audio as { id?: string; mime_type?: string } : {}
          out.push({
            from,
            messageId,
            kind: 'audio',
            text: '[Voice message]',
            ...(aud.id ? { mediaId: aud.id } : {}),
            ...(aud.mime_type ? { mimeType: aud.mime_type } : {}),
          })
        } else if (type === 'document') {
          const doc = typeof m.document === 'object' && m.document !== null ? m.document as { id?: string; mime_type?: string; caption?: string; filename?: string } : {}
          out.push({
            from,
            messageId,
            kind: 'document',
            text: doc.caption ?? `[Document: ${doc.filename ?? 'file'}]`,
            ...(doc.id ? { mediaId: doc.id } : {}),
            ...(doc.mime_type ? { mimeType: doc.mime_type } : {}),
          })
        }
      }
    }
  }
  return out
}

interface SendWhatsAppTextInput {
  readonly phoneNumberId?: string | undefined
  readonly accessToken?: string | undefined
  readonly to?: string | undefined
  readonly text: string
  readonly fetchFn?: typeof fetch | undefined
  readonly timeoutMs?: number | undefined
}

export async function sendWhatsAppText(input: SendWhatsAppTextInput): Promise<{ ok: boolean; status: number; message: string }> {
  return sendPieces(input.text, 4096, result => result.ok, text => sendWhatsAppTextPiece({ ...input, text }))
}

async function sendWhatsAppTextPiece(input: SendWhatsAppTextInput): Promise<{ ok: boolean; status: number; message: string }> {
  if (!input.phoneNumberId || !input.accessToken || !input.to) {
    return { ok: false, status: 400, message: 'WhatsApp requires WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_ACCESS_TOKEN, and target recipient.' }
  }
  const fetchFn = input.fetchFn ?? fetch
  const url = `https://graph.facebook.com/v22.0/${encodeURIComponent(input.phoneNumberId)}/messages`
  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${input.accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: input.to.replace(/^\+/, ''),
      type: 'text',
      text: { body: input.text },
    }),
    signal: AbortSignal.timeout(input.timeoutMs ?? 15_000),
  })
  return {
    ok: res.ok,
    status: res.status,
    message: res.ok ? 'WhatsApp message sent.' : `WhatsApp HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`,
  }
}
