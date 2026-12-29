/**
 * Sign in to a new server with SSH, paste the line, set her domain, then set the password and the authenticator app
 * over HTTPS. Restart the server and run the line again. An upgrade uses the previous installer and preserves the owner.
 * All the while it looks from outside at which ports are open.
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
import { stripVTControlCharacters } from 'node:util'
import { totpCode, totpStep } from '../../packages/auth/src/totp.ts'
import { STANDIN_TOKEN, startTelegramStandin } from '../../packages/channels/tests/support/telegram-standin.ts'
import { startDeepSeekStandin } from '../../packages/llm/tests/support/deepseek-standin.ts'
import { checkServerCare, replyWithStep } from './server-care.mjs'
import { checkFirstReplyTime, firstAppReply } from './first-app.mjs'

const [user = '', server = '', keyFile = '', line = '', kind = 'new'] = process.argv.slice(2)
const PASSWORD = 'quiet moon over water'
const KEY = 'standin-key'
const DOMAIN = 'nyx.test.example'
const HOME = `https://${DOMAIN}`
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
const runInside = code => run(`echo ${Buffer.from(code).toString('base64')} | base64 -d | engine exec -i sovereign-agent node --input-type=module -`)

/** Operate on the same engine as the installer inside the disposable guest. */
let usePodman = kind !== 'older'
const DOCKER_ENGINE = 'engine() { docker "$@"; }'
const PODMAN_ENGINE = `engine() {
  uid="$(id -u nyx-podman)" || return 1
  (cd /var/lib/nyx-podman && runuser -u nyx-podman -- env -i HOME=/var/lib/nyx-podman PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin USER=nyx-podman LOGNAME=nyx-podman XDG_RUNTIME_DIR=/run/user/"$uid" DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/"$uid"/bus /usr/bin/podman "$@")
}`
const engine = () => (usePodman ? PODMAN_ENGINE : DOCKER_ENGINE)
const callback = () => (usePodman ? '192.0.2.77' : server) // test-ca-address.service in the disposable guest
const config = () => (usePodman ? 'Caddyfile.podman' : 'Caddyfile')
function checkRevision() {
  if (process.env.COMMIT) check(run('git -C /opt/nyx rev-parse HEAD').trim() === process.env.COMMIT,
    'installer and deployed code match the exact CI revision')
}
const dataVolume = () => (usePodman ? '/var/lib/nyx-podman/.local/share/containers/storage/volumes' : '/var/lib/docker/volumes')

