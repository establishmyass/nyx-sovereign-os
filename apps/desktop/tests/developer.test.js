import { test } from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate as settle } from 'node:timers/promises'
import { grantProject } from '../src/computer/developer.js'

test('opening and closing Developer at login leaves the release startup item untouched', async t => {
  const old = process.env.XDG_CONFIG_HOME
  const dir = mkdtempSync(join(tmpdir(),'nyx-autostart-'))
  t.after(()=>{
    if (old === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = old
    rmSync(dir,{recursive:true,force:true})
  })
  process.env.XDG_CONFIG_HOME = dir
  const { setAutostart } = await import('../src/autostart.js?isolation')
  setAutostart(true,['/apps/nyx'])
  const release = join(dir,'autostart','nyx-desktop.desktop')
  const before = readFileSync(release,'utf8')
  setAutostart(true,['/apps/nyx-developer'],true)
  const dev = join(dir,'autostart','nyx-developer.desktop')
  assert.match(readFileSync(dev,'utf8'),/Name=Nyx Developer/)
  setAutostart(false,[],true)
  assert.equal(existsSync(dev),false)
  assert.equal(readFileSync(release,'utf8'),before)
})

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
