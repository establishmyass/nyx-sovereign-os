import { spawn } from 'node:child_process'
import { mkdirSync, rmSync, existsSync, readdirSync, statSync } from 'node:fs'
const pause = ms => new Promise(done => setTimeout(done, ms))
const screen = spawn('Xvfb', [':99', '-screen', '0', '1280x900x24', '-nolisten', 'tcp'], { stdio: 'ignore' })
await pause(1500)
function start(profile) {
  for (const name of readdirSync(profile)) if (name.startsWith('Singleton')) rmSync(`${profile}/${name}`, { force: true })
  const child = spawn('chromium', [`--user-data-dir=${profile}`, '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage', '--disable-gpu', '--password-store=basic', '--no-sandbox', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], env: { ...process.env, DISPLAY: ':99' } })
  let err = ''; child.stderr.on('data', data => { err += data })
  let rest = ''; const waiting = new Map(); let id = 0
  child.stdio[4].on('data', data => { const parts = (rest + data).split('\0'); rest = parts.pop(); for (const part of parts) { const said = JSON.parse(part); waiting.get(said.id)?.(said) } })
  child.stdio[3].on('error', () => {})
  const ended = new Promise(done => child.once('exit', (code, signal) => done(`${code} ${signal}`)))
  return { child, ended, err: () => err, send: (method, params = {}) => new Promise(done => { waiting.set(++id, done); child.stdio[3].write(JSON.stringify({ id, method, params }) + '\0') }) }
}
const cookie = { cookies: [{ name: 'nyx-check', value: 'kept', domain: 'example.com', path: '/', secure: true, expires: Math.round(Date.now() / 1000) + 86400 }] }
const has = async one => (await one.send('Storage.getCookies')).result?.cookies?.some(item => item.name === 'nyx-check')
const ways = {
  'TERM': async one => { one.child.kill('SIGTERM'); return one.ended },
  'TERM, all else killed at once': async one => { one.child.kill('SIGTERM'); const how = await one.ended; spawn('pkill', ['-9', 'chromium']); return how },
  'close': async one => { one.send('Browser.close'); return one.ended },
  'close, all else killed at once': async one => { one.send('Browser.close'); const how = await one.ended; spawn('pkill', ['-9', 'chromium']); return how },
  'wait 32 s, then KILL': async one => { await pause(32000); one.child.kill('SIGKILL'); spawn('pkill', ['-9', 'chromium']); return one.ended },
  'INT': async one => { one.child.kill('SIGINT'); return one.ended },
  'HUP': async one => { one.child.kill('SIGHUP'); return one.ended },
}
for (const [name, way] of Object.entries(ways)) {
  const profile = `/tmp/p-${name.replace(/\W/g, '')}`; mkdirSync(profile)
  let one = start(profile); await one.send('Browser.getVersion'); await pause(3000)
  const set = await one.send('Storage.setCookies', cookie)
  const before = await has(one); const at = Date.now()
  const how = await Promise.race([way(one), pause(40000).then(() => 'still there')]); const took = Date.now() - at
  await pause(1500); spawn('pkill', ['-9', 'chromium']); await pause(1500)
  one = start(profile); await one.send('Browser.getVersion'); await pause(1500)
  console.log(`EXP ${name}: before ${before} ${JSON.stringify(set.error ?? '')}, ended ${how} after ${took} ms, after ${await has(one)}; ${one.err().split('\n').filter(line => /cookie|crypt/i.test(line)).slice(0, 3).join(' | ')}`)
  one.child.kill('SIGKILL'); await pause(1000)
}
process.exit(0)
