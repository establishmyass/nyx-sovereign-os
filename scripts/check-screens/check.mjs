/**
 * Use the app in a real browser, on a phone-size and a desktop-size screen, and take pictures of what the owner sees.
 * GitHub's checks run it with their own Chrome and keep the pictures for two weeks. It starts a server of its own in
 * a temporary folder, with a stand-in for the AI model, so it needs no key and touches nothing of yours.
 *
 *   node scripts/check-screens/check.mjs <Chrome's program> [<folder for pictures>] [<part of a scenario's name>]
 *
 * Each file in `scenarios` is one way of using her. It gets the tools below and throws when something is wrong.
 */

import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { totpCode } from '../../packages/auth/src/totp.ts'
import { startTelegramStandin } from '../../packages/channels/tests/support/telegram-standin.ts'
import { startDeepSeekStandin } from '../../packages/llm/tests/support/deepseek-standin.ts'
import { makeOwner } from '../make-owner.mjs'

// This harness uses only local stand-ins. Never let a developer's credentials or a
// provider override select a live destination during a simulated connection.
for (const key of Object.keys(process.env)) {
  if (/(?:_API_KEY|_ACCESS_TOKEN|_AUTH_TOKEN|_BOT_TOKEN|_SECRET_KEY|_CLIENT_SECRET|_BASE_URL)$/.test(key) ||
    ['NYX_MASTER_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GITHUB_TOKEN', 'GH_TOKEN', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'].includes(key)) delete process.env[key]
}

const [chromeProgram = 'google-chrome', pictures = mkdtempSync(join(tmpdir(), 'nyx-screens-')), only = ''] = process.argv.slice(2)
const PORT = Number(process.env.NYX_SCREEN_PORT ?? 3090)
const CHROME_PORT = Number(process.env.NYX_SCREEN_CHROME_PORT ?? 9334)
const HOME = `http://localhost:${PORT}`
const PASSWORD = 'quiet moon over water'
const SIZES = {
  compact: { width: 380, height: 480, deviceScaleFactor: 1, mobile: true },
  narrow: { width: 959, height: 750, deviceScaleFactor: 1, mobile: false },
  wide: { width: 960, height: 750, deviceScaleFactor: 1, mobile: false },
  phone: { width: 360, height: 780, deviceScaleFactor: 2, mobile: true }, desktop: { width: 1360, height: 860, deviceScaleFactor: 1, mobile: false } }
const folder = mkdtempSync(join(tmpdir(), 'nyx-screens-home-'))
const wait = ms => new Promise(done => setTimeout(done, ms))
mkdirSync(pictures, { recursive: true })
/** Pictures that also stand in the log, for somebody who can read only that. */
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const shownParts = (process.env.NYX_PICTURES_IN_LOG ?? '').split(',').map(part => part.trim()).filter(Boolean)
const SHOWN = shownParts.length > 0 ? new RegExp(`^(?:${shownParts.map(escapeRegex).join('|')})`) : undefined

async function until(what, attempt, seconds = 12) {
  let problem
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(100)) {
    try {
      const found = await attempt()
      if (found) return found
    } catch (error) {
      problem = error
    }
  }
  throw new Error(`${what} didn't happen. ${problem?.message ?? ''}`)
}

// ── The AI model, played from a script ─────────────────────────────────────
const parts = []
const telegram = await startTelegramStandin()
const model = await startDeepSeekStandin({
  replies: (request) => {
    // A planner request is a separate model turn. Progress reminders do not
    // replace the original user message in the scripted executor conversation.
    if (String(request.messages[0]?.content).includes('You are the planner for one private conversation')) {
      const { stage, owner, proposedReply } = JSON.parse(String(request.messages.at(-1)?.content))
      const planning = stage === 'plan'
      return { content: JSON.stringify({
        states: owner.map(() => planning ? 'continue' : proposedReply ? 'done' : 'needs_review'),
        next: planning ? 'Complete the current task and verify the result.' : '',
      }) }
    }
    const asked = request.messages.findLastIndex(message => message.role === 'user' && !String(message.content).trimStart().startsWith('[Work in progress.'))
    // With a picture it is a list of parts.
    const words = [request.messages[asked]?.content ?? ''].flat().map(part => part.text ?? part).join('\n')
    const part = parts.findLast(item => item.pattern.test(words))
    const step = request.messages.slice(asked + 1).filter(message => message.role === 'assistant').length
    return part?.replies[Math.min(step, part.replies.length - 1)] ?? { content: 'Okay.' }
  },
})
/** What she answers to a message that fits the pattern: one reply for each step she takes. */
const answer = (pattern, ...replies) => { parts.push({ pattern, replies }) }

const said = []
function start(program, args, env = {}) {
  const child = spawn(program, args, { env: { ...process.env, ...env } })
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { said.push(String(data)) })
  return child
}
// Use the same override as cli/tests/outside to exercise a staged distribution.
const PROGRAM = process.env.NYX_OUTSIDE_BIN ?? join(import.meta.dirname, '../../packages/cli/dist/bin.js')
const { secret, usedStep } = await makeOwner(process.execPath, [PROGRAM, 'setup', 'password'], PASSWORD, { ...process.env, NYX_HOME: join(folder, 'home') })
const startServer = () => start(process.execPath, ['--import', join(import.meta.dirname, 'example-page.mjs'), PROGRAM, 'up', '--port', String(PORT)], {
  NYX_RELEASE_FILE: join(folder, 'test-release'), NYX_HOME: join(folder, 'home'), NYX_WORKSPACE: join(folder, 'work'), NYX_WALLS: 'off', DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: model.baseUrl, TELEGRAM_API_URL: telegram.url, TZ: 'America/Chicago',
  NYX_BROWSER_DOOR: join(folder, 'browser'), NYX_DESKTOP_DOOR: join(folder, 'desktop'), NYX_SERVER_CARE_SOCKET: join(folder, 'care/door/care.sock'), NYX_DOMAIN_IN_APP: 'true', NYX_SERVER_ADDRESS: '203.0.113.7',
})
let server = startServer()
const isUp = () => until('The start of the server', async () => (await fetch(`${HOME}/api/health`)).ok, 30)
/** Stop her, do something without her, and start her again with the same home. */
async function restart(meanwhile = async () => undefined) {
  const ended = new Promise((done) => { server.once('exit', done) })
  server.kill()
  await ended
  try { await meanwhile() } finally { server = startServer() }
  await isUp()
}
const chrome = start(chromeProgram, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', `--remote-debugging-port=${CHROME_PORT}`, `--user-data-dir=${join(folder, 'chrome')}`, 'about:blank'], { TZ: 'America/Chicago' })

/** One tab, driven the way a person uses it: by what stands on the screen. */
async function openTab() {
  const target = await until('Chrome\'s start', async () => (await (await fetch(`http://127.0.0.1:${CHROME_PORT}/json/list`)).json()).find(item => item.type === 'page'), 30)
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail })
  const waiting = new Map()
  const problems = []
  /** Requests without an end, for finding out why something hangs. */
  const requests = new Map()
  let id = 0
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data)
    if (message.id !== undefined) {
      const { done, fail } = waiting.get(message.id)
      waiting.delete(message.id)
      if (message.error) fail(new Error(message.error.message))
      else done(message.result)
    } else if (message.method === 'Network.requestWillBeSent') {
      requests.set(message.params.requestId, `${message.params.request.method} ${message.params.request.url.replace(HOME, '')}`)
    } else if (message.method === 'Network.loadingFinished') {
      requests.delete(message.params.requestId)
    } else if (message.method === 'Network.loadingFailed') {
      requests.set(message.params.requestId, `${requests.get(message.params.requestId)}: ${message.params.errorText}`)
    } else if (message.method === 'Runtime.exceptionThrown') {
      const { exception, text } = message.params.exceptionDetails
      problems.push(exception?.description ?? text)
    } else if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error' && !/40[19]|favicon/.test(message.params.entry.text)) {
      problems.push(`${message.params.entry.text} ${message.params.entry.url ?? ''}`)
    }
  }
  const send = (method, params = {}) => new Promise((done, fail) => { id += 1; waiting.set(id, { done, fail }); socket.send(JSON.stringify({ id, method, params })) })
  await send('Page.enable'); await send('Runtime.enable'); await send('Log.enable'); await send('Network.enable')
  const run = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true })
    if (exceptionDetails !== undefined) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result.value
  }
  const tab = {
    problems, requests, run, send,
    async size(name) {
      await send('Emulation.setDeviceMetricsOverride', SIZES[name])
      await send('Emulation.setTouchEmulationEnabled', { enabled: SIZES[name].mobile })
      tab.sizeName = name
    },
    async open(path) {
      await send('Page.navigate', { url: `${HOME}${path}` })
      await until(`The page ${path}`, () => run('document.readyState === "complete" && document.body.innerText.trim() !== ""'))
      await wait(250)
    },
    /** Isolated legacy links for checks that need distinct message histories on the same test server. */
    async openArchive(name) {
      const id = `app-test_${name}_${tab.sizeName}`
      await tab.open(`/?chat=${id}`)
      await until(`Opening ${id}`, () => run(`new URLSearchParams(location.search).get('chat') === ${JSON.stringify(id)} && !!document.querySelector('.composer textarea:not(:disabled)')`))
      return id
    },
    /** Reproduce first use in the temporary owner's account, including after offline reads. */
    async clearTestMain() {
      await run(`(async () => {
        if (location.origin !== ${JSON.stringify(HOME)}) throw new Error('Expected the temporary test server.')
        const response = await fetch('/api/sessions?id=app-main', { method: 'DELETE' })
        if (!response.ok || !(await response.json()).ok) throw new Error('Could not clear the test conversation.')
        await window.NyxDb?.dropCache('/api/conversation?sessionId=app-main')
      })()`)
    },
    text: () => run('document.body.innerText'),
    /** Wait until these words stand on the screen. */
    sees: (words, seconds) => until(`"${words}" on the screen`, async () => {
      const text = await tab.text()
      if (words instanceof RegExp ? words.test(text) : text.includes(words)) return true
      throw new Error(`There is:\n${text.slice(0, 1500)}`)
    }, seconds),
    /** Press the button, link or summary with this label. The last one on top counts, so an open dialog wins. `inside` is a selector for one part of the screen. */
    press: (label, inside) => until(`Pressing "${label}"`, () => run(`(() => {
      const root = [...document.querySelectorAll('dialog[open]')].at(-1) ?? document.querySelector(${JSON.stringify(inside ?? ':root')})
      const all = [...root.querySelectorAll('button, a, summary, label.check, [role=button]')].filter(item => item.checkVisibility({ visibilityProperty: true }) && !item.disabled)
      const nameOf = item => (item.getAttribute('aria-label') ?? item.innerText).trim()
      const found = all.find(item => nameOf(item) === ${JSON.stringify(label)}) ?? all.find(item => nameOf(item).startsWith(${JSON.stringify(label)}))
      if (found === undefined) throw new Error('There is: ' + all.map(nameOf).join(' | ').slice(0, 900))
      found.scrollIntoView({ block: 'center' })
      found.click()
      return true
    })()`)),
    /** Fill in the field with this label or name. */
    fill: (label, value) => until(`Filling in "${label}"`, () => run(`(() => {
      const root = [...document.querySelectorAll('dialog[open]')].at(-1) ?? document
      const field = [...root.querySelectorAll('input, textarea, select')].find(item => [item.getAttribute('aria-label'), item.name, item.labels?.[0]?.innerText.trim(), item.placeholder].includes(${JSON.stringify(label)}))
      if (field === undefined) throw new Error('No such field.')
      if (field.disabled || field.closest('[inert]')) return false
      field.scrollIntoView({ block: 'center' })
      field.focus()
      field.value = ${JSON.stringify(value)}
      field.dispatchEvent(new Event('input', { bubbles: true }))
      field.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    })()`)),
    async write(message) {
      await until('The field for a message', () => run('document.querySelector(".composer textarea:not(:disabled)") !== null'))
      await run(`(() => { const field = document.querySelector('.composer textarea'); field.value = ${JSON.stringify(message)}; field.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.composer .send').click() })()`)
    },
    /** A picture of the screen. It also checks that nothing is wider than the screen. */
    async shot(name) {
      await wait(350)
      const wide = await run(`(() => {
        const width = document.documentElement.clientWidth
        const isInScroller = item => { for (let el = item.parentElement; el; el = el.parentElement) if (/auto|scroll|hidden/.test(getComputedStyle(el).overflowX)) return true; return false }
        return [...document.querySelectorAll('body *')].filter(item => item.checkVisibility() && item.getBoundingClientRect().right > width + 1 && !isInScroller(item)).slice(0, 3).map(item => item.outerHTML.slice(0, 160))
      })()`)
      const { data } = await send('Page.captureScreenshot')
      writeFileSync(join(pictures, `${name}-${tab.sizeName}.png`), Buffer.from(data, 'base64'))
      if (SHOWN !== undefined && SHOWN.test(`${name}-${tab.sizeName}`)) {
        const small = await send('Page.captureScreenshot', { format: 'jpeg', quality: 45 })
        for (let at = 0; at < small.data.length; at += 8000) console.log(`PICTURE ${name}-${tab.sizeName} ${small.data.slice(at, at + 8000)}`)
      }
      if (wide.length > 0) throw new Error(`${name} is wider than the ${tab.sizeName}: ${wide.join('\n')}`)
    },
  }
  return tab
}

