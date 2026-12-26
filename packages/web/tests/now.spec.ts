import type { NyxAgentService, NyxGoalsService, RunRecord } from '@nyx-os/agent'
import { describe, expect, it } from 'vitest'
import { t } from '../app/js/i18n.js'
import { currentWork } from '../src/now.ts'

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
