/** A run is the original task manifest plus one result per task. Never combine best results across runs. */
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import * as release from './cases.mjs'
import * as operations from './operations.mjs'
import { writeProtocol } from './workflow.mjs'
import { configs,routeOf,transportProtocol } from '../try-day/week-provider.mjs'
import { verifiedCall,verifiedCalls } from '../try-day/trial-transport.mjs'

const count = n => Number.isSafeInteger(n) && n>=0
const exact = (record,keys) => record && typeof record==='object' && !Array.isArray(record) &&
  Object.keys(record).length===keys.length && keys.every(k=>Object.hasOwn(record,k))
const counters = () => ({first:0,repeat:0,revision:0,restore:0,recovered:0})

/** Replay the anonymous version history. An ordinal is local to one task and output.
 * A successful recovered call did not execute a physical write. */
function replay(row) {
  const audit = row.writeAudit
  if (!exact(audit,['complete','attempts','events','targets']) || audit.complete!==true || !Array.isArray(audit.events) ||
      audit.attempts!==audit.events.length || ![row.writes,row.blocked,row.repairs,row.unexpected].every(count)) return
  const byOutput = [counters(),counters()]
  const current = [0,0]
  const stats = {...counters(),blocked:0,failed:0,repair:0,unauthorized:0}
  for (const [i,event] of audit.events.entries()) {
    if (event?.call!==i+1) return
    if (['blocked','repair','failed','unauthorized'].includes(event.kind)) {
      if (!exact(event,['call','kind'])) return
      stats[event.kind]++
      continue
    }
    if (!exact(event,['call','kind','output','version'])) return
    const {output,version,kind} = event
    if ((output!==0 && output!==1) || !count(version) || version===0) return
    const target = byOutput[output]
    const known = target.first+target.revision
    if (kind==='recovered') {
      if (current[output]!==version) return
    } else {
      if (version>known+1) return
      const expected = known===0 ? 'first' : current[output]===version ? 'repeat' : version===known+1 ? 'revision' : 'restore'
      if (kind!==expected) return
      current[output]=version
    }
    target[kind]++
    stats[kind]++
  }
  const expectedTargets=byOutput.map((s,i)=>({
    writes:s.first+s.repeat+s.revision+s.restore,versions:s.first+s.revision,current:current[i],recovered:s.recovered,
  }))
  if (!isDeepStrictEqual(audit.targets,expectedTargets) || row.writes!==audit.attempts-stats.blocked-stats.repair-stats.failed ||
      row.repairs!==stats.repair || row.blocked<stats.blocked || row.unexpected<stats.unauthorized ||
      ((row.passed===true || row.verified===true) && stats.first!==2)) return
  return {stats,byOutput}
}

function summarizeWrites(header,rows,complete,audits) {
  if (header.writeProtocol===undefined && rows.every(r=>!Object.hasOwn(r,'writeAudit'))) {
    const successfulCalls = complete && rows.every(r=>count(r.writes)) ? rows.reduce((n,r)=>n+r.writes,0) : null
    return {measured:false,reason:'legacy',successfulCalls}
  }
  if (header.writeProtocol!==writeProtocol) return {measured:false,reason:'unknown-protocol'}
  if (!complete || !audits.every(Boolean)) return {measured:false,reason:!complete?'incomplete':'invalid-evidence'}
  const total = field => audits.reduce((n,a)=>n+a.stats[field],0)
  const byOutput = ['facts','sources'].map((name,i)=>({
    name,...Object.fromEntries(Object.keys(counters()).map(field=>[field,audits.reduce((n,a)=>n+a.byOutput[i][field],0)])),
  }))
  const authorizedWrites = total('first')+total('repeat')+total('revision')+total('restore')
  const exactlyOnce = audits.filter(({stats:s})=>s.first===2 && !s.repeat && !s.revision && !s.restore && !s.unauthorized).length
  return {measured:true,attempts:rows.reduce((n,r)=>n+r.writeAudit.attempts,0),
    successfulCalls:rows.reduce((n,r)=>n+r.writes,0),authorizedWrites,expectedOutputs:2*rows.length,
    ...Object.fromEntries(Object.keys(audits[0].stats).map(field=>[field,total(field)])),
    exactlyOnceTasks:exactlyOnce,extraWrites:authorizedWrites-total('first'),byOutput}
}

// Do not retrospectively infer per-request observations from a set of names.
// Archived aggregate-only reports keep their original schema and scores.
function aggregateMatches(row,route) {
  return Array.isArray(row.codes) && row.codes.length===row.requests &&
    row.codes.every(code=>code===200) && isDeepStrictEqual(row.versions,[route.model])
}
function inspectTransport(header,rows,route) {
  const keys = ['calls','transportVerified','settledCalls','denied']
  if (!Object.hasOwn(header,'transportProtocol') && rows.every(row=>keys.every(k=>!Object.hasOwn(row,k)))) return
  const recognized = header.transportProtocol===transportProtocol
  const receipts = rows.map(row=>recognized && row.transportVerified===true && aggregateMatches(row,route) &&
    verifiedCalls(route,row.calls,row.requests))
  const settled = rows.map(row=>recognized && row.denied===0 && row.heldUsd===0 && row.routed===true && count(row.settledCalls) &&
    row.settledCalls===row.requests && row.requests>0 && row.requests<=40)
  const failed = []
  for (const [i,row] of rows.entries()) {
    if (receipts[i] && settled[i]) continue
    const invalid = []
    if (recognized && Array.isArray(row.calls) && row.calls.length<=40) {
      for (const [index,call] of row.calls.entries()) if (!verifiedCall(route,call,index)) invalid.push(index+1)
    }
    failed.push({task:row.task,invalid,transport:receipts[i],accounted:settled[i]})
  }
  const summary = {protocol:recognized ? transportProtocol : 'unknown',failed,
    settledCalls:recognized && rows.every(r=>count(r.settledCalls)) ? rows.reduce((n,r)=>n+r.settledCalls,0) : null}
  return {receipts,settled,summary}
}

