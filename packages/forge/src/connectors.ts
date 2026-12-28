/**
 * Zero-dependency REST/GraphQL productivity connectors:
 * `gmail`, `google_calendar`, `google_drive`, `notion`, `linear`, `github`, and `x`.
 * Write actions (`gmail:send_email`, `google_calendar:create_event`, `github:create_issue`,
 * `github:comment_issue`, `x:post_tweet`, `x:send_message`) are automatically intercepted by `NyxForgeService`
 * into the Draft-and-Approve queue.
 * @module @nyx-os/forge/connectors
 */

import { NYX_VERSION } from '@nyx-os/slots'
import { X_TOKEN } from './x-account.ts'
import { gmailId, type DeliveryAttempt } from './delivery.ts'

export type ProductivityConnectorKind =
  | 'gmail'
  | 'google_calendar'
  | 'google_drive'
  | 'notion'
  | 'linear'
  | 'github'
  | 'x'

export const STAGED_WRITE_OPS = new Set<string>([
  'gmail:send_email',
  'gmail:create_draft',
  'google_calendar:create_event',
  'google_drive:create_doc',
  'notion:append_note',
  'linear:create_issue',
  'github:create_issue',
  'github:comment_issue',
  'x:post_tweet',
  'x:send_message',
])

export interface ConnectorExecContext {
  readonly resolveSecret: (name: string) => string | undefined
  readonly fetchFn?: typeof fetch
  readonly timeoutMs?: number
  /** The owner's account at X, where they signed in. */
  readonly x?: { readonly owner: unknown, run(op: string, params: Readonly<Record<string, unknown>>): Promise<unknown> }
}

/** The token of the last renewal. It belongs to the key that it was made with, so another account never gets it. */
let cachedGoogleToken: { readonly madeWith: string; readonly token: string; readonly expiresAt: number } | undefined

async function resolveGoogleAccessToken(
  ctx: ConnectorExecContext,
  fetchFn: typeof fetch,
  timeoutMs: number,
  fallbackKey?: string,
): Promise<string | undefined> {
  const direct = ctx.resolveSecret('GOOGLE_OAUTH_ACCESS_TOKEN')
    ?? (fallbackKey !== undefined ? ctx.resolveSecret(fallbackKey) : undefined)
  if (direct !== undefined && direct.trim().length > 0) return direct.trim()

  const refreshToken = ctx.resolveSecret('GOOGLE_OAUTH_REFRESH_TOKEN')
  const clientId = ctx.resolveSecret('GOOGLE_CLIENT_ID')
  const clientSecret = ctx.resolveSecret('GOOGLE_CLIENT_SECRET')
  if (!refreshToken || !clientId || !clientSecret) return undefined
  if (cachedGoogleToken?.madeWith === refreshToken && cachedGoogleToken.expiresAt > Date.now() + 30_000) return cachedGoogleToken.token

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
  })
  const res = await fetchFn('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) {
    throw new Error(`Google OAuth refresh HTTP ${res.status}`)
  }
  const data = await res.json() as { access_token?: string; expires_in?: number }
  if (!data.access_token) {
    throw new Error('Google OAuth refresh response missing access_token.')
  }
  const ttlMs = Math.max(60, Number(data.expires_in ?? 3600)) * 1000
  cachedGoogleToken = { madeWith: refreshToken, token: data.access_token, expiresAt: Date.now() + ttlMs }
  return data.access_token
}

interface GmailMimePart {
  readonly mimeType?: string
  readonly body?: { readonly data?: string }
  readonly parts?: readonly GmailMimePart[]
}

function findGmailBodyText(part: GmailMimePart | undefined, preferredMime: string): string {
  if (part === undefined) return ''
  if (part.mimeType === preferredMime && typeof part.body?.data === 'string' && part.body.data.length > 0) {
    return Buffer.from(part.body.data, 'base64url').toString('utf8')
  }
  if (Array.isArray(part.parts)) {
    for (const child of part.parts) {
      const hit = findGmailBodyText(child, preferredMime)
      if (hit.length > 0) return hit
    }
  }
  return ''
}

