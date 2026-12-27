/**
 * Runs the programs of plugins in the container of her workspace. Each plugin has a user, a folder and a line of its own,
 * because its keys stand in its settings: her programs can't read them there, and neither can another plugin.
 * @module @nyx-os/workspace/door/programs
 */

import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams, type SpawnOptions } from 'node:child_process'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { Duplex, Readable, Writable } from 'node:stream'
import { endGroup } from '../commands.ts'
import { END, ERR, OUT, readWanted, writePart, type Wanted } from './line.ts'

// Preserve existing identities, including removed jobs. Stay within a typical 65536-ID container map.
const [FIRST_USER, LAST_USER] = [20_001, 59_999]
export const isPluginUser = (user: number): boolean => user >= FIRST_USER && user <= LAST_USER

/** The plugins with their users. "-" stands for one that was removed: nobody gets its number again. */
function usersIn(list: string): { readonly name: string, readonly user: number }[] {
  const seen = new Set<number>()
  const names = new Set<string>()
  return (existsSync(list) ? readFileSync(list, 'utf8').split('\n').filter(Boolean) : []).map((line) => {
    const [, name = '', user] = /^([a-z0-9_]{1,32}|-) (\d{5})$/.exec(line) ?? []
    // Starting to count again would give one plugin the files of another.
    if (!isPluginUser(Number(user)) || seen.has(Number(user)) || (name !== '-' && names.has(name))) throw new Error('The list of the plugins\' users in her workspace is damaged, so no program of a plugin starts there.')
    seen.add(Number(user))
    names.add(name)
    return { name, user: Number(user) }
  })
}
function keepUsers(list: string, users: readonly { readonly name: string, readonly user: number }[]): void {
  // Only the highest retired UID is needed. No UID is ever recycled.
  const retired = users.reduce((highest, row) => row.name === '-' ? Math.max(highest, row.user) : highest, 0)
  const keep = users.filter(row => row.name !== '-' || row.user === retired)
  writeFileSync(`${list}.new`, keep.map(({ name, user }) => `${name} ${user}\n`).join(''), { mode: 0o600, flush: true })
  renameSync(`${list}.new`, list)
}

/** The user of a plugin. Its files belong to that number, so it stays the same, and no other plugin ever gets it. */
export function userOf(list: string, name: string): number {
  const users = usersIn(list)
  const known = users.find(one => one.name === name)
  if (known !== undefined) return known.user
  const user = users.reduce((highest, one) => Math.max(highest, one.user), FIRST_USER - 1) + 1
  if (!isPluginUser(user)) throw new Error('There were too many plugins in her workspace.')
  keepUsers(list, [...users, { name, user }])
  return user
}

/** A plugin was removed. The next one with its name is somebody else: it gets neither its user nor its files. */
export async function forgetPlugin(list: string, name: string, clear: (user: number) => void): Promise<void> {
  const before = running.get(name)
  before?.stop()
  await before?.isOver
  const users = usersIn(list)
  const gone = users.find(one => one.name === name && name !== '-')
  if (gone === undefined) return
  clear(gone.user)
  keepUsers(list, users.map(one => one === gone ? { ...one, name: '-' } : one))
}

/** Where a program runs, and as whom. */
export interface Place {
  readonly user?: number
  readonly folder: string
  readonly env: Readonly<Record<string, string>>
  /** End everything of this user, also what left the program's group. */
  readonly endRest?: () => void
  /** Where walls have to be built around the program first. */
  readonly wrap?: (program: Wrapped) => BuiltIn
}

export interface Wrapped {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
}
/** The program that builds the walls. What it has to know it reads from its fourth stream, so that no key stands in its words or in its own settings. */
export interface BuiltIn {
  readonly file: string
  readonly args: readonly string[]
  readonly input: string
}
/** Start it, and tell it what to build. */
export function startBuiltIn({ file, args, input }: BuiltIn, options: SpawnOptions = {}): ChildProcess {
  const child = spawn(file, args, { ...options, env: {}, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] })
  const ear = child.stdio[3] as Writable | null
  ear?.on('error', () => undefined)
  ear?.end(input)
  return child
}

