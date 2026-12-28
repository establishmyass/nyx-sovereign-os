import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CredentialsVault } from '@nyx-os/kernel'
import { ForgeStore } from '../src/store.ts'
import type { DeliveryStep } from '../src/delivery.ts'

const step = { sessionId: 'goal:goal_trial:turn:1', callId: '1:0', tool: 'mail_draft' }
const evidence = { accountId: 'aabbccdd', messageId: '<local-reference@example.invalid>', sha256: 'd'.repeat(64) }
const payload = { to: 'nomail@example.invalid', text: 'Local trial' }
const kind = 'mail:send'
const context = { resolveSecret: () => undefined, fetchFn: async () => { throw new Error('No HTTP') } }
const signal = new AbortController().signal

describe('check a provider-side sent copy without a second submission', () => {
  let folder: string
  let file: string
  let store: ForgeStore
  let vault: CredentialsVault
  let db: DatabaseSync
  const begin = (op: DeliveryStep = step) => {
    const draft = store.createDraft({kind, title:'test', target:'test', payload})
    expect(store.claimDraft(draft.id,'nyx')).toBe(true)
    const attempt = store.delivery.start(op,draft.id,kind,payload,vault)!
    return { draft, attempt }
  }
  const restart = () => {
    store.close()
    store = new ForgeStore(file)
    store.freeStuckDrafts()
    vault = new CredentialsVault({homeDir:folder,env:{}})
  }
  const field = () => db.prepare('SELECT credential FROM delivery_steps WHERE call_id=?').get(step.callId)?.credential
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(),'nyx-mail-evidence-'))
    file = join(folder,'forge.sqlite')
    vault = new CredentialsVault({homeDir:folder,env:{}})
    store = new ForgeStore(file)
    db = new DatabaseSync(file)
  })
  afterEach(() => { db.close(); store.close(); rmSync(folder,{recursive:true,force:true}) })

  it('persists only the sealed reference, confirms once after restart, then forgets the reference',async () => {
    const {draft,attempt} = begin()
    attempt.prepareMail(evidence)
    expect(() => attempt.prepareMail(evidence)).toThrow()
    const sealed = String(field())
    expect(sealed.length).toBeGreaterThan(64)
    for (const value of Object.values(evidence)) expect(sealed).not.toContain(value)
    restart()
    expect(store.delivery.unresolved(step.sessionId)).toBe(true)
    let probes=0
    const verify = async (data: unknown) => {
      probes++
      expect(data).toEqual(evidence)
      return true
    }
    expect(await store.delivery.check(step,context,signal,()=>true,{vault,verify})).toBe('mail-sent-copy')
    expect(probes).toBe(1)
    expect(field()).toBe('')
    expect(store.getDraft(draft.id)).toMatchObject({status:'executed',resultOutput:'{"receipt":"mail-sent-copy"}'})
    restart()
    expect(await store.delivery.check(step,context,signal,()=>false)).toBe('mail-sent-copy')
    expect(store.delivery.previous('goal:goal_trial:turn:2',kind,payload)).toBe('same')
    expect(store.delivery.unresolved(step.sessionId)).toBe(false)
  })

  it('holds a retry to the original payload and sender, even after a restart', () => {
    const next = { ...step, sessionId: 'goal:goal_trial:turn:2', callId: '2:0' }
    begin().attempt.checkSender!(nonce => 'original:' + nonce)
    restart()
    expect(store.delivery.retryable(step)).toBe(true)
    expect(String(db.prepare('SELECT sender FROM delivery_steps').get()?.sender)).not.toContain('original')
    expect(store.delivery.previous(next.sessionId, kind, payload)).toBe('unknown')
    expect(store.delivery.previous(next.sessionId, kind, payload, step)).toBeUndefined()
    expect(store.delivery.previous(next.sessionId, kind, { ...payload, to: 'other@example.invalid' }, step)).toBe('unknown')
    expect(store.delivery.previous(next.sessionId, kind, payload, { ...step, callId: '1:1' })).toBe('unknown')
    const draft = store.createDraft({kind, title:'test', target:'test', payload})
    expect(store.claimDraft(draft.id,'nyx')).toBe(true)
    const retry = store.delivery.start(next, draft.id, kind, payload, vault, step)!
    expect(() => retry.checkSender!(() => '')).toThrow(/sender/)
    expect(() => retry.checkSender!(nonce => 'new account:' + nonce)).toThrow(/sender/)
    expect(() => retry.checkSender!(nonce => 'original:' + nonce)).not.toThrow()
    retry.record('mail-accepted')
    expect(db.prepare('SELECT sender FROM delivery_steps WHERE session=?').get(next.sessionId)?.sender).toBe('')
    expect(store.delivery.previous(next.sessionId, kind, payload, step)).toBe('same')
  })

  it('never borrows evidence, even between two calls on the same goal and credentials',async () => {
    const second = {...step,callId:'1:1'}
    begin().attempt.prepareMail(evidence)
    begin(second).attempt.prepareMail({...evidence,messageId:'<other@example.invalid>'})
    const sealed=field()
    db.prepare('UPDATE delivery_steps SET credential=? WHERE call_id=?').run(sealed!,second.callId)
    restart()
    let probes=0
    const probe = {vault,verify:async () => { probes++; return true }}
    for (const changed of [second,{...step,tool:'draft_decide'},{...step,sessionId:'goal:goal_other:turn:1'}]) {
      expect(await store.delivery.check(changed,context,signal,()=>true,probe)).toBeUndefined()
    }
    db.prepare('UPDATE delivery_steps SET credential=?').run('corrupt')
    expect(await store.delivery.check(step,context,signal,()=>true,probe)).toBeUndefined()
    expect(probes).toBe(0)
    expect(store.delivery.unresolved(step.sessionId)).toBe(true)
  })

  it('accepts no evidence after cancellation or revocation, on failed lookup, or without permission',async () => {
    begin().attempt.prepareMail(evidence)
    restart()
    let allowed = false
    let probes=0
    const verify = async () => { probes++; allowed=false; return true }
    expect(await store.delivery.check(step,context,signal,()=>allowed,{vault,verify})).toBeUndefined()
    expect(await store.delivery.check(step,context,AbortSignal.abort(),()=>true,{vault,verify})).toBeUndefined()
    expect(probes).toBe(0)
    allowed=true
    expect(await store.delivery.check(step,context,signal,()=>allowed,{vault,verify})).toBeUndefined()
    expect(probes).toBe(1)
    const control = new AbortController()
    expect(await store.delivery.check(step,context,control.signal,()=>true,{vault,verify:async () => {control.abort(); return true}})).toBeUndefined()
    expect(await store.delivery.check(step,context,signal,()=>true,{vault,verify:async () => false})).toBeUndefined()
    expect(await store.delivery.check(step,context,signal,()=>true,{vault,verify:async () => {throw new Error('No access')}})).toBeUndefined()
    expect(store.delivery.previous('goal:goal_trial:turn:2',kind,payload)).toBe('unknown')
    expect(store.listDrafts()).toMatchObject([{status:'failed'}])
  })

  it.each(['remove', 'replace', 'reassign'])('discards late evidence after a concurrent %s', async operation => {
    const { attempt, draft } = begin()
    attempt.prepareMail(evidence)
    restart()
    let examined = false
    const verify = async () => {
      examined = true
      const sql = operation === 'remove' ? 'DELETE FROM delivery_steps'
        : operation === 'replace' ? "UPDATE delivery_steps SET credential='changed'"
          : "UPDATE delivery_steps SET call_id='1:1'"
      db.prepare(sql + ' WHERE draft=?').run(draft.id)
      return true
    }
    expect(await store.delivery.check(step, context, signal, () => true, { vault, verify })).toBeUndefined()
    expect(examined).toBe(true)
    expect(store.getDraft(draft.id)?.status).toBe('failed')
  })

  it('leaves legacy unknown records alone and never probes after a durable SMTP receipt',async () => {
    const {attempt} = begin()
    attempt.prepareMail(evidence)
    attempt.record('mail-accepted')
    const legacy = {...step,callId:'1:1'}
    begin(legacy)
    restart()
    let probes=0
    const probe = {vault,verify:async () => { probes++; return true }}
    expect(await store.delivery.check(step,context,signal,()=>true,probe)).toBe('mail-accepted')
    expect(await store.delivery.check(legacy,context,signal,()=>true,probe)).toBeUndefined()
    expect(field()).toBe('')
    expect(probes).toBe(0)
  })
})
