/** A simulated HTTP 502 after both outputs exist. Actual CLI services, ledger and workspace.
 * Set NYX_TEST_REAL_TIMER=1 to include the real 60s backoff and normal 30s scheduler. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Socket } from 'node:net'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { createNyxOs } from '../../packages/cli/dist/index.js'
import { configs, providerFor } from '../try-day/week-provider.mjs'

const flash = configs()[0]
const files = { 'facts.json':'{"total":4}', 'sources.txt':'release.json\n' }
const outputs = Object.keys(files)
const digest = body => createHash('sha256').update(body).digest('hex')
const call = (name,args) => ({tool_calls:[{index:0,id:name+'_'+(args.path??'final'),
  type:'function',function:{name,arguments:JSON.stringify(args)}}]})
const writes = outputs.map(path=>call('fs_write',{path,content:files[path]}))
function stream(delta) {
  const frame = { model:flash.model, choices:[{delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}],
    usage:{prompt_tokens:80,completion_tokens:20} }
  return new Response('data: '+JSON.stringify(frame)+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}})
}

async function run(t,cap,automatic=false) {
  const dir=mkdtempSync(join(tmpdir(),'nyx-post-write-'))
  const root=join(dir,'work')
  let os,provider,approvals=0,physical=0
  t.after(async()=>{
    await os?.shutdown()
    await provider?.close()
    rmSync(dir,{force:true,recursive:true})
  })
  // No underlying fetch, environment key, remote account, external operation or payment.
  const script=[...writes,...outputs.map(path=>call('fs_read',{path})),502,...writes,call('goal_update',{state:'done',text:'Both files complete.'}),
    {content:'Ready.'},{content:'MET: the files match the assignment.'}]
  let sent=0
  const browser=join(dir,'browser')
  const network=t.mock.method(Socket.prototype,'connect',()=>{throw new Error('Network not allowed')})
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(url,flash.baseUrl+flash.path)
    const item=script[sent++]
    assert.ok(item)
    return item===502 ? new Response('Unavailable',{status:502}) : stream(item)
  })
  async function boot(goalsEveryMs) {
    provider=await providerFor(flash,true,'local-fixture')
    os=await createNyxOs({homeDir:join(dir,'home'),workspaceRoot:root,port:0,env:{...provider.env,NYX_BROWSER_DOOR:browser},
      enableTelegramPolling:false,watchdogIntervalMs:0,schedulerIntervalMs:0,goalsEveryMs,sentinelBlockOnAsk:true})
    provider.mount(os)
    os.router.setDailyBudget(cap)
    os.kernel.on('sentinel:approval-requested',()=>approvals++)
    const guard=os.goals.fileGuard.bind(os.goals)
    os.goals.fileGuard=(...args)=>{
      const real=guard(...args)
      return {...real,prepare(plan){physical++;return real.prepare(plan)}}
    }
  }
  const identity=()=>outputs.map(path=>{
    const file=join(root,path)
    const {ino,mtimeNs,ctimeNs}=statSync(file,{bigint:true})
    assert.equal(readFileSync(file,'utf8'),files[path])
    return [ino,mtimeNs,ctimeNs]
  })
  await boot(0)
  const {id}=os.goals.begin({title:'Verify a release',wish:'Save the two requested local files.',files:outputs,
    doneWhen:'Both files exist.',tools:new Set(['fs_write','fs_read']),limitUsd:cap})
  const tick=async now=>(await os.goals.workOnce(id,now)).outcome
  assert.equal(await tick(),'broke-off')
  assert.equal(sent,5)
  assert.deepEqual(provider.statusCodes,[200,200,200,200,502])
  assert.equal(provider.calls[4].end,'http-error')
  assert.equal(provider.verified,false)
  assert.equal(physical,2)
  const before=identity()
  const interrupted=os.goals.get(id)
  const pending=os.router.goalSpend(id)
  assert.equal(interrupted.status,'active')
  assert.equal(interrupted.receipt,null)
  assert.equal(pending.heldUsd,0.431616)
  assert.equal(os.router.dailySummary().totalCalls,4)
  await os.shutdown()
  await provider.close()
  await boot(automatic?30_000:0)
  assert.deepEqual(os.router.goalSpend(id),pending)
  assert.equal(os.goals.get(id).waitUntil,interrupted.waitUntil)
  const started=performance.now()
  if (automatic) {
    const deadline=performance.now()+130_000
    while (os.goals.get(id).status==='active' && performance.now()<deadline) await sleep(100)
    assert.ok(Date.now()>=interrupted.waitUntil)
  } else {
    assert.equal(await tick(interrupted.waitUntil-1),'nothing-to-do')
    assert.equal(provider.calls.length,0)
    await tick(interrupted.waitUntil)
  }
  const goal=os.goals.get(id)
  const usage=os.router.dailySummary()
  assert.equal(usage.heldUsd,pending.heldUsd)
  assert.equal(os.router.goalSpend(id).heldUsd,pending.heldUsd)
  assert.ok(usage.totalCostUsd+usage.heldUsd<=cap)
  assert.equal(usage.totalCalls,sent-1)
  assert.equal(approvals,0)
  for (const {arguments:[options]} of network.mock.calls) {
    const socket=Array.isArray(options)?options[0]:options
    assert.ok(socket.path?.startsWith(browser))
  }
  assert.equal(physical,2)
  assert.deepEqual(identity(),before)
  assert.deepEqual(readdirSync(root).sort(),outputs)
  if (cap===0.70) {
    assert.equal(sent,5)
    assert.equal(goal.status,'asking')
    assert.ok(['limit','budget'].includes(goal.question))
    assert.equal(goal.receipt,null)
  } else {
    assert.equal(goal.status,'done')
    assert.equal(sent,script.length)
    assert.equal(provider.verified,true)
    assert.deepEqual(goal.receipt?.missing,[])
    assert.deepEqual(goal.receipt.files,outputs.map(path=>({path,size:Buffer.byteLength(files[path]),sha256:digest(files[path])})))
  }
  t.diagnostic(JSON.stringify({simulatedProvider:true,automatic,cap,status:goal.status,question:goal.question,
    elapsedAfterReopenMs:Math.round(performance.now()-started),sent,heldUsd:usage.heldUsd,physical,approvals}))
}

for(const cap of [0.70,1]) {
  test('after 502 both files survive a restart, with original budget '+cap, t=>run(t,cap))
  if (process.env.NYX_TEST_REAL_TIMER==='1') test('normal polling following 502 with original budget '+cap,t=>run(t,cap,true))
}
