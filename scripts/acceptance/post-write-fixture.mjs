/** Scripted model, real goal, ledger and workspace. The first, interrupted and
 * resumed dispatches use the normal Flash protocol without any network access. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { Socket } from 'node:net'
import { readFileSync, readdirSync, statSync } from 'node:fs'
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
const initial = [...writes,...outputs.map(path=>call('fs_read',{path})),502]
const resumed = [...writes,call('goal_update',{state:'done',text:'Both files complete.'}),
  {content:'Ready.'},{content:'MET: the files match the assignment.'}]
function stream(delta) {
  const frame = { model:flash.model, choices:[{delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}],
    usage:{prompt_tokens:80,completion_tokens:20} }
  return new Response('data: '+JSON.stringify(frame)+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}})
}

function identity(root) {
  assert.deepEqual(readdirSync(root).sort(),outputs)
  return outputs.map(path=>{
    const file=join(root,path)
    const {ino,mtimeNs,ctimeNs}=statSync(file,{bigint:true})
    const content=readFileSync(file,'utf8')
    assert.equal(content,files[path])
    return [String(ino),String(mtimeNs),String(ctimeNs),digest(content)]
  })
}

export function fixture(mock,dir,cap) {
  const root=join(dir,'work')
  const browser=join(dir,'browser')
  let os,provider,approvals=0,physical=0,sent=0,script,onDispatch
  const network=mock.method(Socket.prototype,'connect',()=>{throw new Error('Network not allowed')})
  mock.method(globalThis,'fetch',async url=>{
    assert.equal(url,flash.baseUrl+flash.path)
    const item=script[sent++]
    assert.ok(item)
    if (item!==502) return stream(item)
    onDispatch?.()
    return new Response('Unavailable',{status:502})
  })
  const checkLocal=()=>{
    assert.equal(approvals,0)
    for (const {arguments:[options]} of network.mock.calls) {
      const socket=Array.isArray(options)?options[0]:options
      assert.ok(socket.path?.startsWith(browser))
    }
  }
  async function boot(replies,goalsEveryMs) {
    script=replies
    sent=physical=0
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
  async function close() {
    await os?.shutdown()
    await provider?.close()
    os=provider=undefined
  }
  function point(id,phase) {
    const pending=os.router.goalSpend(id)
    const goal=os.goals.get(id)
    assert.equal(goal.status,'active')
    assert.equal(goal.turns,1)
    assert.equal(goal.receipt,null)
    assert.equal(goal.limitUsd,cap)
    assert.equal(pending.heldUsd,0.431616)
    assert.equal(os.router.dailySummary().totalCalls,4)
    assert.equal(sent,5)
    const inflight=phase==='in-flight'
    assert.deepEqual(provider.statusCodes,[200,200,200,200,inflight?0:502])
    assert.equal(provider.calls[4].end,inflight?'pending':'http-error')
    assert.equal(provider.verified,false)
    if (inflight) assert.equal(goal.waitUntil,0)
    else assert.ok(goal.waitUntil>Date.now())
    assert.equal(physical,2)
    checkLocal()
    return {pid:process.pid,phase,cap,id,files:identity(root),waitUntil:goal.waitUntil,pending,sent,physical}
  }
  async function begin(killInFlight) {
    await boot(initial,0)
    const {id}=os.goals.begin({title:'Verify a release',wish:'Save the two requested local files.',files:outputs,
      doneWhen:'Both files exist.',tools:new Set(['fs_write','fs_read']),limitUsd:cap})
    if (killInFlight) onDispatch=()=>killInFlight(point(id,'in-flight'))
    assert.equal((await os.goals.workOnce(id)).outcome,'broke-off')
    return point(id,'backoff')
  }
  async function resume(before,automatic) {
    const {id,pending,waitUntil}=before
    assert.equal(before.cap,cap)
    assert.deepEqual(identity(root),before.files)
    await boot(resumed,automatic?30_000:0)
    assert.equal(os.goals.get(id).limitUsd,cap)
    assert.equal(os.goals.get(id).receipt,null)
    assert.equal(os.goals.get(id).waitUntil,waitUntil)
    assert.deepEqual(os.router.goalSpend(id),pending)
    assert.equal(os.router.dailySummary().totalCalls,4)
    const started=performance.now()
    if (automatic) {
      const deadline=started+130_000
      while (os.goals.get(id).status==='active' && performance.now()<deadline) await sleep(100)
      assert.ok(Date.now()>=waitUntil)
    } else {
      if (waitUntil) assert.equal((await os.goals.workOnce(id,waitUntil-1)).outcome,'nothing-to-do')
      assert.equal(provider.calls.length,0)
      await os.goals.workOnce(id,waitUntil||Date.now())
    }
    const goal=os.goals.get(id)
    const usage=os.router.dailySummary()
    assert.equal(usage.heldUsd,pending.heldUsd)
    assert.equal(os.router.goalSpend(id).heldUsd,pending.heldUsd)
    assert.ok(usage.totalCostUsd+usage.heldUsd<=cap)
    assert.equal(usage.totalCalls,4+sent)
    checkLocal()
    assert.equal(physical,0)
    assert.deepEqual(identity(root),before.files)
    if (cap===0.70) {
      assert.equal(sent,0)
      assert.equal(goal.status,'asking')
      assert.ok(['limit','budget'].includes(goal.question))
      assert.equal(goal.receipt,null)
    } else {
      assert.equal(goal.status,'done')
      assert.equal(sent,resumed.length)
      assert.equal(provider.verified,true)
      assert.deepEqual(goal.receipt?.missing,[])
      assert.deepEqual(goal.receipt.files,outputs.map(path=>({path,size:Buffer.byteLength(files[path]),sha256:digest(files[path])})))
    }
    return {simulatedProvider:true,automatic,cap,status:goal.status,question:goal.question,
      elapsedAfterReopenMs:Math.round(performance.now()-started),sent:before.sent+sent,heldUsd:usage.heldUsd,
      physical:before.physical+physical,approvals,restartRequests:sent,verifiedFiles:goal.receipt?.files.length??0}
  }
  return {begin,resume,close}
}