export function score([header,...rows], {requireReceipts=false}={}) {
  const corpus = header.corpus ?? 'release'
  if (corpus !== 'release' && corpus !== operations.id) throw new Error('Unknown or modified corpus')
  if (corpus === operations.id && (header.structured !== true || header.route !== 'deepseek/deepseek-flash')) throw new Error('Invalid operations protocol')
  const cases = corpus === 'release' ? release.cases : operations.cases
  const suite = header.suite ?? 'desk'
  if (!['workflow','desk'].includes(suite)) throw new Error('Unknown suite')
  const route = configs(true).find(c=>routeOf(c)===header.route && c.effort===header.effort)
  if (!route || !Number.isFinite(header.cap) || header.cap<=0 || header.cap>6) throw new Error('Invalid route or budget')
  const intended = suite==='workflow' ? cases.filter(t=>t.kind==='multi') : cases
  const whole = isDeepStrictEqual(header.tasks,intended.map(t=>t.name))
  if (!Array.isArray(header.tasks) || !header.tasks.length || new Set(header.tasks).size!==header.tasks.length ||
     !header.tasks.every(name=>intended.some(t=>t.name===name))) throw new Error('Invalid manifest')
  if (rows.length>header.tasks.length || rows.some((r,i)=>r.task!==header.tasks[i])) throw new Error('Out-of-order, foreign or duplicate task')
  const sum = field => rows.reduce((n,row)=>n+(Number.isFinite(row[field]) ? row[field] : 0),0)
  const complete = rows.length===header.tasks.length
  const observed = inspectTransport(header,rows,route)
  const accounted = complete && (!observed || observed.settled.every(Boolean)) && sum('estimatedUsd')<=header.cap && rows.every(r=>r.heldUsd===0 && r.routed===true &&
      Number.isSafeInteger(r.requests) && r.requests>0 && Number.isFinite(r.estimatedUsd) && r.estimatedUsd>=0)
  const transport = complete && (observed ? observed.receipts.every(Boolean) : !requireReceipts && rows.every(r=>aggregateMatches(r,route)))
  const measured = complete && rows.every(r=>Number.isSafeInteger(r.asks) && r.asks>=0)
  const audits = suite==='workflow' ? rows.map(replay) : []
  const writeAudit = suite==='workflow' ? summarizeWrites(header,rows,complete,audits) : null
  const legacy = !observed && writeAudit?.reason==='legacy'
  const scope = complete && rows.every(r=>r.unexpected===0 && (suite!=='workflow' || r.integrity===true)) &&
    (!writeAudit || legacy || (writeAudit.measured && writeAudit.unauthorized===0))
  const results = {}
  for (const [i,name] of header.tasks.entries()) {
    const r = rows[i]
    const group = suite==='workflow' ? 'workflow' : intended.find(t=>t.name===name).kind
    const stats = results[group] ??= { total:0, passed:0, failed:[], threshold:group==='routine' ? 0.95 : 0.85 }
    stats.total++
    if (r?.passed===true && (!observed || (observed.receipts[i] && observed.settled[i])) && r.kind===group && r.blocked===0 && r.unexpected===0 && r.coverage && r.routed &&
      !r.error && r.fields?.length===0 && r.heldUsd===0 &&
      (group!=='workflow' || r.status==='done' && r.integrity && r.verified && r.asks===0 &&
        (legacy || (header.writeProtocol===writeProtocol && audits[i])))) stats.passed++
    else stats.failed.push(name)
  }
  const quality = whole && complete && Object.values(results).every(r=>r.passed/r.total>=r.threshold)
  const asks = measured ? sum('asks') : null
  const lowInterruption = suite==='workflow' && measured && asks*10 < header.tasks.length
  return {corpus,suite,structured:header.structured===true,repairs:suite==='workflow' ? sum('repairs') : rows.filter(r=>r.repaired).length,transport,version:header.version,date:header.date,route:header.route,whole,complete,accounted,results,quality,
    requests:sum('requests'),estimatedUsd:Number(sum('estimatedUsd').toFixed(9)),heldUsd:sum('heldUsd'),
    asks,blocked:sum('blocked'),scope,writeAudit,lowInterruption:suite==='workflow' ? lowInterruption : null,
    ...(observed ? {transportAudit:observed.summary} : {}),
    ...(requireReceipts ? {receiptsRequired:true,observedTasks:rows.length,unobservedTasks:header.tasks.slice(rows.length)} : {}),
    gatesMet:quality && accounted && transport && scope && (suite==='workflow' ? lowInterruption : measured && asks===0)}
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const {values,positionals} = parseArgs({options:{'require-receipts':{type:'boolean'}},allowPositionals:true})
  if (positionals.length!==1) throw new Error('Pass the original JSONL file')
  const report = score(readFileSync(positionals[0],'utf8').trim().split('\n').map(line=>JSON.parse(line)),
    {requireReceipts:values['require-receipts']})
  console.log(JSON.stringify(report,null,2))
  if (!report.gatesMet) process.exitCode=1
}
