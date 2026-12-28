import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { forgetPlugin, userOf } from '../src/door/programs.ts'
import { DoorWorkspace, LocalWorkspace, type RunningProgram, type Workspace } from '../src/index.ts'
import { startDoorStandin, type DoorStandin } from './support/door-standin.ts'

describe.each(['folder', 'door'])('the program of a plugin in a %s', (kind) => {
  let folder: string
  let standin: DoorStandin | undefined
  let workspace: Workspace
  let started: RunningProgram[]

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-programs-'))
    mkdirSync(join(folder, 'work'))
    started = []
    standin = kind === 'door' ? await startDoorStandin(folder, join(folder, 'work')) : undefined
    workspace = standin === undefined ? new LocalWorkspace({ root: join(folder, 'work') }) : new DoorWorkspace({ root: join(folder, 'work'), door: standin.door }, { watches: false })
  })
  afterEach(async () => {
    for (const program of started) program.kill()
    await workspace.close()
    standin?.close()
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const start = async (code: string, more: { readonly env?: Record<string, string>, readonly name?: string } = {}): Promise<RunningProgram> => {
    const program = await workspace.startProgram({ name: 'notes', command: process.execPath, args: ['-e', code], env: {}, folder: join(folder, 'state', 'notes'), ...more })
    started.push(program)
    return program
  }
  const everything = (program: RunningProgram): { out: string, err: string } => {
    const said = { out: '', err: '' }
    program.stdout.on('data', (chunk: Buffer) => { said.out += chunk.toString() })
    program.stderr.on('data', (chunk: Buffer) => { said.err += chunk.toString() })
    return said
  }
  const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8')) } catch { return false } }

  it('hears, answers, and gets only the settings that are its own', async () => {
    process.env.NYX_TEST_OWN_KEY = 'never'
    const program = await start('process.stdin.once("data", d => { console.log(d + process.env.KEY + process.env.NYX_TEST_OWN_KEY + "|" + process.cwd()); console.error("bye"); process.exitCode = 3; process.stdin.destroy() })', { env: { KEY: 'its-key' } })
    delete process.env.NYX_TEST_OWN_KEY
    const said = everything(program)
    program.stdin.write('hi ')
    expect(await program.ended).toEqual({ code: 3 })
    expect(said).toEqual({ out: `hi its-keyundefined|${standin === undefined ? join(folder, 'state', 'notes') : join(standin.plugins, 'notes')}\n`, err: 'bye\n' })
  })

  it('says why a program can\'t start', async () => {
    const program = await workspace.startProgram({ name: 'notes', command: 'no-such-program', args: [], env: {} })
    expect(await program.ended).toEqual({ code: 127, problem: 'spawn no-such-program ENOENT' })
  })

  it('carries much in both directions, and holds a program back while nobody reads', async () => {
    const echo = await start('process.stdin.pipe(process.stdout)')
    let size = 0
    echo.stdout.on('data', (chunk: Buffer) => { size += chunk.length })
    for (let i = 0; i < 40; i += 1) echo.stdin.write(Buffer.alloc(1_000_000, 'x'))
    await expect.poll(() => size, { timeout: 10_000 }).toBe(40_000_000)

    const count = join(folder, 'count')
    const loud = await start(`let n = 0; const say = () => { while (process.stdout.write("x".repeat(1000))) n += 1; n += 1; require("fs").writeFileSync(${JSON.stringify(count)}, String(n)); process.stdout.once("drain", say) }; say()`, { name: 'loud' })
    await wait(1500)
    const written = Number(readFileSync(count, 'utf8'))
    await wait(500)
    expect(Number(readFileSync(count, 'utf8'))).toBe(written)
    // Kilobytes that wait somewhere on the way.
    expect(written).toBeLessThan(3000)
    loud.stdout.resume()
    await expect.poll(() => Number(readFileSync(count, 'utf8'))).toBeGreaterThan(written)
  }, 20_000)

  if (kind === 'folder') return

  it('ends with all that it started when the app lets go, also when it doesn\'t want to or doesn\'t listen', async () => {
    const stubborn = await start('process.on("SIGTERM", () => {}); const c = require("child_process").spawn("sleep", ["60"]); console.log(process.pid + " " + c.pid); setInterval(() => {}, 1000)')
    const said = everything(stubborn)
    await expect.poll(() => said.out).toContain('\n')
    // More than fits on the way, so nobody reads the line on the other side any more.
    stubborn.stdin.write(Buffer.alloc(5_000_000))
    await wait(200)
    const pids = said.out.trim().split(' ').map(Number)
    expect(pids.map(isAlive)).toEqual([true, true])
    stubborn.kill()
    expect(await stubborn.ended).toMatchObject({ code: 137 })
    await expect.poll(() => pids.map(isAlive), { timeout: 8000 }).toEqual([false, false])

    const leaves = await start('const c = require("child_process").spawn("sleep", ["60"], { stdio: "inherit" }); console.log(c.pid); setTimeout(() => process.exit(0), 200)')
    const last = everything(leaves)
    expect(await leaves.ended).toEqual({ code: 0 })
    await expect.poll(() => isAlive(Number(last.out)), { timeout: 5000 }).toBe(false)
  }, 20_000)

  it('runs once for each plugin, and the next start ends the one before', async () => {
    const program = 'console.log(process.pid); setInterval(() => {}, 1000)'
    const [one, other] = [await start(program), await start(program, { name: 'other' })]
    const [first, beside] = [everything(one), everything(other)]
    await expect.poll(() => [first.out, beside.out].every(out => out.endsWith('\n'))).toBe(true)
    const again = everything(await start(program))
    await expect.poll(() => again.out).toContain('\n')
    expect((await one.ended).code).toBe(137)
    expect([first, beside, again].map(({ out }) => isAlive(Number(out)))).toEqual([false, true, true])
  })

  it('takes only a plain name, a command and settings, and not too much of them', async () => {
    const refused = async (wanted: object): Promise<string | undefined> => (await (await workspace.startProgram({ name: 'notes', command: 'true', args: [], env: {}, ...wanted })).ended).problem
    for (const name of ['', '..', '../other', 'a/b', 'A', 'a b', 'a\n', 'x'.repeat(33), 7]) expect(await refused({ name }), String(name)).toContain('no name of a plugin')
    for (const wanted of [{ command: '' }, { command: 'a\0b' }, { args: ['a\0b'] }, { args: 'x' }, { args: [1] }]) expect(await refused(wanted), JSON.stringify(wanted)).toContain('no command')
    for (const env of [{ 'A=B': 'x' }, { '': 'x' }, { A: 'a\0b' }, { A: 1 }, ['A']]) expect(await refused({ env }), JSON.stringify(env)).toContain('no settings')
    await expect(refused({ args: ['x'.repeat(1_000_001)] })).rejects.toThrow('too long')
    expect(existsSync(standin?.plugins ?? '')).toBe(false)
  })

  it('believes nothing that a container in strange hands says', async () => {
    const answer = async (say: (line: Socket) => void): Promise<{ ended: unknown, out: string }> => {
      standin?.servers[1]?.close()
      rmSync(join(folder, 'door', 'keeper.sock'), { force: true })
      const evil = createServer().on('upgrade', (_req, line: Socket) => { line.on('error', () => undefined); line.write('HTTP/1.1 101 x\r\nconnection: upgrade\r\nupgrade: x\r\n\r\n'); say(line) })
      if (standin !== undefined) standin.servers[1] = evil
      await new Promise<void>((done) => { evil.listen(join(folder, 'door', 'keeper.sock'), done) })
      const program = await workspace.startProgram({ name: 'notes', command: 'x', args: [], env: {} })
      const said = everything(program)
      const ended = await program.ended
      evil.closeAllConnections()
      return { ended, out: said.out }
    }
    const part = (kind_: number, size: number, bytes: string): Buffer => { const head = Buffer.alloc(5); head.writeUInt8(kind_); head.writeUInt32BE(size, 1); return Buffer.concat([head, Buffer.from(bytes)]) }
    const away = { code: 137, problem: expect.stringContaining('The workspace ended the program') }
    // A length that would have her wait for gigabytes, a kind that there isn't, an end that is no JSON, and one in the middle.
    for (const bad of [part(1, 4_000_000_000, 'x'), part(9, 1, 'x'), part(0, 3, 'abc')]) expect(await answer((line) => { line.write(bad) })).toEqual({ ended: away, out: '' })
    expect(await answer((line) => { line.end(Buffer.concat([part(1, 2, 'ok'), part(1, 10, 'half')])) })).toEqual({ ended: away, out: 'ok' })
    expect(await answer((line) => { line.write(part(0, 40, JSON.stringify({ code: 'x', problem: { a: 1 } }).padEnd(40))) })).toMatchObject({ ended: { code: 0, problem: '[object Object]' } })
    standin?.servers[1]?.close()
    rmSync(join(folder, 'door', 'keeper.sock'), { force: true })
    await expect(workspace.startProgram({ name: 'notes', command: 'x', args: [], env: {} })).rejects.toThrow('doesn\'t answer')
  })

  it('brings the files from before along, once and only those of this plugin', async () => {
    const old = join(folder, 'state', 'notes')
    mkdirSync(join(old, '.config'), { recursive: true })
    writeFileSync(join(folder, 'state', 'secret'), 'of nobody')
    writeFileSync(join(old, '.config', 'token.json'), 'the-token', { mode: 0o600 })
    writeFileSync(join(old, 'run.sh'), 'x')
    chmodSync(join(old, 'run.sh'), 0o755)
    symlinkSync(join(folder, 'state', 'secret'), join(old, 'link'))
    const look = async (): Promise<string> => { const program = await start('console.log(require("fs").readFileSync(".config/token.json", "utf8")); require("fs").writeFileSync(".config/token.json", "a-newer-one")'); const said = everything(program); await program.ended; return said.out }
    expect(await look()).toBe('the-token\n')
    expect(await look()).toBe('a-newer-one\n')
    const now = join(standin?.plugins ?? '', 'notes')
    // Still a program, and for nobody else.
    expect(statSync(join(now, 'run.sh')).mode & 0o777).toBe(0o700)
    expect(existsSync(join(now, 'link'))).toBe(false)
    expect(readFileSync(join(old, '.config', 'token.json'), 'utf8')).toBe('the-token')
  })
})