/** The programs that run, by the name of their plugin. */
const running = new Map<string, { readonly stop: () => void, readonly isOver: Promise<void> }>()

/** Start what the line asks for. It ends when the app lets go of the line, and the line ends when it does. */
export async function serveProgram(line: Duplex, head: Buffer, placeOf: (name: string) => Place): Promise<void> {
  line.on('error', () => undefined)
  line.write('HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: nyx-program\r\n\r\n')
  if (head.length > 0) line.unshift(head)
  const timer = setTimeout(() => { line.destroy() }, 10_000)
  try {
    const wanted = await readWanted(line)
    clearTimeout(timer)
    const { code, problem } = await run(line, wanted, placeOf)
    line.end(writePart(END, Buffer.from(JSON.stringify({ code, problem }))))
  } catch (error) {
    clearTimeout(timer)
    line.end(writePart(END, Buffer.from(JSON.stringify({ code: 127, problem: (error instanceof Error ? error.message : String(error)).slice(0, 1000) }))))
  }
}

async function run(line: Duplex, { name, command, args, env }: Wanted, placeOf: (name: string) => Place): Promise<{ readonly code: number, readonly problem?: string }> {
  let child: ChildProcess | undefined
  let killer: NodeJS.Timeout | undefined
  let isStopped = false
  const stop = (): void => {
    isStopped = true
    if (child === undefined || killer !== undefined) return
    const program = child
    endGroup(program, 'SIGTERM')
    killer = setTimeout(() => { endGroup(program) }, 2000)
  }
  line.once('end', stop)
  line.once('close', stop)
  // While a program doesn't listen, nobody reads the line, and so nobody sees that the app let go of it. This does.
  const pulse = setInterval(() => { if (line.writableLength === 0) line.write(writePart(OUT, Buffer.alloc(0))) }, 2000)
  let over = (): void => undefined
  const mine = { stop, isOver: new Promise<void>((done) => { over = done }) }
  const before = running.get(name)
  running.set(name, mine)
  try {
    // All that runs as this user ends with the program, so there is never a second one.
    before?.stop()
    await before?.isOver
    const place = placeOf(name)
    if (isStopped) return { code: 137 }
    return await new Promise((resolve) => {
      // What it writes is for nobody else, wherever it writes it.
      const mask = process.umask(0o077)
      let program: ChildProcessWithoutNullStreams
      try {
        if (place.wrap !== undefined) program = startBuiltIn(place.wrap({ command, args, env: { ...place.env, ...env } }), { cwd: place.folder, detached: true }) as ChildProcessWithoutNullStreams
        else program = spawn(command, args, { cwd: place.folder, env: { ...place.env, ...env }, detached: true, stdio: ['pipe', 'pipe', 'pipe'], ...(place.user === undefined ? {} : { uid: place.user, gid: place.user }) })
      } finally {
        process.umask(mask)
      }
      child = program
      program.on('error', (error) => { resolve({ code: 127, problem: error.message }) })
      const { stdin, stdout, stderr } = program
      const pass = (from: Readable, kind: number): void => {
        from.on('data', (chunk: Buffer) => { if (!line.write(writePart(kind, chunk))) { from.pause(); line.once('drain', () => { from.resume() }) } })
      }
      pass(stdout, OUT)
      pass(stderr, ERR)
      stdin.on('error', () => undefined)
      line.pipe(stdin)
      line.once('close', () => { stdout.destroy(); stderr.destroy() })
      program.once('exit', () => { endGroup(program); place.endRest?.() })
      program.once('close', (code) => { resolve({ code: code ?? 137 }) })
    })
  } finally {
    clearTimeout(killer)
    clearInterval(pulse)
    if (running.get(name) === mine) running.delete(name)
    over()
  }
}
