/**
 * Runs in the container of her browser, as a user without rights. It starts the screen and Chromium, and passes on what
 * the app says through a socket that only the app has. Chromium listens at no port, so no page can reach its controls.
 * @module @nyx-os/browser/door/keeper
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { Duplex, Readable, Writable } from 'node:stream'
import { buildStealthChromiumArgs, resolveBrowserBinary } from '../stealth.ts'

const SOCKET = join(process.env.NYX_BROWSER_DOOR ?? '/run/nyx-browser', 'browser.sock')
const PROFILE = '/data/browser-profile'
/** Where a new profile begins when Chromium can't read the one from before, which stays. */
const NEW_PROFILE = join(PROFILE, 'new-profile')
const FILES = '/data/files'
const [IN, OUT] = [join(FILES, 'in'), join(FILES, 'out')]
const SIZE = /^\d{3,4}x\d{3,4}$/.test(process.env.BROWSER_SIZE ?? '') ? process.env.BROWSER_SIZE ?? '' : '1280x900'
const LARGEST = 100_000_000
const note = (words: string): void => { console.log(`${new Date().toISOString()} ${words}`) }

let chromium: ChildProcess | undefined
let line: Duplex | undefined
let startedAt = 0
let profile = existsSync(NEW_PROFILE) ? NEW_PROFILE : PROFILE
/** How often in a row Chromium ended right after its start. */
let quickEnds = 0
/** Whether it still has to show that a new profile helps. */
let isTryingNew = false
let isEnding = false

/** Give the zero-ended messages of one side to the other, whole ones only, so that a line that breaks off leaves no half message. */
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

function startScreen(): void {
  rmSync('/tmp/.X99-lock', { force: true })
  rmSync('/tmp/.X11-unix/X99', { force: true })
  const screen = spawn('Xvfb', [':99', '-screen', '0', `${SIZE}x24`, '-nolisten', 'tcp'], { stdio: 'ignore' })
  let screenDone = false
  const onScreenEnd = (reason: string): void => {
    if (screenDone) return
    screenDone = true
    note(`The screen ended (${reason}), so all starts again.`)
    process.exit(1)
  }
  screen.once('error', (err) => { onScreenEnd(err.message) })
  screen.once('exit', (code, sig) => { onScreenEnd(String(code ?? sig ?? 'signal')) })
}

function startChromium(): void {
  // After a crash or an update these say that the profile is still in use by a container that is gone.
  for (const name of readdirSync(profile)) if (name.startsWith('Singleton')) rmSync(join(profile, name), { force: true })
  startedAt = Date.now()
  const binary = resolveBrowserBinary(process.env)
  const args = buildStealthChromiumArgs({
    profileDir: profile,
    windowSize: SIZE,
    noSandbox: process.env.NYX_BROWSER_NO_SANDBOX === '1',
    disableGpu: process.env.NYX_BROWSER_GPU !== '1',
    stealth: process.env.NYX_BROWSER_STEALTH !== '0',
    ...(process.env.NYX_BROWSER_PROXY ? { proxyServer: process.env.NYX_BROWSER_PROXY } : {}),
    ...(process.env.NYX_BROWSER_LOCALE ? { locale: process.env.NYX_BROWSER_LOCALE } : {}),
  })
  const child = spawn(binary, args, {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      DISPLAY: ':99',
      ...(process.env.NYX_BROWSER_TIMEZONE ? { TZ: process.env.NYX_BROWSER_TIMEZONE } : {}),
    },
  })
  chromium = child
  ;(child.stdio[4] as Readable).on('data', pass(() => line))
  ;(child.stdio[3] as Writable).on('error', () => undefined)
  let handled = false
  const onChildDone = (reason: string, signal: NodeJS.Signals | null, isSpawnError: boolean): void => {
    if (handled) return
    handled = true
    if (isEnding) process.exit(0)
    note(`Chromium ended (${reason}). It starts again.`)
    chromium = undefined
    line?.destroy()
    const wasQuick = Date.now() - startedAt < 10_000
    // Do not rotate user profile on binary config/spawn errors (e.g. ENOENT) or OOM SIGKILL.
    if (!isSpawnError && signal !== 'SIGKILL') changeProfile(wasQuick)
    setTimeout(startChromium, wasQuick ? 5000 : 500)
  }
  child.once('error', (err) => { onChildDone(err.message, null, true) })
  child.once('exit', (code, signal) => { onChildDone(String(code ?? signal ?? 'by a signal'), signal, false) })
}

