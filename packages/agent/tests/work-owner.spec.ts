import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NyxKernel, Slot, ToolRegistry } from '@nyx-os/kernel'
import type { PageReader, SearchMaker } from '@nyx-os/slots'
import { LocalWorkspace } from '@nyx-os/workspace'
import { NyxGoalsService } from '../src/goals/index.ts'
import { AgentSessionStore } from '../src/session-store.ts'
import { SourceBook } from '../src/sources.ts'
import { createCoreWeapons } from '../src/weapons/core-weapons.ts'

const main = { sessionId: 'app-main', actor: 'web-app:owner' }
const ledger = { sessionId: 'app-with-ledger--main', actor: 'web-app:owner' }
const editor = { ...main, helperId: 'editor' }
const handoff = { sessionId: 'app-with-ledger--main:sub:editor:abcdef01', actor: 'teammate:editor', helperId: 'editor' }
const plan = { op: 'create', prompt: 'Private weekly review', intervalMinutes: 60 }
const task = { title: 'Monthly statement', wish: 'Close the book', files: ['finance.dat'], notes: 'Private ledger' }

describe('bot ownership of background work', () => {
  let kernel: NyxKernel
  let tools: ToolRegistry
  let goals: NyxGoalsService
  let store: AgentSessionStore
  const startPlan = vi.fn(() => true)

  beforeEach(async () => {
    kernel = new NyxKernel()
    tools = new ToolRegistry(kernel)
    kernel.provide('tools', tools)
    goals = await kernel.mount(new NyxGoalsService())
    store = new AgentSessionStore()
    startPlan.mockClear()
    const schedule = createCoreWeapons({
      workspace: new LocalWorkspace({ root: tmpdir() }), getSessionStore: () => store,
      ownerTimeZone: () => 'UTC', hasMail: () => false, startPlan, sources: new SourceBook(),
      web: { search: new Slot<SearchMaker>({ id: 'search', secret: () => undefined }), reader: new Slot<PageReader>({ id: 'reader', secret: () => undefined }) },
    }).find(tool => tool.name === 'schedule_manage')!
    tools.register(schedule)
  })
  afterEach(async () => {
    await kernel.shutdown()
    store.close()
  })

  it('protects all fields and all decisions even when the caller knows the goal id', async () => {
    const result = await tools.invoke('goal_start', { ...task, helperId: 'editor' }, ledger)
    expect(result.ok).toBe(true)
    const [goal] = goals.list()
    expect(goal?.helper).toBe('ledger')
    const id = goal!.id
    const own = await tools.invoke('goal_list', { id }, { ...main, helperId: 'ledger' })
    expect(own.output).toContain(task.notes)
    expect(own.output).toContain(task.files[0])
    for (const viewer of [main, editor, handoff]) {
      expect(JSON.parse((await tools.invoke('goal_list', { helperId: 'ledger' }, viewer)).output)).toEqual({ goals: [] })
      const absent = await tools.invoke('goal_list', { id: 'absent' }, viewer)
      expect(absent.ok).toBe(false)
      expect(await tools.invoke('goal_list', { id }, viewer)).toEqual(absent)
      for (const decision of ['pause', 'drop', 'done', 'add', 'go_on']) {
        expect((await tools.invoke('goal_answer', { id, decision, answer: 'Switch projects' }, viewer)).ok).toBe(false)
      }
    }
    expect(goals.need(id)).toEqual(goal)
    expect((await tools.invoke('goal_answer', { id, decision: 'pause' }, ledger)).ok).toBe(true)
    expect(goals.need(id).status).toBe('paused')
  })

  it('assigns @mentions and delegated work to the executing bot while preserving the owner view', async () => {
    const direct = goals.begin({ title: 'Owner', wish: 'Main only' })
    const named = await tools.invoke('goal_start', task, editor)
    expect(named.ok).toBe(true)
    const delegated = goals.begin({ title: 'Editorial', wish: 'Delegated task', chat: ledger.sessionId, helper: 'editor' })
    expect(goals.list()).toHaveLength(3)
    for (const viewer of [editor, handoff, { ...handoff, actor: 'subagent', sessionId: handoff.sessionId + ':sub:11112222' }]) {
      const { goals: own } = JSON.parse((await tools.invoke('goal_list', {}, viewer)).output)
      expect(own).toHaveLength(2)
      expect(own).toContainEqual(expect.objectContaining({ id: delegated.id }))
      expect(own).toContainEqual(expect.objectContaining({ title: task.title }))
      expect((await tools.invoke('goal_list', { id: direct.id }, viewer)).ok).toBe(false)
    }
    expect((await tools.invoke('goal_list', { id: delegated.id }, ledger)).ok).toBe(false)
    expect((await tools.invoke('goal_list', { id: direct.id }, main)).ok).toBe(true)
  })

  it('applies identical ownership to plan listing, edits, execution, toggles and removal', async () => {
    const old = store.scheduleTask({ sessionId: ledger.sessionId, prompt: 'Legacy ledger' })
    const direct = store.scheduleTask({ sessionId: main.sessionId, prompt: 'Main schedule' })
    const made = await tools.invoke('schedule_manage', { ...plan, helperId: 'ledger' }, handoff)
    expect(made.ok).toBe(true)
    const id = JSON.parse(made.output).id
    const all = store.listScheduledTasks()
    expect(all).toContainEqual(expect.objectContaining({ id, helperId: 'editor', sessionId: expect.stringMatching(/^job:/) }))
    for (const [viewer, mine] of [[ledger, old.id], [main, direct.id], [editor, id], [handoff, id]] as const) {
      const list = await tools.invoke('schedule_manage', { op: 'list' }, viewer)
      expect(JSON.parse(list.output).plans).toEqual([expect.objectContaining({ id: mine })])
      for (const other of all.filter(record => record.id !== mine)) {
        for (const op of ['update', 'pause', 'resume', 'run', 'delete']) {
          const attempt = await tools.invoke('schedule_manage', { op, id: other.id, prompt: 'Changed' }, viewer)
          expect(attempt.ok).toBe(false)
          expect(attempt.output).toContain('no such plan')
        }
      }
    }
    expect(store.listScheduledTasks()).toEqual(all)
    expect(startPlan).not.toHaveBeenCalled()
    expect((await tools.invoke('schedule_manage', { op: 'run', id }, editor)).ok).toBe(true)
    expect(startPlan).toHaveBeenCalledWith(id)
    expect((await tools.invoke('schedule_manage', { op: 'delete', id }, editor)).ok).toBe(true)
    expect(store.listScheduledTasks()).toHaveLength(2)
  })

  it('rejects ambiguous runtime identities before reading or writing anything', async () => {
    for (const viewer of [{ ...ledger, helperId: 'editor' }, { ...handoff, actor: 'teammate:ledger' }, { ...main, sessionId: 'app-with-malformed' }, { ...main, helperId: '' }]) {
      expect((await tools.invoke('goal_start', task, viewer)).ok).toBe(false)
      expect((await tools.invoke('goal_list', {}, viewer)).ok).toBe(false)
      expect((await tools.invoke('schedule_manage', plan, viewer)).ok).toBe(false)
      expect((await tools.invoke('schedule_manage', { op: 'list' }, viewer)).ok).toBe(false)
    }
    expect(goals.list()).toEqual([])
    expect(store.listScheduledTasks()).toEqual([])
  })
})
