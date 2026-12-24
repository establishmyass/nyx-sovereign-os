/**
 * Check the running server setup from deploy/vps the way the owner uses it: through Caddy, with sovereignctl, and
 * with the program for a home PC. GitHub's checks run it on a fresh machine. It sets a password, restarts everything
 * and puts back a backup, so never run it against a server that you use.
 *
 *   NODE_EXTRA_CA_CERTS=<Caddy's root.crt> node scripts/check-server.mjs
 */

import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { totpCode, totpStep } from '../packages/auth/src/totp.ts'
import { startDeepSeekStandin } from '../packages/llm/tests/support/deepseek-standin.ts'

const HOME = 'https://localhost'
const PASSWORD = 'quiet moon over water'
const VPS = resolve(import.meta.dirname, '../deploy/vps')
const wait = ms => new Promise(done => setTimeout(done, ms))

function check(isRight, what, seen) {
  if (!isRight) throw new Error(`${what}${seen === undefined ? '' : `\nInstead: ${typeof seen === 'string' ? seen : JSON.stringify(seen)}`}`)
  console.log(`ok  ${what}`)
}
function sovereignctl(...args) {
  return execFileSync(join(VPS, 'sovereignctl'), args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
}
async function until(what, attempt, seconds = 90) {
  let problem
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(1000)) {
    try {
      const found = await attempt()
      if (found) return found
    } catch (error) {
      problem = error
    }
  }
  throw new Error(`${what} didn't happen within ${seconds} seconds.${problem === undefined ? '' : ` ${problem.cause ?? problem}`}`)
}

