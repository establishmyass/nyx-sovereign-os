/**
 * Try the built app the way its owner does: start it, give it the address of a server, sign in and open the chat.
 * GitHub's checks run this on Linux, Windows and macOS, with a server of its own that is thrown away afterwards.
 *
 *   node tests/installed.mjs <the installed program> [<folder for pictures>]
 */

import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { totpCode, totpStep } from '../../../packages/auth/dist/index.js'
import { makeOwner } from '../../../scripts/make-owner.mjs'
import { startDeepSeekStandin } from '../../../packages/llm/tests/support/deepseek-standin.ts'
import { addProgram, answerOf, checkExternalLink, useThisComputer } from './support/use-this-computer.mjs'

const [program = '', pictures = mkdtempSync(join(tmpdir(), 'nyx-pictures-'))] = process.argv.slice(2)
const PORT = 3080
const PASSWORD = 'quiet moon over water'
const folder = mkdtempSync(join(tmpdir(), 'nyx-installed-'))
const wait = ms => new Promise(done => setTimeout(done, ms))
mkdirSync(pictures, { recursive: true })

async function until(what, attempt, seconds = 40) {
  let problem
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(400)) {
    try {
      const found = await attempt()
      if (found) return found
    } catch (error) {
      problem = error
    }
  }
  throw new Error(`${what} didn't happen. ${problem ?? ''}`)
}
const log = []
function start(file, args, env = {}) {
  const child = spawn(file, args, { env: { ...process.env, ...env } })
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { log.push(String(data)) })
  return child
}
/** One page of the app, over its debugging port. */
const talkTo = async (address) => {
  const line = new WebSocket(address)
  await new Promise((done, fail) => { line.addEventListener('open', done, { once: true }); line.addEventListener('error', () => { fail(new Error(`Nothing answers at ${address}.`)) }, { once: true }) })
  let count = 0
  const waiting = new Map()
  line.addEventListener('message', ({ data }) => {
    const { id, result, error } = JSON.parse(data)
    waiting.get(id)?.(result, error)
    waiting.delete(id)
  })
  return { send: (method, params = {}) => new Promise((done, fail) => {
    const id = count += 1
    const timer = setTimeout(() => { fail(new Error(`${method} got no answer.`)) }, 15_000)
    waiting.set(id, (result, error) => { clearTimeout(timer); if (error === undefined) done(result); else fail(new Error(error.message)) })
    line.send(JSON.stringify({ id, method, params }))
  }) }
}

