import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate as settle } from 'node:timers/promises'
import { grantProject } from '../src/computer/developer.js'

const project={name:'nyx',base:'a'.repeat(40)}
const output={apk:Buffer.from('apk'),patch:Buffer.from('patch')}
test('a grant accepts one committed project, one job at a time and no replay',async t=>{
  let starts=0
  const link=grantProject(project,1,async p=>{assert.equal(p,project);starts++;return output})
  t.after(link.revoke)
  const start={op:'start',id:randomUUID(),revision:1,prompt:'edit',grant:link.grant}
  assert.equal((await link.answer({...start,grant:randomUUID()})).state,'unknown')
  assert.equal(starts,0)
  await link.answer(start)
  await settle()
  assert.equal((await link.answer(start)).state,'done')
  assert.equal((await link.answer({...start,op:'read',kind:'patch',offset:0})).data,output.patch.toString('base64'))
  assert.equal(starts,1)
  await link.answer({...start,op:'stop'})
  await link.answer(start)
  assert.equal(starts,1)
  link.revoke()
  assert.equal((await link.answer({op:'list'})).state,'unknown')
})
test('replacement and local revocation abort the current worker and invalidate downloads',async t=>{
  const signals=[]
  const link=grantProject(project,1,async (_p,_q,signal)=>{
    signals.push(signal)
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
    return output
  })
  t.after(link.revoke)
  const start={op:'start',id:randomUUID(),revision:1,prompt:'edit',grant:link.grant}
  await link.answer(start)
  await settle()
  assert.equal((await link.answer({...start,id:randomUUID()})).state,'unknown')
  await link.answer({...start,revision:2,prompt:'instead'})
  await settle()
  assert.deepEqual(signals.map(s=>s.aborted),[true,false])
  assert.equal((await link.answer(start)).state,'unknown')
  await link.answer({...start,op:'stop'})
  assert.equal(signals[1].aborted,false)
  link.revoke()
  assert.equal(signals[1].aborted,true)
  assert.equal((await link.answer({...start,revision:2,op:'poll'})).state,'unknown')
})
test('a stop reaching the computer before dispatch also prevents execution',async t=>{
  let started=false
  const link=grantProject(project,1,async()=>{started=true;return output})
  t.after(link.revoke)
  const q={id:randomUUID(),revision:1,prompt:'edit',grant:link.grant}
  await link.answer({...q,op:'stop'})
  await link.answer({...q,op:'start'})
  await settle()
  assert.equal(started,false)
  assert.throws(()=>grantProject(project,0))
  assert.throws(()=>grantProject(project,61))
})
