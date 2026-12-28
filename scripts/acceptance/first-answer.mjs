/**
 * Local deployment drill from a built CLI to the first full answer over the app's HTTP endpoints.
 * Default uses a loopback model. Add --live for a single DeepSeek Flash Max request.
 * node --use-env-proxy scripts/acceptance/first-answer.mjs --live --out=NEW.json
 */
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { allowed, configs, providerFor, routeOf, transportProtocol } from '../try-day/week-provider.mjs'

const { values } = parseArgs({ options: { clients: { type: 'string' }, live: { type: 'boolean' }, out: { type: 'string' } } })
const config = configs(false)[0]
const key = values.live ? process.env[config.env] : 'standin-key'
if (!values.out || !key) throw new Error('Select a new output file and provide the Flash credential only for --live.')
process.umask(0o077)
const output = openSync(values.out, 'wx', 0o600)
const cap = 0.60
const domain = 'first.example.test'
const origin = 'https://' + domain
let expected = '384'
let prompt = 'A server has 1 GiB of RAM. The OS uses 256 MiB and each of three services uses 128 MiB. How many MiB are left? Use no tools. Answer with the number only.'
const startedAt = new Date().toISOString()
const start = performance.now()
const elapsed = () => Math.round(performance.now() - start)
// Both fixtures use loopback HTTPS. Keep the timing token out of every model request.
const timeInstall = process.platform === 'linux'
const installClock = timeInstall ? String(Date.now()) + ':' + readFileSync('/proc/uptime', 'utf8').split(' ')[0].replace('.', '') + '0' : ''
const result = { startedAt, scope: 'Prebuilt CLI, loopback TLS proxy, automated owner enrollment, in-process provider adapter, HTTP app conversation',
  publicVpsVerified: false, live: values.live === true, transportProtocol, route: routeOf(config), effort: config.effort, capUsd: cap, submitted: 0, passed: false }
const scratch = mkdtempSync(join(tmpdir(), 'nyx-first-'))
const home = join(scratch, 'home')
const claim = join(scratch, 'claim')
const env = { HOME: scratch, PATH: process.env.PATH, LANG: 'C.UTF-8', TZ: 'UTC', NYX_HOME: home, NYX_CLAIM_DIR: claim,
  NYX_DOMAIN_IN_APP: 'true', NYX_TRUST_PROXY: 'true', NYX_BROWSER_DOOR: join(scratch, 'no-browser') }