const model = await startDeepSeekStandin({ replies: answerOf })
const nyx = fileURLToPath(new URL('../../../packages/cli/dist/bin.js', import.meta.url))
const { secret, usedStep } = await makeOwner(process.execPath, [nyx, 'setup', 'password'], PASSWORD, { ...process.env, NYX_HOME: join(folder, 'server') })
const server = start(process.execPath, [nyx, 'up', '--port', String(PORT)], {
  NYX_HOME: join(folder, 'server'), NYX_WORKSPACE: join(folder, 'work'), DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: model.baseUrl,
})
const appArgs = [`--user-data-dir=${join(folder, 'app')}`, '--remote-debugging-port=9333']
let app
try {
  await until('The start of the server', async () => (await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok)
  console.log(`ok  the server runs on ${process.platform}`)

  app = start(program, appArgs, process.platform === 'linux' ? addProgram(join(folder, 'menu')) : {})
  const page = async (part) => {
    const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
    return list.find(target => target.type === 'page' && target.url.includes(part))
  }
  const open = async (part) => {
    const target = await until(`The page ${part}`, () => page(part))
    const client = await talkTo(target.webSocketDebuggerUrl)
    const run = async (expression) => {
      const { result, exceptionDetails } = await client.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true })
      if (exceptionDetails !== undefined) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
      return result.value
    }
    const picture = async (name) => { writeFileSync(join(pictures, `${process.platform}-${name}.png`), Buffer.from((await client.send('Page.captureScreenshot')).data, 'base64')) }
    return { run, picture }
  }

  const connect = await open('connect.html')
  await until('The first screen', () => connect.run('document.querySelector("form button:enabled") !== null'))
  const refused = await connect.run('nyxDesktop.openInBrowser().then(() => false, error => error.message.includes("This page may not do that"))')
  if (!refused) throw new Error('A page without a server could invoke the browser handoff.')
  await connect.picture('1-address')
  await connect.run(`document.querySelector('#address').value = 'localhost:${PORT}'; document.querySelector('button').click()`)
  const signIn = await open('/sign-in')
  await until('The sign-in page', () => signIn.run('document.querySelector("#code") !== null'))
  console.log('ok  it asks for the address and opens the sign-in')

  // A code works once, so wait for the next one.
  while (totpStep() <= usedStep) await wait(300)
  await signIn.run(`document.querySelector('#password').value = ${JSON.stringify(PASSWORD)}; document.querySelector('#code').value = '${totpCode(secret, totpStep())}'; document.querySelector('button[type=submit]').click()`)
  const nyx = await open(`localhost:${PORT}/`)
  await until('The main bot', () => nyx.run('location.pathname === "/" && location.search === "" && document.querySelector(".composer textarea") !== null'))
  await wait(800)
  await nyx.picture('2-chat')
  console.log('ok  the owner signs in and sees the chat')

  const before = await nyx.run('nyxDesktop.settings()')
  if (!before.shortcutWorks) throw new Error(`The shortcut doesn't work: ${JSON.stringify(before)}`)
  if (await nyx.run('typeof require + typeof process') !== 'undefinedundefined') throw new Error('The page can reach the computer.')
  await nyx.run('nyxDesktop.notify({ title: "Nyx", body: "A test", url: "/activity" })')
  console.log('ok  the shortcut works, an alert goes out, and the page can\'t reach the computer')

  const { isOn, canBe } = await nyx.run('nyxDesktop.computer.state()')
  if (isOn !== false || typeof canBe !== 'boolean') throw new Error('She may use this computer, and nobody said so.')
  const problem = await nyx.run('nyxDesktop.connect("nyx.example.com").then(() => "it did", error => error.message)')
  if (!problem.includes('This page may not do that')) throw new Error(`A page of the server chose another server: ${problem}`)
  console.log('ok  she may not use this computer until the owner says so')
  if (process.platform === 'linux') {
    // The former menu accelerator must not reload the main bot or discard a draft.
    await nyx.run('document.querySelector(".composer textarea").value = "Unsent draft"')
    execFileSync('xdotool', ['key', 'ctrl+n'])
    await wait(500)
    if (!await nyx.run('location.search === "" && document.querySelector(".composer textarea")?.value === "Unsent draft"')) throw new Error('Ctrl+N replaced the current conversation.')
    await nyx.run('document.querySelector(".composer textarea").value = ""')
    console.log('ok  Ctrl+N leaves the current conversation and draft intact')
    await checkExternalLink(nyx, join(folder, 'menu'), until)
    console.log('ok  external links open in the desktop handler without leaving Nyx')
    await useThisComputer({ nyx, until, wait, pictures })
  }

  const startsWithComputer = () => {
    if (process.platform === 'win32') return execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'], { encoding: 'utf8' }).includes('Nyx.exe')
    if (process.platform === 'linux') {
      const entry = readFileSync(join(process.env.XDG_CONFIG_HOME ?? join(process.env.HOME ?? '', '.config'), before.version.includes('-developer.') ? 'autostart/nyx-developer.desktop' : 'autostart/nyx-desktop.desktop'), 'utf8')
      return entry.includes('--hidden') && (!program.endsWith('.AppImage') || entry.includes(program))
    }
    return true
  }
  await nyx.run('nyxDesktop.change({ openAtLogin: true })')
  if (!startsWithComputer()) throw new Error('It doesn\'t start with the computer.')
  await nyx.run('nyxDesktop.change({ openAtLogin: false })')
  if (process.platform !== 'darwin') console.log('ok  it can start with the computer')

  const second = start(program, appArgs.slice(0, 1))
  const code = await Promise.race([new Promise(done => second.on('exit', done)), wait(15_000).then(() => 'still running')])
  if (code !== 0) throw new Error(`A second start should only show the first one: ${code}`)
  console.log('ok  a second start shows the first one')

  // The app keeps one browser partition. Reconnecting to the same address must start a fresh session.
  await nyx.run('localStorage.setItem("nyx-test-private", "old"); setTimeout(() => nyxDesktop.disconnect(), 50); true')
  const disconnected = await open('connect.html')
  await until('The connection form is ready', () => disconnected.run('document.querySelector("form button:enabled") !== null'))
  if ((await disconnected.run('nyxDesktop.settings()')).server !== '') throw new Error('The previous server was not forgotten.')
  await disconnected.run(`document.querySelector('#address').value = 'localhost:${PORT}'; document.querySelector('button').click()`)
  const again = await open('/sign-in')
  await until('The login and local data are gone', () => again.run('document.querySelector("#code") !== null && localStorage.getItem("nyx-test-private") === null'))
  if ((await again.run('nyxDesktop.computer.state()')).isOn) throw new Error('A computer pairing survived a server change.')
  console.log('ok  disconnect clears the local session, browser storage and computer pairing')
} catch (error) {
  console.error(log.join('').slice(-6000))
  throw error
} finally {
  app?.kill()
  server.kill()
}
process.exit(0)
