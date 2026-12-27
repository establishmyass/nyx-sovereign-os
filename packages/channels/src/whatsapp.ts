/**
 * WhatsApp through Meta's Cloud API: what comes to her address, with its signature checked, its files, and what she sends.
 * @module @nyx-os/channels/whatsapp
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { ChatProblem, fetchFile, kindOf, sessionIn, type ChatMessage } from './chat.ts'
import { sendPieces } from './pieces.ts'

/** Only known version paths on Meta's API. An override must never choose where a token goes. */
function graph(version?: string): string {
  const selected = version?.trim() || 'v26.0'
  if (!['v22.0', 'v23.0', 'v24.0', 'v25.0', 'v26.0'].includes(selected)) throw new Error('Unknown WHATSAPP_GRAPH_VERSION. Remove the setting to use the default.')
  return `https://graph.facebook.com/${selected}`
}

export interface WhatsAppWay { readonly accessToken: string | undefined, readonly fetchFn: typeof fetch, readonly graphVersion?: string | undefined }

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

interface WhatsAppPart { readonly id?: string, readonly mime_type?: string, readonly caption?: string, readonly filename?: string }

/** Every message in a delivery. One can hold several, from several people. */
export function extractWhatsAppMessages(payload: unknown, way: WhatsAppWay): ChatMessage[] {
  const list = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null) : []
  const inside = (value: unknown): Record<string, unknown> => typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
  return list(inside(payload).entry).flatMap(entry => list(entry.changes)).flatMap(({ value }) => list(inside(value).messages)).flatMap((msg): ChatMessage[] => {
    const [from, messageId, type] = [String(msg.from ?? '').replace(/^\+/, ''), String(msg.id ?? ''), String(msg.type ?? 'text')]
    // A heart on an older message is no question.
    if (from === '' || messageId === '' || type === 'reaction') return []
    const part = inside(msg[type]) as WhatsAppPart & { body?: string, latitude?: number, longitude?: number, name?: string }
    const mimeType = (part.mime_type ?? 'application/octet-stream').split(';')[0] ?? ''
    const { id } = part
    const text = type === 'text' ? part.body ?? '' : type === 'location' ? `My place: ${part.name ?? ''} ${part.latitude}, ${part.longitude}`.replace('  ', ' ') : part.caption ?? ''
    return [{
      channel: 'whatsapp', messageId, sessionId: sessionIn('wa', from, true), senderIds: [from], isPrivate: true, text: text.trim(),
      ...(inside(msg.context).forwarded === true || inside(msg.context).frequently_forwarded === true ? { isPassedOn: true as const } : {}),
      files: id === undefined || !['image', 'audio', 'voice', 'document', 'video', 'sticker'].includes(type) ? [] : [{
        kind: kindOf(mimeType), mimeType, ...(part.filename === undefined ? {} : { filename: part.filename }), load: () => fetchWhatsAppFile(id, way),
      }],
    }]
  })
}

/** Meta says where the file is, for five minutes. It gives it only to the owner of the token. */
async function fetchWhatsAppFile(id: string, { accessToken, fetchFn, graphVersion }: WhatsAppWay): Promise<Buffer> {
  const headers = { authorization: `Bearer ${accessToken ?? ''}` }
  const res = await fetchFn(`${graph(graphVersion)}/${encodeURIComponent(id)}`, { headers, redirect: 'error', signal: AbortSignal.timeout(15_000) })
  const { url = '' } = await res.json().catch(() => ({})) as { url?: string }
  if (!res.ok) throw new Error(`WhatsApp HTTP ${res.status}`)
  return fetchFile(url, ['.fbsbx.com', '.facebook.com', '.whatsapp.net', '.fbcdn.net'], { fetchFn, headers })
}

/** Ask Meta for her number, signed with the app's secret, so that all three are tried at once. */
export async function whoOnWhatsApp({ phoneNumberId, accessToken, appSecret, fetchFn, graphVersion }: WhatsAppWay & { readonly phoneNumberId: string, readonly accessToken: string, readonly appSecret: string }): Promise<string> {
  const proof = createHmac('sha256', appSecret).update(accessToken).digest('hex')
  const res = await fetchFn(`${graph(graphVersion)}/${encodeURIComponent(phoneNumberId)}?fields=display_phone_number,verified_name&appsecret_proof=${proof}`, { headers: { authorization: `Bearer ${accessToken}` }, redirect: 'error', signal: AbortSignal.timeout(15_000) })
  const said = await res.json().catch(() => ({})) as { display_phone_number?: string, error?: { message?: string, code?: number } }
  if (res.ok && said.display_phone_number !== undefined) return said.display_phone_number
  const reason = said.error?.message ?? ''
  const words = /proof/i.test(reason) ? 'The app secret doesn\'t belong to this token. Copy it again from the settings of your app at Meta.'
    : said.error?.code === 190 ? 'Meta doesn\'t know this token, or it ran out. Make a lasting one for a system user.'
      : /does not exist|cannot be loaded|permission/i.test(reason) ? 'This token doesn\'t open this phone number. Copy the ID of the number, not the number itself.'
        : `Meta said no: ${reason.slice(0, 160) || `HTTP ${res.status}`}`
  throw new ChatProblem(words, { isFinal: true })
}

interface SendWhatsAppTextInput {
  readonly graphVersion?: string | undefined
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
  const url = `${graph(input.graphVersion)}/${encodeURIComponent(input.phoneNumberId)}/messages`
  const res = await fetchFn(url, {
    method: 'POST',
    redirect: 'error',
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