/** Three quick ends in a row: try a new profile. If that doesn't help either, the one from before was not to blame. */
function changeProfile(wasQuick: boolean): void {
  quickEnds = wasQuick ? quickEnds + 1 : 0
  if (!wasQuick) isTryingNew = false
  if (quickEnds === 3 && profile === PROFILE) {
    note('Chromium can\'t work with the profile that is there. It stays, and a new one begins beside it, without the sign-ins.')
    mkdirSync(NEW_PROFILE)
    profile = NEW_PROFILE
    isTryingNew = true
  } else if (quickEnds === 6 && isTryingNew) {
    note('A new profile doesn\'t help, so she keeps the one from before.')
    rmSync(NEW_PROFILE, { recursive: true, force: true })
    profile = PROFILE
    isTryingNew = false
  }
}

async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://browser')
  if (req.method === 'GET' && url.pathname === '/status') { res.end(JSON.stringify({ isRunning: chromium !== undefined })); return }
  if (req.method === 'PUT' && url.pathname === '/file') {
    const name = (url.searchParams.get('name') ?? '').replace(/[/\\\0]/g, '_').slice(0, 200)
    if (name === '' || name === '.' || name === '..' || Number(req.headers['content-length']) > LARGEST) throw new Error('This file can\'t be handed over.')
    tidy(IN)
    const folder = join(IN, randomBytes(8).toString('hex'))
    mkdirSync(folder)
    await pipeline(req, createWriteStream(join(folder, name), { flags: 'wx' }))
    res.end(join(folder, name))
    return
  }
  if (req.method === 'GET' && url.pathname === '/file') {
    const id = url.searchParams.get('id') ?? ''
    const path = join(OUT, id)
    if (!/^[\w-]{8,64}$/.test(id) || !lstatSync(path).isFile()) throw new Error('This file is gone.')
    if (lstatSync(path).size > LARGEST) { rmSync(path, { force: true }); throw new Error('It is larger than 100 MB.') }
    await pipeline(createReadStream(path), res)
    rmSync(path, { force: true })
    return
  }
  res.writeHead(404)
  res.end()
}

/** What was handed over for a form stays for a day. */
function tidy(folder: string): void {
  for (const name of readdirSync(folder)) if (Date.now() - lstatSync(join(folder, name)).mtimeMs > 86_400_000) rmSync(join(folder, name), { recursive: true, force: true })
}

const problem = process.env.NYX_NETWORK_PROBLEM ?? 'the network rules were not set'
if (problem !== '') {
  note(`Her browser stays off, because something that keeps it apart is missing: ${problem}`)
  setInterval(() => undefined, 3_600_000)
} else {
  note('Apart from the rest of the server.')
  for (const folder of [PROFILE, IN, OUT]) mkdirSync(folder, { recursive: true })
  for (const folder of [IN, OUT]) tidy(folder)
  startScreen()
  for (let i = 0; i < 40 && !existsSync('/tmp/.X11-unix/X99'); i += 1) await new Promise((done) => { setTimeout(done, 250) })
  startChromium()
  rmSync(SOCKET, { force: true })
  const server = createServer((req, res) => { answer(req, res).catch((error: unknown) => { if (!res.headersSent) res.writeHead(400); res.end(error instanceof Error ? error.message : String(error)) }) })
  server.on('upgrade', (_req, socket: Duplex, head: Buffer) => {
    const commands = chromium?.stdio[3] as Writable | null | undefined
    if (commands === undefined || commands === null) { socket.end('HTTP/1.1 503 Starting\r\n\r\n'); return }
    // There is one app. A new line takes the place of an old one that nobody ended.
    line?.destroy()
    line = socket
    socket.write('HTTP/1.1 101 Go on\r\nupgrade: cdp\r\nconnection: Upgrade\r\n\r\n')
    const read = pass(() => chromium?.stdio[3] as Writable | undefined)
    if (head.length > 0) read(head)
    socket.on('data', read)
    socket.on('error', () => undefined)
    socket.once('close', () => { if (line === socket) line = undefined })
  })
  server.listen(SOCKET, () => { chmodSync(SOCKET, 0o660) })
}
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => {
  isEnding = true
  // Chromium writes the last sign-ins down when it closes, but at SIGTERM it ends without that. Docker waits ten seconds.
  if (chromium?.kill('SIGINT') !== true) process.exit(0)
  setTimeout(() => { process.exit(0) }, 8000)
})
