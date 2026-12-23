/**
 * Zero-dependency REST/GraphQL productivity connectors:
 * `gmail`, `google_calendar`, `google_drive`, `notion`, `linear`, and `x`.
 * Write actions (`gmail:send_email`, `google_calendar:create_event`, `x:post_tweet`)
 * are automatically intercepted by `NyxForgeService` into the Draft-and-Approve queue.
 * @module @nyx-os/forge/connectors
 */

export type ProductivityConnectorKind =
  | 'gmail'
  | 'google_calendar'
  | 'google_drive'
  | 'notion'
  | 'linear'
  | 'x'

export const STAGED_WRITE_OPS = new Set<string>([
  'gmail:send_email',
  'google_calendar:create_event',
  'x:post_tweet',
])

export interface ConnectorExecContext {
  readonly resolveSecret: (name: string) => string | undefined
  readonly fetchFn?: typeof fetch
  readonly timeoutMs?: number
}

function bearerHeaders(token: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
  if (!token) throw new Error('Missing connector OAuth/API credential in Vault.')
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

export async function runProductivityConnector(
  connector: ProductivityConnectorKind,
  op: string,
  params: Record<string, unknown>,
  ctx: ConnectorExecContext,
): Promise<unknown> {
  const fetchFn = ctx.fetchFn ?? fetch
  const timeoutMs = ctx.timeoutMs ?? 15_000

  if (connector === 'gmail') {
    const token = ctx.resolveSecret('GOOGLE_OAUTH_ACCESS_TOKEN') ?? ctx.resolveSecret('GMAIL_ACCESS_TOKEN')
    const headers = bearerHeaders(token)
    if (op === 'list_unread') {
      const q = encodeURIComponent(typeof params.query === 'string' ? params.query : 'is:unread')
      const max = Math.max(1, Math.min(25, Number(params.limit ?? 10)))
      return fetchJson(fetchFn, `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${q}&maxResults=${max}`, { headers }, timeoutMs)
    }
    if (op === 'read_message') {
      const id = encodeURIComponent(String(params.messageId ?? ''))
      return fetchJson(fetchFn, `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=full`, { headers }, timeoutMs)
    }
    if (op === 'create_draft' || op === 'send_email') {
      const to = String(params.to ?? '')
      const subject = String(params.subject ?? '')
      const body = String(params.body ?? '')
      const rawMime = Buffer.from(`To: ${to}\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`).toString('base64url')
      const path = op === 'create_draft' ? 'drafts' : 'messages/send'
      const payload = op === 'create_draft' ? { message: { raw: rawMime } } : { raw: rawMime }
      return fetchJson(fetchFn, `https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      }, timeoutMs)
    }
  }

  if (connector === 'google_calendar') {
    const token = ctx.resolveSecret('GOOGLE_OAUTH_ACCESS_TOKEN') ?? ctx.resolveSecret('GCAL_ACCESS_TOKEN')
    const headers = bearerHeaders(token)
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
      return fetchJson(fetchFn, `https://www.googleapis.com/calendar/v3/calendars/${calId}/events`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          summary: String(params.summary ?? 'Nyx Event'),
          description: typeof params.description === 'string' ? params.description : '',
          start: { dateTime: String(params.startIso ?? '') },
          end: { dateTime: String(params.endIso ?? '') },
        }),
      }, timeoutMs)
    }
  }

  if (connector === 'google_drive') {
    const token = ctx.resolveSecret('GOOGLE_OAUTH_ACCESS_TOKEN')
    const headers = bearerHeaders(token)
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
    const headers = bearerHeaders(token, { 'Notion-Version': '2022-06-28' })
    if (op === 'search') {
      return fetchJson(fetchFn, 'https://api.notion.com/v1/search', {
        method: 'POST',
        headers,
        body: JSON.stringify({ query: typeof params.query === 'string' ? params.query : '' }),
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
    if (!token) throw new Error('Missing LINEAR_API_KEY in Vault.')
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

  if (connector === 'x') {
    const token = ctx.resolveSecret('X_BEARER_TOKEN') ?? ctx.resolveSecret('XAI_OAUTH_TOKEN')
    const headers = bearerHeaders(token)
    if (op === 'search_recent') {
      const q = encodeURIComponent(String(params.query ?? 'ai'))
      return fetchJson(fetchFn, `https://api.x.com/2/tweets/search/recent?query=${q}&max_results=10`, { headers }, timeoutMs)
    }
    if (op === 'post_tweet') {
      return fetchJson(fetchFn, 'https://api.x.com/2/tweets', {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: String(params.text ?? '').slice(0, 280) }),
      }, timeoutMs)
    }
  }

  throw new Error(`Unsupported connector operation "${connector}:${op}".`)
}
