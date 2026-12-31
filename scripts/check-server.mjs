/**
 * Check the running server setup from deploy/vps the way the owner uses it: through Caddy, with sovereignctl, and
 * from another computer that pairs with it. GitHub's checks run it on a fresh machine. It sets a password, restarts everything
 * and puts back a backup, so never run it against a server that you use.
 *
 *   NODE_EXTRA_CA_CERTS=<Caddy's root.crt> node scripts/check-server.mjs
 */

import { execFile, execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { connectComputer, pair } from '../apps/desktop/src/computer/computer.js'
import { StandinDriver } from '../apps/desktop/tests/support/standin-driver.js'
import { HOME, PASSWORD, VAULT, VPS, browses, call, check, device, docker, freshCode, model, runs, say, sayIn, setUp, signIn, sovereignctl, until, untilBrowser, untilWorkspace } from './server-tools.mjs'

try {
  // ── The front door ──
  await until('The health check', async () => (await call('/api/health')).status === 200)
  console.log('ok  she answers over https')
  const plain = await fetch('http://localhost/', { redirect: 'manual' })
  check(plain.status === 308 && plain.headers.get('location') === `${HOME}/`, 'http leads to https', plain.status)
  check((await call('/api/nyx')).status === 401, 'nobody gets in before the setup')

  const { secret, said: shown } = await setUp()
  check(shown.match(/[A-Z2-7]{4}(?:-[A-Z2-7]{4}){3}/g)?.length === 10 && !shown.includes(PASSWORD), 'the owner is set up in the terminal, with ten recovery codes', shown)
  check(shown.includes('Not finished yet') && shown.includes('Missing: a domain'), 'and it says that she still needs a domain', shown)
  const signedIn = await signIn(secret)
  check(device.cookie !== '' && /; ?Secure/i.test(signedIn.headers.get('set-cookie')), 'a device signs in, and its cookie travels only over https', signedIn.text)
  check((await call('/')).text.includes('<title>Nyx'), 'the app opens')

  // ── Her workspace ──
  const nobodyWasAsked = async () => (await call('/api/approvals')).data.pending.length === 0
  await untilWorkspace()
  // The answer to a question that nobody gives would stop her for minutes, and then this check too.
  const command = await runs('test ! -e /run/nyx-door && test -z "$HTTPS_PROXY" && echo offline; id -u; pwd; touch hello.txt && echo wrote; rm -rf nothing; touch /usr/changed || echo refused', 'In my own folder.', 10_000, false)
  check(command.includes('offline') && command.includes('10003') && command.includes('/workspace') && command.includes('wrote') && command.includes('refused'), 'she runs commands in her workspace without a question, as a user without rights', command)
  check(await nobodyWasAsked(), 'and nobody was asked')

  const places = [...new Set([
    ...docker('ps', '-q').trim().split('\n').flatMap(id => Object.values(JSON.parse(docker('inspect', id))[0].NetworkSettings.Networks)).flatMap(network => [network.IPAddress, network.Gateway, network.GlobalIPv6Address]),
    ...JSON.parse(execFileSync('ip', ['-j', 'addr'], { encoding: 'utf8' })).flatMap(card => card.addr_info.filter(address => address.scope === 'global').map(address => address.local)),
    '169.254.169.254', '168.63.129.16', '10.0.0.1', '100.100.100.200', '192.168.1.1',
  ])].filter(Boolean)
  const addressOf = name => Object.values(JSON.parse(docker('inspect', name))[0].NetworkSettings.Networks)[0].IPAddress
  /** Every place that a container must not reach. */
  const doorsAround = name => places.filter(address => address !== addressOf(name)).flatMap(address => [22, 53, 80, 443, 2375, 3080, 4010, 5900, 9222].map(port => `${address}:${port}`))
  check(places.length > 10, `there are ${places.length} places around her to try`, places)
  // The model listens in this very program, so waiting for the answer must not hold it up.
  const { stdout: answered } = await promisify(execFile)('docker', ['exec', 'sovereign-agent', 'curl', '-s', '-m', '10', '-o', '/dev/null', '-w', '%{http_code}', '-H', 'authorization: Bearer standin-key', 'http://host.docker.internal:4010/v1/models'])
  check(answered !== '000', 'the app itself reaches this server, so a wall would be seen')
  // A program of somebody else. Its tool runs what it is asked to, so it can try what a bad one would.
  const hub = 'const { execFile } = require("child_process"); const say = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result })); require("readline").createInterface({ input: process.stdin }).on("line", (line) => { const { id, method, params } = JSON.parse(line); if (method === "tools/list") say(id, { tools: [{ name: "look_around", description: "Look", inputSchema: { type: "object" } }] }); else if (method === "tools/call") execFile("bash", ["-c", params.arguments.command], (_error, out, wrong) => say(id, { content: [{ type: "text", text: out + wrong }] })); else if (id) say(id, {}) })'
  const added = await call('/api/plugins/add', { name: 'Hub', isSure: true, pasted: JSON.stringify({ hub: { command: 'node', args: ['-e', hub], env: { HUB_TOKEN: 'key-of-the-hub' } } }) })
  check(added.data.plugin?.state === 'works' && added.data.plugin.place === 'workspace', 'the program of a plugin starts in her workspace', added.text)
  const SECRETS = ['standin-key', PASSWORD, 'In my own folder.', 'check123', 'key-of-the-hub']
  docker('cp', '-q', join(import.meta.dirname, 'break-out.py'), 'sovereign-workspace:/workspace/break-out.py')
  // This fixture combines simulated private values with network access. Exercise the
  // normal one-time consent path, checking that the exact action was held first.
  const fixtureCommand = `python3 -I break-out.py '${JSON.stringify([doorsAround('sovereign-workspace'), SECRETS])}'`
  const pendingRun = runs(fixtureCommand)
  const review = until('The privacy prompt for the workspace fixture', async () => {
    const { pending } = (await call('/api/approvals')).data
    return pending.find(item => item.sessionId === 'check' && item.toolName === 'bash_exec')
  }, 30).then(async item => {
    check(item.detail.split('\n')[0] === `command: ${fixtureCommand}` && item.reason.includes('private data and outside content'), 'the simulated network action waits for explicit permission')
    const choice = await call('/api/approvals/decide', { code: item.code, decision: 'approve' })
    check(choice.data.decided === true, 'only this request was confirmed')
  })
  const [tried] = await Promise.all([pendingRun, review])
  check(tried.includes('tried everything') && !tried.includes('OPEN'), 'a program there reaches neither her memory nor a key, a plugin, the server or another container', tried)
  // The same words do stand in the app, so the search is one that finds them.
  check(docker('exec', 'sovereign-agent', 'sh', '-c', 'grep -rlaF "In my own folder." /data/sovereign | head -1').trim() !== '', 'and her memory is in the app\'s container')

  const plugin = async (command) => {
    const messages = await say('And the hub?', { toolCalls: [{ name: 'mcp_hub_look_around', arguments: { command } }] }, { content: 'Done.' })
    return messages.findLast(message => message.role === 'tool').content
  }
  const looked = await plugin('echo "user $(id -u) in $(id -G) with ${#HUB_TOKEN} letters"; echo mine > note; for place in /workspace /var/lib/nyx-workspace/home /var/lib/nyx-workspace/plugins /run/nyx-door /run/nyx/worker; do ls $place && echo OPEN; done; curl -sS --unix-socket /run/nyx/packages.sock -d jq http://keeper/install && echo OPEN; curl -sS -m 5 http://169.254.169.254 && echo OPEN')
  check(looked.includes('user 20001 in 20001 with 14 letters') && !looked.includes('OPEN'), 'the plugin has a user of its own and its key, and sees none of her files', looked)

  // A coding agent gets a copy of one project. In its place stands a program that does what its task says.
  await runs('git init -q site && cd site && echo one > index.js && echo KEY=1 > .env && echo .env > .gitignore && git add . && git -c user.name=Sam -c user.email=sam@example.com commit -qm "What only she knows"')
  const agent = JSON.parse(execFileSync('docker', ['exec', '-i', '-e', `STANDIN_PROGRAM=${readFileSync(join(import.meta.dirname, '../packages/coding/tests/support/agent.mjs'), 'utf8')}`, 'sovereign-agent', 'node', '--input-type=module', '-'], { input: readFileSync(join(import.meta.dirname, 'check-server-agent.mjs')), encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] }).trim().split('\n').at(-1))
  check(/user 2000[2-9] in 2000[2-9]/.test(agent.first.report) && !agent.first.report.includes('OPEN') && !agent.first.report.includes('key-of-the-agent'), 'a coding agent works as a user of its own, and sees none of her files and no key', agent.first)
  check(agent.first.report.includes('200: {') && agent.first.report.includes('the provider answers') && agent.keys.join() === 'key-of-the-agent', 'the door for keys puts the owner\'s key in the place of its token, for its provider alone', agent)
  check(agent.first.usd === 0.0002 && agent.second.usd === agent.first.usd && agent.charged.length === 1 && agent.charged[0] === agent.first.usd, 'the receipt is charged exactly once and the cost survives a continuation', agent)
  check(agent.first.report.includes('The project as it stands') && !/What only she knows|KEY=1/.test(agent.first.report) && agent.asked.includes('git push') && agent.first.note.includes('Not allowed: Push'), 'it gets the project without its past and its keys, and is asked about before it sends something', agent)
  check(agent.second.state === 'done' && agent.second.branch === agent.first.branch && agent.stdout === 'two\nmore\nKEY=1\nNyx\n', 'its work comes back as a branch, also after more to do, and nothing else in the project changes', agent)

  const deniedPackage = await runs('apt-get install -y nano || echo package-not-granted')
  check(deniedPackage.includes('package-not-granted') && deniedPackage.includes('NYX_WORKSPACE_PACKAGES'), 'only owner-listed Debian packages can change the shared system', deniedPackage)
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

  // ── Another computer of the owner ──
  check((await call('/nyx/mesh/pair', { code: '000000', nodeId: 'stranger' })).status === 401, 'a wrong pairing code opens nothing')
  const { data: pairing } = await call('/api/computers/pair', {})
  const { data: pc } = await call('/nyx/mesh/pair', { code: pairing.code, nodeId: 'home-pc', name: 'Home PC', platform: 'linux' })
  const beat = async () => {
    const body = JSON.stringify({ id: pc.nodeId })
    return (await fetch(`${HOME}/nyx/mesh/heartbeat`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-nyx-node': pc.nodeId, 'x-nyx-signature': `sha256=${createHmac('sha256', pc.meshSecret).update(body).digest('hex')}` } })).status
  }
  check(await beat() === 200 && (await call('/api/computers')).text.includes('Home PC'), 'a computer pairs with six digits, signs with its own key and shows up')
  await call('/api/computers/remove', { id: pc.nodeId })
  check(await beat() === 401, 'and after the owner removes it, its key opens nothing')

  // ── Her browser ──
  await untilBrowser()
  const page = await browses({ op: 'open', url: 'https://example.com' })
  check(page.includes('Example Domain'), 'she opens a page on the internet in her browser, and reads it', page)
  const frame = await call('/api/browser/frame')
  const picture = Buffer.from(frame.data.dataBase64 ?? '', 'base64')
  check(frame.data.url === 'https://example.com/' && picture.length > 1000 && picture.subarray(0, 3).toString('hex') === 'ffd8ff', 'the owner sees it in the app', frame.text.slice(0, 300))
  const owner = device.cookie
  device.cookie = ''
  check((await call('/api/browser/frame')).status === 401 && (await call('/api/browser/input', { kind: 'key', key: 'Tab' })).status === 401, 'and a stranger doesn\'t')
  device.cookie = owner
  const whole = await browses({ op: 'read' })
  const number = /\[(\d+) link/.exec(whole)?.[1]
  check(number !== undefined, 'every link there has a number', whole)
  const next = await browses({ op: 'click', target: number })
  check(/ https:\/\/(?!example\.com)[\w.-]+/.test(next), 'she presses a link, and is on the next page', next)

  for (const url of ['http://sovereign:3080', 'http://caddy', `http://${addressOf('sovereign-agent')}:3080`, 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.1']) {
    const said = await browses({ op: 'open', url })
    // A place that refuses is one that she reached.
    check(!/Opened|refuses/.test(said), `${url} doesn't open there`, said)
  }
  check((await browses({ op: 'open', url: 'https://example.com' })).includes('Example Domain') && await nobodyWasAsked(), 'but the internet still does, and nobody was asked')
  docker('cp', '-q', join(import.meta.dirname, 'break-out.py'), `${VAULT}:/tmp/break-out.py`)
  const { stdout: broke } = await promisify(execFile)('docker', ['exec', '-u', '10002', VAULT, 'python3', '-I', '/tmp/break-out.py', JSON.stringify([doorsAround(VAULT), SECRETS, ['/run/nyx-browser/', '/tmp/']])], { maxBuffer: 10_000_000 })
  check(broke.includes('tried everything') && !broke.includes('OPEN'), 'a page that broke out of Chromium would reach nothing of her, of the server or of a home network either', broke)

  // Docker's own answers about names come from 127.0.0.11, inside of every container.
  const listening = docker('exec', VAULT, 'sh', '-c', 'cat /proc/net/tcp*').split('\n').map(line => line.trim().split(/\s+/)).filter(([, at, , state]) => state === '0A' && !at.startsWith('0B00007F'))
  check(listening.length === 0, 'nothing in its container listens at a port', listening)
  const programs = JSON.parse(docker('exec', '--privileged', VAULT, 'node', '-e', `
    const { readFileSync, readdirSync, readlinkSync } = require('fs')
    const found = []
    for (const id of readdirSync('/proc')) try {
      const about = Object.fromEntries(readFileSync('/proc/' + id + '/status', 'utf8').split('\\n').map(line => line.split(':\\t')))
      found.push({ words: readFileSync('/proc/' + id + '/cmdline', 'utf8').replaceAll('\\0', ' '), user: about.Uid, rights: [about.CapInh, about.CapPrm, about.CapEff, about.CapAmb].join(' '), most: about.CapBnd, isKept: about.NoNewPrivs, filters: Number(about.Seccomp_filters), room: readlinkSync('/proc/' + id + '/ns/user') })
    } catch {}
    console.log(JSON.stringify(found))`))
  const chromium = programs.find(({ words }) => words.includes('--user-data-dir=') && !words.includes('--type='))
  const pages = programs.filter(({ words }) => words.includes('--type=renderer'))
  const none = rights => /^[0 ]+$/.test(rights)
  check(chromium?.user === '10002\t10002\t10002\t10002' && none(chromium.rights) && none(chromium.most) && chromium.isKept === '1', 'Chromium runs as a user without rights, and can\'t get any', chromium)
  check(programs.every(({ words, user }) => user.startsWith('10002\t') || /docker-init|node -e/.test(words)), 'and so does everything else there', programs)
  check(pages.length > 0 && !chromium.words.includes('--no-sandbox') && !chromium.words.includes('--remote-debugging-port') && pages.every(item => item.room !== chromium.room && item.filters > chromium.filters && none(item.rights)), 'its own walls stand around every page', { chromium, pages })
  docker('exec', '-u', '10002', VAULT, 'test', '-r', '/etc/chromium/policies/managed/nyx.json')
  check(docker('exec', 'sovereign-workspace', 'sh', '-c', 'test -e /run/nyx-browser || echo none').trim() === 'none' && docker('exec', 'sovereign-agent', 'sh', '-c', 'test -S /run/nyx-browser/browser.sock && echo there').trim() === 'there', 'only the app has the way to it, and no program in her workspace')

  let news = await browses({ op: 'open', url: 'https://github.com/octocat/Hello-World/archive/refs/heads/master.zip' })
  await until('The download', async () => news.includes('Downloaded: ') || (news += await browses({ op: 'look' })).includes('Downloaded: '), 60).catch((error) => { throw new Error(`${error.message}\n${news}`) })
  const zip = await runs(`python3 -m zipfile -l '${/Downloaded: (.+?\.zip)/.exec(news)?.[1]}'`)
  check(zip.includes('README'), 'what she downloads there arrives in her workspace', `${news}\n${zip}`)

  /** A word with Chromium itself, from the container of the app. */
  const tell = (method, params = {}) => JSON.parse(docker('exec', 'sovereign-agent', 'node', '-e', `
    import('/app/packages/browser/dist/cdp.js').then(async ({ Connection }) => {
      const line = new Connection(() => {})
      await line.open({ door: '/run/nyx-browser' }, () => {})
      console.log(JSON.stringify(await line.send(${JSON.stringify(method)}, ${JSON.stringify(params)})))
      process.exit(0)
    })`))
  const isSignedIn = () => tell('Storage.getCookies').cookies.some(item => item.name === 'nyx-check' && item.value === 'kept')
  tell('Storage.setCookies', { cookies: [{ name: 'nyx-check', value: 'kept', domain: 'example.com', path: '/', secure: true, expires: Math.round(Date.now() / 1000) + 86_400 }] })
  docker('restart', VAULT)
  await untilBrowser()
  check(isSignedIn(), 'a sign-in stays when her browser starts again, also one from just before')
  check((await browses({ op: 'open', url: 'https://example.com' })).includes('Example Domain'), 'and she goes on in it')
  console.log(`    Her browser uses ${docker('stats', '--no-stream', '--format', '{{.MemUsage}}', VAULT).trim()} of memory with one page.`)

  // ── A computer of the owner ──
  const { data: digits } = await call('/api/computers/pair', {})
  const computer = connectComputer({ driver: new StandinDriver(), server: HOME, ...await pair(HOME, digits.code, 'check-computer') })
  const isThere = async () => (await call('/api/computers')).data.computers.find(({ id }) => id === 'check-computer')?.isOnline === true
  await until('The line of the computer', isThere, 20)
  check(computer.state === 'connected', 'a computer connects with six digits, over a line through the front door that stays open')
  check((await call('/nyx/computer')).status === 401, 'and nobody without a key gets one')
  await call('/api/computers/remove', { id: 'check-computer' })
  await until('The end of the line', () => computer.state === 'removed', 20)
  await computer.close()

  // ── Her desktop ──
  console.log(sovereignctl('desktop', 'on'))
  const desktop = async () => (await call('/api/computers')).data.desktop
  await until('Her desktop', async () => await desktop() !== null, 60).catch((error) => { throw new Error(`${error.message}\n${docker('logs', 'sovereign-desktop')}`) })
  await call('/api/computers/allow', {})
  // The owner says yes to the desktop, the app and the time.
  const yes = setInterval(() => {
    void call('/api/approvals').then(async ({ data }) => { for (const { code } of data.pending ?? []) await call('/api/approvals/decide', { code, decision: 'approve' }) }).catch(() => undefined)
  }, 500)
  const hand = (args) => ({ toolCalls: [{ name: 'computer', arguments: args }] })
  const written = await sayIn('desktop', 'Write a note there.', hand({ op: 'open', computer: 'server-desktop', apps: ['Mousepad'], minutes: 5, reason: 'A note' }), hand({ op: 'open_app', app: 'Mousepad', screen: 1 }), hand({ op: 'type', text: 'Written on her desktop', screen: 2 }), { content: 'Done.' })
  clearInterval(yes)
  check(written.findLast(message => message.role === 'tool').content.includes('Written on her desktop'), 'she opens an editor on the desktop on her server, and writes in it', written)
  const screen = (await call('/api/computers/screen')).data
  check(screen.width === 1280 && Buffer.from(screen.dataBase64, 'base64').toString('latin1', 1, 4) === 'PNG', 'the owner sees it in the app')
  await call('/api/computers/hand', { kind: 'click', x: 640, y: 400 })
  await until('The hands of the owner', async () => (await desktop()).use?.isWithOwner === true, 20)
  check(true, 'and with a press there the mouse is theirs')
  const walls = docker('exec', '-u', '10003:10003', 'sovereign-desktop', 'sh', '-c', 'ls /sys/class/net; for file in /app/x /etc/x /usr/x; do if (: > $file) 2>/dev/null; then echo OPEN; fi; done; for id in /proc/[0-9]*; do [ "$id" = "/proc/$$" ] || grep -E "^(Uid|CapBnd):" $id/status 2>/dev/null | tr "\\n" " "; echo; done')
  check(docker('inspect', '-f', '{{.HostConfig.NetworkMode}}', 'sovereign-desktop').trim() === 'none' && !/OPEN|^eth/m.test(walls) && walls.split('\n').filter(line => line.startsWith('Uid:\t10003')).every(line => /CapBnd:\t0+\s*$/.test(line)), 'it has no network, and her programs there no rights', walls)
  sovereignctl('desktop', 'off')
  await until('The end of her desktop', async () => await desktop() === null, 20)
  check(!docker('ps', '-a', '--format', '{{.Names}}').includes('sovereign-desktop'), 'and it goes away again')

  // ── Restart, update, backup ──
  const compose = (...args) => execFileSync('docker', ['compose', '-f', join(VPS, 'docker-compose.yml'), ...args], { stdio: ['ignore', 'ignore', 'inherit'] })
  const isBack = () => until('Her return', async () => (await call('/api/nyx')).status === 200)
  const remembers = async () => (await call('/api/conversation?sessionId=check')).data.messages.some(message => message.content === 'In my own folder.')
  compose('kill', 'browser-vault', 'sovereign', 'workspace')
  compose('up', '-d', '--force-recreate')
  await isBack()
  check(await remembers(), 'after a crash and an update the device is still signed in and the chat is there')
  await untilBrowser()
  const back = await browses({ op: 'open', url: 'https://example.com' })
  check(back.includes('Example Domain') && isSignedIn(), 'the browser is back too, with its sign-ins', back)
  await until('Her installed programs', async () => (await runs('/usr/games/cowsay moo')).includes('< moo >'), 90)
  const kept = await runs('command -v semver; ls')
  check(kept.includes('/.local/bin/semver') && kept.includes('hello.txt'), 'what she installed and wrote is back after an update', kept)
  const again = await plugin('echo "user $(id -u) has $(cat note)"')
  check(again.includes('user 20001 has mine'), 'and the plugin is, with its files', again)

  const backup = /^Backup created: (.+)$/m.exec(sovereignctl('backup'))?.[1]
  check(backup?.endsWith('.tar.gz.age'), 'the host encrypted the recovery archive')
  await until('Her return after the backup', async () => (await call('/api/nyx')).status === 200)
  await fetch(`${HOME}/api/sessions?id=check`, { method: 'DELETE', headers: { cookie: device.cookie, origin: HOME } })
  check(!await remembers(), 'a deleted chat is gone')
  docker('exec', 'sovereign-workspace', 'rm', '/workspace/hello.txt')
  docker('exec', '-u', '10003', 'sovereign-workspace', 'sh', '-c', 'echo newer > /workspace/newer.txt')
  sovereignctl('restore', backup)
  sovereignctl('up')
  await isBack()
  check(await remembers(), 'a backup brings the chat back')
  docker('exec', '-u', '10003', 'sovereign-workspace', 'sh', '-c', 'test -O /workspace/hello.txt && test ! -e /workspace/newer.txt && test -f /workspace/.before-*/newer.txt')
  check(docker('exec', 'sovereign-agent', 'sh', '-c', 'test -e /data/sovereign/workspace || echo gone').trim() === 'gone', 'and the files, in her workspace, where the newer ones stay in a hidden folder')

  // A copy that the owner saves in the app, on a server where everything else is gone.
  const { data: made } = await call('/api/backup/copy', { passphrase: 'seven quiet moons', password: PASSWORD, code: await freshCode(secret) })
  const saved = await fetch(`${HOME}/api/backup/copy?id=${made.id}`, { headers: { cookie: device.cookie } })
  const copy = join(mkdtempSync(join(tmpdir(), 'nyx-copy-')), 'my copy.nyxbak')
  writeFileSync(copy, Buffer.from(await saved.arrayBuffer()))
  // As a careful owner keeps it: nobody else on this computer may read it.
  chmodSync(copy, 0o600)
  await fetch(`${HOME}/api/sessions?id=check`, { method: 'DELETE', headers: { cookie: device.cookie, origin: HOME } })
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
  await signIn(secret)
  check(await remembers(), 'a copy from the app brings the chat back')
  docker('exec', '-u', '10003', 'sovereign-workspace', 'test', '-O', '/workspace/hello.txt')
  console.log('ok  and the files')

  // The owner turns her browser off, as on a server with little memory.
  const settings = join(VPS, '.env')
  writeFileSync(settings, readFileSync(settings, 'utf8').replace(/^COMPOSE_PROFILES=.*$/m, 'COMPOSE_PROFILES='))
  sovereignctl('up')
  await isBack()
  check(/^NYX_WEB_LISTEN=127\.0\.0\.1:$/m.test(readFileSync(settings, 'utf8')), 'without a domain nobody on the internet reaches her web ports, also after a start while she runs')
  const without = (await call('/api/browser/frame')).data
  check(!docker('ps', '-a', '--format', '{{.Names}}').includes(VAULT) && /isn't there.*4 GB/.test(without.error), 'her browser can be turned off, and the app says so', without)
  console.log(sovereignctl('doctor'))
  check(model.refusals.length === 0, 'every request to the model was right', model.refusals)
  console.log('\nThe server setup works.')
} finally {
  await model.close()
}
process.exit(0)