let cookie = ''
const api = async (path, body) => {
  const response = await fetch(`${HOME}${path}`, { headers: { cookie, origin: HOME, 'content-type': 'application/json' }, ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) })
  const data = await response.json()
  if (!response.ok || data.ok === false) throw new Error(`${path}: ${JSON.stringify(data)}`)
  const found = /nyx_session=[^;]+/.exec(response.headers.get('set-cookie') ?? '')?.[0]
  if (found !== undefined) cookie = found
  return data
}

let failed = 0
let page
try {
  await isUp()
  // The code of the next half minute counts already, and the one of the setup is used up.
  await api('/api/auth/sign-in', { password: PASSWORD, code: totpCode(secret, usedStep + 1), deviceName: 'The check' })
  page = await openTab()
  await page.size('phone')
  await page.open('/')
  // The browser takes over the sign-in of the check. The sign-in page itself is tried with the desktop app.
  await page.send('Network.setCookie', { url: HOME, name: 'nyx_session', value: cookie.slice(cookie.indexOf('=') + 1), httpOnly: true, sameSite: 'Strict' })

  for (const file of readdirSync(join(import.meta.dirname, 'scenarios')).filter(name => name.endsWith('.mjs') && only.split(',').some(part => name.includes(part))).sort()) {
    const { default: scenario, title } = await import(`./scenarios/${file}`)
    page.problems.length = 0
    try {
      await scenario({ page, api, answer, model, telegram, until, wait, restart, folder, home: HOME })
      if (page.problems.length > 0) throw new Error(`The page reported: ${page.problems.join('\n')}`)
      console.log(`ok      ${title}`)
    } catch (error) {
      failed += 1
      console.log(`Open or failed requests: ${[...page.requests.values()].slice(-15).join(' | ')}`)
      console.log(`FAILED  ${title}\n        ${String(error.message).replaceAll('\n', '\n        ')}`)
      if (page.problems.length > 0) console.log(`        The page reported: ${page.problems.join('\n        ')}`)
      await page.shot(`failed-${file.replace('.mjs', '')}`).catch(() => undefined)
    }
  }
  if (model.refusals.length > 0) throw new Error(`The model would have refused: ${JSON.stringify(model.refusals)}`)
} catch (error) {
  console.log(said.join('').slice(-3000))
  throw error
} finally {
  // Dispose of this run's stand-in account and browser profile only after
  // both writers stop. Screenshots are in a separate output directory.
  const stop = child => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) { resolve(); return }
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    child.once('exit', () => { clearTimeout(timer); resolve() })
    child.kill()
  })
  await Promise.all([stop(chrome), stop(server), model.close(), telegram.close()])
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
}
console.log(failed === 0 ? `\nEverything works. Pictures: ${pictures}` : `\n${failed} didn't work.`)
process.exit(failed === 0 ? 0 : 1)
