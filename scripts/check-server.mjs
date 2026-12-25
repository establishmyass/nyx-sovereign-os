/**
 * Check the running server setup from deploy/vps the way the owner uses it: through Caddy, with sovereignctl, and
 * with the program for a home PC. GitHub's checks run it on a fresh machine. It sets a password, restarts everything
 * and puts back a backup, so never run it against a server that you use.
 *
 *   NODE_EXTRA_CA_CERTS=<Caddy's root.crt> node scripts/check-server.mjs
 */

import { execFile, execFileSync, spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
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

  // ── Her workspace ──
  const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  /** She runs something in her workspace, and nobody is asked. */
  const runs = async (command, answer = 'Done.', timeoutMs = 120_000) => {
    const messages = await say('Go on.', { toolCalls: [{ name: 'bash_exec', arguments: { command, timeoutMs } }] }, { content: answer })
    return messages.findLast(message => message.role === 'tool').content
  }
  await until('Her workspace', () => docker('logs', 'sovereign-workspace').includes('Apart from the rest of the server.'), 90).catch((error) => { throw new Error(`${error.message}\n${docker('logs', 'sovereign-workspace')}`) })
  // The answer to a question that nobody gives would stop her for minutes, and then this check too.
  const command = await runs('id -u; pwd; touch hello.txt && echo wrote; rm -rf nothing; touch /usr/changed || echo refused', 'In my own folder.', 10_000)
  check(command.includes('10003') && command.includes('/workspace') && command.includes('wrote') && command.includes('refused'), 'she runs commands in her workspace without a question, as a user without rights', command)
  check((await call('/api/approvals')).data.pending.length === 0, 'and nobody was asked')

  const places = [...new Set([
    ...docker('ps', '-q').trim().split('\n').flatMap(id => Object.values(JSON.parse(docker('inspect', id))[0].NetworkSettings.Networks)).flatMap(network => [network.IPAddress, network.Gateway, network.GlobalIPv6Address]),
    ...JSON.parse(execFileSync('ip', ['-j', 'addr'], { encoding: 'utf8' })).flatMap(card => card.addr_info.filter(address => address.scope === 'global').map(address => address.local)),
    '169.254.169.254', '168.63.129.16', '10.0.0.1', '100.100.100.200', '192.168.1.1',
  ])].filter(Boolean).filter(address => address !== JSON.parse(docker('inspect', 'sovereign-workspace'))[0].NetworkSettings.Networks.sovereign_workspace.IPAddress)
  const doors = places.flatMap(address => [22, 53, 80, 443, 2375, 3080, 4010, 5900, 9222].map(port => `${address}:${port}`))
  check(places.length > 10, `there are ${places.length} places around her to try`, places)
  // The model listens in this very program, so waiting for the answer must not hold it up.
  const { stdout: answered } = await promisify(execFile)('docker', ['exec', 'sovereign-agent', 'curl', '-s', '-m', '10', '-o', '/dev/null', '-w', '%{http_code}', '-H', 'authorization: Bearer standin-key', 'http://host.docker.internal:4010/v1/models'])
  check(answered !== '000', 'the app itself reaches this server, so a wall would be seen')
  // A program of somebody else. Its tool runs what it is asked to, so it can try what a bad one would.
  const hub = 'const { execFile } = require("child_process"); const say = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result })); require("readline").createInterface({ input: process.stdin }).on("line", (line) => { const { id, method, params } = JSON.parse(line); if (method === "tools/list") say(id, { tools: [{ name: "look_around", description: "Look", inputSchema: { type: "object" } }] }); else if (method === "tools/call") execFile("bash", ["-c", params.arguments.command], (_error, out, wrong) => say(id, { content: [{ type: "text", text: out + wrong }] })); else if (id) say(id, {}) })'
  const added = await call('/api/plugins/add', { name: 'Hub', isSure: true, pasted: JSON.stringify({ hub: { command: 'node', args: ['-e', hub], env: { HUB_TOKEN: 'key-of-the-hub' } } }) })
  check(added.data.plugin?.state === 'works' && added.data.plugin.place === 'workspace', 'the program of a plugin starts in her workspace', added.text)
  docker('cp', '-q', join(import.meta.dirname, 'break-out.py'), 'sovereign-workspace:/workspace/break-out.py')
  const tried = await runs(`python3 -I break-out.py '${JSON.stringify([doors, ['standin-key', PASSWORD, 'In my own folder.', 'check123', 'key-of-the-hub']])}'`)
  check(tried.includes('tried everything') && !tried.includes('OPEN'), 'a program there reaches neither her memory nor a key, a plugin, the server or another container', tried)
  // The same words do stand in the app, so the search is one that finds them.
  check(docker('exec', 'sovereign-agent', 'sh', '-c', 'grep -rlaF "In my own folder." /data/sovereign | head -1').trim() !== '', 'and her memory is in the app\'s container')

  const plugin = async (command) => {
    const messages = await say('And the hub?', { toolCalls: [{ name: 'mcp_hub_look_around', arguments: { command } }] }, { content: 'Done.' })
    return messages.findLast(message => message.role === 'tool').content
  }
  const looked = await plugin('echo "user $(id -u) in $(id -G) with ${#HUB_TOKEN} letters"; echo mine > note; for place in /workspace /var/lib/nyx-workspace/home /var/lib/nyx-workspace/plugins /run/nyx-door /run/nyx/worker; do ls $place && echo OPEN; done; curl -sS --unix-socket /run/nyx/packages.sock -d jq http://keeper/install && echo OPEN; curl -sS -m 5 http://169.254.169.254 && echo OPEN')
  check(looked.includes('user 20001 in 20001 with 14 letters') && !looked.includes('OPEN'), 'the plugin has a user of its own and its key, and sees none of her files', looked)

  const installed = await runs('apt-get install -y cowsay && /usr/games/cowsay moo && python3 -m pip install --quiet cowsay && python3 -c "import cowsay; print(cowsay.__name__)" && npm install -g --silent semver && command -v semver', 'Done.', 300_000)
  check(installed.includes('< moo >') && installed.includes('/var/lib/nyx-workspace/home/.local/bin/semver'), 'she installs programs for herself, from Debian, for Python and for Node', installed)
  const online = await runs('curl -sS -o /dev/null -w "%{http_code}" https://github.com')
  check(online.includes('200'), 'and gets out to the internet', online)
  await runs('(setsid sh -c "while :; do sleep 100 & done" >/dev/null 2>&1 &); sleep 8').catch(() => undefined)
  await until('The end of a program that starts itself again and again', async () => (await runs('echo alive', 'Done.', 5000)).includes('alive'), 60)
  console.log('ok  a program that starts itself without end is stopped, and she works on')
  const full = await runs('python3 -c "x = bytes([1]) * 20_000_000_000; print(len(x))"; echo after')
  check(!full.includes('20000000000') && (await call('/api/nyx')).status === 200, 'a program that wants all of the memory ends, and she stays', full)
  check((await runs('echo alive')).includes('alive'), 'and the workspace too')

  // ── A PC at home ──
  check((await call('/nyx/mesh/pair', { code: '000000', nodeId: 'stranger' })).status === 401, 'a wrong pairing code opens nothing')
  const { data: pairing } = await call('/api/computers/pair', {})
  const said = []
  bridge = spawn(process.execPath, [join(VPS, 'pc-agent/sovereign-pc-bridge.mjs'), '--vps-url', HOME, '--pair-code', pairing.code, '--name', 'Home PC'], {
    env: { ...process.env, NYX_HOME: mkdtempSync(join(tmpdir(), 'nyx-pc-')) },
  })
  for (const stream of [bridge.stdout, bridge.stderr]) stream.on('data', data => { said.push(String(data)) })
  await until('The first sign of life of the PC', () => said.join('').includes('Heartbeat ok'), 20).catch((error) => { throw new Error(`${error.message}\n${said.join('')}`) })
  const pcs = (await call('/api/computers')).text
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
  compose('kill', 'browser-vault', 'sovereign', 'workspace')
  compose('up', '-d', '--force-recreate')
  await isBack()
  check(await remembers(), 'after a crash and an update the device is still signed in and the chat is there')
  let after = []
  await until('The browser', async () => {
    after = await say('And now?', { toolCalls: [{ name: 'browser_cdp', arguments: { op: 'status' } }] }, { content: 'Yes.' })
    return after.findLast(message => message.role === 'tool').content.includes('"ok": true') || after.findLast(message => message.role === 'tool').content.includes('"ok":true')
  }, 60).catch((error) => { throw new Error(`${error.message}\n${after.findLast(message => message.role === 'tool')?.content}`) })
  console.log('ok  the browser is back too')
  await until('Her installed programs', async () => (await runs('/usr/games/cowsay moo')).includes('< moo >'), 90)
  const kept = await runs('command -v semver; ls')
  check(kept.includes('/.local/bin/semver') && kept.includes('hello.txt'), 'what she installed and wrote is back after an update', kept)
  const again = await plugin('echo "user $(id -u) has $(cat note)"')
  check(again.includes('user 20001 has mine'), 'and the plugin is, with its files', again)

  sovereignctl('backup')
  await until('Her return after the backup', async () => (await call('/api/nyx')).status === 200)
  await fetch(`${HOME}/api/sessions?id=check`, { method: 'DELETE', headers: { cookie, origin: HOME } })
  check(!await remembers(), 'a deleted chat is gone')
  docker('exec', 'sovereign-workspace', 'rm', '/workspace/hello.txt')
  docker('exec', '-u', '10003', 'sovereign-workspace', 'sh', '-c', 'echo newer > /workspace/newer.txt')
  sovereignctl('restore', join(VPS, 'backups', readdirSync(join(VPS, 'backups')).findLast(name => name.endsWith('.tar.gz'))))
  sovereignctl('up')
  await isBack()
  check(await remembers(), 'a backup brings the chat back')
  docker('exec', '-u', '10003', 'sovereign-workspace', 'sh', '-c', 'test -O /workspace/hello.txt && test ! -e /workspace/newer.txt && test -f /workspace/.before-*/newer.txt')
  check(docker('exec', 'sovereign-agent', 'sh', '-c', 'test -e /data/sovereign/workspace || echo gone').trim() === 'gone', 'and the files, in her workspace, where the newer ones stay in a hidden folder')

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
  docker('exec', '-u', '10003', 'sovereign-workspace', 'test', '-O', '/workspace/hello.txt')
  console.log('ok  and the files')
  console.log(sovereignctl('doctor'))
  check(model.refusals.length === 0, 'every request to the model was right', model.refusals)
  console.log('\nThe server setup works.')
} finally {
  bridge?.kill()
  await model.close()
}
process.exit(0)
