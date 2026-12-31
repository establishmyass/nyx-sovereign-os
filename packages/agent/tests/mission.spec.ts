import { describe, it, expect, vi } from 'vitest'
import type { AgentParts } from '../src/parts.ts'
import { assigned, decision, FetchHealth } from '../src/turn/mission.ts'

// Stub routes only. No provider, network, token, or message dispatch here.
function fixture(active = true) {
  const rows = [
    {role:'architect', primaryRoute:'local/quality', fallbackRoute:'local/quick', isByHand:false},
    {role:'coder', primaryRoute:'local/quick', fallbackRoute:'local/quality', isByHand:false},
  ]
  const guard = vi.fn(()=>active)
  const parts = {router:{listRoleRoutes:()=>rows},llm:{guardRecipients:()=>guard}} as unknown as AgentParts
  return {rows,guard,parts}
}

describe('mission routing and completion',()=>{
  it('does not hand a review decision to the owner without a concrete blocker in the reply',()=>{
    const verdict=(question:string,requiredNow:boolean) => JSON.stringify({states:['done','needs_input'],ownerBlockers:[null,{question,missing:'delivery recipient',requiredNow}]})
    const reply='The brief is ready. Which recipient should receive it?'
    expect(decision(verdict('Which recipient should receive it?',true),2,false,undefined,reply)?.states).toEqual(['done','needs_input'])
    for (const raw of [verdict('Future discussion',true),verdict('The brief is ready.',false),'{"states":["done","needs_input"]}']) {
      expect(decision(raw,2,false,undefined,reply)).toMatchObject({states:['done','needs_review'],ungrounded:true})
    }
  })
  it('checks evidence for each objective independently when page access failed', () => {
    const states = ['done','done']
    expect(decision(JSON.stringify({states,sourceBasis:['unrelated','missing']}),2,true)?.states).toEqual(['done','blocked'])
    expect(decision(JSON.stringify({states}),2,true)?.states).toEqual(['needs_review','needs_review'])
    expect(decision(JSON.stringify({states,sourceBasis:['leads_requested','other_verified']}),2,true)?.states).toEqual(states)
    expect(decision(JSON.stringify({states}),2)?.states).toEqual(states)
    const basis = JSON.stringify({ states, sourceBasis: ['direct', 'reader'] })
    expect(decision(basis, 2, true, {pages:0, viaReader:3})?.states).toEqual(['needs_review','done'])
    expect(decision(basis, 2, true, {pages:1, viaReader:0})?.states).toEqual(['done','needs_review'])
    expect(decision(basis, 2, true)?.states).toEqual(['needs_review','needs_review'])
  })
  const current = {route:'local/quick',fallbackRoute:'local/quality'}
  it('uses the balanced pair only within the approved provider and checks revocation',()=>{
    const {parts,rows,guard}=fixture()
    const plan = assigned(parts,'architect',current,false)
    const work = assigned(parts,'coder',current,false)
    expect(plan.route).toBe('local/quality')
    expect(work.route).toBe('local/quick')
    expect(plan.mayDispatch?.()).toBe(true)
    guard.mockReturnValue(false)
    expect(plan.mayDispatch?.()).toBe(false)
    guard.mockReturnValue(true)
    rows[0]!.primaryRoute='different/quality'
    expect(plan.mayDispatch?.()).toBe(false)
    expect(work.mayDispatch?.()).toBe(false)
    expect(assigned(parts,'architect',current,false)).toBe(current)
  })
  it('requires an explicit different recipient and honors pinning for the whole conversation',()=>{
    const {parts,rows}=fixture()
    const first=rows[0]!
    first.isByHand=true
    first.primaryRoute='private/planner'
    expect(assigned(parts,'architect',current,false)).toBe(current)
    first.fallbackRoute=first.primaryRoute
    expect(assigned(parts,'architect',current,false).route).toBe('private/planner')
    expect(assigned(parts,'architect',current,true)).toBe(current)
    expect(assigned(parts,'coder',current,true)).toBe(current)
  })
  it('rejects incomplete verdicts, unknown outcomes and directionless retries',()=>{
    expect(decision('{"states":["done"]}',2)).toBeUndefined()
    expect(decision('{"states":["all ok"]}',1)).toBeUndefined()
    expect(decision('{"states":["continue"],"next":"  "}',1)).toBeUndefined()
    expect(decision('{"states":["done","needs_input","blocked"]}',3)?.states).toEqual(['done','needs_input','blocked'])
    expect(decision('{"states":["continue"],"next":"Check the result"}',1)?.next).toBe('Check the result')
  })
})

describe('run-local transport recovery', () => {
  it('bounds simultaneous reads, cancels queued work and drains without a task cutoff', async () => {
    const lane = new FetchHealth()
    let active = 0
    let most = 0
    const ran: number[] = []
    const signals = Array.from({length:39}, () => new AbortController())
    const reads = signals.map((controller, i) => lane.read(controller.signal, async () => {
      ran.push(i)
      most = Math.max(most, ++active)
      await new Promise<void>(done => setImmediate(done))
      active--
    }))
    signals[5]!.abort()
    const outcomes = await Promise.allSettled(reads)
    expect(outcomes[5]?.status).toBe('rejected')
    expect(ran).not.toContain(5)
    expect(ran).toHaveLength(38)
    expect(most).toBe(3)
  })

  it('distinguishes failures from denied calls, retries of one site, and page content', () => {
    const route = new FetchHealth()
    const failed = { ok: false, transportFailed: true }
    const first = { url: 'https://one.example/read' }
    for (let n = 1; n < 8; n++) route.observe(first, failed, n)
    route.observe({url:'https://other.example'}, { ok: false }, 9)
    route.observe({url:'https://two.example'}, failed, 10)
    expect(route.cooling(11)).toBe(false)
    route.observe({url:'https://three.example'}, failed, 12)
    expect(route.cooling(13)).toBe(true)
    expect(new FetchHealth().cooling(13)).toBe(false)
    expect(route.cooling(90_012)).toBe(false)
    route.observe(first, failed, 100_000)
    route.observe({url:'https://two.example'}, failed, 100_001)
    route.observe(first, {ok:true}, 100_002)
    route.observe({url:'https://three.example'}, failed, 100_003)
    expect(route.cooling(100_004)).toBe(false)
  })
})