let cookie = ''
async function call(path, body) {
  const response = await fetch(HOME + path, {
    headers: { cookie, origin: HOME, 'content-type': 'application/json' },
    redirect: 'manual',
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let data
  try { data = JSON.parse(text) } catch { data = {} }
  return { status: response.status, headers: response.headers, text, data }
}
const sessionOf = response => /nyx_session=[^;]+/.exec(response.headers.get('set-cookie') ?? '')?.[0] ?? ''
/** An authenticator code works once, so wait for one that wasn't used yet. */
let usedStep = 0
async function freshCode(secret) {
  while (totpStep() <= usedStep) await wait(500)
  usedStep = totpStep()
  return totpCode(secret, usedStep)
}
/** Open a WebSocket to the browser's screen by hand, to see the server's answer and the first words behind it. */
function openScreen(withCookie) {
  return new Promise((done, fail) => {
    const req = request(`${HOME}/browser-live/websockify`, {
      headers: {
        connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'bnl4LWNoZWNrLXNlcnZlcg==', 'sec-websocket-protocol': 'binary',
        origin: HOME, ...(withCookie ? { cookie } : {}),
      },
    })
    req.setTimeout(10_000, () => { req.destroy(new Error('No answer.')) })
    req.on('response', (response) => { response.resume(); done({ status: response.statusCode, words: '' }) })
    req.on('upgrade', (response, socket, head) => {
      const finish = (data) => { socket.destroy(); done({ status: response.statusCode, words: data.toString('latin1') }) }
      if (head.length > 0) finish(head)
      else socket.once('data', finish)
    })
    req.on('error', fail)
    req.end()
  })
}

const replies = []
const model = await startDeepSeekStandin({ port: 4010, host: '0.0.0.0', replies: () => replies.shift() ?? { content: 'Nothing to add.' } })
/** Write to her and wait for the end of her answer. */
async function say(text, ...answers) {
  replies.push(...answers)
  const sent = await call('/api/messages', { text, sessionId: 'check' })
  if (!sent.data.ok) throw new Error(`The message was refused: ${sent.text}`)
  return until('Her answer', async () => {
    const { data } = await call('/api/conversation?sessionId=check')
    return data.openRuns.length === 0 ? data.messages : undefined
  })
}

let bridge
try {
  // ── The front door ──
  await until('The health check', async () => (await call('/api/health')).status === 200)
  console.log('ok  she answers over https')
  const plain = await fetch('http://localhost/', { redirect: 'manual' })
  check(plain.status === 308 && plain.headers.get('location') === `${HOME}/`, 'http leads to https', plain.status)
  check((await call('/api/nyx')).status === 401, 'nobody gets in before the setup')

  const link = /https?:\S+/.exec(sovereignctl('setup-link'))?.[0] ?? ''
  check(link.startsWith(`${HOME}/setup#token=`), 'the setup link has the address of the server', link.replace(/token=.*/, 'token=…'))
  const token = decodeURIComponent(new URL(link).hash.slice('#token='.length))
  const { data: draft } = await call('/api/auth/setup/start', { token })
  const finished = await call('/api/auth/setup/finish', { token, draftId: draft.draftId, password: PASSWORD, code: await freshCode(draft.secret), deviceName: 'First device' })
  check(finished.status === 200 && finished.data.recoveryCodes?.length === 10, 'the password and the authenticator app are set', finished.text)
  cookie = ''
  const signedIn = await call('/api/auth/sign-in', { password: PASSWORD, code: await freshCode(draft.secret) })
  cookie = sessionOf(signedIn)
  check(cookie !== '' && /; ?Secure/i.test(signedIn.headers.get('set-cookie')), 'a second device signs in, and its cookie travels only over https', signedIn.text)
  check((await call('/')).text.includes('<title>Nyx'), 'the app opens')

  // ── She works ──
  const browser = await say('What does your own sign-in page say?',
    { toolCalls: [{ name: 'browser_cdp', arguments: { op: 'navigate', url: 'http://sovereign:3080/sign-in' } }] },
    { toolCalls: [{ name: 'browser_cdp', arguments: { op: 'snapshot' } }] },
    { content: 'It says welcome back.' })
  check(browser.some(message => message.role === 'tool' && message.content.includes('Welcome back')), 'she reads a page in the browser container', browser.filter(message => message.role === 'tool').map(message => message.content.slice(0, 400)))

  const working = say('Where do you run?',
    { toolCalls: [{ name: 'bash_exec', arguments: { command: 'id -u; pwd; touch hello.txt && echo wrote; touch /app/changed || echo refused' } }] },
    { content: 'In my own folder.' })
  const question = await until('Her question', async () => (await call('/api/approvals')).data.pending[0], 20)
  await call('/api/approvals/decide', { code: question.code, decision: 'approve' })
  const command = (await working).findLast(message => message.role === 'tool').content
  check(command.includes('10001') && command.includes('wrote') && command.includes('refused'), 'she runs a command after a yes, as a user without rights, and can\'t change her own program', command)

  // ── A PC at home ──
  check((await call('/nyx/mesh/pair', { code: '000000', nodeId: 'stranger' })).status === 401, 'a wrong pairing code opens nothing')
  const { data: pairing } = await call('/api/action', { action: 'mesh.createPairCode', payload: {} })
  const said = []
  bridge = spawn(process.execPath, [join(VPS, 'pc-agent/sovereign-pc-bridge.mjs'), '--vps-url', HOME, '--pair-code', pairing.result.code, '--name', 'Home PC'], {
    env: { ...process.env, NYX_HOME: mkdtempSync(join(tmpdir(), 'nyx-pc-')) },
  })
  for (const stream of [bridge.stdout, bridge.stderr]) stream.on('data', data => { said.push(String(data)) })
  await until('The first sign of life of the PC', () => said.join('').includes('Heartbeat ok'), 20).catch((error) => { throw new Error(`${error.message}\n${said.join('')}`) })
  const pcs = (await call('/api/overview')).text
  check(pcs.includes('Home PC'), 'a PC pairs with six digits and shows up')
  bridge.kill()

  // ── Her browser, live ──
  const visitor = cookie
  cookie = ''
  check((await call('/browser-live/vnc.html')).status === 401 && (await openScreen(false)).status === 401, 'a stranger doesn\'t see her browser')
  cookie = visitor
  check((await call('/browser-live/vnc.html')).text.includes('noVNC'), 'the owner opens the page with her browser')
  const screen = await openScreen(true)
  check(screen.status === 101 && screen.words.includes('RFB'), 'and sees the screen', screen)

  // ── Restart, update, backup ──
  const compose = (...args) => execFileSync('docker', ['compose', '-f', join(VPS, 'docker-compose.yml'), ...args], { stdio: ['ignore', 'ignore', 'inherit'] })
  const isBack = () => until('Her return', async () => (await call('/api/nyx')).status === 200)
  const remembers = async () => (await call('/api/conversation?sessionId=check')).data.messages.some(message => message.content === 'In my own folder.')
  compose('kill', 'browser-vault', 'sovereign')
  compose('up', '-d', '--force-recreate')
  await isBack()
  check(await remembers(), 'after a crash and an update the device is still signed in and the chat is there')
  let after = []
  await until('The browser', async () => {
    after = await say('And now?', { toolCalls: [{ name: 'browser_cdp', arguments: { op: 'status' } }] }, { content: 'Yes.' })
    return after.findLast(message => message.role === 'tool').content.includes('"ok": true') || after.findLast(message => message.role === 'tool').content.includes('"ok":true')
  }, 60).catch((error) => { throw new Error(`${error.message}\n${after.findLast(message => message.role === 'tool')?.content}`) })
  console.log('ok  the browser is back too')

  sovereignctl('backup')
  await until('Her return after the backup', async () => (await call('/api/nyx')).status === 200)
  await fetch(`${HOME}/api/sessions?id=check`, { method: 'DELETE', headers: { cookie, origin: HOME } })
  check(!await remembers(), 'a deleted chat is gone')
  execFileSync('docker', ['compose', '-f', join(VPS, 'docker-compose.yml'), 'exec', '-T', 'sovereign', 'rm', '/data/sovereign/workspace/hello.txt'])
  sovereignctl('restore', join(VPS, 'backups', readdirSync(join(VPS, 'backups')).findLast(name => name.endsWith('.tar.gz'))))
  sovereignctl('up')
  await isBack()
  check(await remembers(), 'a backup brings the chat back')
  execFileSync('docker', ['compose', '-f', join(VPS, 'docker-compose.yml'), 'exec', '-T', 'sovereign', 'test', '-f', '/data/sovereign/workspace/hello.txt'])
  console.log('ok  and the files')

  // A copy that the owner saves in the app, on a server where everything else is gone.
  const { data: made } = await call('/api/backup/copy', { passphrase: 'seven quiet moons', password: PASSWORD, code: await freshCode(draft.secret) })
  const saved = await fetch(`${HOME}/api/backup/copy?id=${made.id}`, { headers: { cookie } })
  const copy = join(mkdtempSync(join(tmpdir(), 'nyx-copy-')), 'my copy.nyxbak')
  writeFileSync(copy, Buffer.from(await saved.arrayBuffer()))
  // As a careful owner keeps it: nobody else on this computer may read it.
  chmodSync(copy, 0o600)
  await fetch(`${HOME}/api/sessions?id=check`, { method: 'DELETE', headers: { cookie, origin: HOME } })
  process.env.NYX_BACKUP_PASSPHRASE = 'something else'
  let refused = false
  try { sovereignctl('restore', copy) } catch { refused = true }
  await until('Her return', async () => (await call('/api/nyx')).status === 200)
  check(refused, 'with a wrong passphrase she goes on as before')
  process.env.NYX_BACKUP_PASSPHRASE = 'seven quiet moons'
  sovereignctl('restore', copy)
  sovereignctl('up')
  await until('Her return', async () => (await call('/api/health')).status === 200)
  check((await call('/api/nyx')).status === 401, 'after a copy is brought back, every device signs in again')
  cookie = sessionOf(await call('/api/auth/sign-in', { password: PASSWORD, code: await freshCode(draft.secret) }))
  check(await remembers(), 'a copy from the app brings the chat back')
  console.log(sovereignctl('doctor'))
  check(model.refusals.length === 0, 'every request to the model was right', model.refusals)
  console.log('\nThe server setup works.')
} finally {
  bridge?.kill()
  await model.close()
}
process.exit(0)
