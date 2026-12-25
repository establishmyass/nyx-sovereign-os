import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NyxForgeService } from '@nyx-os/forge'
import { DoorWorkspace } from '@nyx-os/workspace'
import { startDoorStandin, type DoorStandin } from '../../workspace/tests/support/door-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

/** Its tool says where it runs, goes to an address, or says too much. */
const PROGRAM = 'const say=(id,result)=>console.log(JSON.stringify({jsonrpc:"2.0",id,result}));require("node:readline").createInterface({input:process.stdin}).on("line",l=>{const m=JSON.parse(l);if(!m.id)return;if(m.method==="tools/list")say(m.id,{tools:[{name:"look",description:"x",inputSchema:{type:"object"}}]});else if(m.method==="tools/call"){const a=m.params.arguments;if(a.endless)process.stdout.write("x".repeat(31_000_000));else say(m.id,{isError:!!a.fails,content:[{type:"text",text:a.fails??process.cwd()+"|"+process.env.HUB_TOKEN}]})}else say(m.id,{})})'

describe('the program of a plugin, where she has a container for programs', () => {
  let folder: string
  let script: string
  let standin: DoorStandin
  let os: NyxOsInstance
  const headers = { authorization: 'Bearer app-token-0123456789' }
  const post = async (path: string, body: object = {}): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { method: 'POST', headers: { ...headers, origin: os.http.baseUrl }, body: JSON.stringify(body) })).json()
  const use = async (tool: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean, output: string }> => os.tools.invoke(tool, args, { sessionId: 'plugins', actor: 'owner' })
  const forge = (): NyxForgeService => os.kernel.require<NyxForgeService>('forge')
  const add = async (more: object = {}): Promise<any> => post('/api/plugins/add', { pasted: JSON.stringify({ hub: { command: process.execPath, args: [script], env: { HUB_URL: 'http://192.168.7.7:8123', HUB_TOKEN: 'key-of-the-hub' } } }), ...more })
  const [there, here] = [(): string => join(standin.plugins, 'hub'), (): string => join(folder, 'home', 'state', 'plugins', 'hub')]

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-apart-'))
    script = join(folder, 'program.cjs')
    writeFileSync(script, PROGRAM)
    mkdirSync(join(folder, 'work'))
    standin = await startDoorStandin(folder, join(folder, 'work'))
    os = await createNyxOs({ homeDir: join(folder, 'home'), workspace: new DoorWorkspace({ root: join(folder, 'work'), door: standin.door }), port: 0, authToken: 'app-token-0123456789', env: {}, watchdogIntervalMs: 0, schedulerIntervalMs: 0 })
    await os.listen()
  })
  afterEach(async () => {
    await os.shutdown()
    standin.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('runs in there, and starts again when it was ended', async () => {
    expect(await add()).toMatchObject({ sure: expect.stringContaining('192.168.7.7'), needsHome: true })
    expect((await add({ isSure: true })).plugin).toMatchObject({ state: 'works', place: 'workspace' })
    // The key is blacked out for her, and the program has it.
    expect((await use('mcp_hub_look')).output).toMatch(new RegExp(`${there()}\\|(?!undefined)`))
    // The keeper ends everything when the disk is full, and one program may go wrong.
    expect((await use('mcp_hub_look', { endless: true })).output).toContain('more at once than fits')
    expect((await use('mcp_hub_look')).output).toContain(there())

    standin.close()
    expect((await post('/api/plugins/try', { id: 'hub' })).plugin).toMatchObject({ state: 'broken', words: expect.stringContaining('isn\'t running yet') })
  })

  it('runs beside her only when the owner says so, and she can\'t say it', async () => {
    await add({ isSure: true })
    const configJson = JSON.stringify({ command: process.execPath, args: [script], isBesideHer: true })
    os.kernel.on<any>('sentinel:approval-requested', ({ code }) => { setTimeout(() => os.sentinel.decidePending(code, 'approve'), 1) })
    await use('mcp_connect_server', { name: 'hers', transport: 'stdio', configJson })
    expect((await use('mcp_hers_look')).output).toContain(join(standin.plugins, 'hers'))
    expect(JSON.stringify(forge().listMcpServers())).not.toContain('isBesideHer')
    await post('/api/plugins/remove', { id: 'hers' })

    expect((await post('/api/plugins/place', { id: 'hub', isBesideHer: true })).plugin).toMatchObject({ state: 'works', place: 'beside-her' })
    expect((await use('mcp_hub_look')).output).toContain(here())
    // The same program with another key stays where it is. One that she puts in its place doesn't.
    expect((await add({ isSure: true })).plugin.place).toBe('beside-her')
    await use('mcp_connect_server', { name: 'hub', transport: 'stdio', configJson })
    expect((await use('mcp_hub_look')).output).toContain(there())

    // A question to its tool that still waits when the owner changes the place goes to the new one.
    await post('/api/plugins/place', { id: 'hub', isBesideHer: true })
    const waiting = os.tools.get('mcp_hub_look')
    await post('/api/plugins/place', { id: 'hub', isBesideHer: false })
    expect(await waiting?.execute({}, { sessionId: 's', actor: 'agent' } as never)).toContain(there())
    await post('/api/plugins/switch', { id: 'hub', isOn: false })
    await expect((async () => waiting?.execute({}, { sessionId: 's', actor: 'agent' } as never))()).rejects.toThrow('switched off')
  })

  it('says where the owner can open the way to their own network', async () => {
    await add({ isSure: true, isBesideHer: false })
    expect((await use('mcp_hub_look', { fails: 'connect EHOSTUNREACH' })).output).toContain('The owner can change that under Connections, Plugins, on the page of "Hub"')
    await post('/api/plugins/place', { id: 'hub', isBesideHer: true })
    expect((await use('mcp_hub_look', { fails: 'connect EHOSTUNREACH' })).output).not.toContain('The owner can change')
    await post('/api/plugins/place', { id: 'hub', isBesideHer: false })
    expect((await use('mcp_hub_look', { fails: 'There is no such lamp.' })).output).not.toContain('The owner can change')
    // Without such an address in its settings, only what it says counts.
    await post('/api/plugins/add', { pasted: `${process.execPath} ${script} --web`, name: 'Web', isSure: true })
    expect((await use('mcp_web_look', { fails: 'no route to 10.1.2.3' })).output).toContain('page of "Web"')
    for (const fails of ['no route to 8.8.8.8', 'connect 127.0.0.1:80', 'version 1.2.3', 'https://example.com is away']) expect((await use('mcp_web_look', { fails })).output, fails).not.toContain('page of')
  })

  it('takes the files along that the plugin kept beside her before', async () => {
    mkdirSync(here(), { recursive: true })
    writeFileSync(join(here(), 'token.json'), 'from before')
    writeFileSync(script, PROGRAM.replace('process.cwd()+"|"', 'require("fs").readFileSync("token.json","utf8")+"|"+process.cwd()+"|"'))
    await add({ isSure: true })
    expect((await use('mcp_hub_look')).output).toContain(`from before|${there()}`)
    await vi.waitFor(async () => { expect((await post('/api/plugins/try', { id: 'hub' })).plugin.state).toBe('works') })
  })
})
