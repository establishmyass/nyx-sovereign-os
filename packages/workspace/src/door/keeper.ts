/**
 * Looks after the container of her workspace. It is the only program in there with rights of its own: it starts the
 * worker and the programs of plugins, installs packages of Debian, watches the free space and says whether the container
 * is apart from the rest. Everything that a program of hers can say to it is a list of package names.
 * @module @nyx-os/workspace/door/keeper
 */

import { execFile, fork, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, chmodSync, chownSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect, createServer as listenPlain } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { DoorStatus } from '../types.ts'
import { INWARD_PORT } from '../walls/ports.ts'
import { Inward } from './inward.ts'
import { forgetPlugin, isPluginUser, serveProgram, userOf, type Place } from './programs.ts'

const run = promisify(execFile)

/** The user that her programs run as, and the group of the app. */
const HER = 10003
const APP = 10001
const DOOR = process.env.NYX_DOOR ?? '/run/nyx-door'
/** Only in this container. */
const INNER = '/run/nyx'
const STATE = '/var/lib/nyx-workspace'
const ROOT = '/workspace'
const HOME = join(STATE, 'home')
const PACKAGES = join(STATE, 'packages')
/** A folder for each plugin, and which user it belongs to. */
const PLUGINS = join(STATE, 'plugins')
const PLUGIN_USERS = join(STATE, 'plugin-users')
/** Space that nobody uses. A program can fill a disk within a moment, and then this is given back, so that Nyx can go on. */
const RESERVE = join(STATE, 'reserve')
/** Below this her programs stop, so that the rest of the server goes on. */
const FLOOR = Number(process.env.NYX_WORKSPACE_FLOOR ?? 1_000_000_000)
/** A name of a package, and nothing that apt reads as an option, a version, a pattern or "remove this". */
const PACKAGE = /^[a-z0-9](?:[a-z0-9+.-]*[a-z0-9+])?$/

/** The router, where the owner turned it on. Then every program has to go through it, because no other way leads out. */
const WAY_OUT = process.env.NYX_EGRESS ?? ''
const NOT_THROUGH_IT = 'localhost,127.0.0.1,::1'
const throughWayOut: Record<string, string> = WAY_OUT === '' ? {} : {
  NYX_EGRESS: WAY_OUT, NODE_USE_ENV_PROXY: '1',
  HTTP_PROXY: WAY_OUT, HTTPS_PROXY: WAY_OUT, NO_PROXY: NOT_THROUGH_IT, http_proxy: WAY_OUT, https_proxy: WAY_OUT, no_proxy: NOT_THROUGH_IT,
}

