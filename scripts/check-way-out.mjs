/**
 * Pull the plug on the owner's proxy, and then on the router, and see that nothing of Nyx goes around them. It runs on a
 * fresh machine of GitHub's, with the real containers, the real internet, and a proxy that stands here in this program.
 * Never run it against a server that you use.
 *
 *   NODE_EXTRA_CA_CERTS=<Caddy's root.crt> node scripts/check-way-out.mjs
 */

import { execFile, execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { VPS, browses, call, check, docker, model, runs, setUp, signIn, sovereignctl, until, untilBrowser, untilWorkspace } from './server-tools.mjs'

const PROXY_PASSWORD = 'proxy-pass-91c4'
/** This site exists only behind the proxy. */
const site = createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(`<title>Far away</title><p>Only the proxy knows this place. You asked for ${req.headers.host}.</p>`) })
await new Promise(done => site.listen(4021, '127.0.0.1', done))
const asked = []
let proxy
const lines = new Set()
/** It stands in for one that the owner rents. */
async function startProxy() {
  proxy = createServer()
  proxy.on('connect', (req, line) => {
    lines.add(line)
    line.on('error', () => undefined)
    if (req.headers['proxy-authorization'] !== `Basic ${Buffer.from(`me:${PROXY_PASSWORD}`).toString('base64')}`) { line.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'); return }
    asked.push(req.url)
    const [host, port] = req.url.split(':')
    const far = connect(host.endsWith('.far.example') ? { host: '127.0.0.1', port: 4021 } : { host, port: Number(port) }, () => { line.write('HTTP/1.1 200 OK\r\n\r\n'); line.pipe(far).pipe(line) })
    far.on('error', () => { line.destroy() })
  })
  await new Promise(done => proxy.listen(4020, '0.0.0.0', done))
}
async function pullThePlug() {
  for (const line of lines) line.destroy()
  proxy.closeAllConnections()
  await new Promise(done => proxy.close(done))
}
await startProxy()

/** Run a small program in the container of the app, the workspace or the browser, as the user that hers run as. The proxy lives in this very program, so waiting must not hold it up. */
const inside = async (container, user, script) => (await promisify(execFile)('docker', ['exec', '-u', user, container, 'node', '-e', `(async () => { ${script} })().then(() => process.exit(0))`])).stdout.trim()
const HOUSES = [['sovereign-agent', '10001'], ['sovereign-workspace', '10003'], ['sovereign-browser-vault', '10002']]
/** Everything that would get out past the router: a line to a number, a question to a name server, and a name. */
const PAST = `
  const net = require('net'), dgram = require('dgram'), dns = require('dns/promises')
  const line = (host, port) => new Promise((done) => { const it = net.connect({ host, port, timeout: 4000 }); it.on('connect', () => { it.destroy(); done('OPEN ' + host + ':' + port) }).on('timeout', () => { it.destroy(); done('') }).on('error', () => done('')) })
  const word = (host) => new Promise((done) => { const it = dgram.createSocket('udp4'); const end = (what) => { clearTimeout(timer); try { it.close() } catch {} ; done(what) }; const timer = setTimeout(end, 4000, ''); it.on('message', () => end('OPEN udp ' + host)).on('error', () => end('')); it.send(Buffer.from('123401000001000000000000076578616d706c6503636f6d0000010001', 'hex'), 53, host, (error) => { if (error) end('') }) })
  const name = (host) => Promise.race([dns.lookup(host).then(() => 'OPEN name ' + host, () => ''), new Promise(done => setTimeout(done, 15000, ''))])
  const found = await Promise.all([line('1.1.1.1', 443), line('8.8.8.8', 53), line('1.1.1.1', 80), word('1.1.1.1'), word('8.8.8.8'), name('example.com')])
  console.log(found.filter(Boolean).join(', ') || 'closed')`
const wayPast = async () => (await Promise.all(HOUSES.map(async ([container, user]) => `${container}: ${await inside(container, user, PAST)}`))).join('\n')
const isClosed = said => said.split('\n').every(line => line.endsWith(': closed'))

/** What the app gets with the way that its fetch takes, and with the one for pages. */
const app = address => inside('sovereign-agent', '10001', `
  const { guardedFetch, readWayOut, withReasons } = await import('/app/packages/kernel/dist/index.js')
  const words = response => response.text().then(text => response.status + ' ' + text.replace(/\\s+/g, ' ').slice(0, 300))
  const wayOut = readWayOut()
  const open = wayOut === undefined ? fetch : withReasons(fetch, wayOut)
  console.log(await open(${JSON.stringify(address)}).then(words, error => 'NO ' + error.message))
  console.log(await guardedFetch(new URL(${JSON.stringify(address)}), { headers: { 'user-agent': 'nyx' }, signal: AbortSignal.timeout(30000) }).then(words, error => 'NO ' + error.message))`)

try {
  await until('The health check', async () => (await call('/api/health')).status === 200)
  const signedIn = await signIn((await setUp()).secret)
  check(signedIn.status === 200, 'she is set up, and the owner signs in', signedIn.text)
  // An address that she opened in one chat makes her ask in another, because text from outside was there. That is right,
  // and not what is tried here, so the owner says yes.
  setInterval(() => {
    void call('/api/approvals').then(async ({ data }) => { for (const { code } of data.pending ?? []) await call('/api/approvals/decide', { code, decision: 'approve' }) }).catch(() => undefined)
  }, 1000).unref()
  await untilWorkspace()
  await untilBrowser()
  check((await call('/api/way-out')).data.state === 'off', 'the way out is off until the owner turns it on')
  check(!isClosed(await wayPast()), 'and then her containers get out by themselves, so a wall would be seen', await wayPast())

  // ── On, and everything directly ──
  console.log(sovereignctl('egress', 'on'))
  check(/^NYX_WAY_OUT=on$/m.test(readFileSync(join(VPS, '.env'), 'utf8')), 'the owner turns it on with one command')
  await until('Her return', async () => (await call('/api/nyx')).status === 200)
  await untilWorkspace()
  await untilBrowser()
  const past = await wayPast()
  check(isClosed(past), 'nobody gets out past the router any more: no line, no UDP, no question for a name', past)
  const seen = await call('/api/way-out')
  check(seen.data.ready === true && seen.data.rules.length === 1 && seen.data.rules[0].via === 'direct', 'every site goes directly at first', seen.text)
  const direct = await app('https://example.com/')
  check(direct.split('\n').every(line => line.startsWith('200 ') && line.includes('Example Domain')), 'she opens a page through it', direct)
  const online = await runs('curl -sS -o /dev/null -w "%{http_code} " https://github.com; git ls-remote https://github.com/octocat/Hello-World HEAD | cut -c1-7; node -e "fetch(\'https://example.com\').then(r => console.log(\'node\', r.status))"; python3 -c "import urllib.request as u; print(\'python\', u.urlopen(\'https://example.com\').status)"')
  check(online.includes('200 7fd1a60') && online.includes('node 200') && online.includes('python 200'), 'her programs do too: curl, git, Node and Python', online)
  const installed = await runs('apt-get install -y cowsay && /usr/games/cowsay moo && python3 -m pip install --quiet cowsay && npm install -g --silent semver && command -v semver', 'Done.', 300_000)
  check(installed.includes('< moo >') && installed.includes('/semver'), 'and she still installs programs, from Debian, for Python and for Node', installed)
  // Asking her for this would wait for the owner's yes, so it runs with the variables that her programs have.
  const ssh = docker('exec', '-u', '10003', '-e', 'HTTPS_PROXY=http://door-workspace:3128', '-e', 'HOME=/tmp', 'sovereign-workspace', 'sh', '-c', 'ssh -T -o StrictHostKeyChecking=accept-new -o BatchMode=yes git@github.com 2>&1 | tail -n 1')
  check(/Permission denied \(publickey\)/.test(ssh), 'ssh goes through it, up to the sign-in', ssh)
  const page = await browses({ op: 'open', url: 'https://example.com' })
  check(page.includes('Example Domain'), 'and her browser does', page)
  const shown = sovereignctl('egress')
  check(/direct: [\d.:a-f]+ [A-Z]{2}/.test(shown), 'the owner sees which address a site sees', shown)
  for (const address of ['http://sovereign:3080', 'http://caddy', 'http://169.254.169.254/latest/meta-data/', 'http://host.docker.internal:4010/', 'http://10.0.0.1']) {
    const said = await runs(`curl -sS -m 20 -w '%{http_code}' ${address}`)
    check(/way out|private network|Nobody knows|can't be reached/.test(said) && !said.includes('404'), `a program of hers doesn't get to ${address}`, said)
  }

  // ── Through a proxy ──
  const proxies = [{ name: 'home', line: `host.docker.internal:4020:me:${PROXY_PASSWORD}` }]
  const rules = [{ to: ['far.example', 'example.org'], via: 'home' }, { to: ['*'], via: 'direct' }]
  const saved = await call('/api/way-out', { proxies, rules })
  check(saved.data.proxies?.[0]?.hasSignIn === true && !saved.text.includes(PROXY_PASSWORD), 'the owner adds a proxy in the app, and the password doesn\'t come back', saved.text)
  const far = await app('http://shop.far.example/')
  check(far.split('\n').every(line => line.includes('Only the proxy knows this place. You asked for shop.far.example')), 'a site of the proxy opens for her', far)
  const farther = await runs('curl -sS http://shop.far.example/; curl -sS https://example.org/ | grep -o "Example Domain" | head -n 1')
  check(farther.includes('Only the proxy knows this place') && farther.includes('Example Domain') && asked.includes('example.org:443'), 'for her programs', farther)
  const farPage = await browses({ op: 'open', url: 'http://shop.far.example/' })
  check(farPage.includes('Only the proxy knows this place'), 'and for her browser', farPage)
  check(!asked.some(goal => goal.startsWith('example.com:') || goal.startsWith('github.com:')), 'and nothing else goes there', asked)
  const sneaky = await runs('curl -sS -m 20 --resolve example.org:443:104.20.23.154 --noproxy "" https://example.org/ -o /dev/null -w "%{http_code}"; curl -sSk -m 20 --connect-to example.org:443:example.com:443 https://example.org/ -o /dev/null -w "%{http_code}" || echo shut')
  check(sneaky.includes('shut'), 'a program that asks for one site and means another is cut off', sneaky)

  // ── The proxy goes away ──
  await pullThePlug()
  const before = asked.length
  const down = await app('https://example.org/')
  check(down.split('\n').every(line => line.startsWith('NO The proxy "home" can\'t be reached') && line.includes('Nothing went out another way')), 'when the proxy is gone, what belongs to it stands still for her', down)
  const downThere = await runs('curl -sS -m 40 http://shop.far.example/; curl -sS -m 40 https://example.org/ -o /dev/null -w "%{http_code}" || echo shut')
  check(downThere.includes('can\'t be reached') && downThere.includes('shut') && !downThere.includes('200'), 'for her programs', downThere)
  const downPage = await browses({ op: 'open', url: 'https://example.org' })
  check(!downPage.includes('Example Domain'), 'and for her browser', downPage)
  check(isClosed(await wayPast()) && asked.length === before, 'and nobody finds a way past it')
  check((await app('https://example.com/')).split('\n').every(line => line.startsWith('200 ')), 'the other sites still open')
  const status = await until('The router\'s own look', async () => { const { data } = await call('/api/way-out'); return data.proxies[0].health?.works === false && data }, 60)
  check(status.last.some(item => item.host === 'example.org' && item.reason === 'proxy-down'), 'the owner sees since when, and what stayed closed', status.last)
  await startProxy()
  check((await app('http://shop.far.example/')).split('\n').every(line => line.includes('Only the proxy knows')), 'when the proxy is back, everything goes on')

  // ── The password ──
  const holders = [
    ['the settings on the server', readFileSync(join(VPS, '.env'), 'utf8')],
    ['the words of the containers', ['sovereign-egress', 'sovereign-agent', 'sovereign-workspace', 'sovereign-browser-vault'].map(name => execFileSync('sh', ['-c', `docker logs ${name} 2>&1; docker inspect ${name}`], { encoding: 'utf8', maxBuffer: 50_000_000 })).join('')],
    ['her data', docker('exec', 'sovereign-agent', 'sh', '-c', `grep -rlaF '${PROXY_PASSWORD}' /data/sovereign /run/nyx-egress 2>/dev/null; true`)],
    ['her workspace', docker('exec', 'sovereign-workspace', 'sh', '-c', `grep -rlaF '${PROXY_PASSWORD}' /workspace /var/lib/nyx-workspace /proc/1/environ 2>/dev/null; true`)],
  ]
  for (const [place, words] of holders) check(!words.includes(PROXY_PASSWORD) && !(place.startsWith('her') && words.trim() !== ''), `the password isn't in ${place}`, words.slice(0, 300))
  const archive = /^Backup created: (.+)$/m.exec(sovereignctl('backup'))?.[1]
  check(archive?.endsWith('.tar.gz.age'), 'the host encrypted the recovery archive')
  const checkBackup = execFileSync('bash', ['-c', `
    set -eo pipefail
    home="$HOME"
    if [ "$EUID" = 0 ]; then home=/root; fi
    age -d -i "$home/.config/nyx/server.agekey" <"$1" | tar -xzOf - |
      python3 -c 'import sys; print(sys.stdin.buffer.read().count(sys.argv[1].encode()))' "$2"
  `, 'check-backup', archive, PROXY_PASSWORD], { encoding: 'utf8' })
  check(checkBackup.trim() === '0', 'nor in a backup')
  await until('Her return after the backup', async () => (await call('/api/nyx')).status === 200)

  // ── The router goes away ──
  docker('stop', 'sovereign-egress')
  const nothing = [await wayPast(), await app('https://example.com/')]
  check(isClosed(nothing[0]) && nothing[1].split('\n').every(line => line.startsWith('NO ')), 'without the router nothing gets out at all', nothing)
  check((await call('/api/way-out')).data.state === 'away', 'and the app says so')
  sovereignctl('start')
  await until('Her return', async () => (await call('/api/nyx')).status === 200)
  check((await app('http://shop.far.example/')).includes('Only the proxy knows'), 'after a new start the rules and the proxy are still there')

  // ── Off again ──
  sovereignctl('egress', 'off')
  await until('Her return', async () => (await call('/api/nyx')).status === 200)
  await untilWorkspace()
  await untilBrowser()
  check(!docker('ps', '-a', '--format', '{{.Names}}').includes('sovereign-egress') && (await call('/api/way-out')).data.state === 'off', 'the owner turns it off with one command')
  check((await runs('curl -sS -o /dev/null -w "%{http_code}" https://example.com; ls /usr/games')).includes('200'), 'and she gets out by herself again')
  check(existsSync(archive) && (await browses({ op: 'open', url: 'https://example.com' })).includes('Example Domain'), 'with her browser too')
  check(model.refusals.length === 0, 'every request to the model was right', model.refusals)
  console.log('\nThe way out works, and nothing goes around it.')
} finally {
  await model.close()
}
process.exit(0)
