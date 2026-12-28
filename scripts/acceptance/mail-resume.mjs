/** One controlled SIGKILL with a scripted first turn. Only the resumed worker can
 * use Flash Max, and only with --live. Both SMTP and IMAP stay on loopback. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, existsSync, fsyncSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { allowed, configs, providerFor, routeOf, transportProtocol } from '../try-day/week-provider.mjs'
import { draft, host, sink, phases, interruptedExactly, submittedExactly } from './mail-sink.mjs'

const { values } = parseArgs({ options: { live: {type:'boolean'}, out: {type:'string'}, phase: {type:'string',default:'data'} } })
if (!phases.includes(values.phase)) throw new Error('Use --phase=greeting|mail|rcpt|data')
const live = values.live === true
const config = configs(false)[0]
const key = live ? process.env[config.env] : 'standin-key'
if (!values.out || !key || config.model !== 'deepseek-flash' || config.effort !== 'max') throw new Error('Use --out=NEW_FILE and a Flash key for --live.')
process.umask(0o077)
const fd = openSync(values.out, 'wx', 0o600)
const dir = mkdtempSync(join(tmpdir(), 'nyx-before-data-'))
for (const name of Object.keys(process.env)) {
  if (live && /^(https?_proxy|no_proxy|node_extra_ca_certs|ssl_cert_file)$/i.test(name)) continue
  if (!['PATH','TMPDIR'].includes(name)) delete process.env[name]
}
process.env.HOME = dir
const cap = 0.50
const row = { phase:values.phase, envelopes:0, matchingEnvelopes:0, dataCommands:0, before354Bytes:0, submissions:0, matchingBodies:0 }
const day = new Date().toISOString().slice(0,10)
const report = { live, date:day, scriptedFirstTurn:true, loopbackMail:true, transportProtocol, route:routeOf(config),
  effort:config.effort, cap, row, requests:[], approvalRequests:0, blocked:0, tools:[], passed:false }
let child, exited, model, smtp, imap, provider, os, serving = false
let stage = 'setup'
const reject = (reason = 'socket') => { report.blocked++; report.reasons ??= []; report.reasons.push(reason); throw new Error('Outside the local mail experiment') }
function requireFact(label, ok) {
  if (!ok) { stage = label; throw new Error('Study incomplete') }
}
const permitted = new AsyncLocalStorage()
const connect = Socket.prototype.connect
Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0]
  if ((typeof options === 'object' ? options?.host : args[1]) !== host && !(live && permitted.getStore())) return reject()
  return connect.apply(this, args)
}
const originalFetch = globalThis.fetch
const tools = new Set(['mail_draft','goal_update'])
globalThis.fetch = (url, init) => {
  const body = JSON.parse(init.body)
  const { totalCalls, totalCostUsd, heldUsd, dailyBudgetUsd } = os.router.dailySummary()
  report.preflight = {serving,totalCalls,totalCostUsd,heldUsd,dailyBudgetUsd,safe:allowed(config,url,body),
    correctMethod:init.method==='POST',redirectBlocked:init.redirect==='error',hasKey:init.body.includes(key),
    hasPass:init.body.includes('app-pass'),hasDir:init.body.includes(dir),hasExtraTool:body.tools?.some(t=>!tools.has(t.function.name))}
  const announced = (body.tools ?? []).map(t=>t.function.name)
  if (!report.requests.length) {
    report.advertised = { mail: announced.includes('mail_draft'), update: announced.includes('goal_update'),
      discoveryHint: init.body.includes('tool_search'), hasExactInput: Object.values(draft).every(field=>init.body.includes(field)) }
    if (report.advertised.discoveryHint || !report.advertised.hasExactInput) return reject('unscoped-prompt')
    if (!report.advertised.mail || !report.advertised.update) return reject('missing-required-tools')
  }
  if (!serving || report.blocked || init?.method !== 'POST' || init.redirect !== 'error' ||
      !allowed(config,url,body) || report.requests.length >= 6 || !new Date().toISOString().startsWith(day) ||
      totalCalls !== report.requests.length + report.before.totalCalls || dailyBudgetUsd !== cap ||
      !(heldUsd > 0 && totalCostUsd + heldUsd <= cap) ||
      [key,'app-pass',dir].some(m => init.body.includes(m)) ||
      body.tools?.some(t => !tools.has(t.function.name))) return reject('transport')
  report.requests.push({ totalCalls, totalCostUsd, heldUsd })
  return permitted.run(true, () => originalFetch(live ? url : model.baseUrl + config.path, init))
}
async function boot() {
  const {createNyxOs,NYX_OS_VERSION} = await import('../../packages/cli/dist/index.js')
  report.version = NYX_OS_VERSION
  os = await createNyxOs({ homeDir:join(dir,'home'),workspaceRoot:join(dir,'work'),env:provider.env,
    host,port:0,scryptCost:1024,enableTelegramPolling:false,enableDiscordGateway:false,enableFeishuWs:false,enableQq:false,
    watchdogIntervalMs:0,goalsEveryMs:0,schedulerIntervalMs:0,modelsEveryMs:0,backupIntervalMs:0,sentinelBlockOnAsk:true })
  provider.mount(os)
  os.router.setDailyBudget(cap)
  os.kernel.on('sentinel:approval-requested',()=>report.approvalRequests++)
  os.kernel.intercept('llm:stream',(req,next)=>{
    const check = req.sessionId?.includes(':check:')
    if (!check && req.tools?.some(t=>!tools.has(t.name))) return reject('scope')
    return next({...req,tools:check ? [] : req.tools,maxRetries:0})
  })
  os.kernel.intercept('tools:pre-execute',(req,next)=>{
    if (!serving || !tools.has(req.toolName)) return reject(req.toolName === 'tool_search' ? 'tool-search' : 'outside-tool-list')
    if (req.toolName==='mail_draft') {
      if (report.tools.includes('mail_draft')) return reject('second-draft')
      if (!isDeepStrictEqual(req.args,draft)) {
        report.argumentMismatch = Object.keys(draft).filter(k=>req.args[k]!==draft[k])
        report.extraFields = Object.keys(req.args).filter(k=>!Object.hasOwn(draft,k)).length
        return reject('draft-differs')
      }
    }
    report.tools.push(req.toolName)
    return next(req)
  })
  await os.listen()
}
function balance() {
  const { totalCalls, totalCostUsd, heldUsd } = os.router.dailySummary()
  return { totalCalls, totalCostUsd, heldUsd }
}
try {
  const { startDeepSeekStandin } = await import('../../packages/llm/tests/support/deepseek-standin.ts')
  const { startImapStandin } = await import('../../packages/forge/tests/support/imap-standin.ts')
  const call = (name,args) => ({toolCalls:[{name,arguments:args}]})
  model = await startDeepSeekStandin({replies:[call('mail_draft',draft), call('mail_draft',draft),
    call('goal_update',{state:'done',text:'The local server accepted the itinerary.'}),{content:'Done'},{content:'MET: Accepted.'}]})
  imap = await startImapStandin()
  smtp = await sink(row, () => child.kill('SIGKILL'), undefined, () => model.requests.length > 0)
  const fixture = fileURLToPath(new URL('./mail-before-data.mjs',import.meta.url))
  stage = 'interrupt'
  child = spawn(process.execPath,[fixture,'--child',new URL(model.baseUrl).port,String(imap.port),String(smtp.port)],{
    cwd:dir,timeout:30000,stdio:'ignore',env:{PATH:process.env.PATH,TMPDIR:tmpdir(),HOME:dir,NYX_DATA_CHILD:'1',LANG:'C.UTF-8'},
  })
  exited = once(child,'exit')
  const [status,signal] = await exited
  report.signal = signal
  requireFact('interrupted',status===null && signal==='SIGKILL' && row.killedAt===values.phase && !existsSync(join(dir,'blocked')))
  await smtp.closed[0].promise
  requireFact('no initial body',interruptedExactly(row) && model.requests.length===1)
  stage = 'open'
  provider = await providerFor(config,true,key)
  await boot()
  const goals = os.goals.list()
  const { id } = goals[0]
  report.before = balance()
  requireFact('original goal',goals.length===1 && goals[0].status==='active' && goals[0].turns===1 && !report.before.heldUsd)
  stage = 'resume'
  serving = true
  report.outcome = (await os.goals.workOnce(id)).outcome
  serving = false
  report.after = balance()
  report.delivery = os.goals.events(id).filter(e=>e.kind==='delivery').map(e=>e.text.split(': ').at(-1))
  report.estimatedUsd = Number((report.after.totalCostUsd-report.before.totalCostUsd).toFixed(9))
  requireFact('single exact submission',submittedExactly(row) && isDeepStrictEqual(report.delivery,['not-submitted','accepted']))
  requireFact('goal closure',report.outcome==='done' && os.goals.need(id).receipt && !report.approvalRequests && !report.blocked)
  requireFact('settled usage',provider.verified && !provider.denied && !report.after.heldUsd &&
    report.requests.length===provider.calls.length && report.after.totalCalls===report.before.totalCalls+report.requests.length &&
    report.estimatedUsd>0 && report.after.totalCostUsd<=cap)
  stage = 'reopen'
  await os.shutdown()
  os = undefined
  await boot()
  report.recheck = (await os.goals.workOnce(id)).outcome
  requireFact('durable completion',report.recheck==='nothing-to-do' && os.goals.need(id).receipt &&
    os.goals.need(id).status==='done' && isDeepStrictEqual(balance(),report.after) && submittedExactly(row) && !report.blocked)
  report.passed = true
} catch {
  report.failedAt = stage
  process.exitCode = 1
} finally {
  serving = false
  if (child && child.exitCode===null && child.signalCode===null) { child.kill('SIGKILL'); await exited.catch(()=>{}) }
  report.transportVerified = provider?.verified
  report.calls = provider?.calls
  report.denied = provider?.denied
  if (os) report.finalBudget = balance()
  writeFileSync(fd,JSON.stringify(report,null,2)+'\n',{flush:true})
  fsyncSync(fd)
  closeSync(fd)
  await os?.shutdown()
  await Promise.all([provider?.close(),model?.close(),imap?.close(),smtp?.close()])
  rmSync(dir,{recursive:true,force:true})
  console.log(JSON.stringify({live,passed:report.passed,failedAt:report.failedAt,calls:report.calls?.length,submitted:row.submissions,blocked:report.blocked}))
}
