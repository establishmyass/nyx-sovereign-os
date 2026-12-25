import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const SCAN_TARGETS = ['packages', 'deploy', 'scripts', '.github', 'package.json', 'README.md', 'LICENSE']
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git'])
const BANNED_TOKENS = [
  ['@deepseek', '-ai'].join(''),
  ['deepseeksvc', '.com'].join(''),
  ['deepseek', '-harness'].join(''),
  ['Copyright (c) 2026 ', 'DeepSeek'].join(''),
  ['cor', 'dis'].join(''),
  ['schema', 'stery'].join(''),
  ['cosmo', 'kit'].join(''),
  ['$DSH', '_HOME'].join(''),
]
const BANNED_AUTHOR_EMAIL_SUFFIXES = [
  ['@deepseek', '.com'].join(''),
  ['@dsh', '.dev'].join(''),
]

/** Where the app may start a program. Everything that she runs belongs into packages/workspace, apart from her memory and keys. */
const STARTS_PROGRAMS = new Set([
  // ssh to a computer of the owner.
  'packages/agent/src/weapons/core-weapons.ts',
  'packages/mesh/src/dispatch.ts',
  // Plugins that the owner added.
  'packages/forge/src/mcp.ts',
  // Chromium and its screen. This part runs in the container of her browser, where nothing else of her is.
  'packages/browser/src/door/keeper.ts',
])

const violations = []

function scanPath(target) {
  if (!existsSync(target)) return
  const st = statSync(target)
  if (st.isDirectory()) {
    for (const entry of readdirSync(target)) {
      if (SKIP_DIRS.has(entry)) continue
      scanPath(join(target, entry))
    }
    return
  }
  if (!st.isFile()) return
  const buf = readFileSync(target)
  if (buf.includes(0)) return
  const text = buf.toString('utf8')
  const rel = relative(ROOT, target)
  if (/^packages\/(?!workspace\/)[^/]+\/src\/.*\.ts$/.test(rel) && /child_process/.test(text) && !STARTS_PROGRAMS.has(rel)) violations.push(`${rel} starts programs, and only packages/workspace may`)
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const lower = line.toLowerCase()
    for (const token of BANNED_TOKENS) {
      if (lower.includes(token.toLowerCase())) {
        violations.push(`${rel}:${i + 1} contains banned legacy reference "${token}"`)
      }
    }
  }
}

for (const name of SCAN_TARGETS) {
  scanPath(join(ROOT, name))
}

// Verify git commit history contains zero legacy author emails when a committed repo exists.
if (existsSync(join(ROOT, '.git'))) {
  try {
    const hasHead = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString('utf8')
      .trim()
    if (hasHead.length > 0) {
      const emails = execFileSync('git', ['log', '--format=%ae'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] })
        .toString('utf8')
        .split(/\r?\n/)
        .filter(Boolean)
      for (const email of new Set(emails)) {
        const lower = email.toLowerCase()
        for (const suffix of BANNED_AUTHOR_EMAIL_SUFFIXES) {
          if (lower.endsWith(suffix)) {
            violations.push(`git history contains banned author email "${email}"`)
          }
        }
      }
    }
  } catch {
    // Empty repo with no HEAD commit yet.
  }
}

if (violations.length > 0) {
  console.error('verify:pure FAILED:\n' + violations.join('\n'))
  process.exit(1)
}
console.log('verify:pure PASSED — 0 legacy upstream references across files and git history.')
