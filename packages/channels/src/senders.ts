/**
 * Outbound senders for Discord, Slack, and Resend-compatible Email relays, plus
 * constant-time HMAC-SHA256 / Bearer verification for inbound webhooks.
 * @module @nyx-os/channels/senders
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { sendPieces } from './pieces.ts'
import type { ChannelSendResult } from './types.ts'

/** Discord outbound delivery parameters. */
export interface DiscordSendParams {
  readonly webhookUrl?: string | undefined
  readonly botToken?: string | undefined
  readonly channelId?: string | undefined
  readonly text: string
  readonly timeoutMs: number
  readonly signal?: AbortSignal | undefined
  readonly fetchFn?: typeof fetch | undefined
}

/** Slack outbound delivery parameters. */
export interface SlackSendParams {
  readonly webhookUrl?: string | undefined
  readonly botToken?: string | undefined
  readonly channel?: string | undefined
  readonly threadTs?: string | undefined
  readonly text: string
  readonly timeoutMs: number
  readonly signal?: AbortSignal | undefined
  readonly fetchFn?: typeof fetch | undefined
}

/** Resend-compatible Email outbound delivery parameters. */
export interface EmailSendParams {
  readonly apiUrl?: string | undefined
  readonly apiKey?: string | undefined
  readonly fromAddress?: string | undefined
  readonly to?: string | undefined
  readonly subject: string
  readonly text: string
  readonly timeoutMs: number
  readonly signal?: AbortSignal | undefined
  readonly fetchFn?: typeof fetch | undefined
}

