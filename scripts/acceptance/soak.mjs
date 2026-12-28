/**
 * pnpm run build
 * node scripts/acceptance/soak.mjs --out=/path/to/NEW_DIRECTORY [--smoke]
 * node scripts/acceptance/soak.mjs --out=/path/to/NEW_DIRECTORY --status
 *
 * One continuous Nyx process. Never resume, concatenate or advance a timer from a previous run.
 * A smoke check exercises the protocol but cannot qualify for the 30-day gate.
 */
import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const duration = { smoke: 3_000, continuous: 30 * 86_400_000 }
const MAX_GAP = 90_000
const MAX_CLOCK_ERROR = 2_000
const clock = () => ({ wall: Date.now(), mono: Number(process.hrtime.bigint() / 1_000_000n) })
const requireTrue = (value, message) => { if (!value) throw new Error(message) }

/** Both clocks must progress and agree. A suspension, backward jump or manual advance cannot buy time. */
export function gap(last, next) {
  const wall = next.wall - last.wall
  const mono = next.mono - last.mono
  const longest = Math.max(wall, mono)
  requireTrue(Number.isSafeInteger(wall) && Number.isSafeInteger(mono) && Math.min(wall, mono) > 0, 'Clock discontinuity')
  requireTrue(longest <= MAX_GAP, 'Probe gap above 90 seconds')
  requireTrue(Math.abs(wall - mono) <= MAX_CLOCK_ERROR, 'Clock disagreement')
  return longest
}

function add(state, row) {
  requireTrue(row.run === state.run && row.n === state.samples + 1 && row.passed === true, 'Missing or foreign sample')
  requireTrue(Number.isSafeInteger(row.uptime) && row.uptime >= (state.last?.uptime ?? 0), 'Server restarted')
  if (state.last) state.maxGapMs = Math.max(state.maxGapMs, gap(state.last, row))
  state.first ??= row
  state.last = row
  state.samples++
  state.elapsedMs = Math.min(row.wall - state.first.wall, row.mono - state.first.mono)
  state.peakRssBytes = Math.max(state.peakRssBytes, row.rssBytes)
  state.peakHeapBytes = Math.max(state.peakHeapBytes, row.heapBytes)
}

const counters = () => ({ samples: 0, maxGapMs: 0, elapsedMs: 0, peakRssBytes: 0, peakHeapBytes: 0 })
const reached = state => state.elapsedMs >= duration[state.mode] && state.samples >= Math.ceil(duration[state.mode] / MAX_GAP) + 1
const report = state => ({
  ...state,
  qualified: state.status === 'complete' && state.mode === 'continuous' && reached(state),
})

function save(folder, state) {
  const file = join(folder, 'status.json')
  writeFileSync(file + '.next', JSON.stringify(report(state)) + '\n', { mode: 0o600, flush: true })
  renameSync(file + '.next', file)
}

async function getHealth(base, version) {
  const response = await fetch(base + '/api/health', { signal: AbortSignal.timeout(5_000), redirect: 'error', cache: 'no-store' })
  const body = await response.json()
  requireTrue(response.status === 200 && body.ok && body.name === 'Nyx OS' && body.version === version, 'Health check failed')
  return body.uptimeSec
}

/** Recompute elapsed time from the journal, including for a completed run. PID alone is never proof of life. */
async function status(folder) {
  const state = JSON.parse(readFileSync(join(folder, 'status.json'), 'utf8'))
  requireTrue(Object.hasOwn(duration, state.mode) && state.samples > 0 && Number.isSafeInteger(state.samples), 'No valid sample')
  const rows = readFileSync(join(folder, 'samples.jsonl'), 'utf8').split('\n')
  const replay = { run: state.run, ...counters() }
  // Samples are flushed before the status file is replaced. A live writer may be one row ahead.
  for (let i = 0; i < state.samples; i++) add(replay, JSON.parse(rows[i]))
  for (const key of Object.keys(replay)) {
    requireTrue(JSON.stringify(state[key]) === JSON.stringify(replay[key]), 'Status disagrees with journal')
  }
  if (state.status === 'complete') {
    requireTrue(reached(state) && rows.length === state.samples + 1 && rows.at(-1) === '', 'Incomplete journal')
  } else {
    requireTrue(state.status === 'running', 'Process did not finish cleanly')
    requireTrue(Number.isSafeInteger(state.pid) && state.pid > 0, 'Missing PID')
    process.kill(state.pid, 0)
    requireTrue(Number.isInteger(state.port) && state.port > 0 && state.port <= 65535, 'Invalid port')
    const uptime = await getHealth(`http://127.0.0.1:${state.port}`, state.version)
    const age = Date.now() - replay.last.wall
    requireTrue(age >= 0 && age <= MAX_GAP && Math.abs(1000 * (uptime - replay.last.uptime) - age) <= MAX_CLOCK_ERROR, 'Stale process or clock jump')
  }
  return report(state)
}

