/**
 * After pnpm run build, run: node scripts/check-first-owner.mjs /path/to/chromium
 * Requires OpenSSL and on Linux the util-linux script command. Two fresh homes, independent 360px browser profiles and a local model stand-in.
 * Never log a browser expression, URL, screenshot or response: they may contain sign-in information.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { qrText, totpCode, totpStep } from '../packages/auth/dist/index.js'
import { createNyxOs } from '../packages/cli/dist/index.js'
import { runSetup } from '../packages/cli/dist/setup.js'
import { startDeepSeekStandin } from '../packages/llm/tests/support/deepseek-standin.ts'

const domain = 'nyx.example.test'
const origin = `https://${domain}`
const browser = process.argv[2] ?? 'google-chrome'
const key = 'standin-key'
const reply = 'I am here with you today.'

async function until(what, attempt) {
  for (const end = Date.now() + 20_000; Date.now() < end; await wait(100)) {
    try {
      const result = await attempt()
      if (result) return result
    } catch { /* The browser may still be starting or replacing the previous document. */ }
  }
  throw new Error('Timed out waiting for ' + what)
}

/** A test TLS proxy in place of Caddy. Only this browser trusts the temporary certificate. */
async function serve(folder, upstream, link) {
  const privateKey = join(folder, 'key.pem')
  const certificate = join(folder, 'cert.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', `/CN=${domain}`, '-addext', `subjectAltName=DNS:${domain}`,
    '-keyout', privateKey, '-out', certificate], { stdio: 'ignore' })
  const cert = readFileSync(certificate)
  const publicKey = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })
  const pin = createHash('sha256').update(publicKey).digest('base64')
  const token = link.split('=')[1]
  const seen = { leaked: false, posts: 0 }
  const proxy = createServer({ key: readFileSync(privateKey), cert }, (req, res) => {
    if (req.url.includes(token) || req.rawHeaders.some(value => value.includes(token))) seen.leaked = true
    if (req.method === 'POST') seen.posts += 1
    const forward = request(upstream + req.url, { method: req.method, headers: { ...req.headers, 'x-forwarded-proto': 'https' } }, result => {
      res.writeHead(result.statusCode, result.headers)
      result.pipe(res)
    })
    forward.on('error', () => res.destroy())
    res.on('close', () => forward.destroy())
    req.pipe(forward)
  })
  await new Promise((resolve, reject) => proxy.once('error', reject).listen(0, '127.0.0.1', resolve))
  return { seen, pin, port: proxy.address().port, close: () => { proxy.close(); proxy.closeAllConnections() } }
}

async function openPage(folder, tls, work) {
  const profile = join(folder, 'chrome')
  const child = spawn(browser, [
    '--headless=new', '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    `--ignore-certificate-errors-spki-list=${tls.pin}`, '--no-proxy-server',
    `--host-resolver-rules=MAP ${domain}:443 127.0.0.1:${tls.port}, MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1`,
    'about:blank',
  ], { env: { PATH: process.env.PATH, LANG: 'en_US.UTF-8', HOME: folder, TMPDIR: folder }, stdio: 'ignore' })
  const stopped = new Promise(resolve => { child.once('error', resolve); child.once('exit', resolve) })
  let socket
  try {
    const port = await until('Chromium to start', () => Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]))
    const target = await until('a browser tab', async () => {
      const tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
      return tabs.find(tab => tab.type === 'page')
    })
    socket = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
    let id = 0
    const pending = new Map()
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data)
      if (message.id) pending.get(message.id)?.(message)
    }
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const current = ++id
      const timer = setTimeout(() => reject(new Error('No answer from ' + method)), 15_000)
      pending.set(current, message => {
        clearTimeout(timer)
        pending.delete(current)
        if (message.error || message.result.exceptionDetails) reject(new Error('Failed to run ' + method))
        else resolve(message.result)
      })
      socket.send(JSON.stringify({ id: current, method, params }))
    })
    const run = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true })).result.value
    await send('Page.enable')
    await send('Emulation.setDeviceMetricsOverride', { width: 360, height: 780, deviceScaleFactor: 2, mobile: true })
    await work({ send, run })
    await send('Browser.close')
  } finally {
    socket?.close()
    child.kill()
    await Promise.race([stopped, wait(1500)])
  }
}

/** Run the real server command and CLI in a Linux pseudo-terminal. Substitute only Docker and network probes.
 * Keep the terminal capture in memory. A failing assertion must never include its contents. */
