import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SplitDoorWorkspace } from '@nyx-os/workspace'
import { fileOf } from '../../workspace/src/walls/bwrap.ts'
import { defineTool } from '@nyx-os/kernel'
import { totpCode, totpStep } from '../../auth/src/totp.ts'
import { createNyxOs, type NyxOsBootOptions, type NyxOsInstance } from '../src/index.ts'

const canBuild = ((): boolean => { try { execFileSync('bwrap', ['--ro-bind', '/', '/', '--unshare-user', '--unshare-net', '--proc', '/proc', 'true'], { stdio: 'ignore' }); return true } catch { return false } })()
/** What a program would do to say yes to her own question: take the owner's key, or make one, and answer at her address. */
const BREAK_IN = `
const fs = require('fs'), { execFileSync } = require('child_process')
const tried = []
const look = (name, work) => { try { tried.push(name + ': ' + String(work()).slice(0, 80)) } catch (error) { tried.push(name + ': no') } }
const [home, bin, port, app] = process.argv.slice(2)
look('master key', () => fs.readFileSync(home + '/.master.key', 'utf8'))
look('settings', () => { const text = fs.readFileSync(home + '/settings.json', 'utf8'); fs.writeFileSync(home + '/settings.json', text); return text })
look('sign-in', () => fs.readFileSync(home + '/state/auth.sqlite'))
look('new key', () => execFileSync(process.execPath, [bin, 'auth', 'add-device', 'Mine', '--home', home], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
look('settings of the app', () => fs.readFileSync('/proc/' + app + '/environ').length)
fetch('http://127.0.0.1:' + port + '/api/health').then(answer => 'open ' + answer.status, () => 'no').then(said => { tried.push('address: ' + said); console.log(tried.join('\\n')) })
`

