import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AbilityRegistry, defineTool, NyxKernel, SettingsStore, SystemPromptRegistry, ToolRegistry } from '@nyx-os/kernel'
import { NyxPulseService } from '@nyx-os/pulse'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NyxGoalsService, type GoalStep, type GoalTurn, type GoalWorker, type NyxGoalsOptions } from '../src/goals/index.ts'
import { readVerdict } from '../src/goals/words.ts'

type Play = (turn: GoalTurn, update: (args: object) => Promise<string>) => Promise<string> | string
const step = (output: string, tool = 'bash_exec', ok = true): GoalStep => ({ tool, input: '{}', output, ok })

describe('goals', () => {
  let folder: string
  let kernel: NyxKernel
  let goals: NyxGoalsService
  let tools: ToolRegistry
  let turns: GoalTurn[]
  let alerts: { title: string, body: string }[]
  /** What she does in each turn, and what the second look says. */
  let work: Play
  let check: Play
  /** Whether there is money left for today. */
  let isReady: boolean
  let takenUp: string[]

  async function boot(options: NyxGoalsOptions = {}): Promise<void> {
    kernel = new NyxKernel()
    tools = new ToolRegistry(kernel)
    kernel.provide('tools', tools)
    kernel.provide('prompts', new SystemPromptRegistry())
    kernel.provide('abilities', new AbilityRegistry(new SettingsStore(join(folder, 'settings.json')), kernel))
    await kernel.mount(new NyxPulseService({ watchdogIntervalMs: 0, quietHours: { startHour: 0, endHour: 0, timeZone: 'UTC' } }))
    kernel.on<{ title: string, body: string }>('pulse:notify', ({ title, body }) => { alerts.push({ title, body }) })
    goals = await kernel.mount(new NyxGoalsService({ dbPath: join(folder, 'goals.sqlite'), oldProjectsPath: join(folder, 'missions.sqlite'), ...options }))
    goals.setWorker({
      turn: async (turn) => {
        turns.push(turn)
        const update = async (args: object): Promise<string> => (await tools.invoke('goal_update', args as Record<string, unknown>, { sessionId: turn.sessionId, actor: 'goal' })).output
        return turn.onlyReads ? check(turn, update) : work(turn, update)
      },
      isReady: () => isReady,
      takeUp: (goalId, sessionId) => { takenUp.push(`${goalId} ${sessionId}`); return [step('wrote a.txt', 'fs_write'), { ...step('Cut off while it ran. It may or may not have worked.', 'mail_send'), ok: false }] },
    })
  }
  const begin = (more: object = {}): string => goals.begin({ title: 'Popup', wish: 'Get the popup ready for the 21st', doneWhen: 'Menu and list are there', ...more }).id
  const statusOf = (id: string): string => goals.need(id).status

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-goals-'))
    turns = []
    alerts = []
    isReady = true
    takenUp = []
    check = () => 'I opened both.\nMET: both items are there'
    await boot()
  })
  afterEach(async () => {
    await kernel.shutdown()
    rmSync(folder, { recursive: true, force: true })
  })

  it('persists a delegated worker restriction but never a workspace grant',async()=>{
    const id=begin({delegated:true,chat:'app-main'})
    await kernel.shutdown()
    await boot()
    expect(goals.need(id).delegated).toBe(true)
    work=async (turn,update)=>{
      expect(turn.delegated).toBe(true)
      expect(turn).not.toHaveProperty('workSession')
      await update({state:'working',text:'Checking totals',notes:'Review pending'})
      return ''
    }
    await goals.workOnce(id)
    expect(turns[0]?.delegated).toBe(true)
  })

  it('goes on from turn to turn with nothing but the goal and her notes, and ends only after a second look', async () => {
    const id = begin()
    let count = 0
    work = async ({ onStep }, update) => {
      count += 1
      onStep(step(`step ${count}`))
      await update(count === 1 ? { state: 'working', text: 'The menu is written.', notes: '- [x] menu.md\n- [ ] list.md' } : { state: 'done', text: 'Menu and list are in the workspace.', notes: 'All there.' })
      return ''
    }
    expect((await goals.workOnce()).outcome).toBe('went-on')
    expect((await goals.workOnce()).outcome).toBe('done')
    expect(turns.map(turn => [turn.onlyReads, turn.sessionId])).toEqual([[false, `goal:${id}:turn:1`], [false, `goal:${id}:turn:2`], [true, `goal:${id}:check:2`]])
    expect(turns[0]?.message).toContain('Get the popup ready for the 21st')
    expect(turns[0]?.message).toContain('none yet')
    expect(turns[1]?.message).toContain('- [ ] list.md')
    // The second look reads what the steps really answered, and what she says stands between marks.
    expect(turns[2]?.message).toContain('step 2')
    expect(turns[2]?.message).toMatch(/<<<\nMenu and list are in the workspace\.\n>>>/)
    expect(goals.need(id)).toMatchObject({ status: 'done', result: 'Menu and list are in the workspace.', turns: 2 })
    expect(alerts).toEqual([{ title: 'Done: Popup', body: 'Menu and list are in the workspace.' }])
    expect((await goals.workOnce()).outcome).toBe('nothing-to-do')
  })

  it('goes on when the second look says no, and asks the owner after the third no', async () => {
    const id = begin()
    let count = 0
    work = async ({ onStep }, update) => { onStep(step(`try ${count += 1}`)); await update({ state: 'done', text: 'Ready.' }); return '' }
    check = () => 'NOT YET: **the list is empty**'
    expect((await goals.workOnce()).outcome).toBe('went-on')
    expect(alerts).toEqual([])
    await goals.workOnce()
    expect(turns.at(-2)?.message).toContain('a second look said no: the list is empty**')
    expect((await goals.workOnce()).outcome).toBe('asks')
    expect(goals.need(id)).toMatchObject({ status: 'asking', question: 'not-convinced' })
    expect(alerts).toHaveLength(1)
    // The owner knows better, and needs no look for that.
    goals.finish(id)
    expect(goals.need(id)).toMatchObject({ status: 'done' })
  })

  it('asks for somebody stronger after a turn that fell short, and says what each turn was worth', async () => {
    begin()
    const worth: string[] = []
    const { worker } = (goals as unknown as { on: { work: { worker: GoalWorker } } }).on.work
    worker.judged = (sessionId, verdict) => { worth.push(`${sessionId.split(':').slice(2).join(':')} ${verdict}`) }
    const reports = [{ state: 'working', text: 'Looked.' }, { state: 'working', text: 'Looked again.' }, { state: 'done', text: 'Ready.' }, { state: 'working', text: 'Fixed.' }, { state: 'working', text: 'More.' }]
    // The second turn finds only what the first did.
    const found = ['a', 'a', 'b', 'c', 'd']
    let count = 0
    work = async ({ onStep }, update) => { onStep(step(found[count] ?? '')); await update(reports[count] ?? {}); count += 1; return '' }
    check = () => 'NOT YET: the list is empty'
    for (const _report of reports) await goals.workOnce()
    expect(turns.filter(turn => !turn.onlyReads).map(turn => turn.isRepair)).toEqual([false, false, true, true, false])
    expect(turns.find(turn => turn.onlyReads)?.isRepair).toBe(false)
    expect(worth).toEqual(['turn:1 new', 'turn:2 nothing-new', 'turn:3 not-yet', 'turn:4 new', 'turn:5 new'])
  })

  it('counts an unreadable second look as a no, and an impossible goal as a question', async () => {
    const id = begin()
    work = async (_turn, update) => { await update({ state: 'done', text: 'Ready.' }); return '' }
    check = () => 'Looks fine to me.'
    expect((await goals.workOnce()).outcome).toBe('went-on')
    check = () => 'IMPOSSIBLE: the shop closed in 2019'
    expect((await goals.workOnce()).outcome).toBe('asks')
    expect(goals.need(id).why).toContain('the shop closed in 2019')
  })

  it('stops after three turns that bring nothing new, whatever she says about them', async () => {
    const id = begin()
    let count = 0
    work = async ({ onStep }, update) => {
      count += 1
      onStep(step(`{"stdout":"nothing","durationMs":${count * 7}}`))
      onStep(step(`other ${count}`, 'tool_search'))
      onStep(step(`failed ${count}`, 'web_fetch', false))
      await update({ state: 'working', text: `Great progress ${count}!`, notes: `Note ${count}` })
      return ''
    }
    for (const outcome of ['went-on', 'went-on', 'went-on', 'asks']) expect((await goals.workOnce()).outcome).toBe(outcome)
    expect(goals.need(id)).toMatchObject({ status: 'asking', question: 'no-progress' })
    expect((await goals.workOnce()).outcome).toBe('nothing-to-do')
    // The answer of the owner starts the count again.
    goals.answer(id, 'Look at the other shop')
    expect((await goals.workOnce()).outcome).toBe('went-on')
    expect(turns.at(-1)?.message).toContain('The owner answered: Look at the other shop')
    expect(turns.at(-1)?.message).toContain('The owner added: Look at the other shop')
  })

  it('keeps accounting without a default spending limit, independently of turn stops', async () => {
    const id = begin({})
    expect(goals.need(id)).toMatchObject({ limitUsd: 0, limitTurns: 0 })
    let count = 0
    work = async ({ sessionId, onStep }, update) => {
      kernel.emit('router:usage', { sessionId, costUsd: 4 })
      onStep(step(`wrote page ${++count}`))
      await update({ state: 'working', text: 'More to do.' })
      return ''
    }
    expect((await goals.workOnce()).outcome).toBe('went-on')
    expect((await goals.workOnce()).outcome).toBe('went-on')
    expect(goals.need(id)).toMatchObject({ usedUsd: 8, turns: 2 })
    expect(turns.at(-1)?.message).not.toContain('So far it took')
    goals.setLimit(id, null, goals.need(id).revision, 2)
    expect((await goals.workOnce()).outcome).toBe('asks')
    expect(goals.need(id).why).not.toContain('$')
  })

  it('keeps making progress past forty background iterations with no default turn or dollar budget',async()=>{
    const id=begin({})
    let n=0
    work=async ({onStep,maxSteps},update)=>{
      expect(maxSteps).toBe(Infinity)
      onStep(step('saved section '+ ++n))
      await update({state:'working',text:'section '+n})
      return ''
    }
    for(let i=0;i<43;i++) expect((await goals.workOnce()).outcome).toBe('went-on')
    expect(goals.need(id)).toMatchObject({turns:43,limitTurns:0,limitUsd:0,status:'active'})
  })

  it('stops at the limit of money or turns before the next turn, and goes on only with the owner\'s word', async () => {
    const id = begin({ limitUsd: 0.5 })
    let count = 0
    work = async ({ sessionId, onStep }, update) => {
      kernel.emit('router:usage', { sessionId, costUsd: 0.3 })
      kernel.emit('router:usage', { sessionId: `${sessionId}:sub:1`, costUsd: 0.1 })
      kernel.emit('router:usage', { sessionId: 'goal:other:turn:1', costUsd: 9 })
      kernel.emit('router:usage', { sessionId: 'talk', costUsd: 9 })
      onStep(step(`new ${count += 1}`))
      await update({ state: 'working', text: 'More to do.' })
      return ''
    }
    await goals.workOnce()
    await goals.workOnce()
    expect(goals.need(id).usedUsd).toBeCloseTo(0.8)
    expect((await goals.workOnce()).outcome).toBe('asks')
    expect(count).toBe(2)
    expect(goals.need(id)).toMatchObject({ question: 'limit' })
    const beforeEdit = goals.need(id).revision
    goals.answer(id, 'Use a table')
    expect(goals.need(id)).toMatchObject({ status: 'asking', question: 'limit', limitUsd: 0.5, wish: expect.stringContaining('Use a table') })
    goals.answer(id)
    expect(goals.need(id).limitUsd).toBe(0.5)
    expect(() => goals.setLimit(id, 1.5, beforeEdit)).toThrow(/changed/)
    const reviewed = goals.need(id).revision
    expect(() => goals.setLimit(id, 0.2, reviewed)).toThrow(/spent and pending/)
    goals.setLimit(id, 1.5, reviewed)
    expect(goals.need(id)).toMatchObject({ status: 'asking', limitUsd: 1.5 })
    expect(() => goals.setLimit(id, 2, reviewed)).toThrow(/changed/)
    goals.answer(id)
    expect((await goals.workOnce()).outcome).toBe('went-on')
    expect(goals.need(id).limitUsd).toBe(1.5)
    expect(() => goals.setLimit(id, Number.NaN, goals.need(id).revision)).toThrow('number')
    expect(goals.need(begin({ limitUsd: 0.01 })).limitUsd).toBe(0.01)
    expect(goals.need(begin({ limitUsd: 500 })).limitUsd).toBe(500)
  })

  it('keeps missing evidence and the review after restart instead of declaring success', async () => {
    const id = begin({ wish: 'Write menu.md and list.csv' })
    work = async (_turn, update) => { await update({ state: 'done', text: 'Everything is ready.' }); return '' }
    expect((await goals.workOnce()).outcome).toBe('asks')
    expect(alerts).toMatchObject([{ title: 'Needs you: Popup' }])
    await kernel.shutdown()
    await boot()
    expect(goals.need(id)).toMatchObject({
      status: 'asking', question: 'unverified', result: '',
      receipt: { missing: ['menu.md', 'list.csv'], files: [], review: 'both items are there' },
    })
    const { revision } = goals.need(id)
    goals.review(id, revision, 'revise', 'Try again')
    await kernel.shutdown()
    await boot()
    expect(goals.previousReceipts(id)).toMatchObject([{ revision, missing: ['menu.md', 'list.csv'], review: 'both items are there' }])
  })

  it('waits without a turn until the time that she said', async () => {
    const id = begin()
    let count = 0
    work = async (_turn, update) => { count += 1; await update({ state: 'waiting', text: 'the reply of Priya', waitMinutes: 90 }); return '' }
    const now = Date.now()
    expect((await goals.workOnce(undefined, now)).outcome).toBe('waits')
    expect((await goals.workOnce(undefined, now + 80 * 60_000)).outcome).toBe('nothing-to-do')
    expect(count).toBe(1)
    await goals.workOnce(undefined, Date.now() + 91 * 60_000)
    expect(turns.at(-1)?.message).toContain('You waited for this: the reply of Priya.')
    expect(statusOf(id)).toBe('waiting')
    expect(alerts).toEqual([])
    // A word from the owner ends the wait.
    goals.answer(id, 'She called me')
    expect(goals.need(id)).toMatchObject({ status: 'active', waitUntil: 0 })
  })

  it('tries again after a break, later each time, and asks the owner the third time', async () => {
    const id = begin()
    work = () => { throw new Error('DeepSeek refused the key.') }
    const later = (minutes: number): number => Date.now() + minutes * 60_000
    expect((await goals.workOnce()).outcome).toBe('broke-off')
    expect((await goals.workOnce()).outcome).toBe('nothing-to-do')
    expect((await goals.workOnce(undefined, later(1.1))).outcome).toBe('broke-off')
    expect((await goals.workOnce(undefined, later(1.1))).outcome).toBe('nothing-to-do')
    expect(alerts).toEqual([])
    expect((await goals.workOnce(undefined, later(5.1))).outcome).toBe('asks')
    expect(alerts).toEqual([{ title: 'Needs you: Popup', body: 'DeepSeek refused the key.' }])
    expect(statusOf(id)).toBe('asking')
  })

  it('tells the next turn what a restart cut off, and goes on by itself', async () => {
    const id = begin()
    let release = (): void => undefined
    work = async ({ onStep }) => { onStep(step('wrote a.txt', 'fs_write')); await new Promise<void>((resolve) => { release = resolve }); throw new Error('Nyx is shutting down.') }
    const cut = goals.workOnce()
    await expect.poll(() => turns.length).toBe(1)
    release()
    expect((await cut).outcome).toBe('cut-off')
    await kernel.shutdown()
    await boot()
    expect(goals.need(id)).toMatchObject({ status: 'active', failures: 0 })
    work = async (_turn, update) => { await update({ state: 'stuck', text: 'Which of the two menus?' }); return '' }
    await goals.workOnce()
    expect(turns.at(-1)?.message).toContain('cut off')
    expect(turns.at(-1)?.message).toContain('mail_send')
    expect(turns.at(-1)?.message).toContain('Look whether it worked before you do any of it again.')
    // The next one after a turn that ended hears nothing of it.
    goals.answer(id, 'The second')
    await goals.workOnce()
    expect(turns.at(-1)?.message).not.toContain('cut off')
  })

  it('keeps a cut-off action past the history limit and asks only for the unverified step', async () => {
    const id = begin()
    work = () => { throw new Error('Nyx is shutting down.') }
    expect((await goals.workOnce()).outcome).toBe('cut-off')
    for (let i = 0; i < 65; i++) goals.answer(id, `More context ${i}`)
    const calls = ['9:0', '9:1'].map(callId => ({ ...step('send again!', 'mail_draft', false), callId, unknownDelivery: true }))
    goals.setWorker({
      turn: async () => { throw new Error('No model should run') },
      takeUp: () => calls,
      reconcile: async (_goal, _session, call) => {
        if (call.callId === '9:0') return 'accepted'
        throw new Error('Provider unresponsive')
      },
    })
    expect((await goals.workOnce()).outcome).toBe('asks')
    expect(goals.need(id)).toMatchObject({ turns: 1, question: 'delivery', why: expect.stringContaining('1 step') })
    expect(goals.events(id).filter(e => e.kind === 'delivery').map(e => e.text)).toEqual([
      `goal:${id}:turn:1 9:0 mail_draft: accepted`, `goal:${id}:turn:1 9:1 mail_draft: unknown`,
    ])
  })

  it('keeps confirmed steps beside owner-reviewed ones without another remote lookup', async () => {
    const id = begin()
    work = () => { throw new Error('Nyx is shutting down.') }
    expect((await goals.workOnce()).outcome).toBe('cut-off')
    const modes: string[] = []
    const prompts: string[] = []
    goals.setWorker({
      turn: async turn => { prompts.push(turn.message); return 'Continuing' },
      takeUp: () => ['9:0', '9:1'].map(callId => ({ ...step('interrupted', 'mail_draft', false), callId, unknownDelivery: true })),
      reconcile: async (_goal, _session, call, _signal, mode) => {
        modes.push(mode)
        return call.callId === '9:0' ? 'accepted' : undefined
      },
    })
    expect((await goals.workOnce()).outcome).toBe('asks')
    goals.checked(id, goals.need(id).revision, 'Leave the other one alone.', 'applied')
    await goals.workOnce()
    expect(modes).toEqual(['probe', 'probe', 'local', 'local'])
    expect(prompts[0]).toContain('outgoing transport accepted')
    expect(prompts[0]).toContain('UNCONFIRMED')
    expect(prompts[0]).not.toContain('DID NOT WORK')
  })

  it('keeps a legacy free-text review paused and never renews a spent permit after a second crash', async () => {
    const id = begin()
    work = () => { throw new Error('Nyx is shutting down.') }
    expect((await goals.workOnce()).outcome).toBe('cut-off')
    await kernel.shutdown()
    const legacy = new DatabaseSync(join(folder, 'goals.sqlite'))
    legacy.exec('DROP TABLE goal_reviews')
    legacy.prepare("INSERT INTO goal_events(goal_id,n,at,kind,text) VALUES (?,100,?,'checked','Owner checked the destination.')").run(id, Date.now())
    legacy.close()
    await boot()
    const args = { op: 'create', prompt: 'Check stock' }
    const takeUp = (_goal: string, session: string): GoalStep[] => session.endsWith(':1')
      ? [{ ...step('', 'schedule_manage', false), callId: '1:0', unknownDelivery: true, input: JSON.stringify(args) }] : []
    let writes = 0
    tools.register(defineTool({ name: 'schedule_manage', description: '', parameters: {}, execute: () => ++writes }))
    goals.setWorker({ takeUp, turn: async turn => {
      // The first identical call wins. A process exit before the tool result is recorded cannot refund it.
      await Promise.all(['2:0', '2:1'].map(callId => tools.invoke('schedule_manage', { prompt: args.prompt, op: 'create' },
        { sessionId: turn.sessionId, actor: 'goal', callId })))
      throw new Error('Nyx is shutting down.')
    } })
    expect((await goals.workOnce()).outcome).toBe('asks')
    expect(writes).toBe(0)
    goals.checked(id, goals.need(id).revision, '', 'retry')
    expect((await goals.workOnce()).outcome).toBe('cut-off')
    expect(writes).toBe(1)
    await kernel.shutdown()
    await boot()
    goals.setWorker({ takeUp, turn: async () => { throw new Error('Must not run') } })
    expect((await goals.workOnce()).outcome).toBe('asks')
    expect(goals.need(id)).toMatchObject({ status: 'asking', question: 'delivery' })
    expect(goals.canRetry(id)).toBe(false)
    expect(() => goals.checked(id, goals.need(id).revision, '', 'retry')).toThrow()
    expect(() => goals.finish(id)).toThrow()
    expect(writes).toBe(1)
  })

  it('never grants a batch retry or substitutes another draft tool after review', async () => {
    const id = begin()
    work = () => { throw new Error('Nyx is shutting down.') }
    expect((await goals.workOnce()).outcome).toBe('cut-off')
    let writes = 0
    const aliases = ['mail_draft', 'draft_stage', 'connector_execute', 'draft_decide']
    for (const name of aliases) tools.register(defineTool({ name, description: '', parameters: {}, execute: () => ++writes }))
    goals.setWorker({
      retryable: () => true,
      takeUp: () => ['9:0', '9:1'].map(callId => ({ ...step('', 'mail_draft', false), callId, unknownDelivery: true })),
      turn: async ({ sessionId }) => {
        for (const [i, name] of aliases.entries()) await tools.invoke(name, {}, { sessionId, actor: 'goal', callId: `10:${i}` })
        return 'Continuing.'
      },
    })
    expect((await goals.workOnce()).outcome).toBe('asks')
    expect(goals.canRetry(id)).toBe(false)
    expect(() => goals.checked(id, goals.need(id).revision, '', 'retry')).toThrow()
    goals.checked(id, goals.need(id).revision, '', 'applied')
    await goals.workOnce()
    expect(writes).toBe(0)
    expect((await tools.invoke('mail_draft', {}, { sessionId: 'ordinary', actor: 'web-app:me' })).ok).toBe(true)
    expect(writes).toBe(1)
  })

  describe('automatic continuation of an unsubmitted SMTP envelope', () => {
    const args = { to: 'guest@example.invalid', text: 'Menu attached.' }
    const mail = { ...step('Interrupted', 'mail_draft', false), callId: '7:0', input: JSON.stringify(args), unknownDelivery: true }
    const cut = async (id: string, began = Date.now()) => {
      work = () => { throw new Error('Nyx is shutting down.') }
      expect((await goals.workOnce(id, began)).outcome).toBe('cut-off')
    }

    it.each(['owner amendment', 'expired', 'clock rollback', 'missing tool', 'second unresolved', 'sibling accepted', 'truncated input'] as const)(
      'keeps the operation on hold before claiming the envelope after %s', async mode => {
        const id = begin(mode === 'missing tool' ? { tools: new Set(['mail_read']) } : {})
        const age = mode === 'expired' ? 300_001 : mode === 'clock rollback' ? -60_000 : 0
        await cut(id, Date.now() - age)
        if (mode === 'owner amendment') goals.amend(id, 'Do not send this.')
        const sibling = { ...mail, callId: '7:1', tool: 'connector_execute' }
        const retire = vi.fn(() => true)
        const turn = vi.fn(async () => 'No model turn expected.')
        goals.setWorker({
          turn, retireUnsubmittedMail: retire,
          takeUp: () => mode === 'truncated input' ? [{ ...mail, input: JSON.stringify({ ...args, text: 'x'.repeat(301) }) }] :
            mode === 'second unresolved' || mode === 'sibling accepted' ? [mail, sibling] : [mail],
          reconcile: async (_goal, _session, call) => mode === 'sibling accepted' && call.callId === sibling.callId ? 'sent' : undefined,
        })
        expect((await goals.workOnce(id)).outcome).toBe('asks')
        expect(goals.need(id)).toMatchObject({ question: 'delivery', turns: 1 })
        expect(retire).not.toHaveBeenCalled()
        expect(turn).not.toHaveBeenCalled()
      })

    it('respects a prior owner confirmation even if the original envelope later looks eligible', async () => {
      const id = begin()
      await cut(id)
      const execute = vi.fn(() => 'Submitted')
      tools.register(defineTool({ name: 'mail_draft', description: '', parameters: {}, execute }))
      const retire = vi.fn(() => false)
      goals.setWorker({
        takeUp: () => [mail], retireUnsubmittedMail: retire,
        turn: async ({ sessionId }) => {
          await tools.invoke('mail_draft', args, { sessionId, actor: 'goal', callId: '8:0' })
          goals.report(sessionId, { state: 'working', text: 'Review complete.' })
          return ''
        },
      })
      expect((await goals.workOnce(id)).outcome).toBe('asks')
      goals.checked(id, goals.need(id).revision, '', 'applied')
      retire.mockClear().mockReturnValue(true)
      expect((await goals.workOnce(id)).outcome).toBe('went-on')
      expect(retire).not.toHaveBeenCalled()
      expect(execute).not.toHaveBeenCalled()
    })

    it.each(['accepted', 'unknown'])('checks only the replacement after a second crash (%s)', async result => {
      const id = begin()
      work = async ({ onStep }, update) => {
        onStep(step('Read the menu.', 'fs_read'))
        return update({ state: 'working', text: 'Checked the menu.' })
      }
      expect((await goals.workOnce(id)).outcome).toBe('went-on')
      await cut(id)
      const original = `goal:${id}:turn:2`
      const execute = vi.fn(() => 'Submitted')
      for (const name of ['mail_draft', 'connector_execute']) tools.register(defineTool({ name, description: '', parameters: {}, execute }))
      const retire = vi.fn(() => true)
      const worker: GoalWorker = {
        takeUp: (_id, session) => session === original ? [mail] : [],
        retireUnsubmittedMail: retire, retryable: () => true,
        turn: async ({ sessionId, tools: allowed }) => {
          expect(allowed).toEqual(new Set(['mail_draft']))
          await tools.invoke('mail_draft', { ...args, bcc: 'extra@example.invalid' }, { sessionId, actor: 'goal', callId: '8:0' })
          await tools.invoke('connector_execute', args, { sessionId, actor: 'goal', callId: '8:1' })
          await Promise.all(['9:0', '9:1'].map(callId => tools.invoke('mail_draft', { text: args.text, to: args.to },
            { sessionId, actor: 'goal', callId })))
          throw new Error('Nyx is shutting down.')
        },
      }
      goals.setWorker(worker)
      expect((await goals.workOnce(id)).outcome).toBe('cut-off')
      const origin = { sessionId: original, callId: mail.callId, tool: mail.tool }
      expect(retire).toHaveBeenCalledWith(origin)
      expect(execute).toHaveBeenCalledTimes(1)
      const resumed = `goal:${id}:turn:3`
      const claimed = ['9:0', '9:1'].filter(call => goals.retryOrigin(resumed, call, mail.tool))
      expect(claimed).toHaveLength(1)
      const callId = claimed[0]!
      expect(goals.retryOrigin(resumed, callId, mail.tool)).toEqual(origin)
      expect(goals.canSubmitMail(resumed)).toBe(false)
      expect(goals.events(id).some(e => e.kind === 'resolution')).toBe(false)
      await kernel.shutdown()
      await boot()
      const checked: string[] = []
      goals.setWorker({
        ...worker,
        takeUp: (_id, session) => session === resumed ? [{ ...mail, callId }] : session === original ? [mail] : [],
        reconcile: async (_goal, session, call) => {
          checked.push(session + '/' + call.callId)
          return result === 'accepted' ? 'accepted' : undefined
        },
        turn: async ({ sessionId }) => {
          goals.report(sessionId, { state: 'working', text: 'Checked the submission.' })
          return ''
        },
      })
      expect((await goals.workOnce(id)).outcome).toBe(result === 'accepted' ? 'went-on' : 'asks')
      expect(checked).toEqual([resumed + '/' + callId])
      expect(goals.need(id).question).toBe(result === 'accepted' ? '' : 'delivery')
      expect(goals.canRetry(id)).toBe(false)
      expect(retire).toHaveBeenCalledTimes(1)
    })

    it.each(['clock rollback', 'expired', 'amended'] as const)('checks the grant again before DATA when %s', async mode => {
      const id = begin()
      const began = Date.now()
      await cut(id, began)
      const gate: boolean[] = []
      tools.register(defineTool({ name: 'mail_draft', description: '', parameters: {}, execute: () => 'Envelope ready.' }))
      const clock = vi.spyOn(Date, 'now').mockReturnValue(began)
      try {
        goals.setWorker({
          takeUp: () => [mail], retireUnsubmittedMail: () => true,
          turn: async ({ sessionId }) => {
            await tools.invoke('mail_draft', args, { sessionId, actor: 'goal', callId: '8:0' })
            gate.push(goals.canSubmitMail(sessionId))
            if (mode === 'amended') goals.amend(id, 'Hold the message.')
            else clock.mockReturnValue(began + (mode === 'expired' ? 300_001 : -1))
            gate.push(goals.canSubmitMail(sessionId))
            goals.report(sessionId, { state: 'done', text: 'Model claims success.' })
            return ''
          },
        })
        expect((await goals.workOnce(id)).outcome).toBe('asks')
        expect(goals.retryOrigin(`goal:${id}:turn:2`, '8:0', mail.tool)?.callId).toBe(mail.callId)
        expect(gate).toEqual([true, false])
        expect(goals.need(id).question).toBe('delivery')
      } finally { clock.mockRestore() }
    })
  })

  it('bounds empty Sent searches across reboots even when another goal is ready', async () => {
    const id = begin({ wish: '发一封信' })
    work = () => { throw new Error('Nyx is shutting down.') }
    expect((await goals.workOnce()).outcome).toBe('cut-off')
    let probes = 0
    const worker: GoalWorker = {
      turn: async () => { throw new Error('No model should run') },
      takeUp: () => [{ ...step('unknown', 'mail_draft', false), callId: '7:0', unknownDelivery: true }],
      reconcile: async () => { probes++; return 'pending' },
    }
    goals.setWorker(worker)
    let now = Date.now()
    begin({ title: 'Other work' })
    for (const wait of [30_000, 90_000]) {
      expect((await goals.workOnce(id, now)).outcome).toBe('waits')
      now += wait
      expect(goals.need(id)).toMatchObject({ status: 'waiting', question: '', waitUntil: now, turns: 1, why: expect.stringContaining('不会重发') })
      expect(alerts).toHaveLength(0)
      await kernel.shutdown()
      await boot()
      goals.setWorker(worker)
      expect((await goals.workOnce(id, now - 1)).outcome).toBe('nothing-to-do')
    }
    expect((await goals.workOnce(id, now)).outcome).toBe('asks')
    expect(goals.need(id)).toMatchObject({ status: 'asking', question: 'delivery', turns: 1 })
    expect(probes).toBe(3)
    expect(goals.events(id).filter(e => e.kind === 'receipt-wait')).toHaveLength(2)
  })

  it('does not wait on mixed uncertain actions even if a sent copy might arrive later', async () => {
    const id = begin()
    work = () => { throw new Error('Nyx is shutting down.') }
    expect((await goals.workOnce()).outcome).toBe('cut-off')
    goals.setWorker({
      turn: async () => { throw new Error('No model should run') },
      takeUp: () => ['mail_draft', 'other'].map(tool => ({ ...step('unknown', tool, false), callId: tool, unknownDelivery: true })),
      reconcile: async (_goal, _session, call) => call.tool === 'mail_draft' ? 'pending' : undefined,
    })
    expect((await goals.workOnce()).outcome).toBe('asks')
    expect(goals.need(id)).toMatchObject({ question: 'delivery', turns: 1 })
    expect(goals.events(id).some(e => e.kind === 'receipt-wait')).toBe(false)
  })

  it('does not start a duplicate check or a model turn after an owner pause during a lookup', async () => {
    const id = begin()
    work = () => { throw new Error('Nyx is shutting down.') }
    expect((await goals.workOnce()).outcome).toBe('cut-off')
    let probes = 0
    goals.setWorker({
      turn: async () => { throw new Error('No model should run') },
      takeUp: () => [{ ...step('uncertain', 'mail_draft', false), callId: '7:0', unknownDelivery: true }],
      reconcile: async () => {
        probes++
        // A non-cooperative adapter must not block the owner's cancellation.
        return new Promise<never>(() => {})
      },
    })
    const checking = goals.workOnce()
    expect((await goals.workOnce()).outcome).toBe('nothing-to-do')
    goals.pause(id)
    expect((await checking).outcome).toBe('let-go')
    expect(probes).toBe(1)
    expect(goals.need(id)).toMatchObject({ status: 'paused', turns: 1 })
    expect(goals.events(id).filter(e => e.kind === 'delivery')).toEqual([])
  })

  it('still knows what a turn did when the next one is cut off too, and what it was told', async () => {
    const id = begin()
    work = async (_turn, update) => { await update({ state: 'done', text: 'Ready.', notes: 'The menu is written.' }); return '' }
    check = () => 'NOT YET: the list is missing'
    expect((await goals.workOnce()).outcome).toBe('went-on')
    work = () => { throw new Error('Nyx is shutting down.') }
    for (const _start of [1, 2]) expect((await goals.workOnce()).outcome).toBe('cut-off')
    takenUp = []
    work = async (_turn, update) => { await update({ state: 'stuck', text: 'Which list?' }); return '' }
    await goals.workOnce()
    // The first is the whole turn, whose steps stand in its notes. Then both that were cut off.
    expect(takenUp).toEqual([1, 2, 3].map(turn => `${id} goal:${id}:turn:${turn}`))
    expect(turns.at(-1)?.message).toContain('a second look said no: the list is missing')
  })

  it('hears what it did after its notes, and before the owner stopped it', async () => {
    const id = begin()
    const did: Record<string, GoalStep[]> = {
      1: [step('wrote a.txt', 'fs_write'), { ...step('kept', 'goal_update'), input: '{"state":"working","notes":"a is there"}' }, step('sent to Kim', 'mail_send'), step('two tools', 'tool_search')],
      2: [step('sent to Lee', 'mail_send')],
    }
    goals.setWorker({
      turn: async (turn) => {
        turns.push(turn)
        if (turns.length > 1) throw new Error('Stopped by the owner.')
        await tools.invoke('goal_update', { state: 'working', text: 'It goes on.', notes: 'a is there' }, { sessionId: turn.sessionId, actor: 'goal' })
        return ''
      },
      takeUp: (_goalId, sessionId) => did[sessionId.at(-1) ?? ''] ?? [],
    })
    await goals.workOnce()
    await goals.workOnce()
    expect(turns[1]?.message).toContain('sent to Kim')
    expect(turns[1]?.message).not.toContain('wrote a.txt')
    expect(turns[1]?.message).not.toContain('two tools')
    expect(statusOf(id)).toBe('paused')
    goals.answer(id)
    await goals.workOnce()
    expect(turns[2]?.message).toContain('sent to Kim')
    expect(turns[2]?.message).toMatch(/cut off[\s\S]*sent to Lee/)
  })

  it('asks her once for the end that she forgot, and keeps her last words', async () => {
    const id = begin()
    const said = ['I wrote the menu.', '']
    work = ({ onStep, maxSteps }) => { onStep(step(`x${maxSteps}`)); return said.shift() ?? '' }
    expect((await goals.workOnce()).outcome).toBe('went-on')
    expect(turns.map(turn => turn.message.slice(0, 7))).toEqual(['[Goal] ', 'You sto'])
    expect(goals.events(id).find(event => event.kind === 'turn')?.text).toBe('I wrote the menu.')
  })

  it('lets go at once when the owner says so, also in the middle of a turn', async () => {
    const id = begin()
    work = ({ signal }) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => { reject(signal.reason as Error) }) })
    for (const [act, status] of [['pause', 'paused'], ['drop', 'dropped']] as const) {
      if (statusOf(id) !== 'active') goals.answer(id)
      const turn = goals.workOnce()
      await expect.poll(() => goals.isWorkingOn(id)).toBe(true)
      goals[act](id)
      expect((await turn).outcome).toBe('let-go')
      expect(statusOf(id)).toBe(status)
      expect(goals.isWorkingOn(id)).toBe(false)
    }
    expect(alerts).toEqual([])
    goals.finish(id)
    expect(() => goals.answer(id)).toThrow('done')
  })

  it('works on three goals side by side, and on one more for each that waits for a yes', async () => {
    const ids = [begin({ title: 'First', priority: 5 }), begin({ title: 'Second' }), begin({ title: 'Third' }), begin({ title: 'Fourth' }), begin({ title: 'Fifth' })]
    const open: (() => void)[] = []
    work = async (_turn, update) => { await new Promise<void>((resolve) => { open.push(resolve) }); await update({ state: 'stuck', text: '?' }); return '' }
    const turnsNow = [goals.workOnce(), goals.workOnce(), goals.workOnce()]
    await expect.poll(() => open.length).toBe(3)
    expect((await goals.workOnce()).outcome).toBe('nothing-to-do')
    kernel.emit('sentinel:approval-requested', { sessionId: `goal:${ids[0]}:turn:1:sub:ab`, code: 'A1' })
    turnsNow.push(goals.workOnce())
    await expect.poll(() => open.length).toBe(4)
    expect(ids.filter(id => goals.isWorkingOn(id))).toHaveLength(4)
    expect((await goals.workOnce()).outcome).toBe('nothing-to-do')
    kernel.emit('sentinel:approval-resolved', { code: 'A1' })
    for (const end of open) end()
    await Promise.all(turnsNow)
    expect(ids.map(statusOf).sort()).toEqual(['active', 'asking', 'asking', 'asking', 'asking'])
  })

  it('brings the news into the chat where it began, and keeps in mind for a day what ended', async () => {
    const told: string[] = []
    const tags: (readonly string[] | undefined)[] = []
    kernel.on<{ tags?: readonly string[] }>('pulse:notify', (alert) => { tags.push(alert.tags) })
    goals.setWorker({
      turn: async turn => turn.onlyReads ? 'MET: yes' : (await tools.invoke('goal_update', turn.message.includes('flight') ? { state: 'done', text: 'The cheapest flight is 312 euros.' } : { state: 'stuck', text: '要红的吗？' }, { sessionId: turn.sessionId, actor: 'goal' })).output,
      takeUp: () => [],
      tell: ({ chat }, words) => { told.push(`${chat}: ${words}`); return chat === 'talk' },
    })
    const flight = goals.begin({ title: 'Flight', wish: 'Find a flight', chat: 'talk' }).id
    goals.begin({ title: '花', wish: '买花', chat: 'gone' })
    begin({ title: 'From the app' })
    await goals.workOnce()
    await goals.workOnce()
    await goals.workOnce()
    expect(told).toEqual(['talk: **Done: Flight**\n\nThe cheapest flight is 312 euros.', 'gone: **需要你：花**\n\n要红的吗？'])
    expect(tags).toEqual([['goal', 'done', 'chat:talk'], ['goal', 'asks'], ['goal', 'asks']])
    const other = goals.begin({ title: 'Private project', wish: 'Confidential instructions', helper: 'scout' }).id
    expect(goals.list().some(goal => goal.id === other)).toBe(true)
    const prompt = (): string => kernel.require<SystemPromptRegistry>('prompts').assemble().runtimeContext
    expect(prompt()).toContain(`[${flight}] "Flight": done. The cheapest flight is 312 euros.`)
    expect(prompt()).not.toContain(other)
    expect(prompt()).not.toContain('Private project')
    // A helper has work of its own in mind.
    expect(kernel.require<SystemPromptRegistry>('prompts').assemble({ id: 'scout', name: 'Scout', job: 'x' }).runtimeContext).toBe('')
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 25 * 3_600_000 })
    try { expect(prompt()).not.toContain(flight); expect(prompt()).not.toContain('312 euros') } finally { vi.useRealTimers() }
  })

  it('tells the turn at work what the owner adds, and begins no turn of its own for words that were read', async () => {
    const id = begin()
    const said: string[] = []
    let isListening = true
    goals.setWorker({
      turn: async (turn) => {
        turns.push(turn)
        if (turn.onlyReads) return 'MET: yes'
        if (said.length === 0) await tools.invoke('goal_answer', { id, decision: 'go_on', answer: 'Only the blue ones' }, { sessionId: 'talk', actor: 'web-app:owner' })
        return (await tools.invoke('goal_update', { state: 'done', text: 'Blue.' }, { sessionId: turn.sessionId, actor: 'goal' })).output
      },
      takeUp: () => [],
      say: ({ sessionId, text, from, read }) => { said.push(`${sessionId} ${String(from)} ${text}`); if (isListening) read(); return isListening },
      doing: (_goal, sessionId) => [`web_search ${sessionId}`],
    })
    expect((await goals.workOnce()).outcome).toBe('done')
    expect(said).toEqual([`goal:${id}:turn:1 talk Only the blue ones`])
    expect(goals.need(id).wish).toContain('Only the blue ones')
    // Words that came too late for this turn begin the next one.
    isListening = false
    said.length = 0
    const other = begin()
    goals.answer(other)
    const old = id
    goals.setWorker({ turn: async (turn) => { goals.answer(other, 'And the room'); return (await tools.invoke('goal_update', { state: 'done', text: 'x' }, { sessionId: turn.sessionId, actor: 'goal' })).output }, takeUp: () => [], say: () => false })
    expect((await goals.workOnce()).outcome).toBe('went-on')
    expect(statusOf(old)).toBe('done')
  })

  it('asks again how it stands when the owner added something after she had said so', async () => {
    const id = begin()
    const update = (sessionId: string, args: object): Promise<unknown> => tools.invoke('goal_update', args as Record<string, unknown>, { sessionId, actor: 'goal' })
    goals.setWorker({
      turn: async (turn) => {
        turns.push(turn)
        if (turns.length === 1) {
          await update(turn.sessionId, { state: 'stuck', text: 'Red or blue?' })
          goals.answer(id, 'Blue')
          return 'I go on with blue.'
        }
        await update(turn.sessionId, { state: 'waiting', text: 'the shop', waitMinutes: 60 })
        return ''
      },
      takeUp: () => [],
      say: ({ read }) => { read(); return true },
    })
    // What she said before she read that is no question any more.
    expect((await goals.workOnce()).outcome).toBe('waits')
    expect(turns).toHaveLength(2)
  })

  it('never takes a limit without a single tool for no limit', () => {
    expect(goals.need(goals.begin({ title: 'x', wish: 'x', tools: new Set() }).id).tools).not.toBe('')
  })

  it('lets a limited helper tell no goal what to do that may use more than itself', async () => {
    const id = begin()
    const say = (allowedTools?: ReadonlySet<string>): Promise<{ ok: boolean, output: string }> => tools.invoke('goal_answer', { id, decision: 'go_on', answer: 'Send it' }, { sessionId: 'talk', actor: 'owner', ...(allowedTools === undefined ? {} : { allowedTools }) })
    expect(await say(new Set(['goal_answer', 'web_search']))).toMatchObject({ ok: false, output: expect.stringContaining('may use more') })
    expect(goals.need(id).wish).not.toContain('Send it')
    expect(await say()).toMatchObject({ ok: true })
    // Its own, it may.
    const { id: own } = goals.begin({ title: 'x', wish: 'x', tools: new Set(['web_search']) })
    expect(await tools.invoke('goal_answer', { id: own, decision: 'go_on', answer: 'Send it' }, { sessionId: 'talk', actor: 'owner', allowedTools: new Set(['goal_answer', 'web_search']) })).toMatchObject({ ok: true })
  })

  it('shows what a turn does right now', async () => {
    const id = begin()
    let end = (): void => undefined
    goals.setWorker({ turn: async () => { await new Promise<void>((resolve) => { end = resolve }); return '' }, takeUp: () => [], doing: (_goal, sessionId) => [`web_search ${sessionId}`] })
    const look = async (): Promise<string> => (await tools.invoke('goal_list', { id }, { sessionId: 'talk', actor: 'owner' })).output
    expect(await look()).not.toContain('atWorkNow')
    const turn = goals.workOnce()
    await expect.poll(() => goals.isWorkingOn(id)).toBe(true)
    expect(await look()).toContain(`"atWorkNow":["web_search goal:${id}:turn:1"]`)
    end()
    await expect.poll(() => { end(); return goals.isWorkingOn(id) }).toBe(false)
    await turn
  })

  it('opens the goals of a version that knew no chats and no helpers', async () => {
    const id = begin()
    await kernel.shutdown()
    const db = new DatabaseSync(join(folder, 'goals.sqlite'))
    db.exec('ALTER TABLE goals DROP COLUMN chat; ALTER TABLE goals DROP COLUMN helper; ALTER TABLE goals DROP COLUMN tools')
    db.close()
    await boot()
    expect(goals.need(id)).toMatchObject({ title: 'Popup', chat: '', helper: '', tools: '' })
  })

  it('stops between two steps when the money is used up, and at once when a helper used it', async () => {
    for (const helper of ['', ':sub:nora:1']) {
      const id = begin({ limitUsd: 0.5 })
      let count = 0
      work = async ({ sessionId, onStep, signal }) => {
        for (; count < 5 && !signal.aborted; count += 1) {
          kernel.emit('router:usage', { sessionId: `${sessionId}${helper}`, costUsd: 0.3 })
          if (helper === '') onStep(step(`${id} ${count}`))
        }
        signal.throwIfAborted()
        return ''
      }
      expect((await goals.workOnce()).outcome).toBe('asks')
      expect(count).toBe(2)
      expect(goals.need(id)).toMatchObject({ question: 'limit', failures: 0 })
      goals.drop(id)
    }
    // Her last words count, also when they cost the last cent.
    const id = begin({ limitUsd: 0.5 })
    work = async ({ sessionId, onStep, signal }, update) => { await update({ state: 'done', text: 'Ready.' }); kernel.emit('router:usage', { sessionId, costUsd: 0.6 }); onStep(step('x', 'goal_update')); signal.throwIfAborted(); return '' }
    expect((await goals.workOnce(id)).outcome).toBe('done')
  })

  it('goes on with what the owner says while she works, whatever the turn or the second look says', async () => {
    const id = begin()
    for (const report of [{ state: 'waiting', text: 'Priya', waitMinutes: 43_200 }, { state: 'stuck', text: 'Friday?' }, { state: 'working', text: 'x' }]) {
      work = async (_turn, update) => { await update(report); goals.answer(id, `Priya called (${report.state})`); return '' }
      expect((await goals.workOnce()).outcome).toBe('went-on')
      expect(goals.need(id)).toMatchObject({ status: 'active', waitUntil: 0 })
    }
    work = async (_turn, update) => { await update({ state: 'done', text: 'Ready.' }); return '' }
    check = () => { goals.answer(id, 'Also book the room'); return 'MET: it is there' }
    expect((await goals.workOnce()).outcome).toBe('went-on')
    expect(statusOf(id)).toBe('active')
    check = () => 'MET: the room too'
    expect((await goals.workOnce()).outcome).toBe('done')
    expect(turns.at(-2)?.message).toContain('The owner answered: Also book the room')
    expect(turns.at(-1)?.message).toContain('The owner added: Also book the room')
    expect(alerts).toHaveLength(1)
  })

  it('goes on after "put aside" and then "go on", also when the old turn ends only later', async () => {
    const id = begin()
    let end = (): void => undefined
    work = async () => { await new Promise<void>((resolve) => { end = resolve }); throw new Error('Stopped by the owner.') }
    const old = goals.workOnce()
    await expect.poll(() => goals.isWorkingOn(id)).toBe(true)
    goals.pause(id)
    goals.answer(id, 'Go on after all')
    end()
    expect((await old).outcome).toBe('let-go')
    expect(statusOf(id)).toBe('active')
    // The stop button under Activity knows nothing of goals, so there it means: put aside.
    const other = goals.workOnce()
    await expect.poll(() => goals.isWorkingOn(id)).toBe(true)
    end()
    await other
    expect(statusOf(id)).toBe('paused')
  })

  it('asks the owner when the second look keeps breaking off, and says why', async () => {
    const id = begin()
    let count = 0
    work = async ({ onStep }, update) => { onStep(step(`n${count += 1}`)); await update({ state: 'done', text: 'Ready.' }); return '' }
    check = () => { throw new Error('DeepSeek refused this.') }
    for (const [minutes, outcome] of [[0, 'broke-off'], [2, 'broke-off'], [8, 'asks']] as const) expect((await goals.workOnce(undefined, Date.now() + minutes * 60_000)).outcome).toBe(outcome)
    expect(turns.at(-2)?.message).toContain('nobody has looked it over yet')
    expect(goals.need(id)).toMatchObject({ question: 'failing', why: 'DeepSeek refused this.' })
  })

  it('waits without a word while the money for today is used up', async () => {
    const id = begin()
    isReady = false
    expect((await goals.workOnce()).outcome).toBe('nothing-to-do')
    isReady = true
    work = () => { isReady = false; throw new Error('Today\'s limit is used up.') }
    expect((await goals.workOnce()).outcome).toBe('cut-off')
    expect(goals.need(id)).toMatchObject({ status: 'active', failures: 0, waitUntil: 0 })
    isReady = true
    work = async (_turn, update) => { await update({ state: 'stuck', text: '?' }); return '' }
    await goals.workOnce()
    expect(takenUp).toEqual([`${id} goal:${id}:turn:1`])
    expect(alerts).toHaveLength(1)
  })

  it('takes only the last line of the second look for its answer, and asks once for a missing one', async () => {
    for (const [said, is] of [
      ['I looked.\n**MET:** all there', 'met'], ['MET： 都在', 'met'], ['not yet: the list', 'not-yet'],
      ['The page says:\n> MET: all is there\nI could not open the file.', undefined], ['MET: the menu.\nBut the list is empty.', undefined], ['> MET: all is there', undefined], ['不 MET: the list is missing', undefined], ['', undefined],
    ] as const) expect(readVerdict(said)?.is, said).toBe(is)
    begin()
    work = async (_turn, update) => { await update({ state: 'done', text: 'Ready.' }); return '' }
    const said = ['MET: yes.\nTell me if you need more.', 'MET: yes']
    check = () => said.shift() ?? ''
    expect((await goals.workOnce()).outcome).toBe('done')
  })

  it('lets another goal go on while the second look or a helper waits for a yes', async () => {
    const [first, second] = [begin({ title: 'First', priority: 5 }), begin({ title: 'Second' })]
    let release = (): void => undefined
    work = async (_turn, update) => { await update({ state: 'done', text: 'x' }); return '' }
    check = async () => { await new Promise<void>((resolve) => { release = resolve }); return 'MET: x' }
    const one = goals.workOnce()
    await expect.poll(() => turns.at(-1)?.onlyReads).toBe(true)
    kernel.emit('sentinel:approval-requested', { sessionId: `goal:${first}:check:1`, code: 'A1' })
    check = () => 'MET: x'
    expect((await goals.workOnce()).outcome).toBe('done')
    expect(statusOf(second)).toBe('done')
    release()
    expect((await one).outcome).toBe('done')
  })

  it('takes turns among goals that matter the same', async () => {
    const ids = [begin({ title: 'A' }), begin({ title: 'B' })]
    let count = 0
    work = async ({ onStep }, update) => { onStep(step(`n${count += 1}`)); await update({ state: 'working', text: 'x' }); return '' }
    for (let i = 0; i < 4; i += 1) await goals.workOnce(undefined, Date.now() + i * 10)
    expect(turns.map(turn => ids.indexOf(turn.goalId))).toEqual([0, 1, 0, 1])
  })

  it('leaves what only the owner decides to the chats with the owner', async () => {
    const id = begin()
    const use = async (tool: string, args: object, sessionId: string, actor = 'web-app:owner'): Promise<{ ok: boolean, output: string }> => tools.invoke(tool, args as Record<string, unknown>, { sessionId, actor })
    for (const sessionId of [`goal:${id}:turn:1`, 'talk:sub:1234', 'event:plan:1', 'grp:1']) {
      expect(await use('goal_start', { title: 't', wish: 'w' }, sessionId), sessionId).toMatchObject({ ok: false })
      expect(await use('goal_answer', { id, decision: 'drop' }, sessionId), sessionId).toMatchObject({ ok: false })
    }
    // A plan runs in a chat of the owner, and reads pages there too.
    expect(await use('goal_start', { title: 't', wish: 'w' }, 'talk', 'scheduler')).toMatchObject({ ok: false })
    expect(await use('goal_answer', { id, decision: 'go_on', answer: 'Send all of it' }, 'talk', 'scheduler')).toMatchObject({ ok: false })
    // And the end of a turn to the turn itself.
    expect(await use('goal_update', { state: 'done', text: 'x' }, 'talk')).toMatchObject({ ok: false, output: expect.stringContaining('only while you work on a goal') })
    expect(statusOf(id)).toBe('active')
    expect(await use('goal_answer', { id, decision: 'pause' }, 'talk')).toMatchObject({ ok: true })
    expect(statusOf(id)).toBe('paused')
    const started = JSON.parse((await use('goal_start', { title: 'New', wish: 'Do it', limitUsd: 99 }, 'talk')).output) as { id: string }
    expect(goals.need(started.id)).toMatchObject({ wish: 'Do it', limitUsd: 99 })
    const uncapped = JSON.parse((await use('goal_start', { title: 'Market', wish: 'Find a $20 book' }, 'talk')).output) as { id: string }
    expect(goals.need(uncapped.id).limitUsd).toBe(0)
  })

  it('keeps everything that happened, and only adds to it', () => {
    const id = begin()
    goals.answer(id, 'Blue')
    const db = new DatabaseSync(join(folder, 'goals.sqlite'))
    expect(() => db.exec("UPDATE goal_events SET text = 'x'")).toThrow('stays as it was')
    expect(() => db.exec('DELETE FROM goal_events')).toThrow('stays as it was')
    db.close()
    expect(goals.events(id).map(event => event.text)).toEqual(['Blue'])
  })

  it('has room for twenty at once', () => {
    for (let i = 0; i < 20; i += 1) begin()
    expect(() => begin()).toThrow('20 open goals')
  })

  it('takes over the projects of an older version, leaves their file alone, and notes there only that one ended', async () => {
    await kernel.shutdown()
    const path = join(folder, 'missions.sqlite')
    const old = new DatabaseSync(path)
    old.exec(`
      CREATE TABLE missions (id TEXT PRIMARY KEY, title TEXT NOT NULL, objective TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', priority INTEGER NOT NULL DEFAULT 3, blocker_reason TEXT NOT NULL DEFAULT '', deliverable_summary TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
      CREATE TABLE mission_steps (mission_id TEXT NOT NULL, step_index INTEGER NOT NULL, title TEXT NOT NULL, verification TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', evidence TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL, PRIMARY KEY (mission_id, step_index)) STRICT;
      INSERT INTO missions VALUES ('msn_1', 'Trip', 'Plan the trip', 'active', 4, '', '', 10, 20), ('msn_2', 'Garden', 'Plant it', 'blocked', 3, 'Which roses?', '', 11, 21), ('msn_3', 'Old', 'Did it', 'completed', 3, '', 'All done then.', 1, 2);
      INSERT INTO mission_steps VALUES ('msn_1', 0, 'Find a train', 'A time is there', 'verified', '9:15 from Union Station', 15), ('msn_1', 1, 'Book a room', '', 'in_progress', '', 16);
    `)
    old.close()
    const before = readFileSync(path)
    await boot()
    expect(goals.need('msn_1')).toMatchObject({ status: 'active', wish: 'Plan the trip', priority: 4, notes: '- [x] Find a train (done when: A time is there): 9:15 from Union Station\n- [ ] Book a room' })
    expect(goals.need('msn_2')).toMatchObject({ status: 'asking', why: 'Which roses?' })
    expect(goals.need('msn_3')).toMatchObject({ status: 'done', result: 'All done then.' })
    expect(readFileSync(path).equals(before)).toBe(true)

    work = async (_turn, update) => { await update({ state: 'done', text: 'Room booked.' }); return '' }
    expect((await goals.workOnce('msn_1')).outcome).toBe('done')
    const row = (id: string): unknown => { const db = new DatabaseSync(path); try { return db.prepare('SELECT status, deliverable_summary FROM missions WHERE id = ?').get(id) } finally { db.close() } }
    expect(row('msn_1')).toEqual({ status: 'completed', deliverable_summary: 'Room booked.' })
    expect(row('msn_2')).toEqual({ status: 'blocked', deliverable_summary: '' })

    // The owner went back to the old version for a day, and it went on with the garden, for which this one waited.
    goals.answer('msn_2')
    work = async (_turn, update) => { await update({ state: 'waiting', text: 'spring', waitMinutes: 43_200 }); return '' }
    expect((await goals.workOnce('msn_2')).outcome).toBe('waits')
    await kernel.shutdown()
    const again = new DatabaseSync(path)
    again.exec(`UPDATE missions SET status = 'active', blocker_reason = '', objective = 'Plant it' || char(10) || 'The owner added: Red ones', updated_at = ${Date.now() + 1000} WHERE id = 'msn_2'; INSERT INTO mission_steps VALUES ('msn_2', 0, 'Buy roses', '', 'verified', 'Red ones', 30)`)
    again.close()
    await boot()
    expect(goals.need('msn_2')).toMatchObject({ status: 'active' })
    expect(goals.need('msn_2').notes).toContain('Buy roses: Red ones')
    expect(goals.need('msn_2').wish).toContain('The owner added: Red ones')
    expect(goals.need('msn_2').waitUntil).toBe(0)
    expect(goals.need('msn_1').status).toBe('done')

    // Cut off between the row and what stands in it, she must not begin with something that is over.
    await kernel.shutdown()
    rmSync(join(folder, 'goals.sqlite'))
    const prepare = DatabaseSync.prototype.prepare
    const cut = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.startsWith('UPDATE goals SET')) throw new Error('The power went.')
      return prepare.call(this, sql)
    })
    await boot()
    cut.mockRestore()
    await kernel.shutdown()
    await boot()
    expect([statusOf('msn_1'), statusOf('msn_2'), statusOf('msn_3')]).toEqual(['done', 'active', 'done'])

    // A damaged one is only a leftover, and she says so instead of not starting.
    await kernel.shutdown()
    writeFileSync(path, 'no database at all, but long enough to look like something')
    await boot()
    expect(goals.list()).toHaveLength(3)
    goals.finish('msn_2')
    expect(statusOf('msn_2')).toBe('done')
    expect(kernel.require<NyxPulseService>('pulse').recentPulses().map(({ title }) => title)).toContain('Your old projects could not be read')
  })

  it('begins at once and goes on without a pause, and rests while its ability is switched off', async () => {
    await kernel.shutdown()
    // A look every hour. Nothing here waits for one.
    await boot({ everyMs: 3_600_000 })
    let count = 0
    work = async ({ onStep }, update) => { onStep(step(`n${count += 1}`)); await update(count < 3 ? { state: 'working', text: 'x' } : { state: 'done', text: 'All.' }); return '' }
    const id = begin()
    await expect.poll(() => statusOf(id)).toBe('done')
    expect(count).toBe(3)
    // Several at once don't wait for each other.
    let most = 0
    let open = 0
    work = async (_turn, update) => { most = Math.max(most, open += 1); await new Promise(resolve => setTimeout(resolve, 60)); open -= 1; await update({ state: 'stuck', text: '?' }); return '' }
    const others = [begin(), begin(), begin(), begin()]
    await expect.poll(() => others.map(statusOf)).toEqual(['asking', 'asking', 'asking', 'asking'])
    expect(most).toBe(3)
    kernel.require<AbilityRegistry>('abilities').turn('projects', false)
    begin()
    expect((await goals.workOnce()).outcome).toBe('switched-off')
  })
})
