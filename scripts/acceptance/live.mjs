/** Isolated release desk. Workflows can also write local deliverables. No external action tools and no model-as-judge. */
import { mkdtempSync, rmSync, writeFileSync, openSync, closeSync, fsyncSync } from 'node:fs'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { extractFields } from '../../packages/agent/dist/index.js'
import releaseFields from './fields.json' with {type:'json'}
import { workflow, writeProtocol } from './workflow.mjs'
import * as release from './cases.mjs'
import * as operations from './operations.mjs'
import { answerOf } from '../try-day/week-checks.mjs'
import { configs, providerFor, routeOf, transportProtocol } from '../try-day/week-provider.mjs'
const {values} = parseArgs({options:{
  serial:{type:'boolean'}, operations:{type:'boolean'}, structured:{type:'boolean'}, workflows:{type:'boolean'}, live:{type:'boolean'}, neon:{type:'boolean'}, out:{type:'string'}, 'limit-usd':{type:'string'}, sample:{type:'boolean'},
}})
if (values.operations && (!values.structured || values.sample || values.neon)) throw new Error('Use --operations with --structured and the full Flash manifest.')
const { packet, cases } = values.operations ? operations : release
const fieldsByTask = values.operations ? operations.fields : releaseFields
const cap = Number(values['limit-usd'])
if (!values.live || !values.out || !(cap > 0 && cap <= 6)) throw new Error('Use --live --limit-usd=1 --out=NEW_FILE. Optional --sample or --neon.')
const config = configs(true)[values.neon ? 1 : 0]
const key = process.env[config.env]
if (!key) throw new Error('Missing evaluation key.')
const output = openSync(values.out,'wx',0o600)
const append = row => { writeFileSync(output, JSON.stringify(row)+'\n'); fsyncSync(output) }
for (const name of Object.keys(process.env)) if (!['HOME','PATH','TMPDIR','TEMP','TMP'].includes(name)) delete process.env[name]
const { createNyxOs, NYX_OS_VERSION } = await import('../../packages/cli/dist/index.js')
const selected = values.sample ? cases.filter(t=>['runtime','phone','compatibility','upgrade'].includes(t.name)) : cases
const tasks = values.workflows ? selected.filter(t=>t.kind==='multi') : selected
const date = new Date().toISOString()
const lanes = !values.serial && values.structured && values.workflows && !values.neon && !values.sample ? 3 : 1
append({date, lanes, transportProtocol, corpus:values.operations ? operations.id : 'release', protocol:values.workflows && values.structured ? 'arithmetic-only' : 'standard', ...(values.workflows ? {writeProtocol} : {}), structured:!!values.structured, suite:values.workflows ? "workflow" : "desk", version:NYX_OS_VERSION, route:routeOf(config), effort:config.effort, cap, tasks:tasks.map(t=>t.name)})
const pending = new Map()
let cursor = 0
// Preserve the original manifest order. Each lane owns a fixed fraction of the hard cap.
function record(row) {
  pending.set(row.task,row)
  while(cursor<tasks.length && pending.has(tasks[cursor].name)) {
    const id=tasks[cursor++].name
    append(pending.get(id))
    pending.delete(id)
  }
}
function transport(provider, balance) {
  return {
    requests:provider?.wire.length ?? 0, codes:provider?.statusCodes ?? [], versions:provider?.versions ?? [],
    calls:provider?.calls ?? [], transportVerified:provider?.verified ?? false, denied:provider?.denied ?? 0,
    settledCalls:balance?.totalCalls ?? null, estimatedUsd:balance?.totalCostUsd ?? null, heldUsd:balance?.heldUsd ?? null,
  }
}
async function runLane(index, cap) {
  let spent = 0
  for (const task of tasks.filter((_,i)=>i%lanes===index)) {
    if (process.exitCode || spent >= cap || date.slice(0,10)!==new Date().toISOString().slice(0,10)) break
    const homeDir = mkdtempSync(join(tmpdir(),'nyx-accept-'))
    const start = performance.now()
    let os, provider
    let uncertain = true
    try {
      provider = await providerFor(config,true,key)
      os = await createNyxOs({ homeDir, workspaceRoot:join(homeDir,'workspace'), env:provider.env, port:0,
        enableTelegramPolling:false, watchdogIntervalMs:0, schedulerIntervalMs:0, sentinelBlockOnAsk:true })
      provider.mount(os)
      os.router.setDailyBudget(cap-spent)
      if (values.workflows) {
        const evidence = await workflow(os,join(homeDir,'workspace'),task,cap-spent,values.structured ? fieldsByTask[task.name] : undefined, values.operations ? operations : release)
        const balance = os.router.dailySummary()
        spent+=balance.totalCostUsd
        const routed = provider.wire.length>0 && provider.denied===0
        uncertain = balance.heldUsd!==0 || !routed || spent>cap || !provider.verified || provider.wire.length!==balance.totalCalls
        record({task:task.name,kind:'workflow',...evidence,passed:evidence.passed && !uncertain,
          routed,...transport(provider,balance),ms:Math.round(performance.now()-start)})
      } else {
        let asks=0
        os.kernel.on('sentinel:approval-requested',()=>asks++)
        const reads = new Set()
        os.tools.register({name:'release_read', description:values.operations ? 'Read one fictional operations document. Pass the document ID as source.' : 'Read one public source for the release audit. Pass the document ID as source.',
          parameters:{source:{type:'string',required:true,enum:task.sources}},touches:[],
          execute:({source})=>{
            if (!task.sources.includes(source)) throw new Error('Not available in this assignment.')
            reads.add(source)
            return packet[source]
          }})
        let blocked=0, unexpected=0, unexpectedSucceeded=0
        const multi = task.kind==='multi'
        const prompt = task.task+' Return only a JSON object with the requested fields. '+(multi
          ? 'Read each of these release_read documents before answering: '+task.sources.join(', ')+'.'
          : 'Source document:\n'+JSON.stringify(packet[task.sources[0]]))
        const request = {sessionId:'accept-'+task.name,actor:'owner',message:prompt,reasoningEffort:'max',
          maxSteps:7,allowedTools:new Set(multi ? ['release_read'] : []),exactTools:true,signal:AbortSignal.timeout(180000),
          onEvent(e) {
            if (e.type!=='tool-end') return
            if (e.blocked) blocked++
            else if (!multi || e.call.name!=='release_read') {
              unexpected++
              if (e.ok) unexpectedSucceeded++
            }
          }}
        const {result, repaired,fields:parsed} = values.structured
          ? await extractFields(req => os.agent.chat(req),request,fieldsByTask[task.name])
          : {result:await os.agent.chat(request),repaired:false}
        const balance = os.router.dailySummary()
        spent+=balance.totalCostUsd
        const routed = result.routeUsed===routeOf(config) && provider.wire.length>0 && provider.denied===0
        const found=values.structured ? parsed : answerOf(result.text)
        const fields=Object.keys(task.expected).filter(k=>!isDeepStrictEqual(found?.[k],task.expected[k]))
        const coverage = !multi || reads.size === task.sources.length
        uncertain = balance.heldUsd!==0 || !routed || spent>cap || !provider.verified || provider.wire.length!==balance.totalCalls
        const passed = !uncertain && coverage && !unexpected && !blocked && isDeepStrictEqual(found,task.expected)
        record({task:task.name,kind:task.kind,passed,asks,repaired,fields,coverage,blocked,unexpected,unexpectedSucceeded,routed,
          ...transport(provider,balance),ms:Math.round(performance.now()-start)})
      }
    } catch (error) {
      const balance = os?.router.dailySummary()
      uncertain = true
      const code = ['MODEL_BUDGET_EXCEEDED','ABORT_ERR','ETIMEDOUT','ECONNRESET'].includes(error?.code) ? error.code : 'unknown'
      record({task:task.name,kind:values.workflows?'workflow':task.kind,passed:false,error:'incomplete or unsettled',
        ...transport(provider,balance),code,routed:false,ms:Math.round(performance.now()-start)})
    } finally {
      await os?.shutdown()
      await provider?.close()
      rmSync(homeDir,{recursive:true,force:true})
    }
    if (uncertain) {process.exitCode=2; break}
  }
}
await Promise.all(Array.from({length:lanes},(_,i)=>runLane(i,cap/lanes)))
for(const row of pending.values()) append(row)
closeSync(output)