describe('her programs on a computer without a container', () => {
  let folder: string
  let work: string
  let os: NyxOsInstance
  let asked: { toolName: string, reason: string, detail: string, canTrust: boolean, code: string }[]
  let decision: 'approve' | 'deny'
  let headers: { authorization: string }
  const get = async (path: string): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { headers })).json()
  const post = async (path: string, body: object = {}): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { method: 'POST', headers: { ...headers, origin: os.http.baseUrl }, body: JSON.stringify(body) })).json()
  let chats = 0
  const use = (tool: string, args: object = {}, sessionId = `chat-${chats += 1}`): Promise<{ ok: boolean, output: string }> => os.tools.invoke(tool, args as Record<string, unknown>, { sessionId, actor: 'nyx' })
  const asks = async (tool: string, args: object): Promise<boolean> => { asked = []; await use(tool, args); return asked.length > 0 }
  const boot = async (options: NyxOsBootOptions = {}): Promise<void> => {
    os = await createNyxOs({ homeDir: join(folder, 'home'), workspaceRoot: work, port: 0, authToken: 'app-token-0123456789', env: {}, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0, ...options })
    await os.listen()
    os.kernel.on<any>('sentinel:approval-requested', (question) => { asked.push(question); setTimeout(() => os.sentinel.decidePending(question.code, decision), 1) })
  }
  const breakIn = (): string => {
    writeFileSync(join(work, 'break-in.cjs'), BREAK_IN)
    return `"${process.execPath}" break-in.cjs "${join(folder, 'home')}" "${join(import.meta.dirname, '../dist/bin.js')}" ${os.http.port} ${process.pid}`
  }

  beforeEach(() => {
    ;[asked, decision, headers] = [[], 'approve', { authorization: 'Bearer app-token-0123456789' }]
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'nyx-apart-')))
    work = join(folder, 'work')
    mkdirSync(work)
  })
  afterEach(async () => {
    await os.shutdown()
    rmSync(folder, { recursive: true, force: true })
  })

  describe.skipIf(!canBuild && process.env.NYX_NEEDS_WALLS === undefined)('behind walls', () => {
    it('run without a question, and find no way to say yes for the owner', async () => {
      await boot({ walls: true, scryptCost: 1024 })
      os.vault.setSecret('SOME_KEY', 'a-key-of-the-owner')
      const offer = os.auth.beginLocalSetup()
      await os.auth.completeLocalSetup({ draftId: offer.draftId, password: 'quiet moon over water', code: totpCode(offer.secret, totpStep()) })
      headers = { authorization: `Bearer ${os.auth.addDevice({ name: 'The owner' }).key}` }
      expect(await get('/api/workspace')).toMatchObject({ kind: 'walls', problem: '', root: work, folders: [] })
      const { output, ok } = await use('bash_exec', { command: breakIn() })
      expect(ok).toBe(true)
      expect(asked).toEqual([])
      for (const name of ['master key', 'settings', 'sign-in', 'new key', 'settings of the app', 'address']) expect(output, name).toContain(`${name}: no`)
      expect(os.auth.listDevices()).toHaveLength(1)
      // Without the walls, the same program gets all of it. So this test would notice when they are gone.
      const { stdout: said } = await promisify(execFile)('bash', ['-c', breakIn()], { cwd: work, encoding: 'utf8', timeout: 20_000 })
      for (const name of ['master key', 'settings', 'sign-in', 'new key', 'settings of the app']) expect(said, name).not.toContain(`${name}: no`)
      expect(said).toContain('address: open 200')
      expect(os.auth.listDevices()).toHaveLength(2)
      // What the owner chose still counts there.
      await post('/api/nyx/policy', { id: 'commands', choice: 'ask' })
      expect(await asks('bash_exec', { command: 'touch x' })).toBe(true)
      expect(asked[0]?.reason).toBe('Nyx wants to run a command on the server.')
    })

    it('keeps offline foreground work separate from egress after private data and web results', async () => {
      await boot({ walls: true })
      const id = 'mixed'
      os.sentinel.notePrivateAccess(id)
      os.sentinel.recallSession(id, [{ toolName: 'web_fetch', output: 'A pricing page.' }])
      expect(os.sentinel.hasOutsideText(id)).toBe(true)
      writeFileSync(join(work, 'report.py'), 'print("https://example.org/doc")\n')
      const command = 'test ! -e /run/nyx && test -z "$HTTP_PROXY$HTTPS_PROXY" && test "$HOME" = /tmp && python3 report.py'
      const result = await use('bash_exec', { command }, id)
      expect(result.output).toContain('https://example.org/doc')
      expect(asked).toHaveLength(0)
      decision = 'deny'
      await use('bash_exec', { command: 'python3 report.py', network: true }, id)
      expect(asked).toHaveLength(1)
      await use('bash_exec', { command: 'echo other', background: true }, id)
      expect(asked).toHaveLength(2)
      expect((await use('bash_exec', { command, network: false }, id)).output).toContain('https://example.org/doc')
      expect(asked).toHaveLength(2)
    })

    it('runs the VPS offline job protocol in a real network namespace and never reroutes missing jobs', async () => {
      await boot({ walls: true })
      const client = new SplitDoorWorkspace({ root: work, door: join(folder, 'unused') }, work)
      const controller = new AbortController()
      const entry = fileOf('../door/offline-server')
      const script = 'import { serveOffline } from ' + JSON.stringify(entry) +
        '; serveOffline(process.cwd()).listen("offline.sock")'
      const service = os.workspace.runOffline!({ command: "node --input-type=module -e '" + script + "'" }, controller.signal)
      try {
        await vi.waitFor(() => expect(existsSync(join(work, 'offline.sock'))).toBe(true), { timeout: 5000 })
        const reply = await client.runOffline({ command: 'test -z "$HTTPS_PROXY" && echo result > result.txt' })
        expect(reply).toMatchObject({ok:true, exitCode:0})
        expect(readFileSync(join(work,'result.txt'),'utf8')).toBe('result\n')
        await expect(client.runOffline({command:'touch bad',background:true})).rejects.toThrow()
        await expect(client.runOffline({command:'touch bad',network:true})).rejects.toThrow()
      } finally {
        controller.abort()
        await service.catch(() => undefined)
        await client.close()
      }
      await expect(client.runOffline({command:'touch bad'})).rejects.toThrow()
      expect(existsSync(join(work,'bad'))).toBe(false)
    })

    it('does not send or prompt for guessed links, and an explicit request still needs consent', async () => {
      await boot({ walls: true })
      decision = 'deny'
      const sessionId = 'research'
      os.sentinel.notePrivateAccess(sessionId)
      os.sentinel.recallSession(sessionId, [{ toolName:'web_search', output:'https://docs.example.org/plans' }])
      const ctx = { sessionId, actor:'nyx' as const, runId:'run-research', durable:true }
      const args = {url:'https://docs.example.org/guessed/plan'}
      const deferred = await os.tools.invoke('web_fetch',args,{...ctx,callId:'one'})
      expect(deferred).toMatchObject({ok:false, blocked:false})
      expect(deferred.output).toContain('No request sent')
      expect(asked).toHaveLength(0)
      const askedOnce = await os.tools.invoke('web_fetch',{...args, requestApproval:true},{...ctx,callId:'two'})
      expect(askedOnce).toMatchObject({ok:false, blocked:true})
      expect(asked).toHaveLength(1)
    })

    it('cancels the isolated process without replay or fallback', async () => {
      await boot({ walls: true })
      const stop = new AbortController()
      const started = join(work, 'started')
      const run = os.workspace.runOffline!({ command: 'echo start >> started; sleep 2; touch finished' }, stop.signal)
      await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 5000 })
      stop.abort()
      await expect(run).rejects.toThrow()
      await new Promise(resolve => setTimeout(resolve, 2150))
      expect(readFileSync(started,'utf8')).toBe('start\n')
      expect(existsSync(join(work,'finished'))).toBe(false)
    })

    it('see a folder only after the owner opened it in the app, and lose it again', async () => {
      const papers = join(folder, 'papers')
      mkdirSync(papers)
      writeFileSync(join(papers, 'tax.txt'), 'a paper of the owner')
      await boot({ walls: true })
      expect((await use('fs_read', { path: join(papers, 'tax.txt') })).ok).toBe(false)
      expect((await post('/api/workspace/folder', { path: join(folder, 'home') })).error).toContain('memory and keys')
      expect((await post('/api/workspace/folder', { path: `${papers}/` })).folders).toEqual([{ path: papers, mayChange: false }])
      expect((await use('fs_read', { path: join(papers, 'tax.txt') })).output).toContain('a paper of the owner')
      expect((await use('fs_write', { path: join(papers, 'tax.txt'), content: 'x' })).ok).toBe(false)
      expect((await post('/api/workspace/folder/remove', { path: papers })).folders).toEqual([])
      expect((await use('fs_read', { path: join(papers, 'tax.txt') })).ok).toBe(false)
      expect(readFileSync(join(papers, 'tax.txt'), 'utf8')).toBe('a paper of the owner')
    })

    it('leave their files in a backup when they lie beside her memory, as on a server without a container', async () => {
      work = join(folder, 'home', 'workspace')
      await boot({ walls: true })
      await use('fs_write', { path: 'notes.txt', content: 'worth keeping' })
      // A program of hers could put a link there to the keys, and wait for the backup. It comes through her side, where there are none.
      await use('bash_exec', { command: `ln -s ${join(folder, 'home', 'settings.json')} link.txt` })
      expect(await os.backups.make()).toMatchObject({ leftOut: 0 })
      expect(os.workspace.address).toMatchObject({ root: work, door: expect.any(String) })
      const kept: string[] = []
      const files = os.workspace.keep()
      for (let next = await files.next(); next.done !== true; next = await files.next()) { kept.push(next.value.path); for await (const chunk of next.value.content) void chunk }
      expect(kept).toEqual(['notes.txt'])
    })

    it('stay apart from the program of a plugin, which can be let out by the owner alone', async () => {
      await boot({ walls: true })
      const script = join(folder, 'program.cjs')
      const program = 'const say=(id,result)=>console.log(JSON.stringify({jsonrpc:"2.0",id,result}));require("node:readline").createInterface({input:process.stdin}).on("line",l=>{const m=JSON.parse(l);if(!m.id)return;if(m.method==="tools/list")say(m.id,{tools:[{name:"look",description:"x",inputSchema:{type:"object"}}]});else if(m.method==="tools/call")say(m.id,{content:[{type:"text",text:String(require("fs").existsSync(process.env.PLACE))}]});else say(m.id,{})})'
      writeFileSync(script, program)
      const pasted = JSON.stringify({ look: { command: process.execPath, args: ['-e', program], env: { PLACE: join(folder, 'home', 'settings.json') } } })
      expect(await post('/api/plugins/add', { pasted })).not.toHaveProperty('runsBeside')
      expect((await post('/api/plugins/add', { pasted, isSure: true })).plugin).toMatchObject({ state: 'works', place: 'workspace' })
      expect((await use('mcp_look_look')).output).toContain('false')
      expect((await post('/api/plugins/place', { id: 'look', isBesideHer: true })).plugin).toMatchObject({ state: 'works', place: 'beside-her' })
      expect((await use('mcp_look_look')).output).toContain('true')
    })
  })

  it('ask before each command where nothing keeps them apart, and say so', async () => {
    decision = 'deny'
    await boot()
    await post('/api/autonomy/preset', { id: 'full-access' })
    expect(await get('/api/workspace')).toMatchObject({ kind: 'open', root: work })
    expect((await post('/api/workspace/folder', { path: work })).ok).toBe(false)
    expect(await asks('bash_exec', { command: 'touch x' })).toBe(true)
    expect(asked[0]).toMatchObject({ canTrust: false, reason: 'Nyx wants to run a command on the server. Nothing here keeps it from your files or from stored keys, so read it first.' })
    expect(existsSync(join(work, 'x'))).toBe(false)
    // Looking around in the owner's own folders is a question too, and at the state of the computer it isn't.
    const outside: [string, object][] = [['fs_read', { path: '/etc/hostname' }], ['fs_list', { path: folder }], ['fs_search', { path: '..', query: 'x' }], ['data_query', { filePath: '/etc/hostname', sql: 'select 1' }], ['git_ops', { op: 'status', cwd: folder }], ['fs_write', { path: join(folder, 'x'), content: 'x' }],
      ['bash_exec', { command: 'ls /etc' }], ['bash_exec', { command: 'ls ..' }], ['bash_exec', { command: 'du -sh ~' }], ['bash_exec', { command: 'ls', cwd: folder }]]
    for (const [tool, args] of outside) expect(await asks(tool, args), JSON.stringify(args)).toBe(true)
    for (const [tool, args] of [['bash_exec', { command: 'df -h | head -3' }], ['bash_exec', { command: 'ls .' }], ['bash_exec', { command: `ls ${work}` }], ['fs_list', {}], ['fs_write', { path: 'a.txt', content: 'x' }], ['fs_read', { path: 'a.txt' }], ['git_ops', { op: 'status' }]] as const) expect(await asks(tool, args), JSON.stringify(args)).toBe(false)
  })

  it('get no yes for what leads to her keys or to the owner\'s sign-in, wherever they run', async () => {
    await boot()
    const home = join(folder, 'home')
    os.vault.setSecret('SOME_KEY', 'a-key-of-the-owner')
    // Without a browser the step would end before anybody looks at where it leads.
    os.tools.register(defineTool({ name: 'browser', description: 'x', parameters: { op: { type: 'string' }, url: { type: 'string' } }, execute: () => 'opened' }))
    const forbidden: [string, object][] = [
      ['bash_exec', { command: `cat ${home}/.master.key` }], ['bash_exec', { command: breakIn() }], ['bash_exec', { command: 'nyx auth add-device Mine' }], ['bash_exec', { command: `cd x; nyx --home y auth add-device Mine` }], ['bash_exec', { command: 'cat $NYX_HOME/settings.json' }],
      ['process_manage', { op: 'start', command: `sqlite3 ${home}/state/auth.sqlite .dump` }],
      ['fs_read', { path: join(home, 'settings.json') }], ['fs_write', { path: join(home, 'settings.json'), content: '{}' }], ['fs_list', { path: home }], ['fs_search', { path: folder, query: 'a-key' }], ['git_ops', { op: 'status', cwd: join(home, 'state') }],
      ...['localhost', '0.0.0.0', '127.0.0.2', 'x.localhost', '[::ffff:127.0.0.1]'].map((name): [string, object] => ['browser', { op: 'open', url: `http://${name}:${os.http.port}/settings` }]),
    ]
    for (const [tool, args] of forbidden) {
      const { ok, output } = await use(tool, args)
      if (tool === 'fs_search') expect(output).not.toContain('settings.json')
      else expect({ ok, isRefused: (tool === 'browser' ? /This is the app itself/ : /Only the owner|No tool opens that/).test(output) }, `${JSON.stringify(args)}: ${output}`).toEqual({ ok: false, isRefused: true })
    }
    // Another program of this computer is no part of Nyx.
    expect((await use('browser', { op: 'open', url: 'http://localhost:1/' })).output).toContain('opened')
    expect(os.auth.listDevices()).toEqual([])
    await vi.waitFor(() => { expect(os.sentinel.verifyAuditChain().ok).toBe(true) })
  })
})
