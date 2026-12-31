import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DeveloperJobs } from '../src/developer.ts'

const project = { node:'one', machine:'PC', pairedAt:9, grant:randomUUID(), name:'nyx', base:'b'.repeat(40), until:Date.now()+3600000, model:'codex' }
const blobs = {apk:Buffer.alloc(1200000, 12),patch:Buffer.from('review')}
const files = Object.entries(blobs).map(([kind, b]) => ({kind,size:b.length,sha256:createHash('sha256').update(b).digest('hex')}))
type Body = Readonly<Record<string,unknown>>
describe('project task receipts', () => {
  let dir: string
  let service: DeveloperJobs
  let allowed = true
  let answer: (q:Body)=>Promise<Body>
  let sent: Body[]
  const open = () => new DeveloperJobs(join(dir,'test.sqlite'),()=>({developer: async (id,q) => {
    expect(id).toBe(project.node)
    sent.push(q)
    return answer(q)
  }}), () => allowed)
  const submit = () => service.create('owner','key','fix the regression',project)
  const result = async (q:Body) => {
    if (q.op !== 'read') return {state:'done',files, before:'failed', after:'passed'}
    const data = blobs[q.kind as keyof typeof blobs]
    return {data:data.subarray(Number(q.offset),Number(q.offset)+524288).toString('base64')}
  }
  beforeEach(() => {
    allowed = true
    dir = mkdtempSync(join(tmpdir(),'nyx-dev-'))
    sent = []
    service = open()
    answer = result
  })
  afterEach(() => { vi.useRealTimers(); service.close(); rmSync(dir,{recursive:true,force:true}) })
  it('keeps a read-only report separate from verified patches and requires worker support',async()=>{
    const target = {...project,protocol:2,assisted:true}
    expect(()=>service.create('owner','ro','investigate',target,'','inspect')).toThrow()
    const id=service.create('owner','ro','investigate',{...target,inspect:true},'','inspect')
    answer=async()=>({state:'report',note:'See src/example.ts line 80.'})
    await service.tick()
    expect(service.list()[0]).toMatchObject({status:'report',files:[]})
    expect(service.file(id,1,'patch')).toBeUndefined()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.mode).toBe('inspect')
  })

  it('can guide a failed local draft while its grant still holds it',async()=>{
    const target={...project,protocol:2,assisted:true}
    const id=service.create('owner','guide','fix',target,'','auto')
    answer=async()=>({state:'failed',draftAvailable:true})
    await service.tick()
    service.change(id,1,'guide','repair','auto')
    await service.tick()
    expect(sent.at(-1)).toMatchObject({op:'start',revision:2,carryFrom:1})
    expect(service.file(id,2,'patch')).toBeUndefined()
    allowed=false
    expect(()=>service.change(id,2,'guide','repair','auto')).toThrow()
  })

  it('deduplicates identical submissions and binds them to one node, pairing, grant, owner, commit and instruction', async () => {
    const id = submit()
    expect(submit()).toBe(id)
    for (const other of [{node:'two'},{pairedAt:11},{grant:randomUUID()},{base:'a'.repeat(40)}]) {
      expect(()=>service.create('owner','key','fix the regression',{...project,...other})).toThrow()
    }
    expect(()=>service.create('owner','key','different',project)).toThrow()
    expect(()=>service.create('else','key','fix the regression',project)).toThrow()
    expect(()=>service.create('owner','second','new',project)).toThrow()
    await service.tick()
    expect(sent.filter(q=>q.op==='start')).toHaveLength(1)
    expect(service.file(id,1,'apk')?.equals(blobs.apk)).toBe(true)
    expect(service.file(id,1,'patch')).toEqual(blobs.patch)
    expect(service.file(id,2,'apk')).toBeUndefined()
  })
  const whole = {...project,protocol:2}
  const capable = {...whole,assisted:true}
  it('binds the selected mode and keeps only safe review evidence in the receipt',async()=>{
    const id=service.create('owner','auto','original goal',capable,'','auto')
    expect(()=>service.create('owner','auto','original goal',capable,'','together')).toThrow()
    expect(()=>service.create('owner','invalid','goal',whole,'','auto')).toThrow()
    expect(()=>service.create('owner','invalid','goal',capable,'','bogus')).toThrow()
    answer=async q=>q.op==='read'?result(q):{
      ...code,review:{draft:'failed',failed:['vitest','secret'],outcome:'revised',raw:'private'},
      checks:{...code.checks,recall:{before:'failed',after:'passed',beforeMs:15,afterMs:20}}
    }
    await service.tick()
    expect(sent[0]?.mode).toBe('auto')
    const receipt=JSON.parse(service.file(id,1,'receipt')!.toString())
    expect(receipt.mode).toBe('auto')
    expect(receipt.review).toEqual({draft:'failed',failed:['vitest'],outcome:'revised'})
    expect(receipt.checks.recall).toEqual({before:'failed',after:'passed',beforeMs:15,afterMs:20})
    expect(JSON.stringify(receipt)).not.toMatch(/secret|private|original goal/)
  })
  it.each([undefined,{draft:'passed',failed:[],outcome:'running'},
    {draft:'failed',failed:['vitest'],outcome:'unchanged'},
    {draft:'failed',failed:['recall'],outcome:'revised'}])('requires a completed independent review and all failed checks to be rerun',async review=>{
    const id=service.create('owner','review','goal',capable,'','auto')
    answer=async ()=>({...code,review})
    await service.tick()
    expect(service.list()[0]!.status).toBe('failed')
    expect(service.file(id,1,'patch')).toBeUndefined()
  })
  it('supplements an active task, then replaces the whole direction without carrying old work',async()=>{
    const id=service.create('owner','pair','first',capable,'','together')
    answer=async()=>({state:'editing'})
    await service.tick()
    service.change(id,1,'guide','second')
    expect(()=>service.change(id,1,'guide','late')).toThrow()
    expect(()=>service.change(id,2,'guide','x'.repeat(12000))).toThrow()
    await service.tick()
    expect(sent.at(-1)).toMatchObject({prompt:'first\n\nsecond',revision:2,mode:'together',carryFrom:1})
    expect(()=>service.change(id,2,'replace','new direction','other')).toThrow()
    service.change(id,2,'replace','new direction','auto')
    await service.tick()
    expect(sent.at(-1)).toMatchObject({prompt:'new direction',revision:3,mode:'auto'})
    expect(sent.at(-1)?.carryFrom).toBeUndefined()
  })
  it.each(['editing','reviewing','checking','receiving'])('stops during %s without waiting for a blocked RPC or accepting its late result',async phase=>{
    const id=service.create('owner','now','goal',capable)
    let finish!:(value:Body)=>void
    const pending=new Promise<Body>(resolve=>{finish=resolve})
    answer=async q=>{
      if(q.op==='stop') return {stopped:true}
      if(phase==='receiving') return q.op==='read'?pending:code
      return q.op==='start'?{state:phase}:pending
    }
    if(phase!=='receiving')await service.tick()
    const busy=service.tick()
    await new Promise<void>(resolve=>setTimeout(resolve,0))
    expect(service.list()[0]?.status).toBe(phase)
    service.change(id,1,'stop','')
    await service.tick()
    expect(service.list()[0]?.status).toBe('stopped')
    finish(phase==='receiving'?{data:blobs.patch.toString('base64')}:code)
    await busy
    expect(service.list()[0]?.status).toBe('stopped')
    expect(service.file(id,1,'patch')).toBeUndefined()
  })
  it('keeps stop pending while offline and confirms on reconnect without starting',async()=>{
    const id=submit()
    service.change(id,1,'stop','')
    answer=async()=>{throw Error('offline')}
    await service.tick()
    expect(service.list()[0]?.status).toBe('stopping')
    answer=async()=>({stopped:true})
    await service.tick()
    expect(service.list()[0]?.status).toBe('stopped')
    expect(sent.map(q=>q.op)).toEqual(['stop','stop'])
  })
  const passed = {before:'passed',after:'passed'}
  const code = {state:'done', ...passed, areas:['core'],checks:{build:passed,vitest:{...passed,afterCount:5,debug:'private'}},files:[files[1]]}
  it('exports only verification fields for the completed revision',async()=>{
    answer = async q => q.op==='read' ? result(q) : {
      ...code, note:'private note', diff:'private diff', areas:['core','/private/path'],
      checks:{...code.checks, '/private/command':passed}, files:[{...files[1],path:'/private/patch'}],
    }
    const id = service.create('owner','client-key','private prompt',whole)
    expect(service.file(id,1,'receipt')).toBeUndefined()
    service.change(id,1,'replace','private replacement')
    await service.tick()
    expect(service.file(id,1,'receipt')).toBeUndefined()
    expect(service.file(randomUUID(),2,'receipt')).toBeUndefined()
    const receipt = JSON.parse(service.file(id,2,'receipt')!.toString())
    expect(receipt).toEqual({
      schemaVersion:1, id, revision:2, base:whole.base, model:whole.model, effort:'medium',
      areas:['core'], checks:{build:passed,vitest:{...passed,afterCount:5}}, ...passed,
      updated:service.list()[0]!.updated, files:[files[1]],
    })
    vi.useFakeTimers()
    vi.setSystemTime(receipt.updated + 86400000)
    expect(service.file(id,2,'receipt')).toBeUndefined()
  })
  it('restores the identical verified receipt without redispatch until it expires',async()=>{
    answer = async q => q.op==='read' ? result(q) : code
    const id = service.create('owner','key','core task',whole)
    await service.tick()
    const original = service.file(id,1,'receipt')!
    const updated = service.list()[0]!.updated
    expect(JSON.parse(original.toString())).toEqual({
      schemaVersion:1, id, revision:1, base:whole.base, model:whole.model, effort:'medium',
      areas:['core'], checks:{build:passed,vitest:{...passed,afterCount:5}}, ...passed,
      updated, files:[files[1]],
    })
    expect(sent.filter(q=>q.op==='start')).toHaveLength(1)
    service.close()
    sent = []
    service = open()
    await service.tick()
    expect(service.file(id,1,'receipt')).toEqual(original)
    vi.useFakeTimers()
    vi.setSystemTime(updated + 86400000)
    expect(service.file(id,1,'receipt')).toBeUndefined()
    expect(sent).toHaveLength(0)
  })
  it('does not copy legacy test messages or paths into receipts',async()=>{
    answer = async q => q.op==='read' ? result(q) : {state:'done',files,before:'/private/path',after:'private log'}
    const id = submit()
    await service.tick()
    expect(JSON.parse(service.file(id,1,'receipt')!.toString())).toEqual({
      schemaVersion:1, id, revision:1, base:project.base, model:project.model, effort:'medium',
      areas:[], checks:{}, before:'unknown', after:'unknown', updated:service.list()[0]!.updated, files,
    })
  })
  it('accepts a verified patch without an APK, preserves it across review, and binds feedback to its grant',async()=>{
    answer = async q => q.op==='read' ? result(q) : code
    const id = service.create('owner','key','core task',whole)
    await service.tick()
    const first = service.list()[0]!
    expect(first.status).toBe('done')
    expect(first.checks?.vitest).toEqual({...passed,afterCount:5})
    expect(service.file(id,1,'apk')).toBeUndefined()
    expect(service.file(id,1,'patch')).toEqual(blobs.patch)
    expect(()=>service.create('owner','r','revise',whole,id)).toThrow()
    const active = {...whole,reviews:[id]}
    for(const mix of [{node:'other'},{base:'0'.repeat(40)},{pairedAt:12},{grant:randomUUID()}]){
      expect(()=>service.create('owner','r','revise',{...active,...mix},id)).toThrow()
    }
    const revised = service.create('owner','r','revise',active,id)
    expect(service.create('owner','r','revise',active,id)).toBe(revised)
    expect(()=>service.create('owner','r','revise',active)).toThrow()
    expect(revised).not.toBe(id)
    await service.tick()
    expect(sent.filter(q=>q.op==='start').at(-1)?.parent).toEqual({id,revision:1,sha256:files[1]?.sha256})
    expect(service.file(id,1,'patch')).toEqual(blobs.patch)
    expect(service.file(revised,1,'patch')).toEqual(blobs.patch)
    expect(JSON.parse(service.file(revised,1,'receipt')!.toString()).parent).toEqual({id,revision:1,sha256:files[1]?.sha256})
  })
  it.each([
    {areas:[]}, {areas:['web']}, {areas:['android'],checks:{android:passed}},
    {areas:['core','desktop']}, {checks:{build:passed}}, {checks:{build:passed,vitest:{...passed,after:'failed'}}},
    {after:'failed'}, {files}, {files:[files[0]]}, {files:[files[1],files[1]]}
  ])('does not publish a mismatched verification receipt %#',async change=>{
    answer = async q => q.op==='read' ? result(q) : {...code,...change}
    const id = service.create('owner','key','core task',whole)
    await service.tick()
    expect(service.list()[0]?.status).toBe('failed')
    expect(service.file(id,1,'receipt')).toBeUndefined()
    expect(service.file(id,1,'patch')).toBeUndefined()
    expect(sent.some(q=>q.op==='read')).toBe(false)
  })
  it('only publishes a mixed client build after Android and desktop both pass',async()=>{
    answer = async q => q.op==='read' ? result(q) : {...code,areas:['desktop','android'],
      checks:{android:passed,'desktop-types':passed,'desktop-tests':passed},files}
    const id=service.create('owner','key','mixed task',whole)
    await service.tick()
    expect(service.file(id,1,'apk')?.equals(blobs.apk)).toBe(true)
    expect(service.file(id,1,'patch')).toEqual(blobs.patch)
  })
  it('restores the exact download on restart and purges it after one day',async()=>{
    const id = submit()
    await service.tick()
    service.close()
    service = open()
    expect(service.file(id,1,'patch')).toEqual(blobs.patch)
    vi.useFakeTimers()
    vi.setSystemTime(Date.now()+86401000)
    await service.tick()
    expect(service.list()).toHaveLength(0)
    expect(service.file(id,1,'patch')).toBeUndefined()
  })
  it('20 lost dispatch replies and process restarts never repeat a start', async () => {
    const id = submit()
    answer = async () => { throw Error('lost reply') }
    for (let n=0;n<20;n++) {
      await service.tick()
      service.close()
      service = open()
    }
    expect(sent.filter(q=>q.op==='start')).toHaveLength(1)
    expect(sent.slice(1).every(q=>q.op==='poll' && q.id===id)).toBe(true)
    answer = async () => ({state:'unknown'})
    await service.tick()
    expect(service.list()[0]?.status).toEqual('unknown')
  })
  it('rejects an in-flight old response after replacing instructions',async()=>{
    const pending = Promise.withResolvers<Body>()
    answer = () => pending.promise
    const id = submit()
    const old = service.tick()
    service.change(id,1,'replace','new instruction')
    expect(()=>service.change(id,1,'stop','')).toThrow()
    pending.resolve({state:'done',files})
    await old
    expect(service.file(id,1,'apk')).toBeUndefined()
    answer = result
    await service.tick()
    expect(sent[1]).toMatchObject({op:'start',id,revision:2,prompt:'new instruction'})
    expect(service.file(id,2,'patch')).toEqual(blobs.patch)
  })
  it('only claims stopped on acknowledgement and never switches computers',async()=>{
    const id = submit()
    answer = async () => ({state:'editing'})
    await service.tick()
    service.change(id,1,'stop','')
    answer = async () => { throw Error('offline') }
    await service.tick()
    expect(service.list()[0]?.status).toBe('stopping')
    answer = async () => ({stopped:true})
    await service.tick()
    expect(sent.map(q=>q.op)).toEqual(['start','stop','stop'])
    expect(service.list()[0]?.status).toBe('stopped')
    expect(service.file(id,1,'receipt')).toBeUndefined()
  })
  it('resumes a verified file from the missing offset after a restart without redispatching',async()=>{
    const id = submit()
    answer = async q => {
      if (q.op==='read' && q.offset===524288) throw Error('offline')
      return result(q)
    }
    await service.tick()
    expect(service.list()[0]?.progress).toBe(524288)
    expect(service.file(id,1,'apk')).toBeUndefined()
    service.close()
    service = open()
    answer = result
    await service.tick()
    expect(service.file(id,1,'apk')?.equals(blobs.apk)).toBe(true)
    expect(sent.filter(q=>q.op==='read' && q.kind==='apk').map(q=>q.offset)).toEqual([0,524288,524288,1048576])
    expect(sent.filter(q=>q.op==='start')).toHaveLength(1)
  })
  it('never publishes a file after loss of permission during transfer',async()=>{
    const id = submit()
    answer = async q => {
      if (q.op==='read') allowed=false
      if (q.op==='stop') return {stopped:true}
      return result(q)
    }
    await service.tick()
    await service.tick()
    expect(sent.at(-1)?.op).toBe('stop')
    expect(service.file(id,1,'apk')).toBeUndefined()
  })
  it.each(['manifest','patch','size','digest'])('keeps both files private on %s failure',async kind=>{
    const id = submit()
    answer = async q => {
      if (q.op==='start' && kind==='manifest') return {state:'done',files:[files[0]]}
      if (q.op==='read' && q.kind==='patch') {
        if (kind==='patch') return {}
        if (kind==='size') return {data:'YQ=='}
        if (kind==='digest') return {data:Buffer.from('badbad').toString('base64')}
      }
      return result(q)
    }
    await service.tick()
    expect(service.list()[0]?.status).toBe('failed')
    expect(service.file(id,1,'apk')).toBeUndefined()
  })
})
