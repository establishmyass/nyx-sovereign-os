import type { NyxAgentService, NyxGoalsService, RunRecord } from '@nyx-os/agent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '../app/js/i18n.js'
import { nowStrip } from '../app/js/now.js'
import { currentWork, type CurrentWork } from '../src/now.ts'

// Only the server and browser surfaces are simulated. Keep the actual strip's
// refresh, conditional controls and handoff to the existing review form.
type Action = { tag: string, label: string, click: () => Promise<void> }
const ui = vi.hoisted(() => ({
  home: { now: [] as CurrentWork[], helpers: [] }, events: new Map<string, () => void>(),
  call: vi.fn(), reload: vi.fn(), tell: vi.fn(), toast: vi.fn(), buzz: vi.fn(),
  items: [] as (string | Action)[],
}))
vi.mock('../app/js/api.js', () => ({ call: ui.call }))
vi.mock('../app/js/activity.js', () => ({ runTitle: (text: string) => text }))
vi.mock('../app/js/chats.js', () => ({ home: ui.home, loadHome: ui.reload, botSession: () => 'app-main', helperOf: vi.fn() }))
vi.mock('../app/js/face.js', () => ({ face: vi.fn() }))
vi.mock('../app/js/goals.js', () => ({ tellGoal: ui.tell }))
vi.mock('../app/js/live.js', () => ({ on: (name: string, fn: () => void) => {
  ui.events.set(name, fn)
  return () => ui.events.delete(name)
} }))
vi.mock('../app/js/dom.js', () => ({
  h: (tag: string, props: Record<string, unknown>, ...children: unknown[]) => {
    if (tag === 'div.waits-card.now-strip') return { replaceChildren: (...items: unknown[]) => { ui.items = items.flat(Infinity) as typeof ui.items } }
    if (tag === 'button.small') return [{ tag, label: props['aria-label'], click: props.onclick }, ...children]
    return children
  },
  iconButton: (tag: string, label: string, click: Action['click']) => ({ tag, label, click }),
  toast: ui.toast, buzz: ui.buzz, icon: vi.fn(), say: vi.fn(),
}))

const run = (id: string, sessionId: string, title: string, status: RunRecord['status'] = 'running', toolCalls = 0): RunRecord =>
  ({ id, sessionId, title, status, toolCalls, parentId: '', actor: 'owner', durable: true, steps: 0, error: '', createdAt: 0, updatedAt: 0, endedAt: 0 })
const agent = { listSessions: () => [{ id: 'app-1', title: 'The garden' }] } as unknown as NyxAgentService
const goal = (id: string, status: string, notes = ''): object => ({ id, title: `Goal ${id}`, status, notes })
const goals = (...all: object[]): NyxGoalsService => ({ list: () => all, isWorkingOn: (id: string) => id === 'open' }) as unknown as NyxGoalsService

it('calls work without words a task, in both languages', () => { expect(t('A task', 'zh')).not.toBe('A task') })

describe('what she works on right now', () => {
  it('is nothing when nothing runs, also with goals that wait, rest or are over', () => {
    expect(currentWork(agent, undefined, [])).toEqual([])
    expect(currentWork(agent, goals(goal('a', 'waiting'), goal('b', 'paused'), goal('c', 'done'), goal('d', 'dropped')), [])).toEqual([])
  })

  it('shows goals with how far they are, and what waits for the owner first', () => {
    const work = currentWork(agent, goals(goal('soon', 'active'), goal('open', 'active', '- [x] Menu\n- [ ] Permit\n* [X] List\nno [x] mark'), goal('stuck', 'asking')), [])
    expect(work.map(({ id, state, done, of }) => [id, state, done, of])).toEqual([['stuck', 'asks', 0, 0], ['open', 'works', 2, 3], ['soon', 'soon', 0, 0]])
  })

  it('counts the runs of a goal and of its helpers as the goal, with their open question', () => {
    const work = currentWork(agent, goals(goal('open', 'active')), [run('r1', 'goal:open:1', '[Goal] "x", turn 1', 'running', 2), run('r2', 'goal:open:1:sub:abcd', 'Look it up', 'waiting', 3)])
    expect(work).toMatchObject([{ kind: 'goal', state: 'asks', steps: 5 }])
  })

  it('counts the question of a helper once, where it comes from', () => {
    const work = currentWork(agent, undefined, [run('chat', 'app-1', 'Hi', 'waiting'), run('one-task', 'app-1:sub:12345678', 'Compare the prices', 'waiting')])
    expect(work.map(({ id, state }) => [id, state])).toEqual([['one-task', 'asks'], ['chat', 'works']])
  })

  it('names a helper\'s work by its task, and never by the lines around it', () => {
    const titles = ['[Handoff hop 1 from scout]\n\nContext:\nWe are in Hue.\n\nTask:\nFind a shop', `[Handoff hop 1]\n\nContext:\n${'long '.repeat(40)}`.slice(0, 200)]
      .map(title => currentWork(agent, undefined, [run('r', 'app-1:sub:coach:12345678', title)])[0]?.title)
    expect(titles).toEqual(['Find a shop', ''])
  })

  it('knows a helper, a plan and a chat, and where each of them is shown', () => {
    const work = currentWork(agent, undefined, [
      run('one-task', 'app-1:sub:12345678', 'Compare the prices', 'running', 4),
      run('lasting', 'app-1:sub:coach:12345678', '[Handoff hop 1]\n\nTask:\nPlan my runs'),
      run('its-chat', 'app-with-coach--abc', 'Hello', 'queued'),
      run('plan', 'app-plan-1', '[Scheduled Task] You planned "Brief" with the owner for 8:00: Write it'),
      run('chat', 'app-1', 'Hi', 'running'),
    ])
    expect(work.map(({ id, kind, title, chat, helper, state }) => [id, kind, title, chat, helper, state])).toEqual([
      ['one-task', 'helper', 'Compare the prices', 'app-1', '', 'works'],
      ['lasting', 'helper', 'Plan my runs', 'app-1', 'coach', 'works'],
      ['plan', 'plan', '[Scheduled Task] You planned "Brief" with the owner for 8:00: Write it', 'app-plan-1', '', 'works'],
      ['chat', 'chat', 'The garden', 'app-1', '', 'works'],
      ['its-chat', 'helper', 'Hello', 'app-with-coach--abc', 'coach', 'soon'],
    ])
  })
})