async function postJsonWithTimeout(
  url: string,
  headers: Record<string, string>,
  payload: object,
  timeoutMs: number,
  externalSignal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: boolean; status: number; bodyText: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeoutMs)
  const onAbort = (): void => { controller.abort() }
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) controller.abort()
    else externalSignal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    const response = await fetchFn(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    const bodyText = await response.text()
    return { ok: response.ok, status: response.status, bodyText }
  } finally {
    clearTimeout(timer)
    externalSignal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Send a message to Discord using either an incoming webhook URL or a bot token + channelId.
 * @param params - Discord credentials and text payload.
 * @returns delivery result.
 */
export async function sendDiscord(params: DiscordSendParams): Promise<ChannelSendResult> {
  return sendPieces(params.text, 2000, result => result.ok, text => sendDiscordPiece({ ...params, text }))
}

/** Discord opens the links in a message by itself, unless this is set (SUPPRESS_EMBEDS). */
const NO_PREVIEW = 4

async function sendDiscordPiece(params: DiscordSendParams): Promise<ChannelSendResult> {
  try {
    if (params.webhookUrl !== undefined && params.webhookUrl.length > 0) {
      const res = await postJsonWithTimeout(
        params.webhookUrl,
        {},
        { content: params.text, flags: NO_PREVIEW },
        params.timeoutMs,
        params.signal,
        params.fetchFn,
      )
      return res.ok
        ? { channel: 'discord', ok: true, status: res.status }
        : { channel: 'discord', ok: false, status: res.status, error: res.bodyText.slice(0, 300) }
    }
    if (params.botToken !== undefined && params.botToken.length > 0 && params.channelId !== undefined && params.channelId.length > 0) {
      const res = await postJsonWithTimeout(
        `https://discord.com/api/v10/channels/${encodeURIComponent(params.channelId)}/messages`,
        { authorization: `Bot ${params.botToken}` },
        { content: params.text, flags: NO_PREVIEW },
        params.timeoutMs,
        params.signal,
        params.fetchFn,
      )
      return res.ok
        ? { channel: 'discord', ok: true, status: res.status }
        : { channel: 'discord', ok: false, status: res.status, error: res.bodyText.slice(0, 300) }
    }
    return {
      channel: 'discord',
      ok: false,
      status: 0,
      error: 'Discord is not configured (set DISCORD_WEBHOOK_URL or DISCORD_BOT_TOKEN + channelId).',
    }
  } catch (error) {
    return {
      channel: 'discord',
      ok: false,
      status: 0,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Send a message to Slack using either a webhook URL or a bot token + channel.
 * @param params - Slack credentials and text payload.
 * @returns delivery result.
 */
export async function sendSlack(params: SlackSendParams): Promise<ChannelSendResult> {
  return sendPieces(params.text, 3900, result => result.ok, text => sendSlackPiece({ ...params, text }))
}

async function sendSlackPiece(params: SlackSendParams): Promise<ChannelSendResult> {
  try {
    if (params.webhookUrl !== undefined && params.webhookUrl.length > 0) {
      const res = await postJsonWithTimeout(
        params.webhookUrl,
        {},
        { text: params.text, unfurl_links: false, unfurl_media: false },
        params.timeoutMs,
        params.signal,
        params.fetchFn,
      )
      return res.ok
        ? { channel: 'slack', ok: true, status: res.status }
        : { channel: 'slack', ok: false, status: res.status, error: res.bodyText.slice(0, 300) }
    }
    if (params.botToken !== undefined && params.botToken.length > 0 && params.channel !== undefined && params.channel.length > 0) {
      const res = await postJsonWithTimeout(
        'https://slack.com/api/chat.postMessage',
        { authorization: `Bearer ${params.botToken}` },
        { channel: params.channel, text: params.text, unfurl_links: false, unfurl_media: false, ...(params.threadTs === undefined ? {} : { thread_ts: params.threadTs }) },
        params.timeoutMs,
        params.signal,
        params.fetchFn,
      )
      if (!res.ok) {
        return { channel: 'slack', ok: false, status: res.status, error: res.bodyText.slice(0, 300) }
      }
      // Slack reports most failures as HTTP 200 with `ok: false`.
      const parsed = JSON.parse(res.bodyText) as { ok?: boolean; error?: string }
      if (parsed.ok === false) {
        return { channel: 'slack', ok: false, status: res.status, error: parsed.error ?? 'slack_api_error' }
      }
      return { channel: 'slack', ok: true, status: res.status }
    }
    return {
      channel: 'slack',
      ok: false,
      status: 0,
      error: 'Slack is not configured (set SLACK_WEBHOOK_URL or SLACK_BOT_TOKEN + channel).',
    }
  } catch (error) {
    return {
      channel: 'slack',
      ok: false,
      status: 0,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Send an email through a Resend-compatible HTTP relay API.
 * @param params - Email API URL, bearer key, addresses, subject, and body.
 * @returns delivery result.
 */
export async function sendEmail(params: EmailSendParams): Promise<ChannelSendResult> {
  if (
    params.apiKey === undefined || params.apiKey.length === 0
    || params.fromAddress === undefined || params.fromAddress.length === 0
    || params.to === undefined || params.to.length === 0
  ) {
    return {
      channel: 'email',
      ok: false,
      status: 0,
      error: 'Email is not configured (requires EMAIL_API_KEY, emailFromAddress, and recipient address).',
    }
  }
  const url = params.apiUrl !== undefined && params.apiUrl.length > 0
    ? params.apiUrl
    : 'https://api.resend.com/emails'
  try {
    const res = await postJsonWithTimeout(
      url,
      { authorization: `Bearer ${params.apiKey}` },
      {
        from: params.fromAddress,
        to: [params.to],
        subject: params.subject,
        text: params.text,
      },
      params.timeoutMs,
      params.signal,
      params.fetchFn,
    )
    return res.ok
      ? { channel: 'email', ok: true, status: res.status }
      : { channel: 'email', ok: false, status: res.status, error: res.bodyText.slice(0, 300) }
  } catch (error) {
    return {
      channel: 'email',
      ok: false,
      status: 0,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function safeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.byteLength !== bufB.byteLength) return false
  return timingSafeEqual(bufA, bufB)
}

/**
 * Compute lowercase hex HMAC-SHA256 signature for an inbound webhook payload.
 * @param secret - shared webhook signing secret.
 * @param rawBody - exact request body bytes.
 * @returns hex digest string.
 */
export function computeWebhookSignature(secret: string, rawBody: Buffer): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex')
}

/**
 * Verify an inbound webhook request using constant-time HMAC-SHA256 (`x-sovereign-signature`)
 * or `Authorization: Bearer <secret>`. Fails closed when no secret is configured.
 * @param secret - configured shared secret; empty or undefined denies all requests.
 * @param rawBody - exact request body bytes.
 * @param signatureHeader - optional `x-sovereign-signature` header value.
 * @param authHeader - optional `authorization` header value.
 * @returns `true` only when verified.
 */
export function verifyInboundAuth(
  secret: string | undefined,
  rawBody: Buffer,
  signatureHeader: string | undefined,
  authHeader: string | undefined,
): boolean {
  if (secret === undefined || secret.length === 0) return false

  if (signatureHeader !== undefined && signatureHeader.trim().length > 0) {
    const provided = signatureHeader.trim().replace(/^sha256=/i, '').toLowerCase()
    const expected = computeWebhookSignature(secret, rawBody)
    return safeEqualUtf8(provided, expected)
  }

  if (authHeader !== undefined && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim()
    return token.length > 0 && safeEqualUtf8(token, secret)
  }

  return false
}