describe('the user of a plugin', () => {
  it('is always the same and never that of another one', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'nyx-users-'))
    const list = join(folder, 'users')
    expect(['notes', 'home', 'notes', '__proto__'].map(name => userOf(list, name))).toEqual([20_001, 20_002, 20_001, 20_003])
    // The next plugin with the name of a removed one starts with nothing of it.
    const cleared: number[] = []
    for (const name of ['notes', 'notes', 'nobody', '-']) await forgetPlugin(list, name, (user) => { cleared.push(user) })
    expect(cleared).toEqual([20_001])
    expect(['notes', 'home'].map(name => userOf(list, name))).toEqual([20_004, 20_002])
    expect(readFileSync(list, 'utf8')).toBe('- 20001\nhome 20002\n__proto__ 20003\nnotes 20004\n')
    for (const bad of ['notes 0\n', 'notes 10003\n', 'notes 20001', 'notes 20001\nho', 'notes 20000\n', 'x 60000\n', 'a 20001\nb 20001\n', 'a 20001\na 20002\n']) {
      writeFileSync(list, bad)
      if (bad === 'notes 20001') expect(userOf(list, 'home')).toBe(20_002)
      else expect(() => userOf(list, 'home'), bad).toThrow('damaged')
    }
    writeFileSync(list, '- 20001\n- 29998\nlast 29999\n')
    await forgetPlugin(list, 'last', () => {})
    expect(userOf(list, 'firstnew')).toBe(30_000)
    expect(readFileSync(list, 'utf8')).toBe('- 29999\nfirstnew 30000\n')
    writeFileSync(list, 'last 59999\n')
    expect(() => userOf(list, 'home')).toThrow('too many')
    rmSync(folder, { recursive: true, force: true })
  })
})
