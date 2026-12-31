import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate as settle } from 'node:timers/promises'
import { develop, direction } from '../src/computer/project-review.js'
import { grantProject } from '../src/computer/developer.js'

function fixture(mode, changed, failFirst=false) {
  const events = [], drafts = [], failed = []
  const controller = new AbortController()
  let validations = 0
  const options = {mode,signal:controller.signal,report:e=>events.push(e),
    remember:patch=>drafts.push(patch.toString()),
    edit:async (draft,failures) => {
      if (draft) failed.push(failures)
      return {plan:{files:['a']},patch:Buffer.from(draft && changed ? 'fixed' : 'initial'),note:'ok'}
    },
    verify:async () => {
      const after=++validations>1 || !failFirst
      return {after,checks:{vitest:{after:after?'passed':'failed',output:'secret'}}}
    }}
  return {options,events,drafts,failed,controller,validations:()=>validations}
}
test('collaboration and legacy requests make exactly one edit',async()=>{
  for (const mode of ['together',undefined]) {
    const f=fixture(mode,true,true)
    assert.equal((await develop(f.options)).result.after,false)
    assert.deepEqual(f.failed,[])
    assert.equal(f.validations(),1)
  }
})
test('independent review receives failure names, fixes once and returns only checked changes',async()=>{
  const f=fixture('auto',true,true)
  const done=await develop(f.options)
  assert.deepEqual(f.failed,[['vitest']])
  assert.deepEqual(f.drafts,['initial','fixed'])
  assert.equal(f.validations(),2)
  assert.equal(done.result.after,true)
  assert.equal(done.candidate.patch.toString(),'fixed')
  assert.equal(f.events.at(-1).review.outcome,'revised')
  assert.ok(!JSON.stringify(f.events).includes('secret'))
})
test('unchanged review cannot convert a failed check to success or trigger another build',async()=>{
  for (const failed of [false,true]) {
    const f=fixture('auto',false,failed)
    const done=await develop(f.options)
    assert.equal(done.result.after,!failed)
    assert.equal(f.validations(),1)
    assert.deepEqual(f.failed,[failed?['vitest']:[]])
    assert.equal(f.events.at(-1).review.outcome,'unchanged')
  }
})
test('a stop between an edit and review wins even if the editor returns late',async()=>{
  const f=fixture('auto',true)
  const edit=f.options.edit
  f.options.edit=async(...args)=>{
    const result=await edit(...args)
    if(args[0])f.controller.abort()
    return result
  }
  await assert.rejects(develop(f.options),{name:'AbortError'})
  assert.equal(f.validations(),1)
  assert.deepEqual(f.drafts,['initial'])
})
test('a revision cannot drop the checked file to get a pass',async()=>{
  const f=fixture('auto',true,true)
  const edit=f.options.edit
  f.options.edit=async(...args)=>{
    const result=await edit(...args)
    if(args[0]) result.plan.files=['other']
    return result
  }
  await assert.rejects(develop(f.options),/dropped/)
})
test('a supplement carries one local snapshot, replacement clears it and feedback keeps the goal',async t=>{
  const received=[]
  const link=grantProject({base:'c'.repeat(40),name:'test'},1,async (_p,prompt,signal,_report,prior,{remember,mode})=>{
    received.push([mode,prior?.patch.toString(),direction(prompt,prior)])
    if (prompt==='original') {
      remember(Buffer.from('draft'))
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
    }
    return {patch:Buffer.from(prompt)}
  })
  t.after(link.revoke)
  const begin={grant:link.grant,op:'start',id:randomUUID(),revision:1,prompt:'original',mode:'auto'}
  await link.answer(begin)
  await settle()
  const add={...begin,revision:2,prompt:'original\n\nnew detail',carryFrom:1}
  await link.answer(add)
  await settle()
  const ready=await link.answer({...add,op:'poll'})
  assert.equal(ready.continued,true)
  assert.equal(received[1][1],'draft')
  assert.match(received[1][2],/new detail$/)
  const replace={...begin,revision:3,prompt:'different goal'}
  await link.answer(replace)
  await settle()
  assert.deepEqual(received[2],['auto',undefined,'different goal'])
  const parent={id:begin.id,revision:3,sha256:(await link.answer({...replace,op:'poll'})).files[0].sha256}
  await link.answer({...begin,id:randomUUID(),parent,prompt:'and add a test',mode:'together'})
  await settle()
  assert.equal(received[3][0],'together')
  assert.match(received[3][2],/different goal[\s\S]*and add a test$/)
})

test('stopping a revised task before delivery suppresses every older in-flight start',async t=>{
  const work=[]
  const link=grantProject({name:'p',base:'a'.repeat(40)},1,async (_,prompt)=>{
    work.push(prompt)
    return {patch:Buffer.from(prompt)}
  })
  t.after(link.revoke)
  const task={id:randomUUID(),grant:link.grant,revision:3,prompt:'late'}
  await link.answer({...task,op:'stop'})
  for(const rev of [1,3,2])await link.answer({...task,op:'start',revision:rev})
  await link.answer({...task,op:'start',id:randomUUID(),prompt:'new task',revision:1})
  await settle()
  assert.deepEqual(work,['new task'])
})
