/**
 * What Slack sends to her address: the check of its signature (`v0=` HMAC-SHA256, at most five minutes old), and the
 * messages in it.
 * @module @nyx-os/channels/slack-events
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { ChatProblem, fetchFile, kindOf, sessionIn, type ChatMessage } from './chat.ts'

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

export function parseSlackInboundEvent(payload: unknown, way: { readonly botToken: string | undefined, readonly fetchFn: typeof fetch }): ChatMessage | undefined {
  const root = typeof payload === 'object' && payload !== null ? payload as Record<string, unknown> : {}
  if (root.type !== 'event_callback' || typeof root.event !== 'object' || root.event === null) return undefined
  const ev = root.event as Record<string, unknown>
  // Messages of bots would make her answer herself without end.
  if (typeof ev.bot_id === 'string' && ev.bot_id.length > 0) return undefined
  // Changes, removals and the like. One with a file is a message like any other.
  if (typeof ev.subtype === 'string' && ev.subtype !== '' && ev.subtype !== 'file_share') return undefined
  const isPrivate = ev.type === 'message' && ev.channel_type === 'im'
  if (!isPrivate && ev.type !== 'app_mention') return undefined
  const [channel, user, ts, threadTs] = [ev.channel, ev.user, ev.ts, ev.thread_ts].map(value => typeof value === 'string' ? value : '')
  if (!channel || !user) return undefined
  const thread = threadTs || ts
  const files = Array.isArray(ev.files) ? ev.files as { url_private_download?: string, url_private?: string, mimetype?: string, name?: string }[] : []
  return {
    channel: 'slack', messageId: ts ? `${channel}:${ts}` : String(root.event_id ?? ''),
    // In a direct message, the conversation goes on in itself unless the owner started a thread.
    sessionId: sessionIn('slack', (isPrivate && (threadTs === '' || threadTs === ts)) || !thread ? channel : `${channel}:${thread}`, isPrivate),
    senderIds: [user], isPrivate,
    text: typeof ev.text === 'string' ? ev.text.replace(/<@[A-Z0-9]+>/g, '').trim() : '',
    files: files.map(({ url_private_download: download, url_private: view, mimetype = 'application/octet-stream', name }) => ({
      kind: kindOf(mimetype), mimeType: mimetype, ...(name === undefined ? {} : { filename: name }),
      load: () => fetchFile(download ?? view ?? '', ['files.slack.com'], { fetchFn: way.fetchFn, headers: { authorization: `Bearer ${way.botToken ?? ''}` } }),
    })),
  }
}

/** Whose token this is. */
export async function whoOnSlack(token: string, fetchFn: typeof fetch): Promise<string> {
  const res = await fetchFn('https://slack.com/api/auth.test', { method: 'POST', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) })
  const said = await res.json().catch(() => ({})) as { ok?: boolean, error?: string, user?: string, bot_id?: string }
  if (said.ok !== true) throw new ChatProblem(/auth|token|revoked|inactive/.test(said.error ?? '') ? 'Slack doesn\'t know this token. Copy the "Bot User OAuth Token", which begins with xoxb-.' : `Slack said no: ${said.error ?? `HTTP ${res.status}`}`, { isFinal: true })
  if (said.bot_id === undefined) throw new ChatProblem('This is your own token, not the one of a bot. Copy the "Bot User OAuth Token", which begins with xoxb-.', { isFinal: true })
  return said.user ?? ''
}