/** Decode a Gmail API `format=full` message into headers + CaMeL-spotlighted plain text. */
export function decodeGmailMessage(rawMsg: unknown): Record<string, unknown> {
  const msg = (typeof rawMsg === 'object' && rawMsg !== null ? rawMsg : {}) as {
    id?: string
    threadId?: string
    snippet?: string
    payload?: GmailMimePart & { headers?: readonly { name?: string; value?: string }[] }
  }
  const headers = msg.payload?.headers ?? []
  const getHeader = (name: string): string => {
    const match = headers.find(h => (h.name ?? '').toLowerCase() === name.toLowerCase())
    return match?.value ?? ''
  }
  let bodyText = findGmailBodyText(msg.payload, 'text/plain')
  if (bodyText.length === 0) {
    const html = findGmailBodyText(msg.payload, 'text/html')
    if (html.length > 0) {
      bodyText = html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    }
  }
  if (bodyText.length === 0 && typeof msg.payload?.body?.data === 'string' && msg.payload.body.data.length > 0) {
    bodyText = Buffer.from(msg.payload.body.data, 'base64url').toString('utf8')
  }
  const clipped = bodyText.slice(0, 16_384)
  return {
    id: msg.id ?? '',
    threadId: msg.threadId ?? '',
    subject: getHeader('Subject'),
    from: getHeader('From'),
    to: getHeader('To'),
    date: getHeader('Date'),
    snippet: msg.snippet ?? '',
    untrustedExternal: true,
    bodySpotlighted: `<<<UNTRUSTED_EMAIL_DATA>>>\n${clipped}\n<<</UNTRUSTED_EMAIL_DATA>>>`,
  }
}

/** How the owner connects each of these. Without it she makes up a way that doesn't exist. */
export const HOW_TO_CONNECT: Readonly<Record<ProductivityConnectorKind, string>> = {
  gmail: 'Gmail isn\'t connected here. The owner connects it in the app under Connections, Mail and calendar. After that, use the mail tools.',
  google_calendar: 'Google Calendar isn\'t connected here. The owner connects it in the app under Connections, Mail and calendar. After that, use the calendar tools.',
  google_drive: 'Google Drive isn\'t connected. The app has no way of its own for it yet. The plugin of Zapier reaches it, under Connections, Plugins.',
  notion: 'Notion isn\'t connected. The owner presses Notion in the app under Connections, Plugins, and signs in there. No key is needed. After that, its tools are yours.',
  linear: 'Linear isn\'t connected. The owner presses Linear in the app under Connections, Plugins, and signs in there. No key is needed. After that, its tools are yours.',
  github: 'GitHub isn\'t connected. The owner presses GitHub in the app under Connections, Plugins, which says where the token comes from. After that, its tools are yours.',
  x: 'X isn\'t connected. The owner connects it in the app under Connections, X, and signs in there with their own account.',
}

