/**
 * Measure a committed source snapshot on this host, using a pre-populated package store.
 * Build subprocesses never inherit the model key. See recovery.md for unmeasured steps.
 */
import { spawnSync } from 'node:child_process'
import { closeSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { clients: { type: 'string' }, live: { type: 'boolean' }, out: { type: 'string' } } })
const key = values.live ? process.env.DEEPSEEK_API_KEY : undefined
if (!values.out || (values.live && !key)) throw new Error('Choose --out=NEW_FILE and provide a DeepSeek key only for --live.')
process.umask(0o077)
const root = realpathSync(fileURLToPath(new URL('../..', import.meta.url)))
const scratch = mkdtempSync(join(tmpdir(), 'nyx-source-drill-'))
const repo = join(scratch, 'source')
const archive = join(scratch, 'source.tar')
const answer = join(scratch, 'answer.json')
const env = { HOME: scratch, PATH: process.env.PATH, LANG: 'C.UTF-8', TZ: 'UTC', TMPDIR: scratch, GIT_CONFIG_NOSYSTEM: '1' }
const transport = {}
for (const [name, value] of Object.entries(process.env)) {
  if (/^(?:COREPACK_HOME|PNPM_HOME|XDG_(?:CACHE|DATA|STATE)_HOME)$/.test(name)) env[name] = value
  if (/^(?:https?_proxy|no_proxy|node_extra_ca_certs|ssl_cert_file)$/i.test(name)) transport[name] = value
  delete process.env[name]
}
const info = {
  scope: 'Fresh git archive, offline pinned install, TypeScript build, loopback TLS and automated registration',
  publicVpsVerified: false, realDeviceVerified: false, live: values.live === true, passed: false,
  startedAt: new Date().toISOString(), node: process.version, stagesMs: {},
}
const start = performance.now()
const elapsed = () => Math.round(performance.now() - start)
let phase = 'preflight'
let output
const run = (step, cwd, tool, args, environment = env) => {
  phase = step
  const before = elapsed()
  const result = spawnSync(tool, args, {
    cwd, env: environment, timeout: Math.max(1, 600_000 - before), encoding: 'utf8', maxBuffer: 2_000_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  info.stagesMs[step] = elapsed() - before
  if (result.status !== 0) throw new Error('Child failed')
  return result.stdout.trim()
}
try {
  if (run('checkout', root, 'git', ['rev-parse', '--show-toplevel']) !== root ||
    run('clean', root, 'git', ['status', '--porcelain', '--untracked-files=no'])) throw new Error('Use a clean tracked checkout.')
  output = openSync(values.out, 'wx', 0o600)
  const commit = run('revision', root, 'git', ['rev-parse', '--verify', 'HEAD'])
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('Expected a commit.')
  info.commit = commit
  run('archive', root, 'git', ['archive', '--format=tar', '-o', archive, commit])
  mkdirSync(repo)
  run('extract', repo, 'tar', ['-xf', archive])
  info.pnpm = run('pnpm', repo, 'pnpm', ['--version'])
  run('install', repo, 'pnpm', ['install', '--offline', '--ignore-scripts', '--frozen-lockfile'])
  run('build', repo, 'pnpm', ['run', 'build'])
  const opts = ['--use-env-proxy', 'scripts/acceptance/first-answer.mjs', '--out=' + answer]
  if (values.clients) opts.push('--clients=' + resolve(values.clients))
  if (key) opts.push('--live')
  try {
    run('application', repo, process.execPath, opts, key ? { ...env, ...transport, DEEPSEEK_API_KEY: key } : env)
  } finally {
    try { info.application = JSON.parse(readFileSync(answer, 'utf8')) } catch { /* missing or interrupted */ }
  }
  if (info.application?.passed !== true || info.application.live !== info.live) throw new Error('First answer failed.')
  info.passed = elapsed() <= 600_000
  if (!info.passed) info.failedAt = 'timeout'
} catch {
  info.failedAt = phase
} finally {
  info.totalMs = elapsed()
  info.finishedAt = new Date().toISOString()
  if (!info.passed) {
    process.exitCode = 1
    console.error('Source drill failed at ' + info.failedAt + '. Check clean HEAD, pnpm store and output path.')
  }
  if (output !== undefined) {
    writeFileSync(output, JSON.stringify(info, null, 2) + '\n')
    fsyncSync(output)
    closeSync(output)
  }
  rmSync(scratch, { recursive: true, force: true })
}
