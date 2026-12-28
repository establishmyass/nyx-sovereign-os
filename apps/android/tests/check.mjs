/**
 * Try the finished app on a virtual phone, the way its owner uses it: the first screen, sign-in, chat, alerts, voice,
 * files. GitHub's checks run this. It starts a server of its own with a stand-in for the AI model, and puts a
 * certificate for it on the virtual phone, because the app talks only to servers whose certificate Android trusts.
 *
 *   node apps/android/tests/check.mjs <app.apk> <test.apk> [<folder for pictures>]
 *
 * It needs `adb` with one running emulator that allows `adb root`, and `openssl`.
 */

import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { request as ask } from 'node:http'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { totpCode, totpStep } from '../../../packages/auth/dist/index.js'
import { startDeepSeekStandin } from '../../../packages/llm/tests/support/deepseek-standin.ts'
import { endedByPlayServices } from './play-services.mjs'
import { makeOwner } from '../../../scripts/make-owner.mjs'

const [appFile = '', testFile = '', pictures = mkdtempSync(join(tmpdir(), 'nyx-android-pictures-'))] = process.argv.slice(2)
const PORT = 3080
/** The test server lives on loopback at both ends of adb. A web view wants a real name. */
const NUMBER = '127.0.0.1'
const HOST = 'nyx.example.com'
// Only the isolated Android 17 UI build has this ephemeral, domain-specific trust anchor.
const testSite = process.env.NYX_ANDROID_TEST_SITE
const PASSWORD = 'quiet moon over water'
const APP = 'os.nyx.android'
const folder = mkdtempSync(join(tmpdir(), 'nyx-android-'))
const wait = ms => new Promise(done => setTimeout(done, ms))
mkdirSync(pictures, { recursive: true })

const adb = (...args) => execFileSync('adb', args, { encoding: 'utf8', maxBuffer: 64e6, timeout: 60_000 })
const shell = command => adb('shell', command)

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

