/** The trusted worker chooses checks from the staged paths, never from a model command. */
import { existsSync, realpathSync } from 'node:fs'
import { delimiter, dirname, join, relative } from 'node:path'

const source = /^packages\/([a-z][a-z-]*)\/(src|tests)\/.+\.(ts|js|mjs|json|txt|py)$/
const android = /^apps\/android\/src\/(main|developer|test|androidTest)\/.+\.(java|js|xml|txt|json|kt|png|webp)$/
const desktop = /^apps\/desktop\/(src|tests|assets|scripts)\/.+\.(js|cjs|mjs|css|html|cs|py|sh|png|ico|json|md)$/
const web = /^packages\/web\/app\/.+\.(js|css|html|svg|webmanifest|png|json)$/
const tools = /^(?:scripts\/(?:check-[a-z-]+\/|acceptance\/|try-day\/)?[a-zA-Z0-9_/-]+|deploy\/vps\/[a-zA-Z0-9_/-]+)\.(?:js|mjs|sh|py|json)$/
const utility = /^(?:scripts|tools)\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\.(?:html|css|(?:test\.|spec\.)?[mc]?js|json|py|md)$/
export const projectScope = 'Use packages/*/src or tests, packages/web/app, apps/desktop/src or tests, apps/android/src, sidecars/egress, docs/*.md, or tools/<name> and scripts/<name> with simple names and html/css/js/mjs/cjs/json/py/md. Changes are returned as one patch against the approved commit. Keep test files beside the utility. No root package.json, generated reports, nested repositories, dependency changes, credentials, signing, release or hidden paths.'
export class ScopeError extends Error {}
const forbidden = /(?:^|\/)(?:\.|node_modules\/|dist\/|build\/|local\.properties$)|(?:^|\/)[^/]*(?:signing|sign-android|release\.sh|credential|keystore)[^/]*$/i

/** @param {string[]} files */
export function checkPlan(files) {
  if (!files.length || files.length > 500) throw Error('Expected 1 to 500 changed files.')
  const areas = new Set()
  const packages = new Set()
  const extra = []
  for (const file of files) {
    const pkg = source.exec(file)?.[1]
    if (!/^[A-Za-z0-9_@./-]+$/.test(file) || forbidden.test(file)) throw Error('Protected project file. Review the requested scope.')
    if (android.test(file)) areas.add('android')
    else if (desktop.test(file)) areas.add('desktop')
    else if (file === 'packages/slots/computer-protocol.json') { areas.add('server'); packages.add('adapters'); areas.add('desktop') }
    else if (pkg || web.test(file) || file === 'packages/web/app-files.d.ts') {
      const name = pkg || 'web'
      packages.add(name)
      if (name === 'web') areas.add('web')
      if (['agent','memory','llm','router','coding'].includes(name)) areas.add('core')
      else if (name !== 'web' || file.startsWith('packages/web/src/')) areas.add('server')
      if (file.endsWith('.spec.ts')) extra.push(file)
    } else if (/^sidecars\/egress\/.+\.(go|json)$/.test(file)) areas.add('go')
    else if (utility.test(file) || tools.test(file) || /^apps\/android\/tests\/[a-z-]+\.(?:mjs|sh)$/.test(file) || ['install.sh','uninstall.sh'].includes(file)) areas.add('tools')
    else if (/^(?:docs\/.+|(?:apps|packages)\/[a-z-]+\/README|deploy\/vps\/README|README(?:\.zh-CN)?)\.md$/.test(file)) areas.add('docs')
    else throw new ScopeError('Unsupported path. Review scope: ' + file.slice(0,128))
  }
  return { areas: [...areas].sort(), packages: [...packages].sort(), files, extra }
}

// A mixed draft can be resumed only with in-scope files. Never return or
// execute this subset as a verified patch. A new review checks the entire edit.
/** @param {string[]} files @param {string[]} packages */
export function resumablePaths(files, packages) {
  if (files.length > 500) return []
  return files.filter(file => {
    try { return checkPlan([file]).packages.every(name => packages.includes(name)) }
    catch { return false }
  })
}

function executable(name, override) {
  const file = override || (process.env.PATH || '').split(delimiter).filter(p => p.startsWith('/'))
    .map(p => join(p,name)).find(p => existsSync(p))
  if (!file || !existsSync(file)) throw Error('Missing local ' + name + ' toolchain.')
  return realpathSync(file)
}

