/**
 * Private browser-vault socket. Each active profile owns one Chromium, one X server
 * (including the clipboard), and an independent pair of CDP pipes. No TCP listener.
 * @module @nyx-os/browser/door/keeper
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { Duplex, Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { checkedPort, chromiumStart, fileRoot, profileId, screenSize } from './start.ts'

const LARGEST = 100_000_000
const IDLE = 15 * 60_000
const note = (words: string): void => { console.log(`${new Date().toISOString()} ${words}`) }

/** Forward complete NUL-terminated messages only, never a partial command from a broken connection. */
function pass(to: () => { write(data: Buffer): unknown } | undefined): (chunk: Buffer) => void {
  let parts: Buffer[] = []
  return (chunk) => {
    const end = chunk.lastIndexOf(0)
    if (end < 0) { parts.push(chunk); return }
    const whole = Buffer.concat([...parts, chunk.subarray(0, end + 1)])
    parts = [chunk.subarray(end + 1)]
    to()?.write(whole)
  }
}

function directory(path: string): string {
  if (!existsSync(path)) mkdirSync(path, { mode: 0o700 })
  if (!lstatSync(path).isDirectory()) throw new Error('Invalid browser directory.')
  return path
}

function tidy(folder: string): void {
  for (const name of readdirSync(folder)) if (Date.now() - lstatSync(join(folder, name)).mtimeMs > 86_400_000) rmSync(join(folder, name), { recursive: true, force: true })
}

function storage(data: string, profile: string | undefined): { home: string, files: string } {
  let home = directory(join(data, 'browser-profile'))
  const files = fileRoot(profile, data)
  directory(join(data, 'files'))
  if (profile !== undefined) {
    home = directory(join(directory(join(home, 'bots')), profileId(profile)))
    directory(join(data, 'files/bots'))
    directory(files)
  } else if (existsSync(join(home, 'new-profile'))) {
    // Earlier vaults used this directory when recovering the original browser. Never mix it with a Bot.
    home = directory(join(home, 'new-profile'))
  }
  for (const sub of ['in', 'out']) tidy(directory(join(files, sub)))
  // Only reached with no live process for this profile, after a vault restart or a crash.
  for (const name of readdirSync(home)) if (name.startsWith('Singleton')) rmSync(join(home, name), { force: true })
  return { home, files }
}

async function startScreen(env: NodeJS.ProcessEnv): Promise<{ screen: ChildProcess, display: string }> {
  // Xvfb allocates and locks a free display itself, then writes its number when ready.
  const screen = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', `${screenSize(env)}x24`, '-nolisten', 'tcp'], { env, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] })
  return new Promise((resolve, reject) => {
    const fail = (): void => { clearTimeout(timeout); screen.kill(); reject(new Error('The browser display did not start.')) }
    const timeout = setTimeout(fail, 5000)
    screen.once('error', fail)
    screen.once('exit', fail)
    let answer = ''
    const ready = screen.stdio[3] as Readable
    ready.once('error', fail)
    ready.on('data', (chunk: Buffer) => {
      answer += chunk.toString()
      if (!answer.includes('\n')) return
      clearTimeout(timeout)
      screen.off('exit', fail)
      if (!/^\d{1,6}\n$/.test(answer)) { fail(); return }
      resolve({ screen, display: `:${answer.trim()}` })
    })
  })
}

interface Running {
  readonly port: number
  readonly files: string
  readonly chromium: ChildProcess
  readonly done: Promise<void>
  line?: Duplex
  lastUsed: number
  closing: boolean
}

async function stop(bot: Running): Promise<void> {
  if (!bot.closing) {
    bot.closing = true
    bot.line?.destroy()
    // Chromium flushes its cookie database on SIGINT. Wait before reusing the directory.
    bot.chromium.kill('SIGINT')
    const timer = setTimeout(() => { bot.chromium.kill('SIGKILL') }, 6000)
    try { await bot.done } finally { clearTimeout(timer) }
  } else await bot.done
}

