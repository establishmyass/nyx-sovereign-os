/** Two failure windows on the fifth scripted model call. A parent process reopens
 * the real databases after observing its child's SIGKILL. No socket is permitted. */
import { test, mock } from 'node:test'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { basename, dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fixture } from './post-write-fixture.mjs'

const phases=['in-flight','backoff']
const caps=[0.70,1]
const script=fileURLToPath(import.meta.url)
const checkpoint='observation.json'

async function interrupt() {
  const dir=process.cwd()
  assert.equal(process.env.HOME,dir)
  assert.equal(dirname(dir),resolve(tmpdir()))
  assert.match(basename(dir),/^nyx-post-crash-[A-Za-z0-9]{6}$/)
  const phase=process.env.NYX_CRASH_PHASE
  const cap=Number(process.env.NYX_CRASH_CAP)
  assert.ok(phases.includes(phase) && caps.includes(cap))
  const crash=point=>{
    assert.equal(point.phase,phase)
    writeFileSync(join(dir,checkpoint),JSON.stringify(point),{flag:'wx',mode:0o600,flush:true})
    process.kill(process.pid,'SIGKILL')
  }
  const trial=fixture(mock,dir,cap)
  crash(await trial.begin(phase==='in-flight'?crash:undefined))
}

async function trial(t,phase,cap,automatic) {
  const dir=mkdtempSync(join(tmpdir(),'nyx-post-crash-'))
  const recovery=fixture(t.mock,dir,cap)
  t.after(async()=>{
    await recovery.close()
    rmSync(dir,{force:true,recursive:true})
  })
  const child=spawnSync(process.execPath,[script],{
    cwd:dir,timeout:30_000,stdio:['ignore','ignore','inherit'],
    env:{PATH:process.env.PATH,TMPDIR:tmpdir(),HOME:dir,NYX_CRASH_PHASE:phase,NYX_CRASH_CAP:String(cap)},
  })
  if (child.error) throw child.error
  assert.equal(child.status,null)
  assert.equal(child.signal,'SIGKILL')
  const before=JSON.parse(readFileSync(join(dir,checkpoint),'utf8'))
  assert.equal(before.phase,phase)
  assert.equal(before.pid,child.pid)
  assert.notEqual(before.pid,process.pid)
  const result=await recovery.resume(before,automatic)
  t.diagnostic(JSON.stringify({...result,phase,signal:child.signal,child:child.pid,resumedBy:process.pid}))
}

if (process.env.NYX_CRASH_PHASE) {
  await interrupt()
} else for (const phase of phases) for (const cap of caps) {
  const name='SIGKILL during '+phase+' with original budget '+cap
  test(name,t=>trial(t,phase,cap,false))
  if (process.env.NYX_TEST_REAL_TIMER==='1') test('normal polling after '+name,t=>trial(t,phase,cap,true))
}