// Use the reviewed checkout's installed pnpm tools. Mount the store read-only and recreate
// workspace links inside the namespace. No host sources, pnpm settings, secrets or network.
function dependencies(root, desktop) {
  const names = desktop ? ['electron','resedit'] : ['typescript','vitest','@types/node']
  const dir = desktop ? 'apps/desktop/node_modules' : 'node_modules'
  const target = '/work/' + dir
  const args = ['--tmpfs',target]
  let store = ''
  for (const name of names) {
    const path = join(root,dir,name)
    if (!existsSync(path)) throw Error(desktop ? 'Install desktop dependencies with pnpm.' : 'Install Nyx dependencies with pnpm.')
    const real = realpathSync(path)
    if (!store) {
      const part = real.lastIndexOf('/.pnpm/')
      if (part < 0) throw Error('A local pnpm installation with isolated modules is required.')
      store = real.slice(0,part+6)
      args.push('--ro-bind',store,target+'/.pnpm')
    }
    const sub = relative(store,real)
    if (sub.startsWith('..') || !sub.endsWith('/node_modules/'+name)) throw Error('Unexpected pnpm tool path.')
    args.push('--symlink',target+'/.pnpm/'+sub,target+'/'+name)
  }
  return args
}

export function checkCommand(project, folder, step) {
  const args = ['--die-with-parent','--unshare-all','--new-session','--clearenv','--ro-bind','/usr','/usr',
    '--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
    '--ro-bind-data','0','/etc/hosts','--proc','/proc','--dev','/dev','--tmpfs','/tmp','--dir','/tmp/home','--bind',folder,'/work',
    '--setenv','LANG','C.UTF-8','--setenv','HOME','/tmp/home','--setenv','PATH','/tools:/usr/bin:/bin',
    '--setenv','NO_COLOR','1','--setenv','GIT_CONFIG_NOSYSTEM','1','--setenv','GIT_CONFIG_GLOBAL','/dev/null']
  if (step.name === 'go') {
    const root = dirname(dirname(executable('go',process.env.NYX_GO_BINARY)))
    if (root === '/' || !existsSync(join(root,'src/runtime'))) throw Error('Missing Go SDK.')
    return [...args,'--ro-bind',root,'/go','--setenv','GOROOT','/go','--setenv','GOTOOLCHAIN','local',
      '--setenv','GOPROXY','off','--chdir','/work/sidecars/egress','/go/bin/go','test','-count=1','./...']
  }
  const node = executable('node',process.env.NYX_NODE_BINARY)
  args.push('--ro-bind',node,'/tools/node','--chdir','/work')
  if (step.name !== 'syntax') {
    args.push(...dependencies(project.root,false))
    if (step.name.startsWith('desktop')) args.push(...dependencies(project.root,true))
    for (const pkg of project.packages) args.push('--symlink','/work/packages/'+pkg,'/work/node_modules/@nyx-os/'+pkg)
  }
  return [...args,'/tools/node',...step.args]
}

// Syntax only. Never run provisioning or release scripts received in a patch.
const syntax = [
  "const fs = require('node:fs'), cp = require('node:child_process')",
  "for (const f of process.argv.slice(1)) {",
  " if (!fs.existsSync(f)) continue",
  " const s = fs.readFileSync(f, 'utf8')",
  " if (f.endsWith('.json') || f.endsWith('.webmanifest')) JSON.parse(s)",
  " else if (/\\.[mc]?js$/.test(f)) cp.execFileSync(process.execPath, ['--check',f])",
  " else if (f.endsWith('.sh')) cp.execFileSync('/bin/bash',['-n',f])",
  " else if (f.endsWith('.py')) cp.execFileSync('/usr/bin/python3',['-c','import ast,sys; ast.parse(open(sys.argv[1]).read())',f])",
  " else if (f.endsWith('.html')) {",
  "  if (!s.trim() || s.includes('\\0')) process.exit(1)",
  "  for (const [,attrs,body] of s.matchAll(/<script\\b([^>]*)>([\\s\\S]*?)<\\/script\\s*>/gi)) {",
  "   const type = /\\btype\\s*=\\s*['\\\"]?([^'\\\"\\s>]+)/i.exec(attrs)?.[1]?.toLowerCase()",
  "   if (!type || /javascript|ecmascript/.test(type) || type==='module') cp.execFileSync(process.execPath,['--check','--input-type='+(type==='module'?'module':'commonjs')],{input:body,stdio:'pipe'})",
  "  }",
  " }",
  " else if (f.endsWith('.css') && (!s.trim() || s.includes('\\0'))) process.exit(1)",
  " else if (f.endsWith('.md') && (!s.trim() || s.includes('\\0'))) process.exit(1)",
  "}",
].join('\n')

