/**
 * Zero-dependency Slack Events API webhook verifier (`v0=` HMAC-SHA256 + 300s replay window),
 * `app_mention` / DM parser, and threaded reply sender (`chat.postMessage`).
 * @module @nyx-os/channels/slack-events
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { sendPieces } from './pieces.ts'

export interface SlackInboundEvent {
  readonly channel: string
  readonly user: string
  readonly text: string
  readonly threadTs: string
  readonly type: 'app_mention' | 'message'
  /** A direct message to Nyx. Anything else is a room that other people read. */
  readonly isDm: boolean
  /** The message was written inside an existing thread. */
  readonly inThread: boolean
  /** Identifies the message, so that a repeated delivery can be ignored. */
  readonly messageKey: string
}

export function verifySlackSignature(
  signingSecret: string | undefined,
  timestampHeader: string | undefined,
  rawBody: Buffer,
  signatureHeader: string | undefined,
  nowSec: number = Math.floor(Date.now() / 1000),
): boolean {
  if (!signingSecret || !timestampHeader || !signatureHeader || !signatureHeader.startsWith('v0=')) return false
  const ts = Number.parseInt(timestampHeader, 10)
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > 300) return false
  const base = Buffer.concat([Buffer.from(`v0:${timestampHeader}:`, 'utf8'), rawBody])
  const expected = `v0=${createHmac('sha256', signingSecret).update(base).digest('hex')}`
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(signatureHeader.trim(), 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export function parseSlackInboundEvent(payload: unknown): SlackInboundEvent | undefined {
  const root = typeof payload === 'object' && payload !== null ? payload as Record<string, unknown> : {}
  if (root.type !== 'event_callback') return undefined
  const ev = typeof root.event === 'object' && root.event !== null ? root.event as Record<string, unknown> : undefined
  if (ev === undefined) return undefined
  // Ignore bot messages to prevent infinite self-reply loops.
  if (typeof ev.bot_id === 'string' && ev.bot_id.length > 0) return undefined
  if (typeof ev.subtype === 'string' && ev.subtype.length > 0) return undefined
  const type = ev.type === 'app_mention' ? 'app_mention' : (ev.type === 'message' && ev.channel_type === 'im' ? 'message' : undefined)
  if (type === undefined) return undefined
  const channel = typeof ev.channel === 'string' ? ev.channel : ''
  const user = typeof ev.user === 'string' ? ev.user : ''
  const text = typeof ev.text === 'string' ? ev.text.replace(/<@[A-Z0-9]+>/g, '').trim() : ''
  const threadTs = typeof ev.thread_ts === 'string' ? ev.thread_ts : (typeof ev.ts === 'string' ? ev.ts : '')
  if (!channel || !user || !text) return undefined
  const ts = typeof ev.ts === 'string' ? ev.ts : ''
  const eventId = typeof root.event_id === 'string' ? root.event_id : ''
  return {
    channel,
    user,
    text,
    threadTs,
    type,
    isDm: type === 'message',
    inThread: typeof ev.thread_ts === 'string' && ev.thread_ts !== ts,
    messageKey: ts ? `${channel}:${ts}` : eventId,
  }
}

interface PostSlackThreadReplyInput {
  readonly botToken?: string | undefined
  readonly channel: string
  readonly threadTs?: string | undefined
  readonly text: string
  readonly fetchFn?: typeof fetch | undefined
  readonly timeoutMs?: number | undefined
}

export async function postSlackThreadReply(input: PostSlackThreadReplyInput): Promise<boolean> {
  return sendPieces(input.text, 3900, sent => sent, text => postSlackThreadReplyPiece({ ...input, text }))
}

async function postSlackThreadReplyPiece(input: PostSlackThreadReplyInput): Promise<boolean> {
  if (!input.botToken) return false
  const fetchFn = input.fetchFn ?? fetch
  const res = await fetchFn('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${input.botToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      channel: input.channel,
      text: input.text,
      ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
    }),
    signal: AbortSignal.timeout(input.timeoutMs ?? 15_000),
  })
  if (!res.ok) return false
  // Slack reports most failures as HTTP 200 with `ok: false`.
  const body = await res.json().catch(() => ({})) as { ok?: boolean }
  return body.ok !== false
}
