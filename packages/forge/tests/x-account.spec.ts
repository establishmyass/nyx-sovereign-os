import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CredentialsVault, NyxKernel, SettingsStore, ToolRegistry } from '@nyx-os/kernel'
import { NyxSentinelService } from '@nyx-os/sentinel'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NyxForgeService } from '../src/index.ts'

const BACK = 'https://luna.example/x-signed-in'

/** Stands in for X: its sign-in with PKCE, tokens that end, renewal keys that count once, and the calls that she makes. */
function startX() {
  const calls: { method: string, path: string, body: unknown }[] = []
  let [challenge, access, refresh, count] = ['', '', '', 0]
  const state = { hasCredit: true, refuses: 0 }
  const fetchFn = (async (address: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(address))
    const headers = new Headers(init?.headers)
    if (url.hostname !== 'api.x.com') return new Response('', { status: 500 })
    if (url.pathname === '/2/oauth2/token') {
      if (headers.get('authorization') !== `Basic ${Buffer.from('client-1:secret-1').toString('base64')}`) return Response.json({ error: 'unauthorized_client', error_description: 'Missing valid authorization header' }, { status: 401 })
      const form = new URLSearchParams(String(init?.body))
      const isRight = form.get('grant_type') === 'refresh_token' ? form.get('refresh_token') === refresh
        : form.get('code') === 'code-1' && form.get('redirect_uri') === BACK && createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') === challenge
      if (!isRight) return Response.json({ error: 'invalid_request', error_description: 'Value passed for the token was invalid.' }, { status: 400 })
      count += 1
      access = `access-${count}`
      refresh = `refresh-${count}`
      return Response.json({ token_type: 'bearer', expires_in: 7200, access_token: access, refresh_token: refresh, scope: 'tweet.read' })
    }
    if (headers.get('authorization') !== `Bearer ${access}`) return Response.json({ title: 'Unauthorized', type: 'about:blank', status: 401, detail: 'Unauthorized' }, { status: 401 })
    if (!state.hasCredit) return Response.json({ title: 'CreditsDepleted', detail: 'Your enrolled account does not have any credits to fulfill this request.' }, { status: 402 })
    if (url.pathname === '/2/users/me') return Response.json({ data: { id: '42', name: 'Sam', username: 'sam' } })
    if (url.pathname === '/2/users/9') return Response.json({ data: { id: '9', name: 'Ada', username: 'ada' } })
    if (url.pathname.startsWith('/2/users/') && !url.pathname.endsWith('/mentions')) return Response.json({ errors: [{ title: 'Not Found Error', detail: 'Could not find user.' }] })
    if (state.refuses > 0) { state.refuses -= 1; return Response.json({ title: 'Forbidden', detail: 'You are not allowed to create a Tweet with duplicate content.', status: 403 }, { status: 403 }) }
    calls.push({ method: init?.method ?? 'GET', path: url.pathname.replace('/2', ''), body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) })
    return Response.json(url.pathname.endsWith('/mentions') ? { data: [{ id: '7001', text: '@sam are you open?', author_id: '9' }] } : { data: { id: '8001' } })
  }) as typeof fetch
  return {
    calls, state, fetchFn,
    /** The owner says yes in the browser. */
    agree(address: string): string { const asked = new URL(address).searchParams; challenge = asked.get('code_challenge') ?? ''; return asked.get('state') ?? '' },
    /** Two hours went by. */
    endToken(): void { access = 'over' },
    endAll(): void { access = 'over'; refresh = 'over' },
  }
}

