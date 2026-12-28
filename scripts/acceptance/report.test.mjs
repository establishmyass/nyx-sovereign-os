import { test } from 'node:test'
import assert from 'node:assert/strict'
import { score } from './report.mjs'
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
