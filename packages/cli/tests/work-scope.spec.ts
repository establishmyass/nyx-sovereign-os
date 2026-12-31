import { mkdtempSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type PendingImApproval } from '@nyx-os/sentinel'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'
import { ApartWorkspace } from './support/apart.ts'

// Exercise the real controls without starting connected processes. Linux sandbox execution is covered by walls.spec.ts.
class OfflineFixture extends ApartWorkspace {
  async runOffline(): Promise<unknown> { return {exitCode:0,stdout:'offline'} }
}
const scope = '/api/autonomy/scope'
const presets = '/api/autonomy/presets'
const modes = ['legacy','ask-first','approve-for-me','turbo','full-access']
const owner = {actor:'web-app:Owner',sessionId:'app-main',workSession:'app-main',durable:true}
describe('revocable workspace access', () => {
  let dir: string, app: NyxOsInstance, target: {workspaceId:string,root:string}
  let asked: PendingImApproval[]
  let hold = false
  const headers = {authorization:'Bearer app-token-0123456789'}
  const request = async (path:string, body?:object):Promise<any> => (await fetch(app.http.baseUrl+path,{
    headers,...(body ? {method:'POST',body:JSON.stringify(body)} : {}),
  })).json()
  const grant = (extra:object={}) => request(scope,{action:'grant',sessionId:owner.sessionId,workspaceId:target.workspaceId,hours:1,...extra})
  let at = 0
  const action = (name:string,args:Record<string,unknown>,context:object={}) =>
    app.tools.invoke(name,args,{...owner,...context,runId:'test',callId:'step'+(++at)})
  const command = (args:object={},context:object={})=>action('bash_exec',{command:'echo offline > sample.txt',...args},context)
  beforeEach(async()=>{
    dir=mkdtempSync(join(tmpdir(),'nyx-scope-'))
    asked=[]
    hold=false
    app=await createNyxOs({homeDir:join(dir,'home'),workspace:new OfflineFixture(join(dir,'work')),port:0,
      authToken:'app-token-0123456789',env:{},enableTelegramPolling:false,watchdogIntervalMs:0,schedulerIntervalMs:0})
    await app.listen()
    app.kernel.on<PendingImApproval>('sentinel:approval-requested',q=>{
      asked.push(q)
      if (!hold) queueMicrotask(()=>app.sentinel.decidePending(q.code,'deny'))
    })
    target=(await request(presets)).workScope.target
  })
  afterEach(async()=>{await app.shutdown();rmSync(dir,{recursive:true,force:true})})

  it.each(modes)('keeps the %s preset outside the grant and independently checks connected work',async mode=>{
    if (mode!=='legacy') await request('/api/autonomy/preset',{id:mode})
    expect((await command()).ok).toBe(mode!=='ask-first')
    expect(asked).toHaveLength(mode==='ask-first'?1:0)
    if (mode==='ask-first') expect(asked[0]?.workspaceOffer).toEqual(target)
    asked.length=0
    expect((await grant()).grants).toHaveLength(1)
    expect((await command()).output).toContain('offline')
    expect((await command({command:"grep -F 'navigator.sendBeacon' dashboard.html"})).output).toContain('offline')
    expect((await action('fs_write',{path:'draft.txt',content:'hello'})).ok).toBe(true)
    expect((await action('fs_edit',{path:'draft.txt',oldText:'hello',newText:'goodbye'})).ok).toBe(true)
    const child = {sessionId:'app-main:sub:00000001',actor:'subagent',delegated:true}
    expect((await command({},child)).ok).toBe(true)
    expect((await command({},{...child,allowedTools:new Set(['fs_read'])})).blocked).toBe(true)
    expect((await command({network:true})).output).toContain('No command ran')
    expect((await command({background:true})).ok).toBe(false)
    const referral = await command({network:true,requestApproval:true},child)
    expect(referral.output).toContain('ask_nyx')
    expect(referral).toMatchObject({ok:false,blocked:true,referred:true})
    expect(asked).toHaveLength(0)
    expect((await command({network:true,requestApproval:true})).ok).toBe(false)
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({canTrust:false})
    expect(asked[0]?.workspaceOffer).toBeUndefined()
    expect((await request(scope,{action:'revoke',sessionId:owner.sessionId})).grants).toEqual([])
    expect((await command()).ok).toBe(mode!=='ask-first')
  })
  it.each(modes)('preflights external work and draft decisions independently under %s',async mode=>{
    if (mode!=='legacy') await request('/api/autonomy/preset',{id:mode})
    let sequence = 0
    // Only evaluate policy. No connector, device, mail, or payment operation runs.
    const decide = async(toolName:string,args:Record<string,unknown>,worker=false)=>{
      const ctx={...owner,kernel:app.kernel,runId:'review',callId:'gate'+(++sequence),
        ...(worker?{actor:'subagent',sessionId:'app-main:sub:11111111',delegated:true}:{})}
      asked.length=0
      const result=await app.kernel.runWaterfall<import('@nyx-os/kernel').ToolPreExecuteRequest,import('@nyx-os/kernel').ToolPreExecuteDecision>('tools:pre-execute',
        {toolName,args,shown:args,ctx,hide:(s:string)=>s},async()=>({allow:true,args}))
      return {allow:result.allow,asks:asked.length}
    }
    const wide=mode==='turbo'||mode==='full-access'
    expect(app.sentinel.mayGoAhead('messages','app-main',true)).toBe(wide)
    expect(await decide('library_share',{id:'demo'})).toEqual({allow:wide,asks:wide?0:1})
    await grant()
    expect(app.sentinel.mayGoAhead('messages','app-main',true)).toBe(false)
    expect(app.sentinel.mayGoAhead('messages','app-main:sub:22222222',true)).toBe(false)
    for (const [name,args] of [['library_share',{id:'demo'}],['mail_organize',{action:'archive'}],
      ['channel_send',{to:'demo'}],['mesh_dispatch',{job:'demo'}],['mcp_connect_server',{}],
      ['subagent_delegate',{background:true,task:'demo'}]] as const) {
      expect(await decide(name,args),name).toEqual({allow:false,asks:1})
      expect(await decide(name,args,true),name).toEqual({allow:false,asks:0})
    }
    expect(await decide('draft_stage',{kind:'memo'},true)).toEqual({allow:false,asks:0})
    expect(app.sentinel.pendingApprovals()).toHaveLength(0)
    await request(scope,{action:'revoke',sessionId:'app-main'})
    expect(app.sentinel.mayGoAhead('messages','app-main',true)).toBe(wide)
  })
  it('does not accept a client-chosen directory or another bot, and does not grant from tool arguments',async()=>{
    await request('/api/autonomy/preset',{id:'ask-first'})
    for (const extra of [{workspaceId:'other'},{hours:48},{sessionId:'goal:1'},{sessionId:'app-with-no-such--main'},{code:'stale'}]) {
      expect((await grant(extra)).ok).toBe(false)
    }
    await grant()
    expect((await command({workSession:'app-main'},{sessionId:'other',workSession:'other'})).ok).toBe(false)
    expect((await command({},{actor:'scheduler'})).ok).toBe(false)
    expect((await command({},{toolTarget:{tool:'computer',id:'remote'}})).ok).toBe(false)
    expect((await action('fs_write',{path:'.git/description',content:'not authorized'})).ok).toBe(false)
    const before=asked.length
    expect((await command({},{sessionId:'app-main:sub:acbd1234',actor:'subagent',delegated:true,workSession:'other'})).ok).toBe(false)
    expect(asked).toHaveLength(before)
  })
  it('rechecks expiry, policy changes and workspace identity between steps',async()=>{
    await request('/api/autonomy/preset',{id:'ask-first'})
    const {grants} = await grant()
    const now=vi.spyOn(Date,'now').mockReturnValue(grants[0].expiresAt+1)
    try { expect(app.sentinel.scopes.active('app-main')).toBe(false) } finally { now.mockRestore() }
    expect((await command()).ok).toBe(false)
    await grant()
    renameSync(target.root,target.root+'-old')
    mkdirSync(target.root)
    expect((await command()).ok).toBe(false)
    expect((await grant()).ok).toBe(false)
    target=(await request(presets)).workScope.target
    await grant()
    await request('/api/autonomy/preset',{id:'turbo'})
    expect((await request(presets)).workScope.grants).toEqual([])
    await grant()
    await request('/api/nyx/policy',{id:'commands',choice:'ask'})
    expect((await command()).ok).toBe(false)
    expect(asked.at(-1)?.workspaceOffer).toBeUndefined()
    expect((await grant()).ok).toBe(false)
    await request('/api/nyx/policy',{id:'commands',choice:'deny'})
    expect((await command()).blocked).toBe(true)
    expect((await action('fs_write',{path:'sample',content:'x'})).blocked).toBe(true)
  })
  it('answers only matching work when granting on the first card',async()=>{
    await request('/api/autonomy/preset',{id:'ask-first'})
    hold=true
    const first=command(), second=command(), other=command({network:true,requestApproval:true})
    await expect.poll(()=>asked.length).toBe(3)
    const local=asked.find(q=>q.workspaceOffer)!
    const outside=asked.find(q=>!q.workspaceOffer)!
    expect((await grant({code:outside.code})).ok).toBe(false)
    expect((await grant({code:local.code})).grants).toHaveLength(1)
    expect((await first).ok && (await second).ok).toBe(true)
    expect(app.sentinel.pendingApprovals().map(q=>q.code)).toEqual([outside.code])
    app.sentinel.decidePending(outside.code,'deny')
    expect((await other).ok).toBe(false)
    expect((await grant({code:local.code})).ok).toBe(false)
  })
  it('preserves explicit message exceptions even where an offline command only resembles a send',async()=>{
    await request('/api/autonomy/preset',{id:'full-access'})
    for (const choice of ['ask','deny']) {
      await request('/api/nyx/policy',{id:'messages',choice})
      await grant()
      asked.length=0
      expect((await command({command:"echo 'git push'"})).ok).toBe(false)
      expect(asked.length).toBe(choice==='ask' ? 1 : 0)
    }
  })

  it('keeps nested tool approval APIs out of a worker', async()=>{
    const sessionId='app-main:sub:12345678'
    expect(await app.sentinel.askOwner({sessionId,toolName:'browser:hand_over',reason:'need input'})).toBe('denied')
    const prepare=vi.fn()
    await expect(app.sentinel.askAboutStep('server_change',{sessionId,actor:'subagent'},'change',prepare)).rejects.toThrow('Nyx')
    expect(prepare).not.toHaveBeenCalled()
    expect(asked).toHaveLength(0)
  })
})