// Keep acceptance independent of the staged tests and their runner.
const recall = `
process.exitCode = 1
const { DatabaseSync } = require('node:sqlite')
import('/work/packages/agent/dist/chat-search.js').then(({ searchChats }) => {
  function check(queries, full, partials) {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE messages(id INTEGER PRIMARY KEY, tool_name TEXT);' +
      'CREATE VIRTUAL TABLE messages_fts USING fts5(content, session_id UNINDEXED, message_id UNINDEXED)')
    const message = db.prepare('INSERT INTO messages(tool_name) VALUES (?)')
    const index = db.prepare('INSERT INTO messages_fts VALUES (?, ?, ?)')
    const bot = 'app-with-ledger--main'
    const chat = 'app-main'
    function add(content, session = chat, tool = null) {
      const id = message.run(tool).lastInsertRowid
      index.run(content, session, id)
      return id
    }
    const best = add(full, bot)
    const other = add(partials[0])
    for (const session of ['app-with-other--main', bot + ':sub:abc', 'goal:hidden']) add(full, session)
    for (const tool of ['memory_recall', 'session_recall']) add(full, chat, tool)
    const asked = add(full)
    const reach = { chats: true, work: [], asked }
    const allowed = { ...reach, exact: [bot] }
    function expect(query, limit, scope, expected) {
      const hits = searchChats(db, query, limit, scope)
      if (!Array.isArray(hits) || hits.length !== expected.length ||
          expected.some((id, i) => hits[i].messageId !== id || hits[i].sessionId !== (id === best ? bot : chat))) {
        throw Error()
      }
    }
    expect(queries[0], 10, reach, [other])
    expect(queries[0], 10, allowed, [best, other])
    for (let i = 0; i < 300; i++) for (const content of partials) add(content, bot)
    for (const query of queries) expect(query, 1, allowed, [best])
    db.close()
  }
  check(['Astra Linux 部署', '部署 LINUX ASTRA'], 'Astra Linux 部署成功',
    ['Astra 部署草稿', 'Linux 部署指南', 'Astra Linux', '部署说明'])
  check(['Astra 部署'], 'Astra 服务部署成功', ['部署指南', 'Astra'])
  process.exitCode = 0
}).catch(() => { console.error('Recall check failed.') })
`

/** @param {ReturnType<typeof checkPlan>} plan */
export function stepsFor(plan, folder) {
  const steps = []
  const tsc = 'node_modules/typescript/bin/tsc'
  const has = area => plan.areas.includes(area)
  if (plan.files.some(f => /\.(json|webmanifest|[mc]?js|sh|py|md|html|css)$/.test(f))) {
    steps.push({name:'syntax',args:['-e',syntax,...plan.files.filter(f => /\.(json|webmanifest|[mc]?js|sh|py|md|html|css)$/.test(f))]})
  }
  if (plan.packages.length) {
    steps.push({name:'build',args:[tsc,'-b','tsconfig.build.json']})
    if (plan.files.includes('packages/agent/src/chat-search.ts') || plan.files.includes('packages/agent/tests/chat-search.spec.ts')) {
      steps.push({name:'recall',args:['-e',recall]})
    }
    if (plan.files.some(f => f.includes('/tests/') && f.endsWith('.ts'))) steps.push({name:'types',args:[tsc,'--noEmit','-p','tsconfig.tests.json']})
    if (has('web')) steps.push({name:'web',args:[tsc,'-p','packages/web/tsconfig.app.json']})
    // Privileged installation and host integration tests belong to a separate acceptance run.
    const tests = plan.packages.flatMap(pkg => pkg === 'cli'
      ? ['app','abilities','coding','goals'].map(s => 'packages/cli/tests/'+s+'.spec.ts')
      : pkg === 'slots' ? ['packages/adapters/tests/'] : ['packages/'+pkg+'/tests/'])
    tests.push(...plan.extra.filter(f => existsSync(join(folder,f))))
    steps.push({name:'vitest',args:['node_modules/vitest/vitest.mjs','run','--maxWorkers=2',
      '--testTimeout=30000','--hookTimeout=30000',...new Set(tests)]})
  }
  if (has('desktop')) {
    steps.push({name:'desktop-types',args:[tsc,'-p','apps/desktop/tsconfig.json']})
    steps.push({name:'desktop-tests',args:['--test','--test-reporter=tap','--test-concurrency=2','apps/desktop/tests/*.test.js']})
  }
  if (has('go')) steps.push({name:'go',args:[]})
  if (has('android')) steps.push({name:'android',args:plan.files.some(f=>f.startsWith('apps/android/src/androidTest/')) ? ['assembleReleaseAndroidTest'] : []})
  return steps
}

export function testCount(name, log) {
  const count = name === 'vitest' ? /Tests\s+(\d+) passed/.exec(log)?.[1]
    : name === 'desktop-tests' ? /# pass (\d+)/.exec(log)?.[1] : undefined
  return Number(count || 0)
}
