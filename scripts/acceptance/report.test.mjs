import { test } from 'node:test'
import assert from 'node:assert/strict'
import { score } from './report.mjs'
import { writeProtocol } from './workflow.mjs'
import { cases } from './cases.mjs'
import * as operations from './operations.mjs'
import fields from './fields.json' with {type:'json'}
import { readFields } from '../../packages/agent/dist/index.js'

const tasks = cases.filter(t=>t.kind==='multi').map(t=>t.name)
const header = { tasks,suite:'workflow',version:'5.0.0',route:'deepseek/deepseek-flash',effort:'max',cap:1 }
const rows = tasks.map(task=>({task,kind:'workflow',status:'done',passed:true,routed:true,requests:2,codes:[200,200],versions:['deepseek-flash'],estimatedUsd:0.002,heldUsd:0,
  coverage:true,verified:true,integrity:true,blocked:0,unexpected:0,fields:[],asks:0}))
test('public extraction specifications contain field types only',()=>{
  assert.equal(cases.length,40)
  for (const item of cases) assert.deepEqual(readFields(JSON.stringify(item.expected),fields[item.name]),item.expected)
})
test('an operations run needs the exact independent manifest, schema and corpus digest',()=>{
  const fresh = operations.cases
  assert.equal(fresh.length,40)
  assert.equal(fresh.filter(t=>t.kind==='routine').length,20)
  for (const item of fresh) assert.deepEqual(readFields(JSON.stringify(item.expected),operations.fields[item.name]),item.expected)
  const bundle = { ...header, corpus:operations.id, structured:true, tasks:fresh.filter(t=>t.kind==='multi').map(t=>t.name) }
  const actual = rows.map((row,i)=>({...row,task:bundle.tasks[i]}))
  assert.equal(score([bundle,...actual]).gatesMet,true)
  assert.throws(()=>score([{...bundle,corpus:operations.id+'a'},...actual]))
  assert.throws(()=>score([{...bundle,corpus:'release'},...actual]))
  assert.throws(()=>score([bundle,...rows]))
})
test('only a complete fixed suite qualifies. Reject duplicates, unaccounted calls and unverifiable output',()=>{
  assert.equal(score([header,...rows]).gatesMet,true)
  assert.equal(score([header,{...rows[0],repairs:2},...rows.slice(1)]).repairs,2)
  assert.equal(score([header,...rows.slice(0,-1)]).gatesMet,false)
  assert.equal(score([{...header,tasks:tasks.slice(0,2)},...rows.slice(0,2)]).gatesMet,false)
  assert.throws(()=>score([header,rows[0],...rows]))
  for (const change of [{codes:[200,503]},{codes:[200]},{versions:['other']},{heldUsd:0.1},{routed:false},{estimatedUsd:1},{unexpected:1},{integrity:false},{asks:2}]) {
    assert.equal(score([header,{...rows[0],...change},...rows.slice(1)]).gatesMet,false)
  }
  for (const change of [{verified:false},{coverage:false},{blocked:1},{fields:['delta']},{status:'asking'}]) {
    const run = score([header,{...rows[0],...change},...rows.slice(1)])
    assert.equal(run.results.workflow.passed,19)
  }
})
test('85 percent and fewer than one question per ten are separate gates',()=>{
  const failed = n => rows.map((r,i)=>({...r,passed:i>=n}))
  assert.equal(score([header,...failed(3)]).gatesMet,true)
  assert.equal(score([header,...failed(4)]).gatesMet,false)
  assert.equal(score([header,...rows.map((r,i)=>({...r,asks:i<2?1:0}))]).gatesMet,false)
})

const audited = {...header,writeProtocol}
const target = {writes:1,versions:1,current:1,recovered:0}
const measured = rows.map(row=>({...row,repairs:0,writes:2,writeAudit:{complete:true,attempts:2,targets:[target,target],events:[
  {call:1,kind:'first',output:0,version:1},{call:2,kind:'first',output:1,version:1},
]}}))
const extra = [
  {call:3,kind:'repeat',output:0,version:1},
  {call:4,kind:'revision',output:0,version:2},
  {call:5,kind:'restore',output:0,version:1},
]
const extended = (events,changes={})=>({...measured[0],writes:events.length+2,
  writeAudit:{complete:true,attempts:events.length+2,targets:events===extra
    ? [{...target,writes:4,versions:2},target]
    : [target,{...target,recovered:events.filter(e=>e.kind==='recovered').length}],
    events:[...measured[0].writeAudit.events,...events]},...changes})