/** A second safety net in this dedicated process. Even an unexpected adapter TCP request fails the run. */
function loopbackOnly() {
  const connect = Socket.prototype.connect
  let port
  let attempted = false
  Socket.prototype.connect = function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0]
    const host = typeof options === 'object' ? options.host : args[1]
    const target = typeof options === 'object' ? options.port : options
    if (!port || host !== '127.0.0.1' || Number(target) !== port) {
      attempted = true
      throw new Error('Unexpected network connection')
    }
    return connect.apply(this, args)
  }
  return {
    allow: value => { port = value },
    check: () => requireTrue(!attempted, 'Unexpected network connection'),
  }
}

async function run(folder, mode) {
  process.umask(0o077)
  mkdirSync(folder, { mode: 0o700 }) // Exclusive. An interrupted run keeps its evidence.
  const home = join(folder, 'home')
  const workspaceRoot = join(folder, 'work')
  mkdirSync(home)
  mkdirSync(workspaceRoot)
  process.chdir(workspaceRoot)
  for (const name of Object.keys(process.env)) delete process.env[name]
  Object.assign(process.env, { HOME: home, PATH: dirname(process.execPath) + ':/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC', TMPDIR: home })
  const network = loopbackOnly()
  const { createNyxOs, NYX_OS_VERSION } = await import('../../packages/cli/dist/index.js')
  const state = { run: randomUUID(), version: NYX_OS_VERSION, pid: process.pid, mode, status: 'starting', ...counters() }
  const journal = openSync(join(folder, 'samples.jsonl'), 'wx', 0o600)
  const stop = new AbortController()
  for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, () => stop.abort())
  let os
  try {
    const authToken = randomUUID()
    os = await createNyxOs({
      // Point the optional browser check at a nonexistent local socket, never the host's CDP port.
      env: { NYX_BROWSER_DOOR: join(home, 'no-browser') }, homeDir: join(home, 'nyx'), workspaceRoot, authToken, host: '127.0.0.1', port: 0,
      enableTelegramPolling: false, enableDiscordGateway: false, enableFeishuWs: false, enableQq: false,
      watchdogIntervalMs: 0, schedulerIntervalMs: 0, backupIntervalMs: 0,
    })
    await os.listen()
    const base = os.http.baseUrl
    state.port = Number(new URL(base).port)
    requireTrue(base === `http://127.0.0.1:${state.port}`, 'Unexpected listener')
    network.allow(state.port)
    const { id } = os.agent.library.addPage({ title: 'Local probe', kind: 'markdown-report', content: '# Soak' })
    const request = async (path, expected, token, body) => {
      const response = await fetch(base + path, {
        method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(5_000), redirect: 'error', cache: 'no-store',
        headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      })
      requireTrue(response.status === expected, 'Unexpected HTTP status for ' + path.split('?')[0])
      const json = await response.json()
      if (expected === 200) requireTrue(json.ok === true, 'Request failed')
      return json
    }
    while (!reached(state)) {
      stop.signal.throwIfAborted()
      const uptime = await getHealth(base, state.version)
      const path = '/api/library/item?id=' + encodeURIComponent(id)
      await request(path, 401)
      await request(path, 401, 'untrusted-test-token')
      const title = randomUUID()
      await request('/api/library/rename', 200, authToken, { id, title })
      const { item } = await request(path, 200, authToken)
      requireTrue(item?.id === id && item.title === title, 'Library write/read mismatch')
      network.check()
      const { heapUsed, rss } = process.memoryUsage()
      const row = { run: state.run, n: state.samples + 1, ...clock(), uptime, heapBytes: heapUsed, rssBytes: rss, passed: true }
      add(state, row)
      writeFileSync(journal, JSON.stringify(row) + '\n')
      fsyncSync(journal)
      state.status = 'running'
      save(folder, state)
      if (state.samples === 1) console.log(JSON.stringify(report(state)))
      if (!reached(state)) await sleep(mode === 'smoke' ? 500 : 60_000, undefined, { signal: stop.signal })
    }
    await os.shutdown()
    os = undefined
    stop.signal.throwIfAborted()
    network.check()
    state.status = 'complete'
    save(folder, state)
    return report(state)
  } catch (error) {
    state.status = stop.signal.aborted ? 'interrupted' : 'failed'
    save(folder, state)
    throw error
  } finally {
    closeSync(journal)
    await os?.shutdown()
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, smoke: { type: 'boolean' }, status: { type: 'boolean' } } })
  requireTrue(values.out && !(values.status && values.smoke), 'Use --out=DIR [--smoke | --status]')
  const folder = resolve(values.out)
  try {
    const result = values.status ? await status(folder) : await run(folder, values.smoke ? 'smoke' : 'continuous')
    console.log(JSON.stringify(result))
  } catch (error) {
    console.error(JSON.stringify({ status: 'invalid', qualified: false, error: error.message }))
    process.exitCode = 1
  }
}