function terminalLink(folder, homeDir, env) {
  const bin = join(folder, 'commands')
  mkdirSync(bin)
  writeFileSync(join(bin, 'docker'), `#!/bin/bash
set -eu
[[ "$1" == compose ]] || exit 2
while (( $# )) && [[ "$1" != /app/packages/cli/dist/bin.js ]]; do shift; done
shift
exec "$NODE" "$CLI" "$@"
`, { mode: 0o700 })
  writeFileSync(join(bin, 'curl'), `#!/bin/bash
set -eu
case "\${!#}" in
  https://${domain}/api/health) printf 200; exit ;;
  http://127.0.0.1:3080/sign-in) site=1 ;;
  https://${domain}/sign-in) site="$SITE" ;;
  *) exit 2 ;;
esac
printf 'HTTP/2 200\\r\\nX-Nyx-Setup-Site: %032d\\r\\n\\r\\n200\\n' "$site"
`, { mode: 0o700 })
  function terminal(interactive, site = '1') {
    const command = interactive ? ['script', '-qec', 'bash deploy/vps/sovereignctl link', '/dev/null'] : ['bash', 'deploy/vps/sovereignctl', 'link']
    const result = spawnSync(command[0], command.slice(1), {
      encoding: 'utf8', input: '', timeout: 20_000,
      env: { PATH: bin + ':/usr/bin:/bin', HOME: folder, NYX_HOME: homeDir, NYX_CLAIM_DIR: env.NYX_CLAIM_DIR,
        NYX_DOMAIN_IN_APP: 'true', NYX_PUBLIC_URL: 'http://localhost:3080',
        NODE: process.execPath, CLI: join(process.cwd(), 'packages/cli/dist/bin.js'), SITE: site },
    })
    assert.ok(result.status === 0, 'The server command failed')
    return result.stdout.replaceAll('\r', '')
  }
  const wrong = terminal(true, '2')
  assert.ok(!wrong.includes('#claim=') && wrong.includes('Could not confirm'), 'Wrong server accepted')
  const shown = terminal(true)
  assert.ok(shown.includes(qrText(origin + '/download')), 'QR did not encode the public download address')
  const link = shown.match(/https:\/\/nyx\.example\.test\/#claim=[\w-]{43}/)?.[0]
  assert.ok(link, 'Missing terminal link')
  const unattended = terminal(false)
  assert.ok(unattended.includes(origin + '/') && !unattended.includes('#claim='), 'Unexpected unattended output')
  return link
}

async function check(manual) {
  const folder = mkdtempSync(join(tmpdir(), 'nyx-owner-'))
  const homeDir = join(folder, 'home')
  const claimDirectory = join(folder, 'run')
  let model, os, tls
  try {
    mkdirSync(claimDirectory, { mode: 0o700 })
    model = await startDeepSeekStandin({ apiKey: key, replies: () => ({ content: reply }) })
    const env = { NYX_CLAIM_DIR: claimDirectory, NYX_TRUST_PROXY: 'true', NYX_DOMAIN_IN_APP: 'true', DEEPSEEK_BASE_URL: model.baseUrl }
    await runSetup({ homeDir, env, part: 'domain', value: domain, firstInstall: true })
    os = await createNyxOs({ homeDir, env, workspaceRoot: join(folder, 'work'), port: 0,
      enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0, scryptCost: 1024 })
    await os.listen()
    const link = !manual && process.platform === 'linux' ? terminalLink(folder, homeDir, env) : os.auth.firstLink()
    assert.ok(link, 'New server did not offer its first sign-in link')
    tls = await serve(folder, os.http.baseUrl, link)
    await openPage(folder, tls, async ({ send, run }) => {
      const fits = async () => assert.ok(await run('document.documentElement.scrollWidth <= innerWidth'), 'Page wider than phone')
      await send('Page.navigate', { url: origin + '/download' })
      await until('the public download address', () => run("document.getElementById('server')?.textContent === location.origin"))
      await fits()
      await send('Page.navigate', { url: manual ? origin + '/' : link })
      await until('domain confirmation', () => run("!!document.getElementById('open') && document.getElementById('server').textContent === location.origin"))
      assert.ok(await run("location.hash === ''"), 'Private fragment still in the address bar')
      assert.equal(tls.seen.posts, 0)
      assert.equal(await run("document.getElementById('manual').hidden"), !manual)
      if (manual) await run("document.getElementById('link').value=" + JSON.stringify(link))
      await run("document.querySelector('#open button').click()")
      await until('the authenticator QR', () => run("!document.getElementById('protect').hidden && document.getElementById('pair').naturalWidth > 0"))
      await fits()
      const secret = await run("document.getElementById('secret').textContent")
      const code = totpCode(secret, totpStep())
      await run(`document.getElementById('again').value = document.getElementById('password').value = 'a temporary test password'
        document.getElementById('code').value = '${code}'
        document.querySelector('#owner button').click()`)
      await until('recovery codes', () => run("!document.getElementById('recovery').hidden"))
      assert.equal(await run("document.getElementById('codes').textContent.trim().split('\\n').length"), 10)
      await fits()
      assert.ok(!os.auth.firstLink(), 'An owner already exists')
      await run("document.getElementById('saved').click()")
      await until('the model screen', () => run("!!document.querySelector('#connect-key')"))
      assert.equal(model.requests.length, 0)
      await run(`document.getElementById('connect-key').value = '${key}'
        document.querySelector('.connect-model button[type=submit]').click()`)
      await until('an enabled composer', () => run("!!document.querySelector('.talk textarea:not(:disabled)')"))
      assert.equal(model.requests.length, 1)
      await run("document.querySelector('.talk textarea').focus()")
      await send('Input.insertText', { text: 'Can we talk?' })
      await run("document.querySelector('.composer .send').click()")
      await until('the first reply', () => run(`document.body.innerText.includes('${reply}')`))
      assert.equal(model.requests.length, 2)
      assert.ok(!tls.seen.leaked, 'Private token in a request URL or header')
      console.log('ok  Sign-in, model check and first reply via', manual ? 'manual import' : 'the private link')
    })
  } finally {
    tls?.close()
    await os?.shutdown()
    await model?.close()
    rmSync(folder, { force: true, recursive: true, maxRetries: 5 })
  }
}

await check(false)
await check(true)
