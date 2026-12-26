/**
 * Try the one line setup the way the owner does: sign in to a new server with SSH, paste the line, answer the
 * questions, open the link through the tunnel, restart the server, run the line again, and add a domain later. All the
 * while it looks from outside at which ports are open.
 *
 * GitHub's checks run it against a new Ubuntu or Debian with nothing on it (see `server.sh`). It fills that server
 * with test data, so never point it at one that you use.
 *
 *   node scripts/check-one-line/check.mjs <user> <address> <ssh key file> '<the line>' <kind of server>
 */

import { execFileSync, spawn } from 'node:child_process'
import { request } from 'node:https'
import { connect as open } from 'node:net'
import { connect } from 'node:tls'
import { totpCode, totpStep } from '../../packages/auth/src/totp.ts'
import { STANDIN_TOKEN, startTelegramStandin } from '../../packages/channels/tests/support/telegram-standin.ts'
import { startDeepSeekStandin } from '../../packages/llm/tests/support/deepseek-standin.ts'
import { checkServerCare, replyWithStep } from './server-care.mjs'

const [user = '', server = '', keyFile = '', line = '', kind = 'new'] = process.argv.slice(2)
const HOME = 'http://localhost:3080'
const PASSWORD = 'quiet moon over water'
const KEY = 'standin-key'
const DOMAIN = 'nyx.test.example'
const SSH_PORT = kind === 'other-ssh-port' ? 2222 : 22
const SSH = ['-o', `Port=${SSH_PORT}`, '-i', keyFile, '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=5']
const wait = ms => new Promise(done => setTimeout(done, ms))