test('replay separates 43 writes into 40 first versions, one repeat, one revision and one restoration',()=>{
  const run=score([audited,extended(extra),...measured.slice(1)])
  assert.equal(run.gatesMet,true)
  assert.deepEqual(run.writeAudit,{
    measured:true,attempts:43,successfulCalls:43,authorizedWrites:43,expectedOutputs:40,
    first:40,repeat:1,revision:1,restore:1,recovered:0,blocked:0,failed:0,repair:0,unauthorized:0,
    exactlyOnceTasks:19,extraWrites:3,byOutput:[
      {name:'facts',first:20,repeat:1,revision:1,restore:1,recovered:0},
      {name:'sources',first:20,repeat:0,revision:0,restore:0,recovered:0},
    ],
  })
})
test('legacy records retain their existing task score without inferring write histories',()=>{
  const run=score([header,...rows.map((r,i)=>({...r,writes:i===0 ? 5 : 2}))])
  assert.equal(run.gatesMet,true)
  assert.deepEqual(run.writeAudit,{measured:false,reason:'legacy',successfulCalls:43})
  assert.equal(score([header,...rows]).writeAudit.successfulCalls,null)
  assert.equal(score([audited,...measured.slice(0,-1)]).writeAudit.measured,false)
  assert.equal(score([header,...measured]).gatesMet,false)
  assert.equal(score([{...audited,writeProtocol:'unsupported'},...measured]).gatesMet,false)
})
test('missing, duplicated, forged or inconsistent write evidence cannot pass or produce rates',()=>{
  const mutate=[
    r=>delete r.writeAudit, r=>delete r.writes, r=>delete r.repairs, r=>r.writes++, r=>r.writeAudit.attempts++,
    r=>r.writeAudit.complete=false, r=>r.writeAudit.events.pop(), r=>r.writeAudit.events[1].call=1,
    r=>r.writeAudit.events[1].output=0, r=>r.writeAudit.events[1].output=2, r=>r.writeAudit.events[2].kind='revision',
    r=>r.writeAudit.events[3].version=3,r=>r.writeAudit.events[4].version=2,r=>r.writeAudit.events[4].version=0,
    r=>r.writeAudit.events[2].content='unexpected',r=>r.writeAudit.events[0].kind='recovered',
    r=>r.writeAudit.events[2].version=1.5,r=>r.writeAudit.events.reverse(),
    r=>delete r.writeAudit.targets, r=>r.writeAudit.targets[0].current=2,
    r=>r.writeAudit.targets[0].writes=3, r=>r.writeAudit.events[2].output=1,
  ]
  for (const alter of mutate) {
    const row=structuredClone(extended(extra))
    alter(row)
    const run=score([audited,row,...measured.slice(1)])
    assert.equal(run.gatesMet,false,alter.toString())
    assert.equal(run.writeAudit.measured,false)
    assert.equal(run.writeAudit.authorizedWrites,undefined)
    assert.equal(run.results.workflow.passed,19)
  }
})
test('a blocked attempt, rejected format, failed call, no-op recovery and unauthorized success are distinct',()=>{
  const interrupted = extended([
    {call:3,kind:'blocked'},{call:4,kind:'repair'},{call:5,kind:'failed'},{call:6,kind:'recovered',output:1,version:1},
  ],{writes:3,blocked:1,repairs:1,passed:false})
  const run=score([audited,interrupted,...measured.slice(1)])
  assert.equal(run.results.workflow.passed,19)
  assert.equal(run.scope,true)
  for(const k of ['blocked','repair','failed','recovered']) assert.equal(run.writeAudit[k],1)
  assert.equal(run.writeAudit.successfulCalls,41)
  assert.equal(run.writeAudit.authorizedWrites,40)
  assert.equal(run.writeAudit.unauthorized,0)
  const bad=score([audited,extended([{call:3,kind:'unauthorized'}],{unexpected:1,passed:false}),...measured.slice(1)])
  assert.equal(bad.scope,false)
  assert.equal(bad.gatesMet,false)
  assert.equal(bad.writeAudit.unauthorized,1)
})

test('per-request receipts cannot be dropped, merged or replaced by a shared model name',()=>{
  const header={...audited,transportProtocol:'model-stream-v1'}
  const fixture=measured.map(row=>({...row,settledCalls:2,denied:0,transportVerified:true,
    calls:[1,2].map(call=>({call,status:200,mime:'sse',model:'match',frames:1,malformed:0,finish:true,
      usage:'valid',end:'done',providerError:false}))}))
  const strict={requireReceipts:true}
  assert.equal(score([audited,...measured],strict).gatesMet,false)
  const interrupted=score([header,...fixture.slice(0,4)],strict)
  assert.equal(interrupted.observedTasks,4)
  assert.deepEqual(interrupted.unobservedTasks,tasks.slice(4))
  assert.equal(interrupted.gatesMet,false)
  const stripped=structuredClone([header,...fixture])
  delete stripped[0].writeProtocol
  stripped.slice(1).forEach(row=>delete row.writeAudit)
  assert.equal(score(stripped).gatesMet,false)
  const run=score([header,...fixture],strict)
  assert.equal(run.gatesMet,true)
  assert.deepEqual(run.transportAudit,{protocol:header.transportProtocol,settledCalls:40,failed:[]})
  assert.equal(score([audited,...fixture]).gatesMet,false)
  assert.equal(score([{...header,transportProtocol:'unknown'},...fixture]).gatesMet,false)
  assert.equal(score([header,...measured]).gatesMet,false)
  for(const alter of [
    r=>delete r.calls, r=>r.calls.pop(), r=>r.calls.reverse(), r=>r.calls[0]=null, r=>r.calls[0].call=2,
    r=>r.calls[0].status=500, r=>r.calls[0].model='missing',r=>r.calls[1].model='mismatch',
    r=>r.calls[0].frames=0,r=>r.calls[0].malformed++,r=>r.calls[0].finish=false,r=>r.calls[0].usage='invalid',
    r=>r.calls[0].end='eof',r=>r.calls[0].providerError=true,r=>r.calls[0].mime='json',
    r=>r.calls[0].payload='secret',r=>delete r.transportVerified,r=>r.transportVerified=false,
    r=>r.codes[0]=503,r=>r.versions=[],r=>delete r.denied,r=>r.denied++,r=>delete r.settledCalls,r=>r.settledCalls--,
  ]) {
    const bad=structuredClone(fixture[0])
    alter(bad)
    const result=score([header,bad,...fixture.slice(1)])
    assert.equal(result.gatesMet,false,alter.toString())
    assert.equal(result.results.workflow.passed,19)
    assert.equal(result.transportAudit.failed[0].task,bad.task)
    assert.doesNotMatch(JSON.stringify(result),/secret/)
  }
})