for (const name of Object.keys(process.env)) if (!/^(https?_proxy|no_proxy|node_extra_ca_certs|ssl_cert_file)$/i.test(name)) delete process.env[name]
Object.assign(process.env, env)
let stage = 'setup'
let os, proxy, provider, local
const check = ok => { if (!ok) throw new Error('Check failed') }
const requestOptions = { agent: false, signal: AbortSignal.timeout(240_000) }
try {
  mkdirSync(claim)
  const packages = []
  if (values.clients) {
    // Temporary local snapshot only. Never upload test-signed files or send them to a provider.
    stage = 'client-files'
    const {version} = JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8'))
    check(/^\d+\.\d+\.\d+$/.test(version))
    for (const platform of ['Android','Linux']) {
      const name = platform==='Android' ? 'nyx-android.apk' : 'nyx-desktop-'+version+'-linux-amd64.AppImage'
      const local = platform==='Android' ? 'nyx-android-'+version+'-test-key.apk' : name
      const path = resolve(values.clients,local)
      const info = lstatSync(path)
      check(info.isFile() && info.size>0 && info.size<512*1024*1024)
      const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex')
      packages.push({platform,name,bytes:info.size,sha256})
    }
    env.NYX_RELEASE_FILE = join(scratch,'test-release')
    writeFileSync(env.NYX_RELEASE_FILE,['v'+version,...packages.map(p=>p.sha256+'  '+p.name),''].join('\n'),{flag:'wx'})
    result.clients = packages
    result.localTestPackagesOnly = true
    expected = String(packages[0].bytes+packages[1].bytes)
    prompt = 'The Android installer is '+packages[0].bytes+' bytes and the Linux AppImage is '+packages[1].bytes+' bytes. What is the total download size of both files in bytes? Use no tools. Answer with the number only.'
    stage = 'setup'
  }
  const setup = spawnSync(process.execPath, [
    fileURLToPath(new URL('../../packages/cli/dist/bin.js', import.meta.url)), 'setup', 'domain', domain, '--first-install', '--no-hint',
    ...(timeInstall ? ['--install-clock=' + installClock] : []),
  ], { env, cwd: scratch, timeout: 20_000, input: '' })
  check(setup.status === 0)
  result.setupMs = elapsed()
  stage = 'tls'
  const certFile = join(scratch, 'local.pem')
  const keyFile = join(scratch, 'local.key')
  check(spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', '/CN=' + domain, '-addext', 'subjectAltName=DNS:' + domain, '-keyout', keyFile, '-out', certFile], { env, cwd: scratch, timeout: 10_000 }).status === 0)
  const cert = readFileSync(certFile)
  stage = 'server'
  const { createNyxOs, NYX_OS_VERSION } = await import('../../packages/cli/dist/index.js')
  const { totpCode, totpStep } = await import('../../packages/auth/dist/index.js')
  result.version = NYX_OS_VERSION
  const secretFields = [key]
  if (timeInstall) secretFields.push(installClock, ...installClock.split(':'))
  const fetchModel = globalThis.fetch
  if (!values.live) {
    const { startDeepSeekStandin } = await import('../../packages/llm/tests/support/deepseek-standin.ts')
    local = await startDeepSeekStandin({ replies: [{ content: expected }] })
  }
  // A single serialized request, no retries, redirect, alternate model, image or tool output.
  // Even 1,048,576 uncached input tokens plus 32,000 output tokens cost < $0.36 at catalog rates.
  globalThis.fetch = async (url, init) => {
    check(result.submitted === 0 && stage === 'answer' && init?.method === 'POST' && init.redirect === 'error')
    const body = JSON.parse(init.body)
    check(allowed(config, url, body) && Buffer.byteLength(init.body) <= 1_000_000)
    check(body.messages.at(-1)?.role === 'user' && init.body.includes(prompt))
    check(!secretFields.some(value => init.body.includes(value)))
    result.submitted++
    return fetchModel(local ? local.baseUrl + config.path : url, init)
  }
  provider = await providerFor(config, true, key)
  os = await createNyxOs({ homeDir: home, workspaceRoot: join(scratch, 'work'), env: { ...env, ...provider.env },
    host: '127.0.0.1', port: 0, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0 })
  os.tools.invoke = async () => { throw new Error('No tool execution in the first-answer drill.') }
  await os.listen()
  check(new URL(os.http.baseUrl).hostname === '127.0.0.1')
  proxy = https.createServer({ cert, key: readFileSync(keyFile) }, (req, res) => {
    const upstream = http.request(os.http.baseUrl + req.url, {
      method: req.method, agent: false,
      headers: { ...req.headers, host: domain, 'x-forwarded-proto': 'https', 'x-forwarded-for': '127.0.0.1' },
    }, inbound => { res.writeHead(inbound.statusCode, inbound.headers); inbound.pipe(res) })
    upstream.on('error', () => res.destroy())
    req.pipe(upstream)
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  const port = proxy.address().port
  let cookie = ''
  const call = (path, body, agent='Nyx trial') => new Promise((resolve, reject) => {
    const req = https.request({ ...requestOptions, hostname: '127.0.0.1', servername: domain, ca: cert, port, path,
      method: body ? 'POST' : 'GET', headers: { host: domain, origin, 'user-agent':agent, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) } }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { text += chunk })
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode, text, session: res.headers['set-cookie']?.[0] }))
    })
    req.on('error', reject)
    req.end(body ? JSON.stringify(body) : undefined)
  })
  stage = 'health'
  check(JSON.parse((await call('/api/health')).text).version === NYX_OS_VERSION)
  check((await call('/api/library')).status === 401)
  result.healthyMs = elapsed()
  stage = 'claim-start'
  const link = os.auth.firstLink()
  check(link?.startsWith(origin + '/#claim='))
  const token = link.split('#claim=')[1]
  if (packages.length) {
    stage = 'public-download'
    for (const {platform,name,sha256} of packages) {
      const page = await call('/download',undefined,platform)
      check(page.status===200 && !page.session && !page.text.includes(token) && !page.text.includes('#claim='))
      const first = page.text.split('<details>')[0]
      check(first.includes('/releases/download/v'+NYX_OS_VERSION+'/'+name+'"') && first.includes('SHA-256 '+sha256))
    }
    result.publicDownloadMs = elapsed()
    stage = 'claim-start'
  }
  const offer = await call('/api/auth/claim/start', { token })
  check(offer.status === 200)
  const { draftId, secret } = JSON.parse(offer.text)
  stage = 'claim-finish'
  const password = randomUUID()
  const signedIn = await call('/api/auth/claim/finish', { token, password, draftId, code: totpCode(secret, totpStep(Date.now())) })
  check(signedIn.status === 200 && signedIn.session?.includes('HttpOnly') && signedIn.session.includes('Secure'))
  cookie = signedIn.session.split(';')[0]
  const { recoveryCodes } = JSON.parse(signedIn.text)
  check(recoveryCodes.length === 10 && os.auth.firstLink() === undefined)
  secretFields.push(...packages.map(p=>p.sha256),token, secret, password, cookie.split('=')[1], ...recoveryCodes)
  check((await call('/api/library')).status === 200)
  result.claimedMs = elapsed()
  stage = 'provider'
  provider.mount(os)
  os.router.setDailyBudget(cap)
  result.providerMs = elapsed()
  stage = 'answer'
  const sent = await call('/api/messages', { text: prompt, reasoningEffort: 'max', clientKey: randomUUID() })
  check(sent.status === 200)
  const { runId } = JSON.parse(sent.text)
  const stream = await call('/api/runs/stream?id=' + encodeURIComponent(runId))
  check(stream.status === 200)
  result.completeAnswerMs = elapsed()
  const events = stream.text.split('\n\n').flatMap(block => {
    const type = /^event: (.*)$/m.exec(block)?.[1]
    return type ? [{ type, data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? '{}') }] : []
  })
  stage = 'verification'
  const answer = events.filter(e => e.type === 'text-delta').map(e => e.data.delta).join('').trim()
  const balance = os.router.dailySummary()
  result.estimatedUsd = values.live ? balance.totalCostUsd : 0
  result.heldUsd = balance.heldUsd
  check(events.at(-1)?.data.status === 'done' && !events.some(e => e.type === 'tool-start'))
  if (timeInstall) {
    const record = JSON.parse(readFileSync(join(home, '.install-timing.json'), 'utf8'))
    check(Object.keys(record).length === 1 && Number.isSafeInteger(record.firstAppReply) && record.firstAppReply > 0)
    check(record.firstAppReply >= result.providerMs - 50 && record.firstAppReply <= result.completeAnswerMs + 50)
    // The server doctor runs this same local command. It must report only the elapsed duration.
    const status = spawnSync(process.execPath, [
      fileURLToPath(new URL('../../packages/cli/dist/bin.js', import.meta.url)), 'auth', 'status',
    ], { env, cwd: scratch, timeout: 20_000, input: '', encoding: 'utf8' })
    check(status.status === 0 && status.stdout.includes('Installation to first app reply: ' + record.firstAppReply + ' ms'))
    check(!status.stdout.includes(installClock) && !events.some(item => item.type === 'agent:private-app-reply'))
    result.localInstallTimerMs = record.firstAppReply
  }
  check(result.submitted === 1 && provider.wire.length === 1 && provider.denied === 0 && balance.totalCalls === 1)
  check(balance.heldUsd === 0 && balance.totalCostUsd <= cap && answer === expected)
  check(provider.statusCodes.length===1 && provider.statusCodes[0]===200)
  if (values.live) check(provider.verified && provider.calls.length === result.submitted &&
    provider.versions.length === 1 && provider.versions[0] === config.model)
  result.question = prompt
  result.answer = answer
  result.passed = result.completeAnswerMs <= 600_000
} catch {
  result.failedAt = stage
  process.exitCode = 1
} finally {
  result.calls = provider?.calls ?? []
  result.transportVerified = provider?.verified ?? false
  result.versions = provider?.versions
  result.wireCalls = provider?.wire.length
  result.denied = provider?.denied
  result.statusCodes = provider?.statusCodes
  writeFileSync(output, JSON.stringify(result) + '\n')
  fsyncSync(output)
  closeSync(output)
  console.log(JSON.stringify(result))
  proxy?.close()
  await os?.shutdown()
  await provider?.close()
  await local?.close()
  rmSync(scratch, { recursive: true, force: true })
}
