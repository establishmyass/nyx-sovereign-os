/**
 * Local-only file crash drill. Run after building Nyx, with a disposable home per case.
 * node scripts/acceptance/file-recovery.mjs --rounds=100 --out=NEW.json
 * The model is scripted. SIGKILL, the workspace, the goal engine and both SQLite opens are real.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: {
  rounds: { type: 'string' }, out: { type: 'string' }, interrupt: { type: 'string' }, extensionless: { type: 'boolean' },
} })
const script = fileURLToPath(import.meta.url)
const rounds = Number(values.rounds ?? 100)
assert.ok(Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 1000)
const modes = ['after', 'before', 'edited', 'deleted', 'noReplay']
const temp = resolve(tmpdir())
process.umask(0o077)
for (const name of Object.keys(process.env)) if (!['PATH', 'HOME', 'TMPDIR', 'NYX_FILE_DRILL'].includes(name)) delete process.env[name]
const connect = Socket.prototype.connect
let outside = 0
Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0]
  if ((typeof options === 'object' ? options.host : args[1]) !== '127.0.0.1') {
    outside++
    throw new Error('Only the loopback fixture is allowed')
  }
  return connect.apply(this, args)
}
const { createNyxOs, NYX_OS_VERSION } = await import('../../packages/cli/dist/index.js')
const { startDeepSeekStandin } = await import('../../packages/llm/tests/support/deepseek-standin.ts')
const original = 'HEADER\n'
const expected = 'HEADER\nrow\n'
const changed = 'HEADER\nrow\nowner edit\n'
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const filename = plain => plain ? 'manifest' : 'manifest.dat'
const call = (id, name, args) => ({ toolCalls: [{ id, name, arguments: args }] })
const edit = (path, id) => call(id, 'fs_edit', { path, oldText: 'HEADER', newText: 'HEADER\nrow' })
const root = dir => join(dir, 'work')
const file = (dir, path) => join(root(dir), path)
const bytes = path => readFileSync(path, 'utf8')
const identity = path => {
  const { ino, mtimeNs, ctimeNs } = statSync(path, { bigint: true })
  return [ino, mtimeNs, ctimeNs, digest(readFileSync(path))]
}
async function open(dir, model) {
  process.env.HOME = dir
  const os = await createNyxOs({
    homeDir: join(dir, 'home'), workspaceRoot: root(dir), host: '127.0.0.1', port: 0,
    env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: model.baseUrl },
    scryptCost: 1024, enableTelegramPolling: false, schedulerIntervalMs: 0, watchdogIntervalMs: 0, goalsEveryMs: 0,
    sentinelBlockOnAsk: true,
  })
  os.router.useOnly('deepseek/deepseek-flash', 'max')
  return os
}

async function interrupt(mode, path) {
  const dir = process.cwd()
  assert.equal(process.env.NYX_FILE_DRILL, '1')
  assert.equal(process.env.HOME, dir)
  assert.equal(dirname(dir), temp)
  assert.match(basename(dir), /^nyx-file-drill-[A-Za-z0-9]{6}$/)
  assert.ok(modes.includes(mode))
  const model = await startDeepSeekStandin({ replies: [edit(path, 'original')] })
  const os = await open(dir, model)
  const target = file(dir, path)
  const { id } = os.goals.begin({
    title: 'Local manifest edit',
    wish: 'Use fs_edit once on the manifest to insert exactly one row named row after HEADER.',
    doneWhen: 'One row follows the heading. Preserve the final newline.',
    // Deliberately omit files. The receipt must come from observed changes, not filename parsing.
    tools: new Set(['fs_read', 'fs_edit']),
  })
  let prepared = false
  const crash = phase => {
    assert.equal(outside, 0)
    assert.equal(model.requests.length, 1)
    assert.equal(model.refusals.length, 0)
    assert.ok(prepared)
    assert.equal(bytes(target), phase === 'before' ? original : expected)
    writeFileSync(join(dir, 'point.json'), JSON.stringify({ id, path, phase, pid: process.pid }), { flag: 'wx' })
    process.kill(process.pid, 'SIGKILL')
  }
  // Observe the actual durable journal insertion. A crash here precedes the physical replacement.
  const guard = os.goals.fileGuard.bind(os.goals)
  os.goals.fileGuard = (...args) => {
    const real = guard(...args)
    return { ...real, prepare(plan) {
      assert.equal(plan.path, path)
      assert.equal(plan.before, digest(original))
      assert.equal(plan.after, digest(expected))
      real.prepare(plan)
      prepared = true
      if (mode === 'before') crash('before')
    } }
  }
  os.kernel.intercept('tools:post-execute', (event, next) => {
    if (mode !== 'before' && event.ok && event.toolName === 'fs_edit' && event.args.path === path) crash('after')
    return next(event)
  })
  const { outcome } = await os.goals.workOnce(id)
  console.error('Child missed interruption point:', outcome, { prepared, requests: model.requests.length })
  process.exit(2)
}

async function trial(mode, plain) {
  const dir = mkdtempSync(join(temp, 'nyx-file-drill-'))
  const path = filename(plain)
  const target = file(dir, path)
  const disputed = mode === 'edited' || mode === 'deleted'
  const replay = !disputed && mode !== 'noReplay'
  let os, model
  try {
    mkdirSync(root(dir))
    writeFileSync(target, original, { flag: 'wx' })
    const child = spawnSync(process.execPath, [script, '--interrupt=' + mode, ...(plain ? ['--extensionless'] : [])], {
      timeout: 30_000, stdio: ['ignore', 'ignore', 'inherit'], cwd: dir,
      env: { HOME: dir, TMPDIR: temp, PATH: process.env.PATH, NYX_FILE_DRILL: '1', NODE_NO_WARNINGS: '1' },
    })
    assert.ifError(child.error)
    assert.equal(child.signal, 'SIGKILL')
    const checkpoint = JSON.parse(bytes(join(dir, 'point.json')))
    const { id } = checkpoint
    assert.deepEqual(checkpoint, { id, phase: mode === 'before' ? 'before' : 'after', pid: child.pid, path })
    assert.equal(bytes(target), mode === 'before' ? original : expected)
    if (mode === 'edited') writeFileSync(target, changed)
    if (mode === 'deleted') unlinkSync(target)
    const snapshot = mode === 'deleted' ? null : identity(target)
    model = await startDeepSeekStandin({ replies: [
      ...(mode !== 'noReplay' ? [edit(path, 'careless-repeat')] : []),
      call('done', 'goal_update', { state: 'done', text: 'One row follows the heading.' }),
      { content: 'Finished.' }, { content: 'MET: The manifest has one additional row.' },
    ] })
    os = await open(dir, model)
    let attempts = 0, approvals = 0, prepared = 0
    const guard = os.goals.fileGuard.bind(os.goals)
    os.goals.fileGuard = (...args) => {
      const real = guard(...args)
      return { ...real, prepare(plan) { prepared++; real.prepare(plan) } }
    }
    os.kernel.on('sentinel:approval-requested', () => approvals++)
    os.kernel.intercept('tools:pre-execute', (e, next) => {
      if (e.toolName === 'fs_edit') {
        assert.equal(e.args.path, path)
        attempts++
      }
      return next(e)
    })
    assert.equal(os.goals.get(id)?.turns, 1)
    const interrupted = os.agent.listMessages('goal:' + id + ':turn:1')
    assert.ok(interrupted.some(row => row.toolCalls.some(c => c.name === 'fs_edit' && c.arguments.path === path)))
    assert.ok(!interrupted.some(row => row.toolName === 'fs_edit'), 'Tool reply must be absent at crash')
    const { outcome } = await os.goals.workOnce(id)
    const goal = os.goals.get(id)
    const records = os.goals.events(id).filter(e => e.kind === 'delivery')
    assert.equal(records.length, 1)
    const proof = disputed ? 'unknown' : mode === 'before' ? 'file-unchanged' : 'file-verified'
    assert.ok(records[0].text.endsWith(': ' + proof), 'Wrong delivery evidence: ' + records[0].text)
    assert.equal(approvals, 0)
    assert.equal(model.refusals.length, 0)
    assert.equal(attempts, Number(replay))
    assert.equal(prepared, Number(mode === 'before'))
    if (disputed) {
      assert.equal(outcome, 'asks')
      assert.equal(goal.status, 'asking')
      assert.equal(goal.question, 'delivery')
      assert.equal(goal.turns, 1)
      assert.equal(model.requests.length, 0)
      assert.equal((await os.goals.workOnce(id)).outcome, 'nothing-to-do')
      assert.equal(model.requests.length, 0)
      if (mode === 'edited') assert.equal(bytes(target), changed)
    } else {
      assert.equal(outcome, 'done')
      assert.equal(goal.status, 'done')
      assert.ok(model.requests.length > 0)
      assert.equal(bytes(target), expected, 'Duplicate or missing edit')
      assert.deepEqual(goal.receipt?.missing, [])
      assert.deepEqual(goal.receipt?.files, [{ path, size: Buffer.byteLength(expected), sha256: digest(expected) }])
    }
    assert.deepEqual(readdirSync(root(dir)), mode === 'deleted' ? [] : [path])
    if (mode !== 'before' && snapshot) assert.deepEqual(identity(target), snapshot, 'Unnecessary replacement')
    assert.equal(outside, 0)
    return model.requests.length
  } finally {
    await os?.shutdown()
    await model?.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

if (values.interrupt) {
  await interrupt(values.interrupt, filename(values.extensionless))
} else {
  const out = values.out ? openSync(values.out, 'wx', 0o600) : undefined
  const before = Math.max(rounds > 1 ? 1 : 0, Math.floor(rounds / 10))
  const conflicts = Math.ceil(rounds / 20)
  const cases = { after: rounds - before, before, noReplay: 1, edited: conflicts, deleted: conflicts }
  const result = {
    version: NYX_OS_VERSION, startedAt: new Date().toISOString(), fixture: 'Scripted loopback DeepSeek, local workspace, real SIGKILL and SQLite recovery, manual goal worker',
    scriptSha256: digest(readFileSync(script)), rounds, cases, groups: {}, passed: false,
    recovered: 0, verifiedReceipts: 0, safelyPaused: 0, confirmedReplays: 0, extensionless: 0, restartModelRequests: 0,
  }
  try {
    for (const [mode, count] of Object.entries(cases)) {
      const group = result.groups[mode] = { planned: count, passed: 0, restartModelRequests: 0 }
      for (let i = 0; i < count; i++) {
        const plain = mode === 'noReplay'
        const requests = await trial(mode, plain)
        group.passed++
        group.restartModelRequests += requests
        result.restartModelRequests += requests
        if (mode === 'edited' || mode === 'deleted') result.safelyPaused++
        else {
          result.verifiedReceipts++
          if (plain) result.extensionless++
          else {
            result.recovered++
            if (mode === 'after') result.confirmedReplays++
          }
        }
      }
    }
    assert.equal(result.recovered, rounds)
    assert.equal(result.safelyPaused, conflicts * 2)
    result.passed = true
  } finally {
    result.finishedAt = new Date().toISOString()
    result.nonLoopbackAttempts = outside
    if (out !== undefined) {
      writeFileSync(out, JSON.stringify(result, null, 2) + '\n')
      fsyncSync(out)
      closeSync(out)
    }
    console.log(JSON.stringify(result))
  }
}
