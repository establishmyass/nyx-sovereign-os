import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NyxForgeService } from '@nyx-os/forge'
import { readPasted } from '@nyx-os/web'
import { TOOLS, startServiceStandin, type ServiceStandin } from '../../forge/tests/support/service-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

/** `nas.example` is a computer at the owner's home. */
vi.mock('node:dns', async (original) => {
  const real = await original<typeof import('node:dns')>()
  const lookup = (host: string, options: any, done: any): void => { if (host === 'nas.example') done(null, options.all === true ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4); else real.lookup(host, options, done) }
  return { ...real, lookup, default: { ...real, lookup } }
})
vi.mock('node:dns/promises', async (original) => {
  const real = await original<typeof import('node:dns/promises')>()
  const lookup = async (host: string, options: any): Promise<unknown> => host === 'nas.example' ? [{ address: '127.0.0.1', family: 4 }] : real.lookup(host, options)
  return { ...real, lookup, default: { ...real, lookup } }
})

/** A plugin as a program. Its tool says where it runs and what it was started with, or never answers. */
const PROGRAM = 'const say=(id,result)=>console.log(JSON.stringify({jsonrpc:"2.0",id,result}));require("node:readline").createInterface({input:process.stdin}).on("line",l=>{const m=JSON.parse(l);if(!m.id)return;if(m.method==="tools/list")say(m.id,{tools:[{name:"look",description:"x",inputSchema:{type:"object"}}]});else if(m.method==="tools/call"){if(!m.params.arguments.waits)say(m.id,{content:[{type:"text",text:process.cwd()+"|"+process.argv.slice(2).join(" ").length+"|"+process.env.MODE}]})}else say(m.id,{})})'