function check(isRight, what, seen) {
  if (!isRight) throw new Error(`${what}${seen === undefined ? '' : `\nInstead: ${typeof seen === 'string' ? seen : JSON.stringify(seen)}`}`)
  console.log(`ok  ${what}`)
}
async function until(what, attempt, seconds = 60) {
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

/** A program for Node in her container. */
const runInside = code => run(`echo ${Buffer.from(code).toString('base64')} | base64 -d | docker exec -i sovereign-agent node --input-type=module -`)

/** A command as root, without a terminal. */
const run = command => execFileSync('ssh', [...SSH, `${user}@${server}`, user === 'root' ? command : `sudo sh -c '${command.replaceAll('\'', '\'\\\'\'')}'`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })

/**
 * A command in a real terminal. Each step waits for words on the screen, and then types an answer.
 * @param {string} command @param {[string, string | ((screen: string) => void)][]} steps What to type, or what else the owner does.
 */
async function talk(command, steps, seconds = 60) {
  const terminal = spawn('ssh', ['-tt', ...SSH, `${user}@${server}`, command])
  let screen = ''
  let read = 0
  let ended
  for (const stream of [terminal.stdout, terminal.stderr]) {
    stream.setEncoding('utf8')
    stream.on('data', (part) => { screen += part; process.stdout.write(part.replaceAll(/token=[\w-]+/g, 'token=…')) })
  }
  terminal.on('close', (code) => { ended = code })
  for (const [words, answer] of steps) {
    await until(`"${words}"`, () => {
      const at = screen.indexOf(words, read)
      if (at < 0 && ended !== undefined) throw new Error(`It ended with ${ended}.`)
      if (at >= 0) read = at + words.length
      return at >= 0
    }, seconds)
    // People don't type before they have read the question.
    await wait(300)
    if (typeof answer === 'function') answer(screen)
    else terminal.stdin.write(`${answer}\r`)
  }
  await until('The end', () => ended !== undefined, seconds)
  if (ended !== 0) throw new Error(`"${command.slice(0, 40)}" ended with ${ended}.`)
  return screen.replaceAll('\r', '')
}

/** The ports of the server that a stranger reaches, by IPv4 and by IPv6. */
async function openPorts() {
  const isOpen = (host, port) => new Promise((done) => {
    const socket = open({ host, port, timeout: 3000 })
    const end = (answer) => { socket.destroy(); done(answer) }
    socket.on('connect', () => { end(true) })
    socket.on('error', () => { end(false) })
    socket.on('timeout', () => { end(false) })
  })
  const found = []
  for (const host of [server, 'fd77::2']) {
    const ports = [22, 80, 443, 2222, 3080, 5900, 6080, 8443, 9000, 9222]
    const answers = await Promise.all(ports.map(port => isOpen(host, port)))
    found.push(ports.filter((_, at) => answers[at]).join(' '))
  }
  return found.join(' and ')
}
/** What stays open besides her: SSH, and what the owner wants. */
const OTHERS = { 'new': [22], 'other-ssh-port': [2222, 9000], 'own-rules': [22, 8443], 'older': [22] }[kind]
async function checkPorts(when, ...hers) {
  const wanted = [...OTHERS, ...hers].sort((a, b) => a - b).join(' ')
  const seen = await openPorts()
  check(seen === `${wanted} and ${wanted}`, `${when}, only these ports are open: ${wanted}`, seen)
}
const untilPorts = (what, ...hers) => until(what, async () => await openPorts() === Array(2).fill([...OTHERS, ...hers].sort((a, b) => a - b).join(' ')).join(' and '))

let cookie = ''
async function call(path, body) {
  const response = await fetch(HOME + path, {
    headers: { cookie, origin: HOME, 'content-type': 'application/json' },
    redirect: 'manual',
    signal: AbortSignal.timeout(60_000),
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let data
  try { data = JSON.parse(text) } catch { data = {} }
  return { status: response.status, headers: response.headers, text, data }
}

const model = await startDeepSeekStandin({ port: 4010, host: '0.0.0.0', apiKey: KEY, replies: request => replyWithStep(request) ?? { content: 'Hello from her.' } })
const telegram = await startTelegramStandin({ port: 4011, host: '0.0.0.0' })
async function say(text) {
  const sent = await call('/api/messages', { text, sessionId: 'check' })
  if (!sent.data.ok) throw new Error(`The message was refused: ${sent.text}`)
  return until('Her answer', async () => {
    const { data } = await call('/api/conversation?sessionId=check')
    return data.openRuns.length === 0 ? data : undefined
  })
}
const remembers = async () => (await call('/api/conversation?sessionId=check')).data.messages?.some(message => message.content === 'Hello from her.')

/** The command that the setup shows for the owner's own computer. */
let tunnelCommand = ''
let tunnel
async function openTunnel() {
  tunnel?.kill()
  const [program, ...rest] = tunnelCommand.split(' ')
  tunnel = spawn(program, ['-N', ...SSH, ...rest], { stdio: ['ignore', 'inherit', 'inherit'] })
  await until('The tunnel', async () => (await call('/api/health')).status === 200, 90)
}

/** What a visitor on the internet gets at the server's address, under a name. */
const visit = (name, ca) => new Promise((done, fail) => {
  const socket = connect({ host: server, port: 443, servername: name, ...(ca === undefined ? { rejectUnauthorized: false } : { ca }), timeout: 30_000 })
  socket.on('error', fail)
  socket.on('timeout', () => { socket.destroy(new Error('No answer.')) })
  socket.on('secureConnect', () => {
    const req = request({ createConnection: () => socket, host: name, path: '/sign-in' }, (response) => { response.resume(); done(response.statusCode) })
    req.on('error', fail)
    req.end()
  })
})

try {
  await until('The first sign-in to the server', () => run('echo ready').includes('ready'), 60)
  check(run('command -v docker git nyx || echo nothing').trim() === 'nothing', 'the server is new')

  // ── The line, with a few wrong answers ──
  // The version from before asked six questions here.
  const sixQuestions = [
    ['Her name [Nyx]:', 'Luna'],
    ['What should she call you? [darling]:', 'Sam'],
    ['Number [3]:', '9'],
    ['from 1 to 4', '2'],
    ['DeepSeek key (Enter to add it later):', ''],
    ['Dollars per day [10]:', 'ten'],
    ['for example 10', '4'],
    ['Your domain (Enter for none yet):', 'my server'],
    ['type only the name', ''],
    ['Save them?', ''],
  ]
  const first = await talk(line, [
    ['Go on? [Y/n]', 'perhaps'],
    ['Please type y or n.', 'y'],
    ...(kind === 'older' ? sixQuestions : [
      ['What should she call you? (Enter to skip):', 'Sam'],
      ['Number (Enter to skip):', 'x'], ['or press Enter.', ''],
      ['[02/06]', () => {}], ['Number (Enter to skip):', ''],
      ['Number (Enter to skip):', ''],
      ['Number (Enter to skip):', ''],
      ['leaves it as it is):', ''],
      ['Your domain (Enter to skip):', 'my server'], ['type only the name', ''],
      ['when you are done:', ''],
    ]),
    ...(kind === 'new' ? [['[close/keep]', 'what?'], ['Please type close or keep.', 'close']] : []),
    ...(kind === 'other-ssh-port' ? [['[close/keep]', 'keep']] : []),
  ], 1200)
  if (kind !== 'older') check(first.includes('add an A record'), 'it says how the domain has to lead here')
  const linkIn = screen => /http:\/\/localhost:3080\/setup#token=\S+/.exec(screen)?.[0] ?? ''
  let link = linkIn(first)
  tunnelCommand = /ssh .*-L .*/.exec(first)?.[0].trim() ?? ''
  check(link !== '' && tunnelCommand.endsWith(`${user}@${server}`) && tunnelCommand.includes('-p 2222') === (SSH_PORT === 2222), 'it ends with the way in: a tunnel and a link', tunnelCommand)

  // ── The firewall ──
  if (kind === 'older') {
    check((await openPorts()).startsWith('22 80 443 9000'), 'the version from before leaves the web ports and other programs open')
    run('docker exec sovereign-agent sh -c "mkdir -p /data/sovereign/workspace/trip && echo Lisbon > /data/sovereign/workspace/trip/plan.md"')
    // A sign-in in the browser of that version, which had another container and listened at a port.
    await until('The browser from before', () => runInside(`
      import { lookup } from 'node:dns/promises'
      const about = await fetch(\`http://\${(await lookup('browser-vault')).address}:9222/json/version\`)
      const line = new WebSocket((await about.json()).webSocketDebuggerUrl)
      line.onopen = () => line.send(JSON.stringify({ id: 1, method: 'Storage.setCookies', params: { cookies: [{ name: 'nyx-check', value: 'kept', domain: 'example.com', path: '/', secure: true, expires: Math.round(Date.now() / 1000) + 86400 }] } }))
      line.onmessage = ({ data }) => { console.log(data); process.exit(0) }`).includes('"result":{}'), 90)
    // It wrote that down after half a minute at the latest.
    await wait(35_000)
    run(`git -C /srv/nyx.git update-ref refs/heads/main ${process.env.COMMIT}`)
    const updated = await talk('nyx update', [['Go on? [Y/n]', ''], ['Go on with the firewall? [Y/n]', ''], ['[close/keep]', 'close']], 1200)
    check(updated.includes('SSH, port 22') && updated.includes('The firewall is on.'), 'an update turns the firewall on, and says so first')
    check(run('docker exec -u 10003 sovereign-workspace sh -c "cat /data/sovereign/workspace/trip/plan.md; test -O /workspace/trip/plan.md && echo hers"').trim() === 'Lisbon\nhers'
      && run('docker exec sovereign-agent sh -c "test -e /data/sovereign/workspace || echo gone"').trim() === 'gone', 'and her files move into her workspace')
    // Each link for the first sign-in takes the place of the one before.
    link = linkIn(updated)
  }
  await checkPorts('without a domain')
  check(execFileSync('ssh', [...SSH, `${user}@fd77::2`, 'echo ready'], { encoding: 'utf8' }).includes('ready'), 'and SSH lets the owner in, by IPv6 too')
  const shown = run('nyx firewall')
  check(shown.includes('Firewall       on (ufw)') && shown.includes(`port ${SSH_PORT}`) && shown.includes('closed, until she has a domain'), '"nyx firewall" shows the same', shown)
  if (kind === 'own-rules') check(run('ufw show added').includes('ufw allow 8443/tcp comment \'my shop\'') && !run('ufw show added').includes('Nyx'), 'the rules of the owner are as they were')

  // ── Closed to everybody else ──
  for (const name of [server, 'localhost', DOMAIN]) {
    check(await visit(name === server ? '' : name).then(() => false, () => true), `a visitor who asks for ${name} gets no answer`)
  }
  check(await fetch(`http://${server}:3080/`, { signal: AbortSignal.timeout(5000) }).then(() => false, () => true), 'and none at port 3080')

  // ── The first sign-in ──
  await openTunnel()
  const token = decodeURIComponent(new URL(link).hash.slice('#token='.length))
  const { data: draft } = await call('/api/auth/setup/start', { token })
  const finished = await call('/api/auth/setup/finish', { token, draftId: draft.draftId, password: PASSWORD, code: totpCode(draft.secret, totpStep()), deviceName: 'First device' })
  cookie = /nyx_session=[^;]+/.exec(finished.headers.get('set-cookie') ?? '')?.[0] ?? ''
  check(cookie !== '', 'the link sets the password and signs in', finished.text)
  const { data: setup } = await call('/api/setup')
  const stateOf = id => setup.steps.find(step => step.id === id).state
  check(stateOf('model') === 'missing' && stateOf('accounts') === 'missing' && stateOf('phone') === 'missing', 'the app says what is missing', setup.steps)

  // ── The key, later. Stand-ins take the place of DeepSeek and Telegram here. ──
  const here = `http://${server.replace(/\.\d+$/, '.1')}`
  run(`sed -i 's|^DEEPSEEK_BASE_URL=.*|DEEPSEEK_BASE_URL=${here}:4010/v1|' /opt/nyx/deploy/vps/.env && echo TELEGRAM_API_URL=${here}:4011 >> /opt/nyx/deploy/vps/.env && nyx start`)
  const model1 = [['Number (Enter to skip):', '1'], ['DeepSeek key (Enter to go back):', 'wrong-key-123'], ['refuses this key', KEY], ['Dollars per day (0 = unlimited) [', '4']]
  const second = await talk('nyx setup', kind === 'older'
    ? [['What should she call you?', ''], ...model1, ['Number (Enter to skip):', ''], ['Number (Enter to skip):', ''], ['Number (Enter to skip):', ''], ['leaves it as it is):', ''], ['Your domain (Enter to skip):', ''], ['when you are done:', '']]
    : [['when you are done:', '1'], ...model1, ['when you are done:', '']], 240)
  check(second.includes('She says: Hello from her.') && !second.includes(KEY) && !second.includes('wrong-key-123'), 'it tries the key and never shows it')
  await until('Her return', async () => (await call('/api/nyx')).status === 200)
  // Pair Telegram through the app's Connections/Setup flow (removed from streamlined 6-step CLI setup).
  const paired = await call('/api/setup/telegram', { token: STANDIN_TOKEN })
  check(paired.status === 200 && typeof paired.data.id === 'string' && typeof paired.data.link === 'string', 'the app starts Telegram pairing', paired.text)
  const startCode = /start=([\w-]+)/.exec(paired.data.link)?.[1] ?? ''
  const waitTelegram = call('/api/setup/telegram/wait', { id: paired.data.id })
  await wait(300)
  telegram.write(4242, `/start ${startCode}`)
  const waited = await waitTelegram
  check(waited.status === 200 && waited.data.step?.state === 'works', 'the app pairs Telegram and greets the owner', waited.text)
  check(run(`docker logs sovereign-agent 2>&1 | grep -cE '${KEY}|${STANDIN_TOKEN}' || true; grep -rlE '${KEY}|${STANDIN_TOKEN}' /opt/nyx/deploy /var/lib/docker/volumes/sovereign_sovereign_data || true`).trim() === '0', 'they stand in no log and no file')
  const { data: nyx } = await call('/api/nyx')
  check(nyx.persona.ownerTitle === 'Sam' && nyx.models.dailyLimitUsd === 4 && nyx.policy.find(({ id }) => id === 'messages').choice === 'ask', 'the app shows the answers', nyx)
  check((await call('/api/abilities')).data.abilities.find(({ id }) => id === 'home').isOn === false, 'optional abilities stay off by default')
  for (const id of ['model', 'telegram']) check((await call('/api/setup/check', { id })).data.step?.state === 'works', `the app tries it too: ${id}`)
  telegram.write(4242, 'Are you there?')
  await until('Her answer in Telegram', () => telegram.sent.some(message => message.chatId === '4242' && message.text.includes('Hello from her.')))
  console.log('ok  she answers in Telegram')
  await say('Hi')
  check(await remembers(), 'she answers')
  await until('The walls around her workspace', () => run('docker logs sovereign-workspace 2>&1').includes('Apart from the rest of the server.'), 90)
    .catch((error) => { throw new Error(`${error.message}\n${run('docker logs sovereign-workspace 2>&1')}`) })
  console.log('ok  her workspace is apart from the rest of the server')
  await until('Her browser', () => run('docker inspect -f "{{.State.Health.Status}}" sovereign-browser-vault').trim() === 'healthy', 90)
  console.log('ok  her browser runs')
  if (kind === 'older') {
    const cookies = runInside(`
      import { Connection } from '/app/packages/browser/dist/cdp.js'
      const line = new Connection(() => {})
      await line.open({ door: '/run/nyx-browser' }, () => {})
      console.log(JSON.stringify(await line.send('Storage.getCookies')))
      process.exit(0)`)
    check(cookies.includes('nyx-check') && cookies.includes('kept'), 'and goes on with the sign-ins of the browser from before', cookies)
  }

  // ── What the app changes ──
  await call('/api/nyx/her', { agentName: 'Stella' })
  check((await call('/api/nyx/daily-limit', { usd: 6 })).data.ok, 'the app changes the daily limit')

  // ── The server restarts ──
  tunnel.kill()
  execFileSync('docker', ['restart', 'nyx-check-server'])
  await until('The server', () => run('echo ready').includes('ready'), 60)
  await openTunnel()
  check(await remembers(), 'after a restart of the server she is back by herself, with the chat and the sign-in')
  await checkPorts('after the restart')

  // ── The same line again ──
  const again = await talk(kind === 'older' ? 'nyx update' : line, [['Go on? [Y/n]', '']], 1200)
  check(again.includes('Backup created') && !again.includes('call you') && !again.includes('AI model') && !again.includes('/setup#token='), 'the line updates her, and asks nothing again')
  await until('Her return', async () => (await call('/api/nyx')).status === 200)
  const { data: kept } = await call('/api/nyx')
  check(await remembers() && kept.persona.agentName === 'Stella' && kept.models.dailyLimitUsd === 6 && (await say('Still there?')).problem === '', 'her memory, and what the app changed, stay', kept)

  await checkServerCare({
    run, talk, call, until, check,
    // Building her takes minutes, so one Ubuntu and one Debian do it.
    isLong: kind === 'new' || kind === 'own-rules',
    restartServer: async () => {
      // This server is a container, so its end is the end of the container.
      await until('The end of the server', () => execFileSync('docker', ['inspect', '-f', '{{.State.Running}}', 'nyx-check-server'], { encoding: 'utf8' }).trim() === 'false', 90)
      tunnel.kill()
      execFileSync('docker', ['start', 'nyx-check-server'])
      await until('The server', () => run('echo ready').includes('ready'), 60)
      await openTunnel()
    },
  })
  await checkPorts('after server care')

  // ── A domain, added in the app. It leads to the server's address, as a real one does. A second Caddy takes the place
  // of the one who gives out certificates. ──
  run(`cd /opt/nyx/scripts/check-one-line && docker run -d --name test-ca --network sovereign_sovereign_edge --network-alias ca.test --add-host ${DOMAIN}:${server} -v "$PWD/test-ca.Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2-alpine`)
  const root = await until('The test certificates', () => run('docker exec test-ca cat /data/caddy/pki/authorities/local/root.crt'))
  run(`docker exec test-ca cat /data/caddy/pki/authorities/local/root.crt > /tmp/root.crt
    docker cp /tmp/root.crt sovereign-caddy:/data/test-root.crt
    docker cp /tmp/root.crt sovereign-agent:/data/sovereign/test-root.crt
    echo NODE_EXTRA_CA_CERTS=/data/sovereign/test-root.crt >> /opt/nyx/deploy/vps/.env
    sed -i "1s|{|{\\n\\tacme_ca https://ca.test/acme/local/directory\\n\\tacme_ca_root /data/test-root.crt|" /opt/nyx/deploy/vps/Caddyfile
    nyx start
    echo "${server} ${DOMAIN}" >> "$(docker inspect -f "{{.HostsPath}}" sovereign-agent)"`)
  await until('Her return', async () => (await call('/api/nyx')).status === 200)
  await checkPorts('before she has a domain')
  check((await call('/api/address', { domain: DOMAIN })).data.url === `https://${DOMAIN}`, 'the app takes a domain')
  // The server opens her ports now, and the connection breaks off for a moment. The app tries again then, too.
  const tested = await until('The test in the app', async () => {
    const answer = await call('/api/address/test', {})
    return answer.status === 200 && answer
  })
  check(tested.data.works === true, 'the test in the app reaches her there, with a certificate that she just got', tested.text)
  check(await visit(DOMAIN, root) === 200, 'a phone gets her sign-in at the domain, with a certificate it can trust')
  check(await visit('other.test.example').then(() => false, () => true), 'any other name still gets no answer')
  await checkPorts('with a domain', 80, 443)
  check(run('nyx firewall').includes(`ports 80 and 443, at https://${DOMAIN}`), 'and "nyx firewall" shows her address')
  check((await until('The change', async () => { const answer = await call('/api/address', { domain: '' }); return answer.status === 200 && answer })).data.domain === '', 'the app lets the domain go')
  await untilPorts('The closing of the web ports')
  await checkPorts('without the domain again')

  console.log('\nThe one line setup works.')
} finally {
  tunnel?.kill()
  await model.close()
  await telegram.close()
}
process.exit(0)
