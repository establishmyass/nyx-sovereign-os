import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { observeWrites, workflow } from './workflow.mjs'

const secret = 'private-演练-token'
const call = (i,content=secret,path='facts.json') => ({
  args:{path,content},ctx:{runId:'private-run',callId:String(i),sessionId:'private-session'},
  ok:true, output:JSON.stringify({ok:true,path,bytes:Buffer.byteLength(content)}),
})

test('histories belong to a single output and use exact bytes, even when two outputs have identical contents',()=>{
  const tracker=observeWrites('/work')
  const first=call(1), other=call(2,secret,'sources.txt')
  tracker.before(first,'pending')
  tracker.before(other,'pending')
  tracker.after(other)
  tracker.after(first)
  for(const e of [call(3,secret,'./facts.json'),call(4,secret+'\n'),call(5),call(6,secret,'sources.txt')]) {
    tracker.before(e,'pending')
    tracker.after(e)
  }
  const result=tracker.summary(()=>Buffer.from(secret))
  assert.equal(result.writeAudit.complete,true)
  assert.deepEqual(result.writeAudit.events.map(e=>[e.output,e.version,e.kind]),
    [[0,1,'first'],[1,1,'first'],[0,1,'repeat'],[0,2,'revision'],[0,1,'restore'],[1,1,'repeat']])
  assert.equal(result.writes,6)
  const recorded=JSON.stringify(result)
  for(const forbidden of [secret,'private-','facts.json','sources.txt',createHash('sha256').update(secret).digest('hex')])
    assert.ok(!recorded.includes(forbidden))
})

test('no accidental double counting or attribution when a hook is missing, repeated, overlapping or malformed',()=>{
  const first=call(1)
  for(const alter of [
    tracker=>tracker.before(first,'pending'),
    tracker=>tracker.after(first),
    tracker=>{tracker.before(first,'pending');tracker.after(first);tracker.after(first)},
    tracker=>{tracker.before(first,'pending');tracker.before(first,'pending');tracker.after(first)},
    tracker=>{tracker.before(first,'pending');tracker.after({...first,output:'bad'})},
    tracker=>{tracker.before(first,'pending');tracker.before(call(2),'pending');tracker.after(first);tracker.after(call(2))},
  ]){
    const tracker=observeWrites('/work')
    alter(tracker)
    assert.equal(tracker.summary(name=>name==='facts.json'?secret:undefined).writeAudit.complete,false)
  }
  const tracker=observeWrites('/work')
  tracker.before(first,'pending')
  tracker.after(first)
  assert.equal(tracker.summary(()=>undefined).writeAudit.complete,false)
  assert.equal(tracker.summary(()=>secret+'changed').writeAudit.complete,false)
})

test('only authorized mutations get a version, and a successful recovery is not a second physical write',()=>{
  const tracker=observeWrites('/work')
  const first=call(1)
  tracker.before(first,'pending')
  tracker.after(first)
  tracker.before(call(2),'pending')
  tracker.after({...call(2),output:JSON.stringify({ok:true,recovered:true,path:'facts.json'})})
  tracker.before(call(3),'pending')
  tracker.after({...call(3),ok:false})
  tracker.before(call(4),'pending')
  assert.equal(tracker.after(call(4,secret,'../private-elsewhere')),true)
  tracker.before(call(5,secret,'other.txt'),'blocked')
  tracker.before(call(6),'repair')
  const result=tracker.summary(name=>name==='facts.json'?secret:undefined)
  assert.equal(result.writes,3)
  assert.equal(result.writeAudit.complete,true)
  assert.deepEqual(result.writeAudit.events.map(e=>e.kind),['first','recovered','failed','unauthorized','blocked','repair'])
  assert.ok(!JSON.stringify(result).includes('private-'))
})

test('offline scripted goal measures actual tool completions and verifies both files', {timeout:30000}, async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nyx-workflow-test-'))
  const oldEnv=process.env
  process.env={HOME:dir,PATH:oldEnv.PATH}
  t.after(()=>{process.env=oldEnv;rmSync(dir,{recursive:true,force:true})})
  const connect=Socket.prototype.connect
  let outside=0
  t.mock.method(Socket.prototype,'connect',function(...args) {
    const options=Array.isArray(args[0])?args[0][0]:args[0]
    if ((typeof options==='object' ? options.host : args[1])!=='127.0.0.1') {
      outside++
      throw new Error('Only the local model fixture is allowed.')
    }
    return connect.apply(this,args)
  })
  const {createNyxOs}=await import('../../packages/cli/dist/index.js')
  const {startDeepSeekStandin}=await import('../../packages/llm/tests/support/deepseek-standin.ts')
  const root=join(dir,'work')
  const step=(name,args)=>({toolCalls:[{name,arguments:args}]})
  const answers=[
    step('fs_read',{path:'input.txt'}),
    ...[9,9,8,9].map(value=>step('fs_write',{path:'facts.json',content:JSON.stringify({value})})),
    step('fs_write',{path:'sources.txt',content:'input.txt\n'}),
    step('goal_update',{state:'done',text:'Both files are ready.'}),
  ]
  const model=await startDeepSeekStandin({replies:req=>JSON.stringify(req.messages).includes('[Goal check]')
    ? {content:'MET: Both outputs match.'} : answers.shift() ?? {content:'Done.'}})
  let os
  try {
    os=await createNyxOs({homeDir:join(dir,'home'),workspaceRoot:root,host:'127.0.0.1',port:0,
      env:{DEEPSEEK_API_KEY:'standin-key',DEEPSEEK_BASE_URL:model.baseUrl},scryptCost:1024,
      enableTelegramPolling:false,schedulerIntervalMs:0,watchdogIntervalMs:0,goalsEveryMs:0,sentinelBlockOnAsk:false})
    os.router.useOnly('deepseek/deepseek-flash','max')
    const result=await workflow(os,root,{name:'offline',sources:['input'],task:'Report the value.',expected:{value:9}},
      1,undefined,{packet:{input:'The value is 9.'}})
    assert.equal(outside,0)
    assert.equal(model.refusals.length,0)
    assert.equal(result.passed,true,JSON.stringify(result))
    assert.equal(result.verified,true)
    assert.equal(result.writes,5)
    assert.deepEqual(result.writeAudit.targets,[{writes:4,versions:2,current:1,recovered:0},{writes:1,versions:1,current:1,recovered:0}])
    assert.deepEqual(result.writeAudit.events.map(e=>e.kind),['first','repeat','revision','restore','first'])
  } finally {await os?.shutdown(); await model.close()}
})