// ── Certificates: one that the phone trusts, and one that it doesn't ───────
const openssl = (...args) => execFileSync('openssl', args, { cwd: folder, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' })
writeFileSync(join(folder, 'names'), `subjectAltName=DNS:${HOST}\nextendedKeyUsage=serverAuth\n`)
for (const maker of ['trusted', 'stranger']) {
  if (maker === 'trusted' && testSite) {
    for (const file of ['trusted.crt', 'trusted.key']) writeFileSync(join(folder, file), readFileSync(join(testSite, file)), { mode: 0o600 })
  } else openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${maker}`, '-keyout', `${maker}.key`, '-out', `${maker}.crt`)
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${HOST}`, '-keyout', `${maker}-server.key`, '-out', `${maker}.csr`)
  openssl('x509', '-req', '-in', `${maker}.csr`, '-CA', `${maker}.crt`, '-CAkey', `${maker}.key`, '-CAcreateserial', '-days', '2', '-extfile', 'names', '-out', `${maker}-server.crt`)
}
const keysOf = maker => ({ key: readFileSync(join(folder, `${maker}-server.key`)), cert: readFileSync(join(folder, `${maker}-server.crt`)) })

/** Put the maker of the certificate among those that Android itself trusts, on this virtual phone only. */
async function trustOnPhone() {
  // The phone starts its side of adb again for this. Right after its own start it sometimes hangs up instead.
  await until('The right to change the virtual phone', async () => {
    if (shell('id -u').trim() === '0') return true
    adb('root')
    await wait(1500)
    adb('wait-for-device')
    return shell('id -u').trim() === '0'
  }, 120)
  const name = `${openssl('x509', '-in', 'trusted.crt', '-noout', '-subject_hash_old').trim()}.0`
  if (!testSite) adb('push', join(folder, 'trusted.crt'), `/data/local/tmp/${name}`)
  const place = '/system/etc/security/cacerts'
  const store = '/apex/com.android.conscrypt/cacerts'
  writeFileSync(join(folder, 'trust.sh'), `set -e
${testSite ? '' : `from=${store}; [ -d $from ] || from=${place}
mkdir -p -m 700 /data/local/tmp/ca && cp $from/* /data/local/tmp/ca/
mount -t tmpfs tmpfs ${place}
mv /data/local/tmp/ca/* ${place}/ && mv /data/local/tmp/${name} ${place}/
chown root:root ${place}/* && chmod 644 ${place}/* && chcon u:object_r:system_file:s0 ${place}/*`}
printf '127.0.0.1 localhost\\n${NUMBER} ${HOST}\\n' > /data/local/tmp/hosts
chmod 644 /data/local/tmp/hosts && chcon u:object_r:system_file:s0 /data/local/tmp/hosts
for pid in 1 $(pidof netd zygote64 zygote); do
  nsenter --mount=/proc/$pid/ns/mnt -- /bin/mount --bind /data/local/tmp/hosts /system/etc/hosts || true
  ${testSite ? '' : `[ ! -d ${store} ] || nsenter --mount=/proc/$pid/ns/mnt -- /bin/mount --bind ${place} ${store}`}
done
`)
  adb('push', join(folder, 'trust.sh'), '/data/local/tmp/trust.sh')
  shell('sh /data/local/tmp/trust.sh')
}

// ── Her server, with a model that is played from a script ──────────────────
const asked = []
const model = await startDeepSeekStandin({
  replies: (request) => {
    const at = request.messages.findLastIndex(message => message.role === 'user')
    const words = String(request.messages[at]?.content ?? '')
    const step = request.messages.slice(at + 1).filter(message => message.role === 'assistant').length
    if (step === 0) asked.push(words)
    if (words.includes('Run a command')) return step === 0 ? { toolCalls: [{ name: 'bash_exec', arguments: { command: 'echo from the phone' } }] } : { content: 'The command ran.' }
    return { content: words.includes('Good evening') ? 'Good evening! **The moon** is up.' : 'Okay.' }
  },
})
const log = []
const nyx = join(import.meta.dirname, '../../../packages/cli/dist/bin.js')
const owner = await makeOwner(process.execPath, [nyx, 'setup', 'password'], PASSWORD, { ...process.env, NYX_HOME: join(folder, 'home') })
const server = spawn(process.execPath, [nyx, 'up', '--port', String(PORT)], {
  env: { ...process.env, NYX_HOME: join(folder, 'home'), NYX_WORKSPACE: join(folder, 'work'), NYX_TRUST_PROXY: 'true', NYX_PUBLIC_URL: `https://${HOST}:8443`, DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: model.baseUrl },
})
for (const stream of [server.stdout, server.stderr]) stream.on('data', data => { log.push(String(data)) })

let cookie = ''
const api = async (path, body) => {
  const response = await fetch(`http://127.0.0.1:${PORT}${path}`, { headers: { cookie, 'content-type': 'application/json' }, ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) })
  cookie = /nyx_session=[^;]+/.exec(response.headers.get('set-cookie') ?? '')?.[0] ?? cookie
  return response.json()
}
let { usedStep } = owner
/** Each code works once. */
async function nextCode() {
  while (totpStep() <= usedStep) await wait(300)
  usedStep = totpStep()
  return totpCode(owner.secret, usedStep)
}

/** What the test on the phone may ask of this computer. */
const helpers = {
  'sign-in': async () => ({ password: PASSWORD, code: await nextCode() }),
  asked: () => ({ asked }),
  devices: async () => ({ names: (await api('/api/auth/devices')).devices.map(device => device.name) }),
  alert: async () => { await api('/api/push/test', {}); return {} },
  question: async () => { await api('/api/messages', { text: 'Run a command for me', sessionId: 'app-from-elsewhere', clientKey: String(Date.now()) }); return {} },
  approve: async () => {
    const { code } = (await until('Her question', async () => (await api('/api/activity')).approvals?.[0]))
    return api('/api/approvals/decide', { code, decision: 'approve' })
  },
  // The line breaks, and nobody tells the phone.
  cut: () => { for (const socket of lines) socket.destroy(); return {} },
  old: () => { isOld = true; for (const socket of lines) socket.destroy(); return {} },
  new: () => { isOld = false; return {} },
}
let isOld = false
const lines = new Set()

// Stands where Caddy stands on a real server.
const front = createServer(keysOf('trusted'), (req, res) => {
  const helper = helpers[req.url?.replace('/.check/', '') ?? '']
  if (helper !== undefined) {
    Promise.resolve().then(helper).then(answer => res.end(JSON.stringify(answer)), error => { res.writeHead(500); res.end(String(error)) })
    return
  }
  if (req.url === '/.gone') { res.writeHead(502); res.end(); return }
  if (req.url === '/api/push/stream') {
    lines.add(req.socket)
    req.socket.once('close', () => lines.delete(req.socket))
    if (isOld) { res.writeHead(404); res.end('{}'); return }
  }
  const onward = ask({ host: '127.0.0.1', port: PORT, path: req.url, method: req.method, headers: { ...req.headers, 'x-forwarded-proto': 'https', 'x-forwarded-for': '192.0.2.10' } }, (answer) => {
    res.writeHead(answer.statusCode ?? 502, answer.headers)
    answer.pipe(res)
  })
  onward.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end() })
  res.on('close', () => onward.destroy())
  req.pipe(onward)
})
const page = (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>Another site</title><h1>Another site</h1>') }
const others = [createServer(keysOf('stranger'), page), createServer(keysOf('trusted'), page)]
const sites = [[front, 8443], [others[0], 8444], [others[1], 8446]]
const forwarded = []

const TEST = `${APP}.test/androidx.test.runner.AndroidJUnitRunner`
/** Run a part of the test on the phone, and pass on what it says. @returns {Promise<boolean>} false when it has to begin again */
async function onPhone(name, mayBeginAgain = false) {
  const since = shell("date '+%m-%d %H:%M:%S.000'").trim()
  const run = spawn('adb', ['shell', 'am', 'instrument', '-w', '-r', '-e', 'class', `${APP}.${name}`, TEST])
  let said = ''
  let test = ''
  let failed = 0
  let wasOk = false
  run.stdout.on('data', (data) => {
    said += data
    for (let end = said.indexOf('\n'); end >= 0; end = said.indexOf('\n')) {
      const line = said.slice(0, end).trimEnd()
      said = said.slice(end + 1)
      test = /^INSTRUMENTATION_STATUS: test=(.*)/.exec(line)?.[1] ?? test
      const code = /^INSTRUMENTATION_STATUS_CODE: (-?\d+)/.exec(line)?.[1]
      if (code === '0') console.log(`ok      ${test}`)
      if (code === '-1' || code === '-2') { failed += 1; console.log(`FAILED  ${test}`) }
      const why = /^INSTRUMENTATION_STATUS: stack=(.*)|^(Caused by: .*)|(INSTRUMENTATION_FAILED.*|INSTRUMENTATION_RESULT: (?:short|long)Msg.*)|^\tat (os\.nyx\.android\.(?!Phone).*)/.exec(line)
      if (why !== null && !why[0].includes('SyntheticLambda')) console.log(`        ${why.slice(1).find(Boolean) ?? ''}`)
      if (line.startsWith('OK (')) wasOk = true
    }
  })
  const tooLong = setTimeout(() => { console.log('It takes too long.'); run.kill() }, 8 * 60_000)
  await new Promise(done => run.on('close', done))
  clearTimeout(tooLong)
  if (failed > 0 || !wasOk) {
    // Only when no test failed before the end: a real problem is one also when Play Services die after it.
    const why = mayBeginAgain && failed === 0 ? endedByPlayServices(adb('logcat', '-b', 'main,system,crash', '-d', '-T', since), APP) : undefined
    if (why !== undefined) {
      console.log(`Play Services died on the virtual phone, and Android ended the app with them: ${why}`)
      return false
    }
    // When the app itself went down, only the phone's own log says why.
    console.log(shell('logcat -b crash -d -t 80 || true'))
    throw new Error(`${name} didn't pass on the phone.`)
  }
  return true
}

/** The app as it is on a phone that never had it, and a server that never saw the phone. */
async function beginAgain() {
  adb('uninstall', APP)
  for (const { code } of (await api('/api/activity')).approvals ?? []) await api('/api/approvals/decide', { code, decision: 'deny' })
  for (const { id, name } of (await api('/api/auth/devices')).devices) if (name !== 'The check') await api('/api/auth/devices/remove', { id })
  asked.length = 0
  isOld = false
  adb('install', '--no-streaming', '-r', resolve(appFile))
}
// NotificationSession.id hashes even test tags. Check only active keys, never notification text or history.
const testTag = createHash('sha256').update('nyx-test').digest('base64url')
function hasTestAlert() {
  // StatusBarNotification keys start with userId|package|id|tag|uid. Alerts uses 2 for messages, 1 for its service.
  return shell('cmd notification list').split('\n').some(line => {
    const [, pkg, id, tag] = line.split('|')
    return pkg === APP && id === '2' && tag === testTag
  })
}

try {
  await until('The start of the server', async () => (await api('/api/health')).ok)
  // This check needs a device of its own, to ask her things from elsewhere.
  await api('/api/auth/sign-in', { password: PASSWORD, code: await nextCode(), deviceName: 'The check' })
  await trustOnPhone()
  // adb root restarts the daemon, so set up the forwards afterwards. No LAN permission is needed on Android 17.
  for (const [each, port] of sites) {
    await new Promise(done => each.listen(port, NUMBER, done))
    adb('reverse', '--no-rebind', `tcp:${port}`, `tcp:${port}`)
    forwarded.push(`tcp:${port}`)
  }
  shell('settings put secure show_ime_with_hard_keyboard 1; settings put global window_animation_scale 0; settings put global transition_animation_scale 0; settings put global animator_duration_scale 0; settings put system notification_cooldown_enabled 0; settings put global hide_error_dialogs 1')
  // A slow start makes Android say that its own start screen doesn't answer. That message would cover the app.
  await until('A free screen', () => {
    const slow = /Application Not Responding: ([\w.]+)/.exec(shell('dumpsys window windows'))?.[1]
    if (slow) shell(`am force-stop ${slow}`)
    return !slow
  })
  shell('mkdir -p /data/local/tmp/pictures && chmod 777 /data/local/tmp/pictures')
  adb('install', '--no-streaming', '-r', resolve(appFile))
  adb('install', '--no-streaming', '-r', resolve(testFile))
  console.log(`Android ${shell('getprop ro.build.version.release').trim()}, web view ${/versionName=(\S+)/.exec(shell('dumpsys package com.google.android.webview'))?.[1]}`)

  if (!await onPhone('EverydayTest', true)) {
    console.log('Once more from the beginning.')
    await beginAgain()
    await onPhone('EverydayTest')
  }

  // Android ends the app, as it does when it needs the memory. The line has to come back without the owner.
  const pid = () => shell(`pidof ${APP} || true`).trim()
  shell(`am start -n ${APP}/.MainActivity`)
  await until('The line', () => lines.size > 0)
  await wait(2000)
  shell('input keyevent KEYCODE_HOME')
  await wait(2000)
  const old = pid()
  shell(`kill -9 ${old}`)
  await until('The end of the app', () => pid() !== old)
  await until('The line comes back by itself', () => pid() !== '' && lines.size > 0, 90)
  if (hasTestAlert()) throw new Error('A stale notification would mask the restart check.')
  await helpers.alert()
  await until('The alert comes to the new app', hasTestAlert)
  console.log('ok      alerts come back after Android ended the app')

  // What Android says to the app after a restart of the phone.
  shell(`am force-stop ${APP}`)
  await until('The app is closed', () => pid() === '' && lines.size === 0)
  shell(`am broadcast --include-stopped-packages -a android.intent.action.BOOT_COMPLETED -n ${APP}/.WakeReceiver`)
  await until('The line is there after a restart', () => lines.size > 0)
  console.log('ok      the line starts with the phone')

  await onPhone('LeavingTest')
  const { names } = await helpers.devices()
  if (names.length !== 1) throw new Error(`The phone should be gone from her devices: ${names}`)
  console.log('ok      the server knows the phone no more')
  if (model.refusals.length > 0) throw new Error(`The model would have refused: ${JSON.stringify(model.refusals)}`)
} catch (error) {
  console.error(error)
  process.exitCode = 1
  console.log(log.join('').slice(-3000))
  console.log(adb('logcat', '-d', '-t', '4000').split('\n').filter(line => /AndroidRuntime|NyxAlerts|chromium: \[(?:ERROR|INFO)|TestRunner: (?:failed|java)/.test(line)).slice(-80).join('\n'))
  // When the app ends without a word above, it was ended from outside, or below Java. Android writes down by whom.
  const who = /ActivityManager: (?:Killing|Force stop|Process|Crash)|lowmemorykiller|lmkd|DEBUG *:|WebViewUpdate|am_kill|am_proc_died|am_crash|am_anr/
  console.log(adb('logcat', '-b', 'main,system,crash,events', '-d').split('\n').filter(line => who.test(line)).slice(-60).join('\n'))
  // Without a folder for it, there is no picture. What went wrong stands above.
  try { shell('screencap -p /data/local/tmp/pictures/99-at-the-end.png') } catch { /* It failed before the first one. */ }
} finally {
  for (const port of forwarded) {
    try { adb('reverse', '--remove', port) } catch { /* The emulator may have exited. */ }
  }
  try { adb('pull', '/data/local/tmp/pictures/.', pictures) } catch { /* There are none. */ }
  server.kill()
  await model.close()
}
process.exit()
