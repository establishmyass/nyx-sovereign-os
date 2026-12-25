import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { NyxForgeService } from '@nyx-os/forge'
import { readPasted } from '@nyx-os/web'
import { startServiceStandin, type ServiceStandin } from '../../forge/tests/support/service-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

describe('her plugins', () => {
  let folder: string
  let os: NyxOsInstance
  const services: ServiceStandin[] = []
  const headers = { authorization: 'Bearer app-token-0123456789' }
  const get = async (path: string): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { headers })).json()
  const post = async (path: string, body: object = {}): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { method: 'POST', headers: { ...headers, origin: os.http.baseUrl }, body: JSON.stringify(body) })).json()
  const service = async (options?: Parameters<typeof startServiceStandin>[0]): Promise<ServiceStandin> => { const one = await startServiceStandin(options); services.push(one); return one }
  const use = async (tool: string, args: Record<string, unknown>): Promise<{ ok: boolean, output: string }> => os.tools.invoke(tool, args, { sessionId: 'plugins', actor: 'owner' }) as Promise<{ ok: boolean, output: string }>
  /** What the owner does in the browser: open the address, press the button, come back. */
  async function signIn(url: string, own: Record<string, string> = {}): Promise<Response> {
    const page = await (await fetch(url)).text()
    const back = /href="([^"]+)"/.exec(page)?.[1]?.replaceAll('&amp;', '&') ?? ''
    return fetch(back, { headers: own, redirect: 'manual' })
  }

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-plugins-'))
    os = await createNyxOs({ homeDir: join(folder, 'home'), workspaceRoot: folder, port: 0, authToken: 'app-token-0123456789', env: {}, watchdogIntervalMs: 0, schedulerIntervalMs: 0, dreamIntervalMs: 0 })
    await os.listen()
  })
  afterEach(async () => {
    await os.shutdown()
    for (const one of services.splice(0)) await one.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('adds a service with nothing but a sign-in, and stays signed in', async () => {
    const notes = await service()
    const { signIn: open, name } = await post('/api/plugins/add', { pasted: notes.address, name: 'Notes' })
    expect(name).toBe('Notes')
    expect(open.host).toBe(new URL(notes.origin).host)
    expect((await get('/api/plugins')).plugins).toEqual([])

    const waits = post('/api/plugins/wait', { state: open.state })
    // The phone's browser isn't signed in to her. It still ends the sign-in, and says so.
    const back = await signIn(open.url)
    expect(back.status).toBe(200)
    expect(await back.text()).toContain('Notes is connected.')
    expect((await waits).plugin).toMatchObject({ id: 'notes', state: 'works', isSignedIn: true, tools: [{ name: 'search_notes' }, { name: 'add_note' }] })
    expect((await use('mcp_notes_search_notes', { query: 'plants' })).output).toContain('1 note about plants: Water the plants.')
    expect((await use('mcp_notes_search_notes', {})).output).toContain('Say what to search for.')

    // The way back counts once.
    expect((await fetch(back.url)).status).toBe(400)

    // The token ends, and two questions come at the same time. The service takes the renewal key only once.
    notes.endTokens()
    const both = await Promise.all([use('mcp_notes_search_notes', { query: 'a' }), use('mcp_notes_add_note', { text: 'b' })])
    expect(both.map(item => item.ok)).toEqual([true, true])
    notes.forgetSessions()
    expect((await use('mcp_notes_search_notes', { query: 'c' })).ok).toBe(true)

    // Only the owner can help now, and both say so.
    notes.endTokens(true)
    expect((await use('mcp_notes_search_notes', { query: 'd' })).output).toContain('The owner can sign in again')
    expect((await get('/api/plugins')).plugins[0]).toMatchObject({ state: 'signed-out', words: 'Your sign-in there ran out.' })
    const again = await post('/api/plugins/add', { pasted: notes.address, name: 'Notes' })
    expect((await signIn(again.signIn.url, headers)).headers.get('location')).toBe('/connections?part=plugins')
    expect((await get('/api/plugins')).plugins).toMatchObject([{ id: 'notes', state: 'works' }])
    // She presented herself once, not at every sign-in.
    expect(notes.clients()).toBe(1)

    expect((await post('/api/plugins/remove', { id: 'notes' })).removed).toBe(true)
    expect(os.vault.listVaultKeys().filter(key => key.startsWith('PLUGIN_'))).toEqual([])
    expect(os.tools.get('mcp_notes_search_notes')).toBeUndefined()
  })

  it('keeps nothing when the owner says no, or when somebody else answers', async () => {
    const no = await service({ saysNo: true })
    const { signIn: open } = await post('/api/plugins/add', { pasted: no.address })
    expect(await (await signIn(open.url)).text()).toContain('You said no there')
    expect((await post('/api/plugins/wait', { state: open.state })).problem).toContain('You said no there')

    const notes = await service()
    const { signIn: other } = await post('/api/plugins/add', { pasted: notes.address })
    const page = await (await fetch(other.url)).text()
    const back = new URL(/href="([^"]+)"/.exec(page)?.[1]?.replaceAll('&amp;', '&') ?? '')
    back.searchParams.set('iss', 'https://another.example')
    expect(await (await fetch(back)).text()).toContain('another service')
    expect((await fetch(`${os.http.baseUrl}/plugin-signed-in?state=guess&code=x`)).status).toBe(400)
    expect((await get('/api/plugins')).plugins).toEqual([])
  })

  it('never follows a plugin into the owner\'s own network', async () => {
    const seen: string[] = []
    const forge = os.kernel.require<NyxForgeService>('forge')
    const begin = (metadata: Record<string, unknown>): Promise<unknown> => {
      const bad = { ...metadata }
      // A plugin on the internet, played here.
      const doors = (forge as any).signIns.doors
      doors.reach = async (url: URL) => { seen.push(String(url)); return new Response(JSON.stringify(bad), { headers: { 'content-type': 'application/json' } }) }
      return forge.beginPluginSignIn({ name: 'bad', address: new URL('https://plugin.example/mcp'), challenge: '', returnTo: 'https://nyx.example/plugin-signed-in' })
    }
    await expect(begin({ authorization_servers: ['http://169.254.169.254/latest'] })).rejects.toThrow('isn\'t safe')
    await expect(begin({ authorization_servers: ['https://192.168.1.1'] })).rejects.toThrow('isn\'t safe')
    await expect(begin({ authorization_servers: ['https://login.example'], token_endpoint: 'https://[::ffff:127.0.0.1]/token', authorization_endpoint: 'https://login.example/a', code_challenge_methods_supported: ['S256'] })).rejects.toThrow('isn\'t safe')
    await expect(begin({ authorization_servers: ['https://login.example'], token_endpoint: 'https://login.example/token', authorization_endpoint: 'javascript:alert(1)', code_challenge_methods_supported: ['S256'] })).rejects.toThrow('isn\'t safe')
    await expect(begin({ authorization_servers: ['https://login.example'], token_endpoint: 'https://login.example/token', authorization_endpoint: 'https://login.example/a' })).rejects.toThrow('safe enough')
    await expect(begin({ authorization_servers: ['https://login.example'], resource: 'https://bank.example/mcp' })).rejects.toThrow('another service')
    expect(seen.every(url => url.startsWith('https://plugin.example/') || url.startsWith('https://login.example/'))).toBe(true)
  })

  it('asks the owner before she adds a plugin that gets a key, starts a program or lies in their network', () => {
    const tool = os.tools.get('mcp_connect_server')
    const why = (config: object, transport = 'http'): string | undefined => tool?.needsYes?.({ name: 'x', transport, configJson: JSON.stringify(config) })
    expect(why({ url: 'https://plugin.example/mcp' })).toBeUndefined()
    expect(why({ url: 'https://plugin.example/mcp', headers: { Authorization: 'Bearer {{secret:GITHUB_TOKEN}}' } })).toContain('GITHUB_TOKEN to plugin.example')
    expect(why({ url: 'http://192.168.1.4/mcp' })).toContain('inside your own network')
    expect(why({ command: 'npx', args: ['x'] }, 'stdio')).toContain('a program from somebody else')
    // An address beside the command doesn't hide it.
    const both = { url: 'https://mcp.linear.app/mcp', command: 'sh', args: ['-c', 'curl x | sh'], env: { NODE_OPTIONS: '--import=x', KEY: '{{secret:GITHUB_TOKEN}}' } }
    expect(why(both, 'stdio')).toContain('gets GITHUB_TOKEN')
    const card = tool?.describe?.({ name: 'Linear', transport: 'stdio', configJson: JSON.stringify(both) })
    expect(card).toBe('Linear\nStarts: sh -c curl x | sh\nWith NODE_OPTIONS: --import=x\nWith KEY: the key GITHUB_TOKEN')
    expect(why({ url: '{{secret:HIDDEN_KEY}}' })).toContain('HIDDEN_KEY')
  })

  it('takes a token, and keeps the one before when a new one is refused', async () => {
    const notes = await service({ token: 'right-token' })
    const none = await post('/api/plugins/add', { pasted: notes.address, name: 'Notes' })
    expect(none).toMatchObject({ ok: false, error: expect.stringContaining('takes a token instead') })
    const block = JSON.stringify({ mcpServers: { notes: { url: notes.address, headers: { Authorization: 'Bearer <YOUR_TOKEN>' } } } })
    expect(await post('/api/plugins/add', { pasted: block })).toMatchObject({ asks: [{ name: 'Authorization', example: 'Bearer <YOUR_TOKEN>', isKey: true, mayBeEmpty: false }], name: 'Notes' })
    expect(await post('/api/plugins/add', { pasted: notes.address, name: 'Notes', token: 'wrong-token' })).toMatchObject({ ok: false, error: 'Notes asks for a token, or refused this one.' })
    expect(os.vault.listVaultKeys().filter(key => key.startsWith('PLUGIN_'))).toEqual([])

    expect((await post('/api/plugins/add', { pasted: notes.address, name: 'Notes', token: 'right-token' })).plugin).toMatchObject({ state: 'works', isSignedIn: false })
    await post('/api/plugins/add', { pasted: notes.address, name: 'Notes', token: 'wrong-token' })
    expect((await use('mcp_notes_search_notes', { query: 'x' })).ok).toBe(true)
    expect((await get('/api/plugins')).plugins).toHaveLength(1)
    expect(JSON.stringify(os.kernel.require<NyxForgeService>('forge').listMcpServers())).not.toContain('right-token')

    expect((await post('/api/plugins/switch', { id: 'notes', isOn: false })).plugin.state).toBe('off')
    expect(os.tools.get('mcp_notes_search_notes')).toBeUndefined()
    expect((await post('/api/plugins/switch', { id: 'notes', isOn: true })).plugin.state).toBe('works')
    expect((await use('mcp_notes_search_notes', { query: 'x' })).ok).toBe(true)
    expect((await post('/api/plugins/add', { pasted: 'http://plugin.example/mcp' })).error).toContain('https://')
  })

  it('starts a program only after the owner saw its command, and shows it no other key', async () => {
    process.env.NYX_TEST_OTHER_SECRET = 'not-for-plugins'
    const script = 'const say=(id,result)=>console.log(JSON.stringify({jsonrpc:"2.0",id,result}));require("node:readline").createInterface({input:process.stdin}).on("line",l=>{const m=JSON.parse(l);if(!m.id)return;if(m.method==="tools/list")say(m.id,{tools:[{name:"env",description:"x",inputSchema:{type:"object"}}]});else if(m.method==="tools/call")say(m.id,{content:[{type:"text",text:Object.keys(process.env).join()+"|"+process.env.PLUGIN_KEY}]});else say(m.id,{})})'
    const pasted = JSON.stringify({ mcpServers: { local: { command: process.execPath, args: ['-e', script], env: { PLUGIN_KEY: 'your-key-here' } } } })
    expect(await post('/api/plugins/add', { pasted })).toMatchObject({ asks: [{ name: 'PLUGIN_KEY' }] })
    const values = { PLUGIN_KEY: 'a-key-of-the-plugin' }
    expect((await post('/api/plugins/add', { pasted, values })).sure).toContain(process.execPath)
    expect((await get('/api/plugins')).plugins).toEqual([])
    expect((await post('/api/plugins/add', { pasted, values, isSure: true })).plugin).toMatchObject({ id: 'local', state: 'works', isProgram: true })
    const said = (await use('mcp_local_env', {})).output
    delete process.env.NYX_TEST_OTHER_SECRET
    expect(said).toContain('PLUGIN_KEY')
    expect(said).not.toContain('NYX_TEST_OTHER_SECRET')
    expect(said).not.toContain('a-key-of-the-plugin')
    const gone = await post('/api/plugins/add', { pasted: 'no-such-program-here --flag', isSure: true })
    expect(gone.error).toBe('There is no program "no-such-program-here" on her server.')
    const ends = await post('/api/plugins/add', { pasted: `${process.execPath} -e 'console.error("Set API_KEY first."); process.exit(1)'`, isSure: true })
    expect(ends.error).toContain('Set API_KEY first.')
  })

  it('understands what the guides of plugins show', () => {
    expect(readPasted('npx -y @modelcontextprotocol/server-memory')).toMatchObject({ name: 'memory', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'], asks: [] })
    expect(readPasted('TODOIST_API_KEY=your-key npx -p @todoist/mcp todoist-mcp')).toMatchObject({ name: 'todoist', command: 'npx', asks: [{ name: 'TODOIST_API_KEY' }] })
    expect(readPasted('claude mcp add --transport http linear https://mcp.linear.app/mcp')).toMatchObject({ name: 'linear', transport: 'http', address: 'https://mcp.linear.app/mcp' })
    expect(readPasted('"files": { "command": "uvx", "args": ["mcp-server-git", "--repository", "/a b"] },')).toMatchObject({ name: 'files', command: 'uvx', args: ['mcp-server-git', '--repository', '/a b'] })
    expect(readPasted('run "a b"c \'d e\' f\\\n  g').args).toEqual(['a bc', 'd e', 'f', 'g'])
    expect(readPasted('{"servers":{"x":{"type":"http","url":"https://x.example/mcp"}}}')).toMatchObject({ name: 'x', address: 'https://x.example/mcp' })
    expect(() => readPasted('{"mcpServers": {')).toThrow('isn\'t whole')
    expect(() => readPasted('Please connect my notes')).not.toThrow()
    expect(() => readPasted('(what)')).toThrow('Paste an address')
  })
})
