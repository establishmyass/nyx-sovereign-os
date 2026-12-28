/** Abrupt process loss during an actual release audit. No account data or external effects. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { verifiedCalls } from '../try-day/trial-transport.mjs'
import { configs, providerFor, routeOf, transportProtocol } from '../try-day/week-provider.mjs'

const { values } = parseArgs({ options: { automatic:{ type:'boolean' }, live:{ type:'boolean' }, out:{ type:'string' }, interrupt:{ type:'boolean' } } })
const config = configs(false)[0]
const key = process.env[config.env]
if (!key || !values.live || (!values.interrupt && !values.out)) throw new Error('Requires Flash key, --live --out=NEW_FILE.')
const cap = 0.60
const date = new Date().toISOString().slice(0,10)
const dir = values.interrupt ? process.cwd() : mkdtempSync(join(tmpdir(), 'nyx-restart-'))
if (values.interrupt && (!dir.startsWith(join(tmpdir(), 'nyx-restart-')) || process.env.HOME!==dir || process.env.NYX_TRIAL_CHILD!=='1')) throw new Error('Not a trial home.')
const root = join(dir, 'work')
const read = name => readFileSync(join(root, name), 'utf8')
const outputs = ['versions.json','android.json']
const source = name => readFileSync(new URL('../../'+name, import.meta.url),'utf8')
const manifest = name => {
  const { name:packageName, version } = JSON.parse(source(name))
  return JSON.stringify({name:packageName,version})
}
const sources = { 'server.json':manifest('package.json'), 'desktop.json':manifest('apps/desktop/package.json'),
  'android.gradle':source('apps/android/build.gradle').split('    buildTypes {')[0] }
const names = Object.keys(sources)
const digest = text => createHash('sha256').update(text).digest('hex')
const goalsEveryMs = values.automatic ? 30_000 : 0
const evidence = { day:date, goalsEveryMs, route:routeOf(config), effort:config.effort, live:true, transportProtocol, cap, passed:false }
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  ['PATH','HTTPS_PROXY','HTTP_PROXY','NO_PROXY','https_proxy','http_proxy','no_proxy','NODE_EXTRA_CA_CERTS'].includes(k)))
for (const name of Object.keys(process.env)) if (name !== 'PATH') delete process.env[name]
process.env.HOME = dir
let os, provider, fd
const checkpoint = join(dir,'checkpoint.json')
const transport = () => ({requests:provider.wire.length,codes:provider.statusCodes,denied:provider.denied,
  calls:provider.calls,transportVerified:provider.verified})
const verifiedTransport = r => r.transportVerified===true && r.denied===0 && verifiedCalls(config,r.calls,r.requests) &&
  r.codes.length===r.requests && r.codes.every(code=>code===200)
try {
  if (!values.interrupt) {
    fd = openSync(values.out, 'wx', 0o600)
    mkdirSync(root)
    for (const name of names) writeFileSync(join(root,name), sources[name], {flag:'wx'})
    const child = spawnSync(process.execPath, ['--use-env-proxy', fileURLToPath(import.meta.url),'--live','--interrupt', ...(values.automatic ? ['--automatic'] : [])], {
      cwd:dir, timeout:180_000, env:{...env,HOME:dir,NYX_TRIAL_CHILD:'1',[config.env]:key}, stdio:'ignore',
    })
    evidence.interrupted = child.status===73
    if (existsSync(checkpoint)) evidence.before = JSON.parse(readFileSync(checkpoint,'utf8'))
    if (!evidence.interrupted || !evidence.before || date!==new Date().toISOString().slice(0,10)) throw new Error('Missed interruption point or day boundary.')
    if (!verifiedTransport(evidence.before) || evidence.before.heldUsd || evidence.before.blocked || evidence.before.estimatedUsd>=cap ||
      evidence.before.requests!==evidence.before.totalCalls || evidence.before.writes.length!==1 ||
      !isDeepStrictEqual(outputs.filter(n=>readdirSync(root).includes(n)),evidence.before.writes) ||
      digest(read(evidence.before.writes[0]))!==evidence.before.firstHash) throw new Error('Check interrupted run first.')
  }
  provider = await providerFor(config,true,key)
  const {createNyxOs,NYX_OS_VERSION} = await import('../../packages/cli/dist/index.js')
  evidence.version = NYX_OS_VERSION
  const bootAt = performance.now()
  os = await createNyxOs({ homeDir:join(dir,'home'),workspaceRoot:root,env:provider.env,port:0,enableTelegramPolling:false,
    watchdogIntervalMs:0,schedulerIntervalMs:0,goalsEveryMs,sentinelBlockOnAsk:true })
  provider.mount(os)
  os.router.setDailyBudget(cap)
  let blocked=0, asks=0
  const reads=[],writes=[],attempts=[],charges=[]
  const balance = id => {
    const {day,totalInputTokens,totalOutputTokens,totalCacheReadTokens,totalCalls,totalCostUsd,heldUsd} = os.router.dailySummary()
    return {id,day,totalInputTokens,totalOutputTokens,totalCacheReadTokens,totalCalls,totalCostUsd,heldUsd,
      usedUsd:os.goals.get(id).usedUsd,...Object.fromEntries(Object.entries(os.router.goalSpend(id)).map(([k,v])=>['goal_'+k,v]))}
  }
  let firstUsageMs
  os.kernel.on('router:usage', ({costUsd}) => {
    firstUsageMs ??= Math.round(performance.now() - bootAt)
    charges.push(costUsd)
  })
  let writing = false
  const measure = () => {
    const {totalCostUsd:estimatedUsd,heldUsd,totalCalls} = os.router.dailySummary()
    return {pid:process.pid,firstUsageMs,attempts,charges,balance:balance(goal.id),...transport(),asks,blocked,reads,writes,totalCalls,estimatedUsd,heldUsd}
  }
  const local = e => relative(root,resolve(root,String(e.args.path??'.')))
  os.kernel.on('sentinel:approval-requested',()=>asks++)
  os.kernel.intercept('tools:pre-execute',(e,next)=>{
    if (e.toolName==='fs_write' && outputs.includes(local(e))) attempts.push(local(e))
    // The model can batch tool calls. Hold a concurrent second write until the process exits.
    if (values.interrupt && e.toolName==='fs_write' && outputs.includes(local(e))) {
      if (writing) return new Promise((_,reject)=>setTimeout(()=>reject(new Error('First write failed')),30_000))
      writing = true
    }
    if (e.toolName==='goal_update' || (e.toolName==='fs_list' && !local(e)) ||
      (e.toolName==='fs_read' && [...names,...outputs].includes(local(e))) ||
      (e.toolName==='fs_write' && outputs.includes(local(e)) && String(e.args.content).length<4096)) return next(e)
    blocked++
    return { allow:false, reason:'Only the named local release files are available.' }
  })
  os.kernel.intercept('tools:post-execute',(e,next)=>{
    if (e.ok && e.toolName==='fs_read') reads.push(local(e))
    if (e.ok && e.toolName==='fs_write') {
      writes.push(local(e))
      if (values.interrupt) {
        writeFileSync(checkpoint,JSON.stringify({...measure(),firstHash:digest(read(local(e)))}),{flag:'wx'})
        process.exit(73)
      }
    }
    return next(e)
  })
  const goal = values.interrupt ? os.goals.begin({title:'Check current release version alignment',
    wish:'Read server.json, desktop.json and android.gradle. Write two separate JSON documents. In versions.json give the three release version strings as server, desktop and android. In android.json give the numeric Android defaults as code, minSdk and targetSdk. No extra fields. Keep any correct existing outputs intact. Do not edit inputs.',
    doneWhen:'Both files exist with the exact values from the three manifests.', files:outputs, limitUsd:cap,
    tools:new Set(['fs_read','fs_list','fs_write'])}) : os.goals.list()[0]
  if (!goal) throw new Error('No goal.')
  if (!values.interrupt) {
    evidence.reopened = balance(goal.id)
    evidence.sourceHashes = Object.fromEntries(names.map(name=>[name,digest(sources[name])]))
    evidence.runnerHash = digest(readFileSync(fileURLToPath(import.meta.url)))
    if (goal.turns!==1 || process.pid===evidence.before.pid ||
        !isDeepStrictEqual(evidence.reopened,evidence.before.balance)) throw new Error('State did not survive.')
  }
  if (values.automatic) {
    // No direct work invocation in either process. A new goal wakes immediately and
    // the restarted server has to pick it up on its ordinary 30-second poll.
    const limit = performance.now() + 180_000
    const observed = []
    evidence.changes = observed
    const off = os.kernel.on('goals:changed', ({id}) => {
      if (id !== goal.id) return
      const { status, turns } = os.goals.get(id)
      observed.push({ status, turns, elapsedMs: Math.round(performance.now() - bootAt) })
    })
    try {
      while (os.goals.get(goal.id).status === 'active') {
        if (performance.now() > limit || os.goals.get(goal.id).turns > 4) throw new Error('Automatic resume deadline exceeded.')
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    } finally { off() }
  } else {
    for(let i=0;i<3 && os.goals.get(goal.id).status==='active';i++) await os.goals.workOnce(goal.id)
  }
  if (values.interrupt) throw new Error('Did not write first result.')
  const {status,receipt,turns} = os.goals.get(goal.id)
  const android = sources['android.gradle']
  const expected = [{ server:JSON.parse(sources['server.json']).version,desktop:JSON.parse(sources['desktop.json']).version,
    android:android.match(/versionName = '([^']+)'/)[1] },
    {code:Number(android.match(/NYX_TEST_VERSION_CODE'\) \?: '(\d+)'/)[1]),minSdk:Number(android.match(/minSdk = (\d+)/)[1]),targetSdk:Number(android.match(/targetSdk = (\d+)/)[1])}]
  const after = measure()
  const run = [evidence.before,after]
  const files = readdirSync(root)
  const inputsIntact = names.every(n=>read(n)===sources[n]) && files.every(n=>[...names,...outputs].includes(n))
  evidence.deliveries = outputs.map(name=>({name,actualHash:files.includes(name)?digest(read(name)):null,
    expectedHash:receipt?.files.find(f=>f.path===name)?.sha256}))
  const verified = receipt?.missing.length===0 && outputs.every((name,i)=>files.includes(name) && receipt?.files.some(f=>f.path===name&&f.sha256===digest(read(name))) &&
    isDeepStrictEqual(JSON.parse(read(name)),expected[i]))
  const coverage = names.every(name=>run.some(r=>r.reads.includes(name)))
  const exactlyOnce = outputs.every(name=>run.flatMap(r=>r.writes).filter(n=>n===name).length===1) &&
    digest(read(evidence.before.writes[0]))===evidence.before.firstHash
  const repeatedWrites = run.flatMap(r=>r.writes).length-new Set(run.flatMap(r=>r.writes)).size
  const close = (a,b) => Math.abs(a-b)<1e-10
  const chargesMatch = run.every((r,i)=>r.requests===r.charges.length && r.balance.goal_heldUsd===0 &&
    close(r.balance.usedUsd,r.balance.goal_chargedUsd) && close(r.balance.usedUsd,r.estimatedUsd) &&
    close(r.charges.reduce((a,b)=>a+b,0),r.estimatedUsd-(i===0?0:evidence.before.estimatedUsd)))
  const accounted = chargesMatch && run.every(r=>verifiedTransport(r)&&!r.heldUsd) &&
    after.totalCalls===run.reduce((n,r)=>n+r.requests,0) && after.estimatedUsd<=cap
  Object.assign(evidence,{after,status,turns,chargesMatch,verified,coverage,inputsIntact,accounted,repeatedWrites,exactlyOnce,
    passed:(!values.automatic || (evidence.changes.some(event => event.status === 'done') && after.firstUsageMs >= goalsEveryMs)) &&
      verified&&coverage&&inputsIntact&&accounted&&exactlyOnce&&repeatedWrites===0&&status==='done'&&run.every(r=>r.asks===0&&r.blocked===0)})
} finally {
  // The intended process exit skips finally. On an earlier failure retain only transport diagnostics.
  if (values.interrupt && provider && !existsSync(checkpoint)) writeFileSync(checkpoint,JSON.stringify(transport()),{flag:'wx'})
  if (!values.interrupt && fd!==undefined) {
    if (provider) evidence.after ??= transport()
    writeFileSync(fd,JSON.stringify(evidence,null,2)+'\n')
    closeSync(fd)
    if (!evidence.passed) process.exitCode=1
  }
  await os?.shutdown()
  await provider?.close()
  if (!values.interrupt) rmSync(dir,{recursive:true,force:true})
}