describe('interrupted work on the home strip', () => {
  const pending = { id: 'a', revision: 1, status: 'asking', question: 'delivery' }
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const actions = () => ui.items.filter((item): item is Action => !!item && typeof item === 'object')
  let strip: ReturnType<typeof nowStrip>
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('document', { activeElement: null, cookie: '' })
    vi.stubGlobal('localStorage', { getItem: () => null })
    ui.home.now = currentWork(agent, goals(goal('a', 'asking')), [])
    strip = nowStrip()
  })
  afterEach(() => { strip.close(); vi.unstubAllGlobals() })

  it.each(['en', 'zh'])('shows the pause and opens the current review without approving (%s)', async lang => {
    vi.stubGlobal('localStorage', { getItem: (key: string) => key === 'nyx.lang' ? lang : null })
    const latest = { ...pending, revision: 3, canRetry: false }
    ui.call.mockResolvedValueOnce({ goals: [pending] }).mockResolvedValueOnce({ goals: [latest] })
    strip.show()
    expect(actions()).toEqual([])
    await settle()
    strip.show()
    expect(ui.items).toContainEqual(expect.stringContaining(lang === 'zh' ? '已暂停，等待核对' : 'Paused for review'))
    expect(actions().map(item => item.tag)).toEqual(['button.small'])
    const review = actions()[0]!
    expect(review.label).toContain(lang === 'zh' ? '核对' : 'Review')
    await review.click()
    expect(ui.tell).toHaveBeenCalledWith(latest, 'checked')
    expect(ui.call.mock.calls).toEqual([['/api/goals'], ['/api/goals']])
    expect(ui.toast).not.toHaveBeenCalled()
  })

  it('keeps ordinary controls and reports a concurrent receipt hold instead of promising a pause', async () => {
    ui.call.mockResolvedValueOnce({ goals: [{ ...pending, question: 'stuck' }] }).mockResolvedValueOnce(pending)
    strip.show()
    await settle()
    expect(actions().map(item => item.tag)).toEqual(['edit', 'stop'])
    await actions()[1]!.click()
    expect(ui.call).toHaveBeenLastCalledWith('/api/activity/goal', { id: 'a', decision: 'pause' })
    expect(ui.toast.mock.calls).toEqual([['Paused for review']])
    expect(ui.buzz).not.toHaveBeenCalled()
    expect(ui.reload).toHaveBeenCalledOnce()
    expect(ui.tell).not.toHaveBeenCalled()
  })

  it('ignores stale lookups and does not reopen a review settled on another device', async () => {
    const stale = Promise.withResolvers<unknown>()
    ui.call.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ goals: [pending] }).mockResolvedValueOnce({ goals: [] })
    strip.show()
    ui.events.get('goals:changed')!()
    strip.show()
    await settle()
    stale.resolve({ goals: [{ ...pending, question: 'stuck' }] })
    await settle()
    expect(actions().map(item => item.tag)).toEqual(['button.small'])
    await actions()[0]!.click()
    expect(ui.tell).not.toHaveBeenCalled()
    expect(ui.reload).toHaveBeenCalledOnce()
  })

  it('does not load goal details for running work, and confirms an actual pause', async () => {
    ui.home.now = currentWork(agent, goals(goal('open', 'active')), [])
    ui.call.mockResolvedValueOnce({ status: 'paused', question: '' })
    strip.show()
    expect(ui.call).not.toHaveBeenCalled()
    await actions().find(item => item.tag === 'stop')!.click()
    expect(ui.toast).toHaveBeenCalledWith('Put aside. You find it under Activity.')
  })

  it('waits for a successful lookup before presenting controls after a failed read', async () => {
    ui.call.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ goals: [pending] })
    strip.show()
    await settle()
    expect(actions()).toEqual([])
    strip.show()
    await settle()
    expect(actions().map(item => item.tag)).toEqual(['button.small'])
    expect(ui.call.mock.calls).toEqual([['/api/goals'], ['/api/goals']])
  })

  it('does not claim a run stopped if the server reports otherwise', async () => {
    ui.home.now = currentWork(agent, undefined, [run('a', 'app-1', 'The garden')])
    ui.call.mockResolvedValueOnce({ stopped: false })
    strip.show()
    await actions().find(item => item.tag === 'stop')!.click()
    expect(ui.call).toHaveBeenCalledWith('/api/runs/stop', { runId: 'a' })
    expect(ui.toast).not.toHaveBeenCalled()
    expect(ui.buzz).not.toHaveBeenCalled()
    expect(ui.reload).toHaveBeenCalledOnce()
  })
})