const boot = randomBytes(12).toString('hex')
const here = (name: string): string => fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? `./${name}.ts` : `./${name}.js`, import.meta.url))
const envOf = (user: string, home: string): Record<string, string> => ({
  HOME: home, USER: user, LOGNAME: user, SHELL: '/bin/bash', LANG: 'C.UTF-8', TERM: 'dumb', TZ: process.env.TZ ?? 'UTC',
  PATH: `${home}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
  // What a program installs for itself goes into its home, where it stays through an update. The caches are there anyway.
  PIP_USER: '1', PIP_BREAK_SYSTEM_PACKAGES: '1', NPM_CONFIG_PREFIX: `${home}/.local`, PYTHONUNBUFFERED: '1',
  ...throughWayOut,
})

let problem = process.env.NYX_NETWORK_PROBLEM ?? 'the network rules were not set'
let isProven = false
let worker: ChildProcess | undefined
let lowest = Infinity
const note = (text: string): void => { console.log(`${new Date().toISOString()} ${text}`) }

/** Try to get out to where she must not, as one of her programs would. */
async function prove(): Promise<void> {
  if (problem !== '') return
  try {
    const { stdout } = await run('/usr/local/lib/nyx/try-network', [], { uid: HER, gid: HER, env: { PATH: '/usr/bin:/bin', NYX_SERVER_ADDRESSES: process.env.NYX_SERVER_ADDRESSES ?? '', NYX_EGRESS: WAY_OUT, NYX_NETAVARK_DNS: process.env.NYX_NETAVARK_DNS ?? '' }, timeout: 60_000 })
    const last = stdout.trim().split('\n').at(-1) ?? ''
    if (last === 'closed') isProven = true
    else problem = `the workspace could reach ${last.slice(0, 200)}`
  } catch (error) {
    problem = `it could not be tried: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`
  }
}

/** End all programs of some users. This starts no program itself, because there may be no room left for one. */
function endAllOf(isTheirs: (user: number) => boolean): void {
  for (let round = 0; round < 50; round += 1) {
    let count = 0
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue
      try {
        if (!isTheirs(statSync(`/proc/${name}`).uid) || /^State:\s+Z/m.test(readFileSync(`/proc/${name}/status`, 'utf8'))) continue
        process.kill(Number(name), 'SIGKILL')
        count += 1
      } catch { /* It ended by itself. */ }
    }
    if (count === 0) return
  }
}
/** Everything of hers. The worker is among it and starts again. The programs of plugins go on: they don't depend on what she started. */
const endHers = (): void => { endAllOf(user => user === HER) }
/** When the disk or the room for programs runs out, a plugin may be what takes it, so these end too. They start again at the next call. */
let packageManager: ChildProcess | undefined
function stopPackageManager(): void {
  if (packageManager?.pid === undefined || packageManager.exitCode !== null) return
  try { process.kill(-packageManager.pid, 'SIGKILL') } catch { /* It ended. */ }
}
const endEverything = (): void => { stopPackageManager(); endAllOf(user => user === HER || isPluginUser(user)) }

/** A plugin's own user and folder. Only that user ever writes into the folder, because a link in there could lead the rights of this program somewhere else. */
function placeOf(plugin: string): Place {
  const user = userOf(PLUGIN_USERS, plugin)
  const folder = join(PLUGINS, plugin)
  mkdirSync(folder, { recursive: true })
  chownSync(folder, user, user)
  chmodSync(folder, 0o700)
  // Some programs ask who they run as. A new image knows only its own users.
  if (!readFileSync('/etc/passwd', 'utf8').includes(`:x:${user}:`)) appendFileSync('/etc/passwd', `plugin${user}:x:${user}:${user}::${folder}:/bin/bash\n`)
  return { user, folder, env: envOf(`plugin${user}`, folder), endRest: () => { endAllOf(one => one === user) } }
}

function startWorker(): void {
  const socket = join(INNER, 'worker', 'work.sock')
  rmSync(socket, { force: true })
  const child = fork(here('worker'), [], { uid: HER, gid: HER, cwd: ROOT, env: { ...envOf('nyx', HOME), NYX_WORKER_SOCKET: socket, NYX_WORKER_BOOT: boot, NYX_WORKER_ROOT: ROOT }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
  // Nothing that it says is heard.
  child.channel?.unref()
  child.disconnect()
  worker = child
  const again = (): void => {
    if (worker !== child) return
    worker = undefined
    note('The worker ended. It starts again.')
    endHers()
    setTimeout(startWorker, 1000)
  }
  child.once('exit', again)
  child.once('error', again)
}

const freeBytes = (): number => { const { bavail, bsize } = statfsSync(ROOT); return bavail * bsize }

/** The number of programs, and how many there may be. An older system keeps them one folder deeper. */
function crowd(): readonly [number, number] {
  const folder = ['/sys/fs/cgroup', '/sys/fs/cgroup/pids'].find(path => existsSync(`${path}/pids.current`))
  if (folder === undefined) return [0, 0]
  const [now = 0, most = 0] = ['current', 'max'].map(name => Number(readFileSync(`${folder}/pids.${name}`, 'utf8')))
  return [now, most]
}

function watch(): void {
  const free = freeBytes()
  if (free > FLOOR) {
    lowest = Infinity
    if (free > 4 * FLOOR && !existsSync(RESERVE)) void run('/usr/bin/fallocate', ['-l', String(FLOOR / 2), RESERVE]).catch(() => { rmSync(RESERVE, { force: true }) })
  } else if (free < lowest - 10_000_000) {
    note('The disk is nearly full, so workspace and plugin processes stopped.')
    endEverything()
    rmSync(RESERVE, { force: true })
    lowest = Math.min(lowest, freeBytes())
  }
  const [now, most] = crowd()
  if (most > 0 && now > 0.95 * most) { note(`${now} programs run at once, so all workspace and plugin processes stopped.`); endEverything() }
}

// The shared system image is visible to every plugin user. Only the host can opt a package into it.
const approvedPackages = new Set((process.env.NYX_WORKSPACE_PACKAGES ?? '').split(/[\s,]+/).filter(name => PACKAGE.test(name) && name.length <= 100))
const wanted = (): string[] => existsSync(PACKAGES) ? readFileSync(PACKAGES, 'utf8').split('\n').filter(name => approvedPackages.has(name)) : []

let installing: Promise<unknown> = Promise.resolve()
/** One after the other, because apt takes only one. */
function apt(args: readonly string[]): Promise<string> {
  const next = installing.then(() => new Promise<string>((resolve, reject) => {
    const child = spawn('/usr/bin/apt-get', ['-q', '-y', '--no-remove', '--no-install-recommends', '-o', 'APT::Cmd::Pattern-Only=true', '-o', 'Dpkg::Use-Pty=0', ...args], {
      detached: true, cwd: '/', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', HOME: '/root', LC_ALL: 'C.UTF-8', DEBIAN_FRONTEND: 'noninteractive', ...throughWayOut },
    })
    let said = ''
    const add = (chunk: Buffer): void => { said = (said + chunk.toString()).slice(-20_000) }
    child.stdout.on('data', add)
    child.stderr.on('data', add)
    packageManager = child
    const timer = setTimeout(stopPackageManager, 900_000)
    child.once('close', () => { if (packageManager === child) packageManager = undefined })
    child.once('error', reject)
    child.once('close', (code) => { clearTimeout(timer); if (code === 0) resolve(said); else reject(new Error(said || `apt-get ended with ${code ?? 'a signal'}.`)) })
  }))
  installing = next.catch(() => undefined)
  return next
}

let updatedAt = 0
async function install(names: readonly string[]): Promise<string> {
  const bad = names.find(name => !PACKAGE.test(name) || name.length > 100)
  if (names.length === 0 || names.length > 200 || bad !== undefined) throw new Error(bad === undefined ? 'Name the packages.' : `"${bad.slice(0, 100)}" is no name of a package. Only packages of Debian by their plain name can be installed here.`)
  if (!names.every(name => approvedPackages.has(name))) throw new Error('This shared system package needs the server owner to allow it in NYX_WORKSPACE_PACKAGES. Use a local dependency if possible.')
  if (freeBytes() < 2 * FLOOR) throw new Error('There is too little free space on this server to install something.')
  if (Date.now() - updatedAt > 12 * 3_600_000) { await apt(['update']); updatedAt = Date.now() }
  const said = await apt(['install', '--', ...names])
  writeFileSync(PACKAGES, `${[...new Set([...wanted(), ...names])].join('\n')}\n`, { mode: 0o644 })
  return said
}

/** A new image comes without what she installed before. */
async function installAgain(): Promise<void> {
  const missing: string[] = []
  for (const name of wanted()) await run('/usr/bin/dpkg-query', ['-W', '-f', '${db:Status-Status}', name]).then(({ stdout }) => { if (stdout !== 'installed') missing.push(name) }, () => { missing.push(name) })
  if (missing.length === 0) return
  note(`Installing again after an update: ${missing.join(' ')}`)
  // One that is gone from Debian must not stop the others.
  await install(missing).catch(async () => { for (const name of missing) await install([name]).catch((error: unknown) => { note(`${name}: ${error instanceof Error ? error.message.slice(-300) : String(error)}`) }) })
}

const status = (): DoorStatus => ({ isSeparate: isProven, problem, boot, freeBytes: freeBytes(), packages: wanted(), inward: INWARD_PORT })

async function readSmall(req: IncomingMessage): Promise<string> {
  let said = ''
  for await (const chunk of req as AsyncIterable<Buffer>) { said += chunk.toString(); if (said.length > 20_000) throw new Error('This is too long.') }
  return said
}

const serve = (path: string, mode: number, group: number, answer: (req: IncomingMessage, res: ServerResponse) => Promise<void>): Server => {
  rmSync(path, { force: true })
  return createServer((req, res) => {
    answer(req, res).catch((error: unknown) => { if (!res.headersSent) res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }); res.end(`${error instanceof Error ? error.message : String(error)}\n`) })
  }).listen(path, () => { chownSync(path, 0, group); chmodSync(path, mode) })
}

function open(): void {
  mkdirSync(join(INNER, 'worker'), { recursive: true })
  chownSync(join(INNER, 'worker'), HER, HER)
  chmodSync(join(INNER, 'worker'), 0o700)
  // Her programs can't even look into the folder that the app sees.
  chownSync(DOOR, 0, APP)
  chmodSync(DOOR, 0o750)

  // Every program in here can come to this address. The app gives nothing to one that it didn't expect.
  const inward = new Inward()
  listenPlain((near) => { inward.take(near) }).listen(INWARD_PORT, '127.0.0.1')

  serve(join(DOOR, 'keeper.sock'), 0o660, APP, async (req, res) => {
    if (req.method === 'GET' && req.url?.startsWith('/status') === true) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(status())); return }
    if (req.method === 'POST' && req.url?.startsWith('/stop') === true) { endHers(); res.end('{}'); return }
    if (req.method === 'POST' && req.url?.startsWith('/forget') === true) {
      const name = new URL(req.url, 'http://keeper').searchParams.get('name') ?? ''
      if (!/^[a-z0-9_]{1,32}$/.test(name)) throw new Error('This is no name of a plugin.')
      // Nothing of its user runs any more, so nobody can put a link in the way.
      await forgetPlugin(PLUGIN_USERS, name, (user) => { endAllOf(one => one === user); rmSync(join(PLUGINS, name), { recursive: true, force: true }) })
      res.end('{}')
      return
    }
    res.writeHead(404)
    res.end()
  }).on('upgrade', (req, line, head) => {
    if (req.method === 'POST' && req.url?.startsWith('/program') === true) void serveProgram(line, head, placeOf)
    else if (req.method === 'POST' && req.url?.startsWith('/inward') === true) inward.offer(line)
    else line.destroy()
  })
  // The programs of plugins install nothing for the whole container.
  serve(join(INNER, 'packages.sock'), 0o660, HER, async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/install') { res.writeHead(404); res.end(); return }
    const names = (await readSmall(req)).split(/\s+/).filter(Boolean)
    const result = await install(names)
    note(`Installed ${names.join(' ').slice(0, 500)}`)
    res.end(result)
  })
  // What the app says goes on to the worker, byte by byte.
  const work = join(DOOR, 'work.sock')
  rmSync(work, { force: true })
  listenPlain({ allowHalfOpen: true }, (app) => {
    const inside = connect({ path: join(INNER, 'worker', 'work.sock'), allowHalfOpen: true })
    app.on('error', () => { inside.destroy() })
    inside.on('error', () => { app.destroy() })
    app.on('close', () => { inside.destroy() })
    inside.on('close', () => { app.destroy() })
    app.pipe(inside).pipe(app)
  }).listen(work, () => { chownSync(work, 0, APP); chmodSync(work, 0o660) })
}

// Her files and what she installed are nothing for the programs of plugins. A plugin sees what she gives its tools.
for (const path of [ROOT, HOME]) { mkdirSync(path, { recursive: true }); chownSync(path, HER, HER); chmodSync(path, 0o700) }
mkdirSync(PLUGINS, { recursive: true })
chmodSync(PLUGINS, 0o711)
await prove()
note(isProven ? 'Apart from the rest of the server.' : `Not apart from the rest of the server: ${problem}`)
startWorker()
open()
setInterval(watch, 1000)
void installAgain().catch((error: unknown) => { note(String(error)) })
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { process.exit(0) })