describe('the owner\'s account at X', () => {
  let folder: string
  let kernel: NyxKernel
  let vault: CredentialsVault
  let forge: NyxForgeService
  let x: ReturnType<typeof startX>
  let drafts: { id: string, sessionId?: string }[]

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-x-'))
    kernel = new NyxKernel()
    vault = new CredentialsVault({ homeDir: folder, env: {} })
    kernel.provide('vault', vault)
    kernel.provide('settings', new SettingsStore(join(folder, 'settings.json')))
    kernel.provide('tools', new ToolRegistry(kernel))
    x = startX()
    await kernel.mount(new NyxSentinelService({ auditDbPath: ':memory:', approvalsDbPath: ':memory:', blockOnAsk: false }))
    forge = await kernel.mount(new NyxForgeService({ dbPath: ':memory:', fetchFn: x.fetchFn }))
    drafts = []
    kernel.on<{ id: string, sessionId?: string }>('forge:draft-staged', (draft) => { drafts.push(draft) })
  })
  afterEach(async () => { await kernel.shutdown(); rmSync(folder, { recursive: true, force: true }) })

  async function signIn(): Promise<void> {
    const { url, state } = forge.x.begin('client-1', 'secret-1', BACK)
    expect(x.agree(url)).toBe(state)
    await forge.x.finish({ state, code: 'code-1', error: '', issuer: '' })
  }

  it('signs in with PKCE, and counts only when X says whose account it is', async () => {
    const { url, state } = forge.x.begin('client-1', 'secret-1', BACK)
    const asked = new URL(url)
    expect(asked.origin + asked.pathname).toBe('https://x.com/i/oauth2/authorize')
    expect(Object.fromEntries(asked.searchParams)).toMatchObject({ response_type: 'code', client_id: 'client-1', redirect_uri: BACK, code_challenge_method: 'S256', scope: 'tweet.read tweet.write users.read dm.read dm.write offline.access' })
    expect(asked.searchParams.has('resource')).toBe(false)
    expect(url).not.toContain('secret-1')
    x.agree(url)
    await expect(forge.x.finish({ state: 'made-up', code: 'code-1', error: '', issuer: '' })).rejects.toThrow('too old')
    expect(await forge.x.finish({ state, code: 'code-1', error: '', issuer: '' })).toEqual({ id: '42', username: 'sam' })
    expect(forge.x.owner).toEqual({ id: '42', username: 'sam' })
    await expect(forge.x.finish({ state, code: 'code-1', error: '', issuer: '' })).rejects.toThrow('too old')
    // A tool that she made herself never gets the token.
    expect(vault.resolveForTool('ACCOUNT_X_TOKEN')).toBeUndefined()

    forge.x.forget()
    expect(forge.x.owner).toBeUndefined()
    expect(vault.listVaultKeys()).toEqual([])
  })

  it('keeps nothing when the owner has no credit there, or said no', async () => {
    x.state.hasCredit = false
    await expect(signIn()).rejects.toThrow('there is no credit left')
    expect(vault.listVaultKeys()).toEqual([])
    const { state } = forge.x.begin('client-1', 'secret-1', BACK)
    await expect(forge.x.finish({ state, code: '', error: 'access_denied', issuer: '' })).rejects.toThrow('You said no there')
  })

  it('publishes nothing before the owner\'s yes, and then exactly what they saw', async () => {
    await expect(forge.executeConnector('x', 'post_tweet', { text: 'hi' }, 's')).rejects.toThrow('X isn\'t connected')
    await signIn()
    const long = `We are open. ${'Come by! '.repeat(40)}`.trim()
    expect(await forge.executeConnector('x', 'post_tweet', { text: long }, 'discord:1')).toMatchObject({ status: 'waits for the owner' })
    await forge.executeConnector('x', 'post_tweet', { text: 'Yes, until 6.', replyTo: '7001' }, 's')
    await forge.executeConnector('x', 'send_message', { to: '9', text: 'Hello' }, 's')
    expect(x.calls).toEqual([])
    // The owner sees a person, and not only a number.
    expect(JSON.parse(forge.getDraft(drafts[2]?.id ?? '')?.payloadJson ?? '')).toEqual({ to: '9', person: '@ada', text: 'Hello' })
    await expect(forge.executeConnector('x', 'send_message', { to: '10', person: '@ada', text: 'Hello' }, 's')).rejects.toThrow('X knows nobody with this number')
    expect(await kernel.require<ToolRegistry>('tools').invoke('draft_stage', { kind: 'x:send_message', title: 'To Ada', target: '@ada', payloadJson: '{"to":"10","text":"Hello"}' }, { sessionId: 's', actor: 'agent' })).toMatchObject({ ok: false, output: expect.stringContaining('connector_execute') })
    expect(drafts.map(({ sessionId }) => sessionId)).toEqual(['discord:1', 's', 's'])
    await expect(forge.executeConnector('x', 'send_message', { to: '@ada', text: 'Hello' }, 's')).rejects.toThrow('the number that X gives')
    for (const { id } of drafts) expect(await forge.decideDraft({ id, decision: 'approve' })).toMatchObject({ status: 'executed' })
    expect(x.calls).toEqual([
      { method: 'POST', path: '/tweets', body: { text: long } },
      { method: 'POST', path: '/tweets', body: { text: 'Yes, until 6.', reply: { in_reply_to_tweet_id: '7001' } } },
      { method: 'POST', path: '/dm_conversations/with/9/messages', body: { text: 'Hello' } },
    ])
    x.state.refuses = 1
    await forge.executeConnector('x', 'post_tweet', { text: 'again' }, 's')
    expect(await forge.decideDraft({ id: drafts.at(-1)?.id ?? '', decision: 'approve' })).toMatchObject({ status: 'failed', resultOutput: 'X said no (403): You are not allowed to create a Tweet with duplicate content.' })
  })

  it('reads mentions and messages, and renews the sign-in by itself', async () => {
    await signIn()
    expect(await forge.executeConnector('x', 'list_mentions', {})).toMatchObject({ data: [{ id: '7001' }] })
    x.endToken()
    await forge.executeConnector('x', 'read_messages', { limit: 5 })
    // Each renewal key counts once, so the new one has to be kept.
    x.endToken()
    await forge.executeConnector('x', 'search_recent', { query: 'coffee truck' })
    expect(x.calls.map(({ path }) => path)).toEqual(['/users/42/mentions', '/dm_events', '/tweets/search/recent'])
    x.endAll()
    await expect(forge.executeConnector('x', 'list_mentions', {})).rejects.toThrow('The owner connects it again in the app under Connections, X.')
  })
})