/** A command as root, without a terminal. */
const run = words => {
  const command = `${engine()}\n${words}`
  return execFileSync('ssh', [...SSH, `${user}@${server}`, user === 'root' ? command : `sudo sh -c '${command.replaceAll('\'', '\'\\\'\'')}'`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
}

/**
 * A command in a real terminal of the usual size. Each step waits for words on the screen, and then types an answer.
 * @param {string} command
 * @param {[string, string | { key: string } | ((screen: string) => unknown)][]} steps What to type, a single key, or what else the owner does. What that gives back is typed.
 */
async function talk(command, steps, seconds = 60) {
  const terminal = spawn('ssh', ['-tt', ...SSH, `${user}@${server}`, `stty cols 80 rows 24; export TERM=xterm-256color; ${kind === 'new' ? 'umask 077; ' : ''}${command}`])
  let written = ''
  /** Without colors, and without the steps back that draw a list again. */
  const screenNow = () => stripVTControlCharacters(written)
  let read = 0
  let ended
  for (const stream of [terminal.stdout, terminal.stderr]) {
    stream.setEncoding('utf8')
    // A private link and older terminal recovery codes can be split across chunks. Never echo this in CI.
    stream.on('data', (part) => { written += part })
  }
  terminal.on('close', (code) => { ended = code })
  let inDomain = false
  for (const [words, answer] of steps) {
    // Only retry while the installer is alive. A closed SSH session cannot produce a later prompt.
    const found = await until(`"${words}"`, () => {
      const at = screenNow().indexOf(words, read)
      return at >= 0 || ended !== undefined ? { at } : undefined
    }, inDomain || words === 'Go on? [Y/n]' ? 90 : seconds).catch(error => {
      try {
        if (words === 'Go on? [Y/n]') {
          // Show foreground/background states, never arguments or terminal contents.
          console.log(run('sudo --version | head -n1; ps -C sudo,sudo-rs,stty,bash,curl -o pid,ppid,pgid,tpgid,stat,comm || true'))
        }
      } finally { terminal.kill() }
      throw error
    })
    if (found.at < 0) {
      // Do not echo even a partial transcript. It may contain first-owner credentials.
      if (kind !== 'older' && words === 'Your domain') {
        // Reproduce a runtime startup failure with a fixed command, without printing the terminal.
        run('cd /opt/nyx/deploy/vps && /usr/bin/python3 -I podman.py no run --rm --no-deps -T sovereign /usr/bin/true || true')
      }
      const stages = ['SERVER SETUP', 'Installing git', 'Build containers', 'Connect your domain', 'Launch', 'Connect']
      const reached = stages.filter(stage => screenNow().includes(stage))
      const known = screenNow().match(/unknown mount option|invalid argument|permission denied|operation not permitted|no space left on device|read-only file system|no such file or directory|not found|cannot allocate memory|address already in use|no route to host|connection refused|health check failed|timed out|failed to start|invalid network|network is unreachable|no space left|cgroup (?:mountpoint|controller)|EACCES|ENOSPC|EROFS|EPERM|EINVAL|ENOENT|ERR_MODULE_NOT_FOUND|EADDRINUSE|exit status \d{1,3}/gi) ?? []
      throw new Error(`Installer exited with ${ended} before "${words}". Observed stages: ${reached.join(', ') || 'none'}. Diagnostics: ${[...new Set(known)].join(', ') || 'none'}.`)
    }
    read = found.at + words.length
    if (words === 'Your domain') inDomain = true
    console.log(`ok  installer prompt ${words}`)
    // People don't type before they have read the question.
    await wait(300)
    const typed = typeof answer === 'function' ? await answer(screenNow()) : answer
    if (words === 'Look again?' && typed?.key === 'n') inDomain = false
    if (typeof typed === 'object') terminal.stdin.write(typed.key)
    else if (typed !== undefined) terminal.stdin.write(`${typed}\r`)
  }
  await until('The end', () => ended !== undefined, seconds)
  if (ended !== 0) throw new Error(`"${command.slice(0, 40)}" ended with ${ended}.`)
  return screenNow().replaceAll('\r', '')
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
/** The one who gives out certificates in this check. Nobody else trusts it. */
let root
/** Ask her at her domain, which only this check knows, the way the browser of the owner does. */
const call = (path, body) => new Promise((done, fail) => {
  const req = request({
    host: server, servername: DOMAIN, ca: root, path, method: body === undefined ? 'GET' : 'POST', timeout: 60_000, agent: false,
    headers: { host: DOMAIN, cookie, origin: HOME, 'content-type': 'application/json' },
  }, (response) => {
    let text = ''
    response.setEncoding('utf8')
    response.on('data', (part) => { text += part })
    response.on('error', fail)
    response.on('end', () => {
      let data
      try { data = JSON.parse(text) } catch { data = {} }
      done({ status: response.statusCode, headers: response.headers, text, data })
    })
  })
  req.on('error', fail)
  req.on('timeout', () => { req.destroy(new Error('No answer.')) })
  req.end(body === undefined ? undefined : JSON.stringify(body))
})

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

/**
 * The test certificates, before she starts for the first time. A second Caddy takes the place of the one who gives them
 * out, and the domain leads to the server, as a real one does. Git doesn't look at the changed Caddyfile, because server
 * care leaves a server alone whose files were changed by hand.
 */
async function prepareDomain() {
  const caddyImage = 'docker.io/library/caddy@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0'
  if (kind !== 'older') {
    check(run('engine info --format "{{.Host.Security.Rootless}}"').trim() === 'true', 'Podman runs as an unprivileged account')
    check(run('command -v docker || echo absent').trim() === 'absent', 'the new VPS has no Docker engine')
  }
  run(`cd /opt/nyx/scripts/check-one-line && engine run -d --restart always --name test-ca --network sovereign_sovereign_edge --network-alias ca.test --add-host ${DOMAIN}:${callback()} -v "$PWD/test-ca.Caddyfile:/etc/caddy/Caddyfile:ro" -v test_ca:/data ${caddyImage}`)
  root = await until('The test certificates', () => run('engine exec test-ca cat /data/caddy/pki/authorities/local/root.crt'))
  run(`engine exec test-ca cat /data/caddy/pki/authorities/local/root.crt > /tmp/root.crt
    engine volume create --label com.docker.compose.project=sovereign --label com.docker.compose.volume=caddy_data sovereign_caddy_data
    for volume in sovereign_caddy_data sovereign_sovereign_data; do engine run --rm -v "$volume:/to" -v /tmp/root.crt:/root.crt:ro ${caddyImage} cp /root.crt /to/test-root.crt; done
    echo NODE_EXTRA_CA_CERTS=/data/sovereign/test-root.crt >> /opt/nyx/deploy/vps/.env
    sed -i "1s|{|{\\n\\tacme_ca https://ca.test/acme/local/directory\\n\\tacme_ca_root /data/test-root.crt|" /opt/nyx/deploy/vps/${config()}
    git -C /opt/nyx update-index --skip-worktree deploy/vps/${config()}
    cp /tmp/root.crt /usr/local/share/ca-certificates/nyx-check.crt && update-ca-certificates`)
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
  const ESC = { key: '\x1b' }
  let secret = ''
  let usedStep = 0
  const domainOnly = [
    ['Your domain', ''], ['A domain is required', () => undefined],
    ['Your domain', 'my server'], ['type only the hostname', async () => { await prepareDomain() }],
    ['Your domain', DOMAIN], ['leads nowhere yet', () => undefined], ['Look again?', { key: 'y' }],
    ['leads nowhere yet', () => undefined], ['Look again?', () => {
      const addresses = run(`cat /run/nyx-check-hosts >/etc/hosts && getent ahostsv4 ${DOMAIN}`)
      check(addresses.split(/\s+/)[0] === server, 'the test domain reaches the guest after the DNS retry')
      return { key: 'n' }
    }],
  ]
  const setup = [
    ['[01/07]', () => undefined], ...domainOnly,
    ['Choose a password', ''], ['A password is required', () => undefined],
    ['Choose a password', PASSWORD], ['The same password again', PASSWORD],
    ['The six digits', (screen) => {
      secret = /Secret : ([A-Z2-7]+)/.exec(screen)?.[1] ?? ''
      usedStep = totpStep()
      return totpCode(secret, usedStep)
    }],
    ['Press Enter when you have saved them', ''], ['What should Nyx call you?', 'Sam'],
    ['Choose an AI provider', ESC], ['Add a search service?', ESC], ['What can Nyx do without approval?', ESC],
    ['Connect your mail or calendar?', ESC], ['Connect a plugin?', ESC], ['Change something, or finish', ESC],
  ]
  let shownAtTheEnd = await talk(line, [
    ['Go on? [Y/n]', 'perhaps'],
    ['Please type y or n.', 'y'],
    ...(kind === 'older' ? sixQuestions : domainOnly),
    ...(kind === 'new' ? [['[close/keep]', 'what?'], ['Please type close or keep.', 'close']] : []),
    ...(kind === 'other-ssh-port' ? [['[close/keep]', 'keep']] : []),
  ], 1200)

  if (kind !== 'older') {
    check(shownAtTheEnd.includes('SERVER SETUP') && shownAtTheEnd.includes('Rootless Podman') &&
      ['Review', 'Runtime', 'Domain', 'Launch', 'Connect'].every(label => shownAtTheEnd.includes(label)), 'the SSH terminal shows the guided install')
    check(run('engine exec sovereign-agent stat -c "%u:%g:%a" /run/nyx-claim').trim() === '10001:10001:700',
      'only the unprivileged runtime user owns the ephemeral sign-in directory')
    const mapped = run(`pid="$(engine inspect -f '{{.State.Pid}}' sovereign-agent)"
      awk '/^Uid:/ { print $2 }' "/proc/$pid/status"
      awk -F: '$1 == "nyx-podman" { print $2 + 10000 }' /etc/subuid
      stat -c '%u:%a' /opt/nyx/deploy/vps/.env
      runuser -u nyx-podman -- test ! -r /opt/nyx/deploy/vps/.env && echo private`).trim().split('\n')
    check(Number(mapped[0]) > 65535 && mapped[0] === mapped[1] && mapped[2] === '0:600' && mapped[3] === 'private',
      'container UID 10001 maps to the dedicated subordinate range and .env stays private')
  }

  // ── The firewall ──
  if (kind === 'older') {
    check((await openPorts()).startsWith('22 80 443 9000'), 'the version from before leaves the web ports and other programs open')
    run('engine exec sovereign-agent sh -c "mkdir -p /data/sovereign/workspace/trip && echo Lisbon > /data/sovereign/workspace/trip/plan.md"')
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
    // That version knew no owner in the terminal yet, so the update asks for what is missing.
    shownAtTheEnd = await talk('nyx update', [['Go on? [Y/n]', ''], ...setup, ['Go on with the firewall? [Y/n]', ''], ['[close/keep]', 'close']], 1200)
    check(shownAtTheEnd.includes('SSH, port 22') && shownAtTheEnd.includes('The firewall is on.'), 'an update turns the firewall on, and says so first')
    check(run('engine exec -u 10003 sovereign-workspace sh -c "cat /data/sovereign/workspace/trip/plan.md; test -O /workspace/trip/plan.md && echo hers"').trim() === 'Lisbon\nhers'
      && run('engine exec sovereign-agent sh -c "test -e /data/sovereign/workspace || echo gone"').trim() === 'gone', 'and her files move into her workspace')
  }
  checkRevision()
  check(shownAtTheEnd.includes('Open your Nyx') && shownAtTheEnd.includes(`${HOME}/`) && shownAtTheEnd.includes('Scan to download the app'), 'it ends with her address and a public download QR')
  const token = /\/#claim=([\w-]{43})/.exec(shownAtTheEnd)?.[1] ?? ''
  const codesShown = shownAtTheEnd.match(/[A-Z2-7]{4}(?:-[A-Z2-7]{4}){3}/g)?.length ?? 0
  check(!shownAtTheEnd.includes(PASSWORD) && (kind === 'older'
    ? !token && codesShown === 10
    : token && !codesShown && !shownAtTheEnd.includes('Choose a password') && !shownAtTheEnd.includes('AI provider')), 'only a new interactive install offers a private link')
  await checkPorts('with a domain', 80, 443)
  check(execFileSync('ssh', [...SSH, `${user}@fd77::2`, 'echo ready'], { encoding: 'utf8' }).includes('ready'), 'and SSH lets the owner in, by IPv6 too')
  const shown = run('nyx firewall')
  check(shown.includes('Firewall       on (ufw)') && shown.includes(`port ${SSH_PORT}`) && shown.includes(`ports 80 and 443, at ${HOME}`), '"nyx firewall" shows the same', shown)
  if (kind === 'own-rules') check(run('ufw show added').includes('ufw allow 8443/tcp comment \'my shop\''), 'the rules of the owner are as they were')

  // ── Closed to everybody else ──
  for (const name of ['', 'localhost', 'other.test.example']) check(await visit(name).then(() => false, () => true), `a visitor who asks for ${name || server} gets no answer`)
  check(await fetch(`http://${server}:3080/`, { signal: AbortSignal.timeout(5000) }).then(() => false, () => true), 'and none at port 3080')

  // ── The first sign-in ──
  check(await visit(DOMAIN, root) === 200, 'a phone gets her sign-in at the domain, with a certificate it can trust')
  const signInPage = await call('/sign-in')
  check(signInPage.headers['x-frame-options'] === 'DENY' && signInPage.headers['referrer-policy'] === 'no-referrer'
    && signInPage.headers['strict-transport-security'] === 'max-age=31536000', 'HTTPS preserves sign-in protection and enables HSTS')
  let signedIn
  if (kind === 'older') {
    while (totpStep() <= usedStep) await wait(500)
    signedIn = await call('/api/auth/sign-in', { password: PASSWORD, code: totpCode(secret, totpStep()), deviceName: 'First device' })
  } else {
    const unattended = run('nyx link')
    check(unattended.includes(HOME) && !unattended.includes('#claim='), 'noninteractive output contains only a public address')
    const download = await call('/download')
    check(download.status === 200 && !download.text.includes(token) && !download.headers['set-cookie'], 'the download page contains no sign-in information')
    const offer = await call('/api/auth/claim/start', { token })
    check(offer.status === 200, 'the private link still works after a public visit')
    signedIn = await call('/api/auth/claim/finish', { token, draftId: offer.data.draftId, password: PASSWORD, code: totpCode(offer.data.secret, totpStep()) })
    check(signedIn.data.recoveryCodes?.length === 10 && (await call('/api/auth/claim/start', { token })).status === 403, 'the owner gets ten recovery codes and the link no longer works')
    check(!run('engine logs sovereign-agent 2>&1; engine logs sovereign-caddy 2>&1').includes(token), 'the private link stays out of server logs')
  }
  cookie = /nyx_session=[^;]+/.exec(String(signedIn.headers['set-cookie'] ?? ''))?.[0] ?? ''
  check(cookie !== '', 'the password and authenticator sign the owner in')
  const notice = (await call('/api/setup/notice')).data
  check(notice.notice?.step === 'model' && notice.first === (kind !== 'older'), 'only first-time owners get the model introduction')
  if (kind !== 'older') await call('/api/setup/you', { ownerTitle: 'Sam' })
  const { data: crew } = await call('/api/crew')
  check(crew.picks?.length === 8, 'all eight skill templates are available')
  if (kind !== 'older') check(crew.playbooks?.length === 0 && crew.picks.every(pick => pick.isAdded === false), 'skills wait for the owner to choose them')
  check((await call('/api/nyx')).data.models.dailyLimitUsd === (kind === 'older' ? 4 : 0), 'and no daily limit, unless the owner set one')

  // ── The key, later. Stand-ins take the place of DeepSeek and Telegram here. ──
  const here = `http://${server.replace(/\.\d+$/, '.1')}`
  run(`sed -i 's|^DEEPSEEK_BASE_URL=.*|DEEPSEEK_BASE_URL=${here}:4010/v1|' /opt/nyx/deploy/vps/.env && echo TELEGRAM_API_URL=${here}:4011 >> /opt/nyx/deploy/vps/.env && nyx start`)
  let firstMs
  if (kind === 'new') {
    await until('The app after switching to test services', async () => (await call('/api/nyx')).status === 200)
    firstMs = await firstAppReply({ call, doctor: () => run('nyx doctor'), model, key: KEY, recipient: here + ':4010' })
    console.log(`ok  first app reply with Flash max in ${firstMs} ms (CI guest and simulated provider)`)
    check((await call('/api/nyx/daily-limit', { usd: 4 })).data.ok, 'the owner sets a limit after the first reply')
  } else {
    const second = await talk('nyx setup model', [['Choose an AI provider', ''], ['DeepSeek API key', 'wrong-key-123'], ['refuses this key', KEY], ['Dollars per day', '4']], 240)
    check(second.includes('DeepSeek answers, and your key works.') && !second.includes('Hello from her.')
      && !second.includes(KEY) && !second.includes('wrong-key-123'), 'the terminal confirms the key without printing it or the provider response')
    if (kind !== 'older') {
      const trial = model.requests.at(-1)
      check(second.includes('This model will handle all roles without fallback.') && trial?.model === 'deepseek-flash'
        && trial.reasoning_effort === 'max', 'a fresh install tests only DeepSeek Flash at max effort')
    }
  }
  await until('Her return', async () => (await call('/api/nyx')).status === 200)
  // Telegram is connected in the app.
  const paired = await call('/api/setup/telegram', { token: STANDIN_TOKEN })
  check(paired.status === 200 && typeof paired.data.id === 'string' && typeof paired.data.link === 'string', 'the app starts Telegram pairing', paired.text)
  const startCode = /start=([\w-]+)/.exec(paired.data.link)?.[1] ?? ''
  const waitTelegram = call('/api/setup/telegram/wait', { id: paired.data.id })
  await wait(300)
  telegram.write(4242, `/start ${startCode}`)
  const waited = await waitTelegram
  check(waited.status === 200 && String(waited.data.owner?.id) === '4242' && !waited.data.step, 'the app asks which Telegram account to trust')
  const confirmed = await call('/api/setup/telegram/confirm', { id: paired.data.id, account: waited.data.owner.id })
  check(confirmed.data.step?.state === 'works', 'only after confirmation the app pairs Telegram and greets the owner')
  check(run(`engine logs sovereign-agent 2>&1 | grep -cE '${KEY}|${STANDIN_TOKEN}' || true; grep -rlE '${KEY}|${STANDIN_TOKEN}' /opt/nyx/deploy ${dataVolume()}/sovereign_sovereign_data || true`).trim() === '0', 'they stand in no log and no file')
  const { data: nyx } = await call('/api/nyx')
  check(nyx.persona.ownerTitle === 'Sam' && nyx.models.dailyLimitUsd === 4 && nyx.policy.find(({ id }) => id === 'messages').choice === 'ask', 'the app shows the answers', nyx)
  check((await call('/api/abilities')).data.abilities.find(({ id }) => id === 'computers').isOn === false, 'optional abilities stay off by default')
  for (const id of ['model', 'telegram']) check((await call('/api/setup/check', { id })).data.step?.state === 'works', `the app tries it too: ${id}`)
  telegram.write(4242, 'Are you there?')
  await until('Her answer in Telegram', () => telegram.sent.some(message => message.chatId === '4242' && message.text.includes('Hello from her.')))
  console.log('ok  she answers in Telegram')
  if (kind !== 'new') await say('Hi')
  check(await remembers(), 'she answers')
  await until('The walls around her workspace', () => run('engine logs sovereign-workspace 2>&1').includes('Apart from the rest of the server.'), 90)
    .catch((error) => { throw new Error(`${error.message}\n${run('engine logs sovereign-workspace 2>&1')}`) })
  console.log('ok  her workspace is apart from the rest of the server')
  await until('The browser health check', () => !usePodman
    ? run('engine inspect -f "{{.State.Health.Status}}" sovereign-browser-vault').trim() === 'healthy'
    : run('engine healthcheck run sovereign-browser-vault >/dev/null && echo healthy').trim() === 'healthy', 90)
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

  // A working incoming connection does not verify the shared rootless network's outbound link.
  function checkModelConnection(when) {
    if (!usePodman) return
    const result = runInside(`import { connect } from 'node:net'
      if (process.env.DEEPSEEK_BASE_URL !== '${here}:4010/v1') { console.log('changed endpoint'); process.exit(0) }
      const socket = connect(4010, '${new URL(here).hostname}')
      socket.once('connect', () => { console.log('connected'); socket.destroy() })
      socket.once('error', err => console.log(err.code))
      socket.setTimeout(4000, () => { console.log('timeout'); socket.destroy() })`).trim()
    if (result !== 'connected') {
      const host = new URL(here).hostname
      // This test process hosts the model and is waiting on SSH. Only check the TCP handshake.
      console.log(run(`timeout 4 bash -c 'exec 3<>/dev/tcp/${host}/4010' && echo 'guest connected' || echo 'guest unavailable'
        ps -eo pid,cgroup:130,comm | grep -E 'slirp4netns|aardvark|pasta' || true
        engine exec sovereign-agent cat /proc/net/route
        cpid="$(engine inspect -f '{{.State.Pid}}' sovereign-agent 2>/dev/null || true)"
        [ -n "$cpid" ] && nsenter -t "$cpid" -n ip neigh 2>/dev/null || true
        apid="$(pgrep -x aardvark-dns | head -n1 || true)"
        [ -n "$apid" ] && nsenter -t "$apid" -n ip -o link show type bridge 2>/dev/null || true`))
    }
    check(result === 'connected', `the app reaches the test model ${when}`, result)
  }

  // ── The server restarts ──
  execFileSync('docker', ['restart', 'nyx-check-server'])
  await until('The server', () => run('echo ready').includes('ready'), 60)
  await until('Her return', async () => (await call('/api/health')).status === 200, 120)
  check(await remembers(), 'after a restart of the server she is back by herself, with the chat and the sign-in')
  if (kind === 'new') checkFirstReplyTime(run('nyx doctor'), firstMs)
  checkModelConnection('after reboot')
  await checkPorts('after the restart', 80, 443)

  // ── The same line again (and automatic Docker → Podman upgrade on older servers) ──
  // On one server sovereignctl lost its right to run, as it did for a while on December 26, 2026. Then not even
  // "nyx update" works with the command from back then, and only the line heals it.
  if (kind === 'older') {
    run(`chmod a-x /opt/nyx/deploy/vps/sovereignctl
      sed -i "1s|{|{\\n\\tacme_ca https://ca.test/acme/local/directory\\n\\tacme_ca_root /data/test-root.crt|" /opt/nyx/deploy/vps/Caddyfile.podman
      git -C /opt/nyx update-index --skip-worktree deploy/vps/Caddyfile.podman`)
  }
  const again = await talk(kind === 'older' ? 'NYX_REPO=/srv/nyx.git NYX_BRANCH=main bash /opt/nyx/install.sh' : line, [['Go on? [Y/n]', '']], 1200)
  if (kind === 'older') {
    usePodman = true
    const caddyImage = 'docker.io/library/caddy@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0'
    check(run('engine info --format "{{.Host.Security.Rootless}}"').trim() === 'true', 'older Docker VPS automatically upgraded to rootless Podman')
    check(run("sed -n 's/^NYX_ENGINE=//p' /opt/nyx/deploy/vps/.env").trim() === 'podman', 'migration persisted NYX_ENGINE=podman')
    check(run("docker ps -a --format '{{.Names}}' | grep '^sovereign-' || true").trim() === '', 'no legacy Nyx Docker containers remain after migration')
    check(run("docker volume ls --format '{{.Name}}' | grep '^sovereign_' || true").trim() === '', 'no legacy Nyx Docker volumes remain after migration')
    check(run('engine exec -u 10003 sovereign-workspace cat /workspace/trip/plan.md').trim() === 'Lisbon', 'workspace files survived Docker → Podman migration')
    await until('The migrated Podman browser health check', () => run('engine healthcheck run sovereign-browser-vault >/dev/null && echo healthy').trim() === 'healthy', 90)
    const migratedCookies = runInside(`
      import { Connection } from '/app/packages/browser/dist/cdp.js'
      const line = new Connection(() => {})
      await line.open({ door: '/run/nyx-browser' }, () => {})
      console.log(JSON.stringify(await line.send('Storage.getCookies')))
      process.exit(0)`)
    check(migratedCookies.includes('nyx-check') && migratedCookies.includes('kept'), 'browser sign-ins survived Docker → Podman migration', migratedCookies)
    // Move the test ACME CA fixture onto Podman's edge network so later domain re-issuance tests work on Podman.
    run(`docker stop test-ca && docker rm test-ca
      engine volume create test_ca >/dev/null
      docker run --rm --network none --read-only -v test_ca:/src:ro ${caddyImage} tar -C /src -cf - . | engine run --rm -i --network none -v test_ca:/dst ${caddyImage} tar -C /dst -xpf -
      cd /opt/nyx/scripts/check-one-line && engine run -d --restart always --name test-ca --network sovereign_sovereign_edge --network-alias ca.test --add-host ${DOMAIN}:${callback()} -v "$PWD/test-ca.Caddyfile:/etc/caddy/Caddyfile:ro" -v test_ca:/data ${caddyImage}`)
  }
  checkRevision()
  check(again.includes('Backup created') && !again.includes('#claim=') && !again.includes('call you') && !again.includes('AI provider') && !again.includes('Your domain'), 'the line updates her, and asks nothing again')
  // Even on the older machine, this invocation now uses the current installer and installs age before backing up.
  check(again.includes('.tar.gz.age') && run('stat -c %u:%a /root/.config/nyx/server.agekey').trim() === '0:600', 'the root recovery key stays private across sudo and updates')
  check(run('test -x /opt/nyx/deploy/vps/sovereignctl && nyx help').includes('Looks after Nyx'), 'and the command nyx works')
  await until('Her return', async () => (await call('/api/nyx')).status === 200)
  const { data: kept } = await call('/api/nyx')
  check(await remembers(), 'the existing conversation survives the update')
  if (kind === 'new') checkFirstReplyTime(run('nyx doctor'), firstMs)
  check(kept.persona.agentName === 'Stella' && kept.models.dailyLimitUsd === 6, 'the updated name and budget survive')
  checkModelConnection('after the update')
  const sentBefore = model.requests.length
  const followUp = await say('Still there?')
  check(followUp.problem === '', 'the conversation continues after the update', {
    requests: model.requests.length - sentBefore,
    problem: String(followUp.problem).replaceAll(KEY, '[redacted]').replaceAll(STANDIN_TOKEN, '[redacted]').slice(0, 200),
  })

  await checkServerCare({
    run, talk, call, until, check, appImage: 'localhost/nyx-runtime',
    // Building her takes minutes, so one Ubuntu and one Debian do it.
    isLong: kind === 'new' || kind === 'own-rules',
    restartServer: async () => {
      // This server is a container, so its end is the end of the container.
      await until('The end of the server', () => execFileSync('docker', ['inspect', '-f', '{{.State.Running}}', 'nyx-check-server'], { encoding: 'utf8' }).trim() === 'false', 90)
      execFileSync('docker', ['start', 'nyx-check-server'])
      await until('The server', () => run('echo ready').includes('ready'), 60)
    },
  })
  await checkPorts('after server care', 80, 443)

  // ── Without the domain and with it again, in the app ──
  const setDomain = domain => until('The change', async () => { const answer = await call('/api/address', { domain }); return answer.status === 200 && answer })
  check((await setDomain('')).data.domain === '', 'the app lets the domain go')
  await untilPorts('The closing of the web ports')
  await checkPorts('without a domain')
  check(run('nyx link').includes('Missing: a domain') && run('nyx firewall').includes('closed, until a domain is configured'), 'and the server says that she needs one')
  check(run(`nyx setup domain ${DOMAIN}`).includes('Open your Nyx'), 'one command gives it back')
  await untilPorts('The opening of the web ports', 80, 443)
  // The app tries her address from inside of her container, so it has to know the name too.
  // Keep the inode mounted in the container, removing inherited entries for the guest's primary IP.
  run(`hosts="$(engine inspect -f '{{.HostsPath}}' sovereign-agent)" &&
    copy=$(mktemp) && awk -v name="${DOMAIN}" '$2 != name' "$hosts" >"$copy" &&
    echo "${callback()} ${DOMAIN}" >>"$copy" && cat "$copy" >"$hosts" && rm -f "$copy"`)
  check(run(`engine exec sovereign-agent getent ahostsv4 ${DOMAIN}`).trim().split(/\s+/)[0] === callback(),
    'the app resolves the test domain to the certificate callback address')
  // The server opens her ports now, and the connection breaks off for a moment. The app tries again then, too.
  const tested = await until('The test in the app', async () => {
    const answer = await call('/api/address/test', {})
    return answer.status === 200 && answer
  })
  check(tested.data.works === true, 'the test in the app reaches her there, with a certificate that she just got', tested.text)
  check(await visit(DOMAIN, root) === 200, 'a phone gets her sign-in at the domain, with a certificate it can trust')
  check(await visit('other.test.example').then(() => false, () => true), 'any other name still gets no answer')
  await checkPorts('with the domain again', 80, 443)

  if (kind === 'new') {
    // This probe is deliberately local. It never contacts a public IP check site.
    run('nyx browser off && echo NYX_EGRESS_TRY=http://127.0.0.1:1/trace >> /opt/nyx/deploy/vps/.env && nyx egress on')
    check(run('nyx browser on').includes('Browser ready'), 'the browser can be enabled with routing already active')
    for (const client of ['sovereign-agent', 'sovereign-workspace', 'sovereign-browser-vault']) {
      const networks = JSON.parse(run(`engine inspect -f '{{json .NetworkSettings.Networks}}' ${client}`))
      check(Object.keys(networks).length > 0 && Object.keys(networks).every(network => network.startsWith('sovereign_egress_') &&
        run(`engine network inspect -f '{{.Internal}}' ${network}`).trim() === 'true'), `${client} has only internal bridges`)
    }
    const direct = () => runInside(`import {connect} from 'node:net'
      const socket = connect(4010, '${new URL(here).hostname}')
      socket.on('connect', () => { console.log('open'); socket.destroy() })
      socket.on('error', () => console.log('closed'))
      socket.setTimeout(2000, () => { console.log('closed'); socket.destroy() })`).trim()
    check(direct() === 'closed', 'the app cannot reach the test model directly')
    run('engine stop sovereign-egress')
    check(direct() === 'closed', 'stopping the router does not restore direct access')
    run('nyx egress off')
    check(direct() === 'open', 'direct access returns after the owner disables routing')
    await checkPorts('after browser and routing changes', 80, 443)
  }

  console.log('\nThe one line setup works.')
} finally {
  await model.close()
  await telegram.close()
}
process.exit(0)