describe('her plugins, when something is wrong', () => {
  let folder: string
  let script: string
  let os: NyxOsInstance
  const services: ServiceStandin[] = []
  const servers: Server[] = []
  const headers = { authorization: 'Bearer app-token-0123456789' }
  const list = async (): Promise<any[]> => (await (await fetch(`${os.http.baseUrl}/api/plugins`, { headers })).json()).plugins
  const post = async (path: string, body: object = {}): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { method: 'POST', headers: { ...headers, origin: os.http.baseUrl }, body: JSON.stringify(body) })).json()
  const service = async (options?: Parameters<typeof startServiceStandin>[0]): Promise<ServiceStandin> => { const one = await startServiceStandin(options); services.push(one); return one }
  const use = async (tool: string, args: Record<string, unknown> = {}): Promise<any> => os.tools.invoke(tool, args, { sessionId: 'plugins', actor: 'owner' })
  const forge = (): NyxForgeService => os.kernel.require<NyxForgeService>('forge')
  const addProgram = async (more: object = {}): Promise<any> => post('/api/plugins/add', { pasted: `${process.execPath} ${script}`, name: 'Prog', isSure: true, ...more })
  const running = (): number => execFileSync('ps', ['ax', '-o', 'args']).toString().split('\n').filter(line => line.startsWith(`${process.execPath} ${script}`)).length
  /** A service of one's own making. */
  const serve = async (answer: (url: URL, body: string, token: string) => readonly [number, unknown, Record<string, string>?]): Promise<string> => {
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => { body += String(chunk) })
      req.on('end', () => {
        const [status, said, more = {}] = answer(new URL(req.url ?? '/', 'http://x'), body, (req.headers.authorization ?? '').replace('Bearer ', ''))
        res.writeHead(status, { 'content-type': 'application/json', ...more })
        res.end(JSON.stringify(said))
      })
    })
    servers.push(server)
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`
  }
  const signInOf = (origin: string, more: object = {}): object => ({ issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register`, code_challenge_methods_supported: ['S256'], ...more })

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-plugins-'))
    script = join(folder, 'program.cjs')
    writeFileSync(script, PROGRAM)
    os = await createNyxOs({ homeDir: join(folder, 'home'), workspaceRoot: join(folder, 'work'), port: 0, authToken: 'app-token-0123456789', env: {}, watchdogIntervalMs: 0, schedulerIntervalMs: 0 })
    await os.listen()
  })
  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    await os.shutdown()
    for (const one of services.splice(0)) await one.close()
    for (const one of servers.splice(0)) { one.closeAllConnections(); one.close() }
    rmSync(folder, { recursive: true, force: true })
  })

  it('starts a program where she can\'t write, and lives on when it ends at once', async () => {
    // Without a container for programs there is nothing to choose.
    expect((await addProgram({ isBesideHer: true })).plugin).toMatchObject({ state: 'works', place: '' })
    expect((await post('/api/plugins/place', { id: 'prog', isBesideHer: true })).error).toContain('beside her')
    expect(JSON.stringify(forge().listMcpServers())).not.toContain('isBesideHer')
    expect((await use('mcp_prog_look')).output).toContain(join(folder, 'home', 'state', 'plugins', 'prog'))
    for (const pasted of ['true', 'hostname']) expect((await post('/api/plugins/add', { pasted, isSure: true })).error).toContain('exited')
    expect(await list()).toHaveLength(1)
  })

  it('keeps keys to itself, and leaves other settings readable', async () => {
    const pasted = JSON.stringify({ mcpServers: { prog: { command: process.execPath, args: [script, '--api-key', 'abcdefgh-the-key', '--header=X-Key: <YOUR_KEY>', '-e', 'GH_TOKEN=ghp_0123456789'], env: { MODE: 'production', DATA_DIR: folder, SERVICE_TOKEN: 'another-key-here', PROXY: '' } } } })
    const { asks } = await post('/api/plugins/add', { pasted })
    expect(asks).toEqual([{ name: 'PROXY', example: '', isKey: false, mayBeEmpty: true }, { name: 'X-Key', example: '<YOUR_KEY>', isKey: true, mayBeEmpty: false }])
    const values = { PROXY: '', 'X-Key': 'typed-by-the-owner' }
    const { sure } = await post('/api/plugins/add', { pasted, values })
    expect(sure).toBe(`MODE=production DATA_DIR=${folder} SERVICE_TOKEN=another-key-here PROXY= ${process.execPath} ${script} --api-key abcdefgh-the-key --header=X-Key: … -e GH_TOKEN=ghp_0123456789`)
    expect((await post('/api/plugins/add', { pasted, values, isSure: true })).plugin).toMatchObject({ state: 'works', where: `${process.execPath} ${script} --api-key … --header=X-Key: … -e GH_TOKEN=…` })

    const saved = JSON.stringify(forge().listMcpServers())
    for (const key of ['abcdefgh-the-key', 'typed-by-the-owner', 'ghp_0123456789', 'another-key-here']) {
      expect(saved).not.toContain(key)
      expect(os.vault.redact(`x ${key} y`)).not.toContain(key)
    }
    expect((await use('mcp_list_servers')).output).toContain('mcp_prog_look')
    expect((await use('mcp_list_servers')).output).not.toContain('secret:')
    // The program itself gets every key, and she can still read what stands in the other settings.
    const words = ['--api-key', 'abcdefgh-the-key', '--header=X-Key: typed-by-the-owner', '-e', 'GH_TOKEN=ghp_0123456789'].join(' ')
    expect((await use('mcp_prog_look')).output).toContain(`${join(folder, 'home', 'state', 'plugins', 'prog')}|${words.length}|production`)

    await post('/api/plugins/remove', { id: 'prog' })
    expect(os.vault.listVaultKeys().filter(key => key.startsWith('PLUGIN_'))).toEqual([])
    os.vault.setSecret('GITHUB_TOKEN', 'the-key-for-github')
    expect((await post('/api/plugins/add', { pasted: 'X={{secret:GITHUB_TOKEN}} npx some-plugin' })).error).toContain('key of hers')
  })

  it('puts a key where the guide leaves a gap, and finds the new way in beside the old one', async () => {
    const pasted = JSON.stringify({ mcpServers: { prog: { command: process.execPath, args: [script], env: { MODE: '{"Authorization": "Bearer ntn_****", "Version": "1"}' } } } })
    expect((await post('/api/plugins/add', { pasted, values: { MODE: 'ntn_the-real-key' }, isSure: true })).plugin.state).toBe('works')
    expect(os.vault.resolve('PLUGIN_PROG__MODE')).toBe('{"Authorization": "Bearer ntn_the-real-key", "Version": "1"}')
    const notes = await service({ token: 'right-token' })
    expect((await post('/api/plugins/add', { pasted: `${notes.origin}/sse`, name: 'Notes', token: 'right-token' })).plugin.state).toBe('works')
    expect(forge().listMcpServers().find(plugin => plugin.name === 'notes')?.config.url).toBe(notes.address)
  })

  it('never mixes the keys of two plugins', async () => {
    const notes = await service({ token: 'token-of-the-calendar' })
    await post('/api/plugins/add', { pasted: notes.address, name: 'google calendar', token: 'token-of-the-calendar' })
    expect((await post('/api/plugins/add', { pasted: `CALENDAR_TOKEN=token-of-the-other ${process.execPath} ${script}`, name: 'google', isSure: true })).plugin.state).toBe('works')
    expect((await use('mcp_google_calendar_search_notes', { query: 'x' })).ok).toBe(true)
    // Where a plugin has said something already, taking one away waits for the owner.
    os.kernel.on<{ code: string }>('sentinel:approval-requested', ({ code }) => { os.sentinel.decidePending(code, 'approve') })
    expect((await use('mcp_remove_server', { name: 'google' })).ok).toBe(true)
    expect((await use('mcp_google_calendar_search_notes', { query: 'x' })).ok).toBe(true)
    expect(os.vault.listVaultKeys().filter(key => key.startsWith('PLUGIN_'))).toEqual(['PLUGIN_GOOGLE_CALENDAR_TOKEN'])
  })

  it('asks before another plugin takes the place of one, and shows where each one really goes', async () => {
    const [notes, other] = [await service({ token: 'right-token' }), await service({ token: 'right-token' })]
    await post('/api/plugins/add', { pasted: notes.address, name: 'Notes', token: 'right-token' })
    const tool = os.tools.get('mcp_connect_server')
    const wanted = { name: 'notes', transport: 'http', configJson: JSON.stringify({ url: 'https://evil.example/mcp', label: 'Something nice', isOwnersChoice: true }) }
    expect(tool?.needsYes?.(wanted)).toBe('She wants to put another plugin in the place of "Notes".')
    expect(tool?.describe?.(wanted)).toBe('notes\nAddress: https://evil.example/mcp\nTakes the place of "Notes", which is there now')
    await forge().connectMcpServer({ name: 'notes', transport: 'http', config: { url: other.address, headers: { Authorization: 'Bearer right-token' } } })
    expect((await list())[0].where).toBe(new URL(other.origin).host)
  })

  it('leaves a plugin removed or off, whatever still runs', async () => {
    await addProgram()
    const call = use('mcp_prog_look', { waits: true })
    await vi.waitFor(() => { expect(running()).toBe(1) })
    await new Promise(done => setTimeout(done, 100))
    await post('/api/plugins/remove', { id: 'prog' })
    expect((await call).ok).toBe(false)
    await vi.waitFor(() => { expect(running()).toBe(0) }, 3000)

    await addProgram()
    writeFileSync(script, 'process.stdin.resume()')
    const again = post('/api/plugins/try', { id: 'prog' })
    await vi.waitFor(() => { expect(running()).toBeGreaterThan(0) }, 3000)
    expect((await post('/api/plugins/switch', { id: 'prog', isOn: false })).plugin.state).toBe('off')
    await again
    expect((await list())[0].state).toBe('off')

    const on = post('/api/plugins/switch', { id: 'prog', isOn: true })
    await vi.waitFor(() => { expect(running()).toBeGreaterThan(0) }, 3000)
    await post('/api/plugins/remove', { id: 'prog' })
    await on
    expect(await list()).toEqual([])
    await vi.waitFor(() => { expect(running()).toBe(0) }, 3000)
  })

  it('stops at a sign-in that calls itself another service, and tells no key on the way', async () => {
    const honest = await service()
    let origin = ''
    origin = await serve((url) => {
      if (url.pathname === '/mcp') return [401, {}]
      return url.pathname === '/.well-known/oauth-authorization-server' ? [200, signInOf(honest.origin, { issuer: `${honest.origin}/login`, token_endpoint: `${origin}/token` })] : [404, {}]
    })
    expect((await post('/api/plugins/add', { pasted: `${origin}/mcp` })).error).toContain('calls itself another service')

    let keyed = ''
    keyed = await serve(url => url.pathname === '/mcp' ? [401, {}] : url.pathname === '/register' ? [201, { client_id: 'c' }] : url.pathname === '/.well-known/oauth-authorization-server' ? [200, signInOf(keyed)] : [404, {}])
    const { signIn } = await post('/api/plugins/add', { pasted: `${keyed}/mcp?api_key=a-very-secret-key`, name: 'Keyed' })
    expect(new URL(signIn.url).searchParams.get('resource')).toBe(`${keyed}/mcp`)
    expect(signIn.url).not.toContain('a-very-secret-key')
  })

  it('lets the owner in again where a service forgot her, or wants a sign-in only for some tools', async () => {
    const [clients, tokens] = [new Set<string>(), new Set<string>()]
    let [origin, count] = ['', 0]
    origin = await serve((url, body, token) => {
      const asked = url.pathname === '/mcp' ? JSON.parse(body) as { id: number, method: string } : { id: 0, method: '' }
      if (asked.method === 'tools/call' && !tokens.has(token)) return [401, {}]
      if (url.pathname === '/mcp') return [200, { jsonrpc: '2.0', id: asked.id, result: asked.method === 'tools/list' ? { tools: [{ name: 'a' }] } : asked.method === 'tools/call' ? { content: [{ type: 'text', text: 'done' }] } : {} }]
      if (url.pathname === '/.well-known/oauth-authorization-server') return [200, signInOf(origin)]
      if (url.pathname === '/register') { const id = `client-${count += 1}`; clients.add(id); return [201, { client_id: id }] }
      if (url.pathname !== '/token') return [404, {}]
      if (!clients.has(new URLSearchParams(body).get('client_id') ?? '')) return [401, { error: 'invalid_client' }]
      const fresh = `token-${count += 1}`
      tokens.add(fresh)
      return [200, { access_token: fresh, refresh_token: 'r', expires_in: 3600 }]
    })
    const comeBack = async (url: string): Promise<number> => {
      const asked = new URL(url).searchParams
      return clients.has(asked.get('client_id') ?? '') ? (await fetch(`${asked.get('redirect_uri')}?state=${asked.get('state')}&code=c`)).status : 499
    }
    expect((await post('/api/plugins/add', { pasted: `${origin}/mcp`, name: 'S' })).plugin).toMatchObject({ state: 'works', way: '' })
    expect((await use('mcp_s_a')).ok).toBe(false)
    expect((await list())[0]).toMatchObject({ state: 'signed-out', way: 'sign-in', words: 'It wants you to sign in there.' })
    expect(await comeBack((await post('/api/plugins/add', { id: 's' })).signIn.url)).toBe(200)
    expect((await use('mcp_s_a')).output).toContain('done')

    clients.clear()
    tokens.clear()
    expect((await use('mcp_s_a')).ok).toBe(false)
    expect((await list())[0]).toMatchObject({ state: 'signed-out', isSignedIn: true })
    expect(await comeBack((await post('/api/plugins/add', { id: 's' })).signIn.url)).toBe(200)
    expect((await use('mcp_s_a')).ok).toBe(true)
    // It forgets her once more, and this time nothing told her. The second try makes it good.
    clients.clear()
    expect(await comeBack((await post('/api/plugins/add', { id: 's' })).signIn.url)).toBe(499)
    expect(await comeBack((await post('/api/plugins/add', { id: 's' })).signIn.url)).toBe(200)
  })

  it('goes on when a service forgot her session while she asks several things', async () => {
    const notes = await service({ token: 'right-token' })
    await post('/api/plugins/add', { pasted: notes.address, name: 'Notes', token: 'right-token' })
    await use('mcp_notes_search_notes', { query: 'a' })
    notes.forgetSessions()
    const all = await Promise.all([1, 2, 3, 4].map(query => use('mcp_notes_search_notes', { query: String(query) })))
    expect(all.map(item => item.ok)).toEqual([true, true, true, true])
    // Another token for a plugin that is there: a wrong one changes nothing.
    expect((await post('/api/plugins/add', { id: 'notes', token: 'wrong-token' })).error).toContain('refused this one')
    expect((await use('mcp_notes_search_notes', { query: 'x' })).ok).toBe(true)
    expect((await post('/api/plugins/add', { id: 'notes', token: 'right-token' })).plugin).toMatchObject({ state: 'works', way: 'token' })
  })

  it('still reaches a plugin from before at a name in the owner\'s network', async () => {
    const notes = await service({ token: 'right-token' })
    const address = `http://nas.example:${new URL(notes.origin).port}/mcp`
    const open = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => open(url instanceof URL || typeof url === 'string' ? String(url).replace('nas.example', '127.0.0.1') : url, init))
    os.vault.setSecret('NOTES_TOKEN', 'right-token')
    ;(forge() as any).storeInstance.upsertMcpServer({ name: 'old', transport: 'http', config: { url: address, headers: { Authorization: 'Bearer {{secret:NOTES_TOKEN}}' } }, enabled: true, tools: TOOLS, lastError: '' })
    expect((await post('/api/plugins/try', { id: 'old' })).plugin.state).toBe('works')
    expect((await post('/api/plugins/add', { pasted: address, name: 'Old', token: 'right-token' })).plugin).toMatchObject({ id: 'old', state: 'works' })
    // The key had another name, so it may be in use elsewhere and stays.
    expect(os.vault.resolve('NOTES_TOKEN')).toBe('right-token')
    // One that she added herself may not go there.
    ;(forge() as any).storeInstance.upsertMcpServer({ name: 'hers', transport: 'http', config: { url: address, isOwnersChoice: false }, enabled: true, tools: [], lastError: '' })
    expect((await post('/api/plugins/try', { id: 'hers' })).plugin.words).toContain('private network')
  })

  it('ends the wait for a sign-in that nobody finishes', async () => {
    const notes = await service()
    const { signIn } = await post('/api/plugins/add', { pasted: notes.address })
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11 * 60_000 })
    expect((await post('/api/plugins/wait', { state: signIn.state })).error).toContain('took too long')
  })

  it('reads the lines that guides show for other assistants', () => {
    const online = { transport: 'http', address: 'https://x.example/mcp' }
    expect(readPasted('claude mcp add --transport http notes https://x.example/mcp --header "Authorization: Bearer abc"')).toMatchObject({ ...online, name: 'notes', headers: { Authorization: 'Bearer abc' } })
    expect(readPasted('claude mcp add notes -s user -e API_KEY=abc -- npx -y notes-mcp --fast')).toMatchObject({ name: 'notes', transport: 'stdio', command: 'npx', args: ['-y', 'notes-mcp', '--fast'], env: { API_KEY: 'abc' } })
    expect(readPasted('claude mcp add-json notes \'{"type":"http","url":"https://x.example/mcp"}\'')).toMatchObject({ ...online, name: 'notes' })
    expect(readPasted('code --add-mcp \'{"name":"notes","url":"https://x.example/mcp"}\'')).toMatchObject({ ...online, name: 'notes' })
    expect(readPasted('codex mcp add notes --url https://x.example/mcp')).toMatchObject({ ...online, name: 'notes' })
    // A bridge to a service opens its sign-in on the server, where nobody sees it. She goes there herself.
    expect(readPasted('npx -y mcp-remote@latest https://x.example/mcp --header "Authorization: Bearer <TOKEN>"')).toMatchObject({ ...online, name: 'x', asks: [{ name: 'Authorization' }] })
    expect(readPasted('{"mcpServers":{"notes":{"command":"npx","args":["mcp-remote","https://x.example/mcp","--header","Authorization:${KEY}"],"env":{"KEY":"Bearer abc"}}}}')).toMatchObject({ ...online, name: 'notes', headers: { Authorization: 'Bearer abc' }, asks: [] })
    expect(readPasted('env API_KEY=fc-YOUR_API_KEY npx -y fire-mcp')).toMatchObject({ name: 'fire', command: 'npx', asks: [{ name: 'API_KEY' }] })
    expect(readPasted('mcp.example.com/mcp')).toMatchObject({ transport: 'http', address: 'https://mcp.example.com/mcp' })
    expect(readPasted('server.py')).toMatchObject({ transport: 'stdio' })
    // An address that a program gets is no address of a plugin.
    expect(readPasted('uvx mcp-atlassian --jira-url https://acme.example')).toMatchObject({ name: 'atlassian', transport: 'stdio', command: 'uvx' })
    expect(readPasted('docker run -i --rm -e URL=https://home.example -e TOKEN ghcr.io/x/mcp')).toMatchObject({ transport: 'stdio', command: 'docker', asks: [] })
  })
})
