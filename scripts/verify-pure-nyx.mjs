import ts from 'typescript'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const SCAN_TARGETS = ['apps', 'docs', 'install.sh', 'sidecars', 'packages', 'deploy', 'scripts', '.github', 'package.json', 'README.md', 'LICENSE', 'NOTICE', 'CONSTITUTION.md']
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.gradle', 'build', 'out', 'backups'])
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
  // Chromium and its screen. This part runs in the container of her browser, where nothing else of her is.
  'packages/browser/src/door/keeper.ts',
])

const violations = []
const source = file => readFileSync(join(ROOT, file), 'utf8')
const version = JSON.parse(source('package.json')).version
const consistent = (path, value) => {
  if (value !== version) violations.push(`${path} must match version ${version}`)
}
consistent('apps/desktop', JSON.parse(source('apps/desktop/package.json')).version)
consistent('apps/android', source('apps/android/build.gradle').match(/versionName\s*=\s*'([^']+)'/)?.[1])
consistent('protocols', source('packages/slots/src/index.ts').match(/NYX_VERSION = '([^']+)'/)?.[1])
for (const name of readdirSync(join(ROOT, '.github/workflows'))) {
  const workflow = source(`.github/workflows/${name}`)
  for (const [, action] of workflow.matchAll(/^\s*(?:-\s*)?uses:\s+(\S+)/gm)) {
    if (!action.startsWith('./') && !/@[a-f0-9]{40}$/.test(action)) violations.push(`${name} uses an unpinned action: ${action}`)
  }
}
/** Files that hold parts of another project. Each says so itself, and NOTICE names it. */
const ADAPTED = ['Parts', 'adapted from'].join(' ')
const notice = readFileSync(join(ROOT, 'NOTICE'), 'utf8')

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
  // What fills a slot can go any day, so nothing may lean on it but the one place that puts it in.
  if (/^packages\/(?!cli\/|adapters\/)[^/]+\/src\/.*\.ts$/.test(rel) && /['"]@nyx-os\/adapters/.test(text)) violations.push(`${rel} knows what fills a slot, and only packages/cli may`)
  if (/^packages\/adapters\/src\/.*\.ts$/.test(rel)) for (const [, from] of text.matchAll(/ from '(@nyx-os\/[^']+)'/g)) if (!['@nyx-os/kernel', '@nyx-os/slots'].includes(from)) violations.push(`${rel} leans on ${from}, so it couldn't be taken out by itself`)
  const isNamed = notice.split('\n').some(line => line.trim().split(/\s+/)[0] === rel)
  if (text.includes(ADAPTED) && !isNamed) violations.push(`${rel} holds parts of another project, and NOTICE doesn't name it`)
  if (!text.includes(ADAPTED) && isNamed) violations.push(`${rel} is named in NOTICE, and doesn't say itself where its parts are from`)
  // The checks use what is built, and no compiler looks at them. So a file that moved would only be noticed on GitHub.
  if (/^scripts\/.*\.mjs$/.test(rel)) for (const [, built] of text.matchAll(/(packages\/[\w-]+\/dist\/[\w./-]+)\.js\b/g)) if (!existsSync(join(ROOT, `${built.replace('/dist/', '/src/')}.ts`))) violations.push(`${rel} uses ${built}.js, which isn't there any more`)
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

// What she runs on is Node alone. A package from npm would stand in one of these lists, or be named by an import.
for (const name of readdirSync(join(ROOT, 'packages'))) {
  const list = join(ROOT, 'packages', name, 'package.json')
  if (!existsSync(list)) continue
  const { version: localVersion, dependencies, optionalDependencies, peerDependencies } = JSON.parse(readFileSync(list, 'utf8'))
  consistent(name, localVersion)
  for (const needed of Object.keys({ ...dependencies, ...optionalDependencies, ...peerDependencies })) if (!needed.startsWith('@nyx-os/')) violations.push(`packages/${name} needs ${needed} when she runs, and she uses nothing but Node`)
  for (const folder of ['src', 'app']) for (const file of codeIn(join(ROOT, 'packages', name, folder))) {
    const code = readFileSync(file, 'utf8')
    // TypeScript also finds imports in export declarations, literal import() and require() calls.
    for (const { fileName: from } of ts.preProcessFile(code, true, true).importedFiles) {
      if (!/^(?:node:|\.{0,2}\/|@nyx-os\/)/.test(from)) violations.push(`${relative(ROOT, file)} imports ${from}, and she uses nothing but Node`)
    }
    if (/\bcreateRequire\b/.test(code)) violations.push(`${relative(ROOT, file)} uses createRequire`)
  }
}

function codeIn(folder) {
  if (!existsSync(folder)) return []
  return readdirSync(folder, { recursive: true }).filter(name => /\.[cm]?[jt]s$/.test(name)).map(name => join(folder, name))
}

for (const named of notice.matchAll(/^ +(packages\/\S+)/gm)) if (!existsSync(join(ROOT, named[1]))) violations.push(`NOTICE names ${named[1]}, which isn't there`)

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
console.log('verify:pure PASSED: nothing from npm where she runs, no trace of the older upstream, and NOTICE is right.')