async function launch(data: string, profile: string | undefined, port: number, env: NodeJS.ProcessEnv): Promise<Running> {
  const { home, files } = storage(data, profile)
  const start = chromiumStart(home, env, port)
  const childEnv: NodeJS.ProcessEnv = { ...env, ...start.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local/share') }
  // The selected (credential-free) endpoint is already in Chromium's flags.
  delete childEnv.NYX_BROWSER_PROXY
  delete childEnv.NYX_EGRESS
  const { screen, display } = await startScreen(childEnv)
  const chromium = spawn('chromium', start.args, {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    env: { ...childEnv, DISPLAY: display },
  })
  const done = new Promise<void>((resolve) => {
    chromium.once('exit', () => { resolve() })
    chromium.once('error', () => { if (chromium.pid === undefined) resolve() })
  })
  const bot: Running = { port, files, chromium, done, lastUsed: Date.now(), closing: false }
  screen.once('exit', () => { void stop(bot) })
  const output = chromium.stdio[4] as Readable
  const input = chromium.stdio[3] as Writable
  output.on('data', pass(() => bot.line))
  output.on('error', () => { void stop(bot) })
  input.on('error', () => { void stop(bot) })
  void done.then(() => {
    bot.line?.destroy()
    screen.kill()
    if (!bot.closing) note('Chromium ended. The next connection will reopen the same profile.')
  })
  return bot
}

function attach(bot: Running, profile: string | undefined, socket: Duplex, head: Buffer): void {
  bot.line?.destroy()
  bot.line = socket
  bot.lastUsed = Date.now()
  const id = profile === undefined ? '' : `x-nyx-profile: ${profile}\r\n`
  const route = bot.port === 0 ? '' : `x-nyx-egress-port: ${bot.port}\r\n`
  socket.write(`HTTP/1.1 101 Go on\r\nupgrade: cdp\r\nconnection: Upgrade\r\n${id}${route}\r\n`)
  const read = pass(() => {
    if (bot.line !== socket || bot.closing) return undefined
    bot.lastUsed = Date.now()
    return bot.chromium.stdio[3] as Writable
  })
  if (head.length > 0) read(head)
  socket.on('data', read)
  socket.once('close', () => { if (bot.line === socket) delete bot.line })
}

async function file(req: IncomingMessage, res: ServerResponse, url: URL, files: string): Promise<void> {
  if (req.method === 'PUT') {
    const name = (url.searchParams.get('name') ?? '').replace(/[/\\\0]/g, '_').slice(0, 200)
    const size = Number(req.headers['content-length'])
    if (name === '' || name === '.' || name === '..' || !Number.isSafeInteger(size) || size > LARGEST) throw new Error('Invalid upload.')
    tidy(join(files, 'in'))
    const folder = join(files, 'in', randomBytes(12).toString('hex'))
    mkdirSync(folder, { mode: 0o700 })
    await pipeline(req, createWriteStream(join(folder, name), { flags: 'wx', mode: 0o600 }))
    res.end(join(folder, name))
    return
  }
  if (req.method === 'GET') {
    const id = url.searchParams.get('id') ?? ''
    const path = join(files, 'out', id)
    if (!/^[\w-]{8,64}$/.test(id) || !lstatSync(path).isFile()) throw new Error('This file is gone.')
    if (lstatSync(path).size > LARGEST) { rmSync(path, { force: true }); throw new Error('It is larger than 100 MB.') }
    await pipeline(createReadStream(path), res)
    rmSync(path, { force: true })
    return
  }
  res.writeHead(405).end()
}

function requestedProfile(req: IncomingMessage): string | undefined {
  const id = req.headers['x-nyx-profile']
  return id === undefined ? undefined : profileId(String(id))
}

/** The vault is ready before any profile is opened. Never launch on a default route while the app is still choosing one. */
export async function startKeeper(socketPath: string, data: string, env: NodeJS.ProcessEnv): Promise<() => Promise<void>> {
  const active = new Map<string | undefined, Running>()
  const limit = Math.min(8, Math.max(1, Number.parseInt(env.NYX_BROWSER_MAX_PROCESSES ?? '', 10) || 4))
  let ending = false
  // Serialize admission and route changes, not page traffic. No two launchers may clear the same SingletonLock.
  let pending = Promise.resolve()
  const serial = (work: () => Promise<void>): Promise<void> => {
    const next = pending.then(work)
    pending = next.catch(() => undefined)
    return next
  }
  const upgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    if (ending || socket.destroyed) { socket.destroy(); return }
    if (req.method !== 'GET' || req.url !== '/wire' || req.headers.upgrade !== 'cdp') throw new Error('Unknown browser protocol.')
    const profile = requestedProfile(req)
    const raw = req.headers['x-nyx-egress-port']
    if (raw !== undefined && !/^18[1-9]\d{2}$/.test(String(raw))) throw new Error('Invalid route.')
    const port = checkedPort(Number(raw ?? 0))
    let bot = active.get(profile)
    // An older client must not replace a dedicated route with the default. A real route change
    // stops the old profile explicitly before committing a new binding.
    if (bot !== undefined && bot.port !== 0 && port === 0) throw new Error('A private browser route is required.')
    if (bot !== undefined && (bot.closing || bot.port !== port)) { await stop(bot); bot = undefined }
    if (bot === undefined) {
      if (active.size >= limit) {
        const idle = [...active.values()].filter(item => item.line === undefined).sort((a, b) => a.lastUsed - b.lastUsed)[0]
        if (idle === undefined) { socket.end('HTTP/1.1 429 Browser capacity reached\r\n\r\n'); return }
        await stop(idle)
      }
      bot = await launch(data, profile, port, env)
      active.set(profile, bot)
      void bot.done.then(() => { if (active.get(profile) === bot) active.delete(profile) })
    }
    if (!socket.destroyed && !ending) attach(bot, profile, socket, head)
    else if (ending || bot.line === undefined) await stop(bot)
  }

  const answer = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://browser')
    if (url.pathname !== req.url?.split('?')[0]) throw new Error('Invalid browser path.')
    if (req.method === 'GET' && url.pathname === '/status') { res.end(JSON.stringify({ isRunning: !ending, processes: active.size })); return }
    if (req.method === 'POST' && url.pathname === '/stop') {
      const profile = requestedProfile(req)
      await serial(async () => { const bot = active.get(profile); if (bot !== undefined) await stop(bot) })
      res.writeHead(204, { 'x-nyx-profiles': '1' }).end()
      return
    }
    if (req.method === 'HEAD' && url.pathname === '/wire') { res.writeHead(204, { 'x-nyx-profiles': '1' }).end(); return }
    const match = /^(?:\/bots\/([0-9a-f]{64}))?\/file$/.exec(url.pathname)
    if (match !== null) {
      const bot = active.get(match[1])
      if (bot === undefined || bot.closing) throw new Error('No browser profile.')
      await file(req, res, url, bot.files)
      return
    }
    res.writeHead(404).end()
  }
  rmSync(socketPath, { force: true })
  const server = createServer((req, res) => { answer(req, res).catch(() => { if (!res.headersSent) res.writeHead(400); res.end('Browser request failed.') }) })
  server.on('upgrade', (req, socket: Duplex, head: Buffer) => {
    socket.on('error', () => undefined)
    serial(() => upgrade(req, socket, head)).catch(() => { socket.end('HTTP/1.1 503 Browser unavailable\r\n\r\n') })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => { chmodSync(socketPath, 0o660); resolve() })
  })
  const sweep = setInterval(() => {
    void serial(async () => { await Promise.all([...active.values()].filter(bot => Date.now() - bot.lastUsed > IDLE).map(stop)) })
  }, 60_000)
  return async () => {
    ending = true
    clearInterval(sweep)
    server.close()
    await Promise.all([pending, ...[...active.values()].map(stop)])
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.umask(0o077)
  const problem = process.env.NYX_NETWORK_PROBLEM ?? 'the network rules were not set'
  if (problem !== '') {
    note(`The browser stays off, because something that keeps it apart is missing: ${problem}`)
    setInterval(() => undefined, 3_600_000)
  } else {
    const close = await startKeeper(join(process.env.NYX_BROWSER_DOOR ?? '/run/nyx-browser', 'browser.sock'), '/data', process.env)
    for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => {
      setTimeout(() => { process.exit(1) }, 8500).unref()
      void close().then(() => { process.exit(0) })
    })
  }
}
