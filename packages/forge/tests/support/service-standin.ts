/**
 * Stands in for a service on the internet that offers a plugin: with a sign-in like Notion's, or with a token like
 * GitHub's. It is as strict as the protocol allows, so that nothing passes here that a real service would refuse.
 */

import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

export interface ServiceStandin {
  readonly address: string
  readonly origin: string
  /** Every tool that was used, with what it was given. */
  readonly used: { readonly tool: string, readonly args: unknown }[]
  /** How many programs presented themselves. */
  readonly clients: () => number
  /** Every token ends now, as after an hour. With `forGood`, the owner has to sign in again. */
  endTokens(forGood?: boolean): void
  /** From now on it offers these tools. */
  offer(tools: typeof TOOLS): void
  /** The service starts again and knows no session any more. */
  forgetSessions(): void
  close(): Promise<void>
}

export const TOOLS: readonly { readonly name: string, readonly description: string, readonly inputSchema: object }[] = [
  { name: 'search_notes', description: 'Search the notes.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  { name: 'add_note', description: 'Write a new note.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
]

/** @param options `token`: the one token that it takes. Without it, the owner signs in. */
export async function startServiceStandin(options: { readonly token?: string, readonly port?: number, readonly host?: string, readonly saysNo?: boolean, readonly metadata?: (origin: string) => Record<string, unknown> } = {}): Promise<ServiceStandin> {
  let offered = TOOLS
  const used: { tool: string, args: unknown }[] = []
  const sessions = new Set<string>()
  const clients = new Map<string, string[]>()
  const codes = new Map<string, { client: string, back: string, challenge: string, resource: string }>()
  const tokens = new Set<string>()
  let renewals = new Set<string>()
  const word = (): string => randomBytes(12).toString('hex')

  const server = createServer((req, res) => { void answer(req, res).catch((error: unknown) => { res.writeHead(500); res.end(String(error)) }) })
  await new Promise<void>(done => server.listen(options.port ?? 0, options.host ?? '127.0.0.1', done))
  const { port } = server.address() as { port: number }
  const origin = `http://127.0.0.1:${port}`

  async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', origin)
    let body = ''
    for await (const chunk of req) body += String(chunk)
    const json = (status: number, said: object, headers: Record<string, string> = {}): void => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(said)) }

    if (options.token === undefined) switch (url.pathname) {
      case '/.well-known/oauth-protected-resource/mcp': json(200, { resource: `${origin}/mcp`, authorization_servers: [`${origin}/login`], scopes_supported: ['notes:read', 'notes:write'], ...options.metadata?.(origin) }); return
      case '/.well-known/oauth-authorization-server/login': json(200, {
        issuer: `${origin}/login`, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register`,
        code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true,
      }); return
      case '/register': {
        const { redirect_uris: back, client_name: name } = JSON.parse(body) as { redirect_uris: string[], client_name: string }
        if (name !== 'Nyx' || back.length !== 1) { json(400, { error: 'invalid_client_metadata' }); return }
        const id = word()
        clients.set(id, back)
        json(201, { client_id: id, redirect_uris: back, token_endpoint_auth_method: 'none' })
        return
      }
      case '/authorize': {
        const asked = url.searchParams
        const [client, back] = [asked.get('client_id') ?? '', asked.get('redirect_uri') ?? '']
        if (clients.get(client)?.includes(back) !== true || asked.get('code_challenge_method') !== 'S256' || asked.get('response_type') !== 'code' || asked.get('scope') !== 'notes:read notes:write') { res.writeHead(400); res.end('This program isn\'t known here.'); return }
        const target = new URL(back)
        target.searchParams.set('state', asked.get('state') ?? '')
        target.searchParams.set('iss', `${origin}/login`)
        if (options.saysNo === true) target.searchParams.set('error', 'access_denied')
        else {
          const code = word()
          codes.set(code, { client, back, challenge: asked.get('code_challenge') ?? '', resource: asked.get('resource') ?? '' })
          target.searchParams.set('code', code)
        }
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end(`<!doctype html><title>Sign in</title><h1>Sign in at Notes</h1><a href="${target.href.replaceAll('&', '&amp;')}">Allow Nyx</a>`)
        return
      }
      case '/token': {
        const asked = new URLSearchParams(body)
        const give = (): void => {
          const [token, renewal] = [word(), word()]
          tokens.add(token)
          renewals.add(renewal)
          json(200, { access_token: token, refresh_token: renewal, token_type: 'Bearer', expires_in: 3600 })
        }
        if (asked.get('grant_type') === 'refresh_token') {
          // Each renewal key counts once. Two at a time, or an old one, and the sign-in is lost.
          if (renewals.delete(asked.get('refresh_token') ?? '')) give()
          else { renewals = new Set(); json(400, { error: 'invalid_grant' }) }
          return
        }
        const open = codes.get(asked.get('code') ?? '')
        codes.delete(asked.get('code') ?? '')
        const proof = createHash('sha256').update(asked.get('code_verifier') ?? '').digest('base64url')
        if (open === undefined || open.challenge !== proof || open.client !== asked.get('client_id') || open.back !== asked.get('redirect_uri') || asked.get('resource') !== `${origin}/mcp` || open.resource !== `${origin}/mcp`) json(400, { error: 'invalid_grant' })
        else give()
        return
      }
      default:
    }

    if (url.pathname !== '/mcp') { res.writeHead(404); res.end('Not found'); return }
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? ''
    if (options.token === undefined ? !tokens.has(token) : token !== options.token) {
      json(401, { error: 'invalid_token' }, { 'www-authenticate': options.token === undefined ? `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` : 'Bearer' })
      return
    }
    const said = JSON.parse(body) as { id?: number, method: string, params?: { name?: string, arguments?: Record<string, unknown>, cursor?: string } }
    if (said.method === 'initialize') {
      const session = word()
      sessions.add(session)
      json(200, { jsonrpc: '2.0', id: said.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'notes', version: '1' } } }, { 'mcp-session-id': session })
      return
    }
    if (!sessions.has(String(req.headers['mcp-session-id'] ?? ''))) { json(404, { error: 'unknown session' }); return }
    if (req.headers['mcp-protocol-version'] !== '2025-06-18') { json(400, { error: 'no version' }); return }
    if (said.id === undefined) { res.writeHead(202); res.end(); return }
    if (said.method === 'tools/list') {
      const isSecond = said.params?.cursor === 'more'
      json(200, { jsonrpc: '2.0', id: said.id, result: isSecond ? { tools: offered.slice(1) } : { tools: offered.slice(0, 1), nextCursor: 'more' } })
      return
    }
    used.push({ tool: said.params?.name ?? '', args: said.params?.arguments })
    // The answer comes in a stream that stays open, after a message about something else.
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}\n\n`)
    const query = said.params?.arguments?.query
    const result = said.params?.name === 'search_notes' && typeof query !== 'string'
      ? { isError: true, content: [{ type: 'text', text: 'Say what to search for.' }] }
      : { content: [{ type: 'text', text: said.params?.name === 'search_notes' ? `1 note about ${String(query)}: Water the plants.` : 'Written.' }] }
    res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: said.id, result })}\n\n`)
  }

  return {
    address: `${origin}/mcp`, origin, used, clients: () => clients.size,
    endTokens: (forGood = false) => { tokens.clear(); if (forGood) renewals.clear() },
    forgetSessions: () => { sessions.clear() },
    offer: (tools) => { offered = tools },
    close: async () => { server.closeAllConnections(); await new Promise<void>(done => { server.close(() => { done() }) }) },
  }
}