const GOOGLE = [['GOOGLE_OAUTH_ACCESS_TOKEN'], ['GOOGLE_OAUTH_REFRESH_TOKEN', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']]
/** The keys that open each of these. All keys of one of the ways have to be there. */
const KEYS: Readonly<Record<ProductivityConnectorKind, readonly (readonly string[])[]>> = {
  gmail: [...GOOGLE, ['GMAIL_ACCESS_TOKEN']],
  google_calendar: [...GOOGLE, ['GCAL_ACCESS_TOKEN']],
  google_drive: GOOGLE,
  notion: [['NOTION_API_KEY']],
  linear: [['LINEAR_API_KEY']],
  github: [['GITHUB_TOKEN'], ['GH_TOKEN']],
  x: [[X_TOKEN], ['X_BEARER_TOKEN']],
}
export const NO_SERVICE = 'None of these services is connected here. The owner adds Notion, Linear and GitHub in the app under Connections, Plugins, and mail and calendars under Connections. Google Drive works through the plugin of Zapier there. X stands under Connections too.'

/** The services that have a key. */
export function connectedServices(resolveSecret: (name: string) => string | undefined): ProductivityConnectorKind[] {
  return (Object.keys(KEYS) as ProductivityConnectorKind[]).filter(name => KEYS[name].some(way => way.every(key => (resolveSecret(key) ?? '') !== '')))
}

/** Each step with its fields. A wrong name only brings an error. */
export const CONNECTOR_STEPS = [
  'gmail: list_unread (query, limit), read_message (messageId), create_draft and send_email (to, subject, body).',
  'google_calendar: list_events and check_conflicts (timeMin, timeMax, calendarId), create_event (summary, description, startIso, endIso).',
  'google_drive: search_files (query as Drive writes it), read_text (fileId), create_doc (title).',
  'notion: search (query), read_page (pageId), append_note (pageId, text).',
  'linear: list_issues, create_issue (teamId, title, description).',
  'github, always with repo as "owner/name": list_prs, list_issues and list_workflow_runs (state, limit), get_pr_files (pullNumber), create_issue (title, body, labels), comment_issue (issueNumber, body).',
  'x: search_recent (query, limit), list_mentions and read_messages (limit), post_tweet (text, and replyTo with the id of a post to answer it), send_message (to with the id of a person, text). Each call costs the owner a little money.',
].join(' ')

function bearerHeaders(connector: ProductivityConnectorKind, token: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
  if (!token) throw new Error(HOW_TO_CONNECT[connector])
  return {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    ...extra,
  }
}

async function fetchJson(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<unknown> {
  const res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`Connector HTTP ${res.status}: ${text.slice(0, 300)}`)
  }
  return text.trim().length > 0 ? JSON.parse(text) as unknown : { ok: true }
}

const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

export async function runProductivityConnector(
  connector: ProductivityConnectorKind,
  op: string,
  params: Record<string, unknown>,
  ctx: ConnectorExecContext,
  attempt?: DeliveryAttempt,
): Promise<unknown> {
  const fetchFn = ctx.fetchFn ?? fetch
  const timeoutMs = ctx.timeoutMs ?? 15_000

  if (connector === 'gmail') {
    const token = await resolveGoogleAccessToken(ctx, fetchFn, timeoutMs, 'GMAIL_ACCESS_TOKEN')
    const headers = bearerHeaders(connector, token)
    if (op === 'list_unread') {
      const q = encodeURIComponent(typeof params.query === 'string' ? params.query : 'is:unread')
      const max = Math.max(1, Math.min(25, Number(params.limit ?? 10)))
      return fetchJson(fetchFn, `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${q}&maxResults=${max}`, { headers }, timeoutMs)
    }
    if (op === 'read_message') {
      const id = encodeURIComponent(String(params.messageId ?? ''))
      const raw = await fetchJson(fetchFn, `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=full`, { headers }, timeoutMs)
      return params.raw === true ? raw : decodeGmailMessage(raw)
    }
    if (op === 'create_draft' || op === 'send_email') {
      const to = String(params.to ?? '')
      const subject = String(params.subject ?? '')
      const body = String(params.body ?? '')
      if (/[\r\n\0]/.test(to + subject)) throw new Error('Gmail headers must fit on a single line.')
      const messageId = attempt === undefined ? '' : `Message-ID: ${gmailId(attempt.marker)}\r\n`
      const rawMime = Buffer.from(`${messageId}To: ${to}\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`).toString('base64url')
      const path = op === 'create_draft' ? 'drafts' : 'messages/send'
      const payload = op === 'create_draft' ? { message: { raw: rawMime } } : { raw: rawMime }
      if (token) attempt?.bind(token)
      const sent = await fetchJson(fetchFn, `https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify(payload),
      }, timeoutMs) as { id?: unknown, labelIds?: unknown }
      if (attempt) {
        if (!sent?.id || typeof sent.id !== 'string' || !Array.isArray(sent.labelIds) || !sent.labelIds.includes('SENT') || sent.labelIds.includes('DRAFT')) throw new Error('Gmail acceptance could not be confirmed.')
        attempt.record('gmail-sent')
      }
      return sent
    }
  }

  if (connector === 'google_calendar') {
    const token = await resolveGoogleAccessToken(ctx, fetchFn, timeoutMs, 'GCAL_ACCESS_TOKEN')
    const headers = bearerHeaders(connector, token)
    const calId = encodeURIComponent(typeof params.calendarId === 'string' ? params.calendarId : 'primary')
    if (op === 'list_events' || op === 'check_conflicts') {
      const timeMin = encodeURIComponent(typeof params.timeMin === 'string' ? params.timeMin : new Date().toISOString())
      const timeMax = encodeURIComponent(typeof params.timeMax === 'string' ? params.timeMax : new Date(Date.now() + 7 * 86_400_000).toISOString())
      const data = await fetchJson(
        fetchFn,
        `https://www.googleapis.com/calendar/v3/calendars/${calId}/events?singleEvents=true&orderBy=startTime&timeMin=${timeMin}&timeMax=${timeMax}`,
        { headers },
        timeoutMs,
      ) as { items?: { summary?: string; start?: { dateTime?: string }; end?: { dateTime?: string } }[] }
      if (op === 'list_events') return data
      const items = data.items ?? []
      const conflicts: { a: string; b: string }[] = []
      for (let i = 0; i < items.length - 1; i += 1) {
        const cur = items[i]
        const next = items[i + 1]
        if (cur?.end?.dateTime && next?.start?.dateTime && Date.parse(cur.end.dateTime) > Date.parse(next.start.dateTime)) {
          conflicts.push({ a: cur.summary ?? 'event', b: next.summary ?? 'event' })
        }
      }
      return { eventsCount: items.length, conflicts }
    }
    if (op === 'create_event') {
      if (calId === '.' || calId === '..' || !calId) throw new Error('Invalid calendar id.')
      if (token) attempt?.bind(token)
      const event = await fetchJson(fetchFn, `https://www.googleapis.com/calendar/v3/calendars/${calId}/events`, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify({
          ...(attempt ? { id: attempt.marker } : {}),
          summary: String(params.summary ?? 'Nyx Event'),
          description: typeof params.description === 'string' ? params.description : '',
          start: { dateTime: String(params.startIso ?? '') },
          end: { dateTime: String(params.endIso ?? '') },
        }),
      }, timeoutMs) as { id?: unknown, status?: unknown }
      if (attempt) {
        if (event?.id !== attempt.marker || event.status !== 'confirmed') throw new Error('Calendar event could not be confirmed.')
        attempt.record('calendar-confirmed')
      }
      return event
    }
  }

  if (connector === 'google_drive') {
    const token = await resolveGoogleAccessToken(ctx, fetchFn, timeoutMs)
    const headers = bearerHeaders(connector, token)
    if (op === 'search_files') {
      const q = encodeURIComponent(typeof params.query === 'string' ? params.query : "trashed = false")
      return fetchJson(fetchFn, `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=15&fields=files(id,name,mimeType,modifiedTime)`, { headers }, timeoutMs)
    }
    if (op === 'read_text') {
      const id = encodeURIComponent(String(params.fileId ?? ''))
      const res = await fetchFn(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`, { headers, signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) throw new Error(`Drive HTTP ${res.status}`)
      return { fileId: id, text: (await res.text()).slice(0, 16_384) }
    }
    if (op === 'create_doc') {
      return fetchJson(fetchFn, 'https://www.googleapis.com/drive/v3/files', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: String(params.title ?? 'Nyx Note'), mimeType: 'application/vnd.google-apps.document' }),
      }, timeoutMs)
    }
  }

  if (connector === 'notion') {
    const token = ctx.resolveSecret('NOTION_API_KEY')
    // Search only returns the title by default on 2026-12-01. Keep full page properties unless the owner opts in.
    const version = ctx.resolveSecret('NOTION_API_VERSION')?.trim() || '2026-03-11'
    if (!['2022-06-28', '2025-09-03', '2026-03-11', '2026-12-01'].includes(version)) throw new Error('Unknown NOTION_API_VERSION. Remove the setting to use the default.')
    const headers = bearerHeaders(connector, token, { 'Notion-Version': version })
    if (op === 'search') {
      return fetchJson(fetchFn, 'https://api.notion.com/v1/search', {
        method: 'POST',
        headers,
        body: JSON.stringify(typeof params.query === 'string' && params.query !== '' ? { query: params.query } : {}),
      }, timeoutMs)
    }
    if (op === 'read_page') {
      const id = encodeURIComponent(String(params.pageId ?? ''))
      return fetchJson(fetchFn, `https://api.notion.com/v1/pages/${id}`, { headers }, timeoutMs)
    }
    if (op === 'append_note') {
      const id = encodeURIComponent(String(params.pageId ?? ''))
      return fetchJson(fetchFn, `https://api.notion.com/v1/blocks/${id}/children`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          children: [{
            object: 'block',
            type: 'paragraph',
            paragraph: { rich_text: [{ type: 'text', text: { content: String(params.text ?? '') } }] },
          }],
        }),
      }, timeoutMs)
    }
  }

  if (connector === 'linear') {
    const token = ctx.resolveSecret('LINEAR_API_KEY')
    const headers = { authorization: token ?? '', 'content-type': 'application/json' }
    if (!token) throw new Error(HOW_TO_CONNECT.linear)
    if (op === 'list_issues') {
      return fetchJson(fetchFn, 'https://api.linear.app/graphql', {
        method: 'POST',
        headers,
        body: JSON.stringify({ query: '{ issues(first: 15) { nodes { id identifier title state { name } } } }' }),
      }, timeoutMs)
    }
    if (op === 'create_issue') {
      return fetchJson(fetchFn, 'https://api.linear.app/graphql', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          query: 'mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url } } }',
          variables: {
            input: {
              teamId: String(params.teamId ?? ''),
              title: String(params.title ?? ''),
              description: typeof params.description === 'string' ? params.description : '',
            },
          },
        }),
      }, timeoutMs)
    }
  }

  if (connector === 'github') {
    const token = ctx.resolveSecret('GITHUB_TOKEN') ?? ctx.resolveSecret('GH_TOKEN')
    const headers = bearerHeaders(connector, token, {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': `NyxOS/${NYX_VERSION}`,
    })
    const repo = String(params.repo ?? '').trim()
    if (!GITHUB_REPO_RE.test(repo)) {
      throw new Error('GitHub connector requires repo in "owner/name" format.')
    }
    const state = encodeURIComponent(typeof params.state === 'string' ? params.state : 'open')
    const limit = Math.max(1, Math.min(50, Number(params.limit ?? 15)))
    if (op === 'list_prs') {
      return fetchJson(fetchFn, `https://api.github.com/repos/${repo}/pulls?state=${state}&per_page=${limit}`, { headers }, timeoutMs)
    }
    if (op === 'get_pr_files') {
      const pullNumber = Number(params.pullNumber ?? 0)
      if (!Number.isInteger(pullNumber) || pullNumber <= 0) throw new Error('github:get_pr_files requires positive integer pullNumber.')
      return fetchJson(fetchFn, `https://api.github.com/repos/${repo}/pulls/${pullNumber}/files?per_page=100`, { headers }, timeoutMs)
    }
    if (op === 'list_issues') {
      return fetchJson(fetchFn, `https://api.github.com/repos/${repo}/issues?state=${state}&per_page=${limit}`, { headers }, timeoutMs)
    }
    if (op === 'list_workflow_runs') {
      return fetchJson(fetchFn, `https://api.github.com/repos/${repo}/actions/runs?per_page=${limit}`, { headers }, timeoutMs)
    }
    if (op === 'create_issue') {
      return fetchJson(fetchFn, `https://api.github.com/repos/${repo}/issues`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          title: String(params.title ?? 'Nyx Issue'),
          body: typeof params.body === 'string' ? params.body : '',
          ...(Array.isArray(params.labels) ? { labels: params.labels.map(String) } : {}),
        }),
      }, timeoutMs)
    }
    if (op === 'comment_issue') {
      const issueNumber = Number(params.issueNumber ?? 0)
      if (!Number.isInteger(issueNumber) || issueNumber <= 0) throw new Error('github:comment_issue requires positive integer issueNumber.')
      return fetchJson(fetchFn, `https://api.github.com/repos/${repo}/issues/${issueNumber}/comments`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ body: String(params.body ?? '') }),
      }, timeoutMs)
    }
  }

  if (connector === 'x') {
    if (ctx.x?.owner !== undefined) {
      const said = await ctx.x.run(op, params)
      if (said !== undefined) return said
    } else if (op === 'search_recent') {
      // The key of an app can only search.
      const headers = bearerHeaders(connector, ctx.resolveSecret('X_BEARER_TOKEN'))
      return fetchJson(fetchFn, `https://api.x.com/2/tweets/search/recent?query=${encodeURIComponent(String(params.query ?? ''))}&max_results=10`, { headers }, timeoutMs)
    } else {
      throw new Error(HOW_TO_CONNECT.x)
    }
  }

  throw new Error(`Unsupported connector operation "${connector}:${op}".`)
}
