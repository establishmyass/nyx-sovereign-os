import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { reaches } from '../src/chat-search.ts'
import { AgentSessionStore } from '../src/session-store.ts'

function chat(): { store: AgentSessionStore, say: (sessionId: string, content: string, more?: object) => number } {
  const store = new AgentSessionStore()
  return { store, say: (sessionId, content, more = {}) => { store.ensureSession({ id: sessionId }); return store.appendMessage(sessionId, { role: 'user', content, ...more }).id } }
}

describe('finding what was said', () => {
  it('brings the message that fits best first, and doesn\'t look for filler words', () => {
    const { store, say } = chat()
    for (let i = 0; i < 40; i += 1) say('s', `The weather is nice for the walk number ${i}`)
    say('s', 'I like it when it is spring')
    const price = say('s', 'The roofer wrote: the price for the new roof is 8,450')
    for (let i = 0; i < 40; i += 1) say('s', `And the dog is in the garden ${i}`)
    expect(store.searchMessages('what was the price for the roof?').map(({ messageId }) => messageId)).toEqual([price])
    // No message holds all of the words. The one with most of them comes first, and not the oldest one.
    say('s', 'Spring is here')
    expect(store.searchMessages('the price of the roof in spring')[0]?.messageId).toBe(price)
    // Only filler words are better than nothing.
    expect(store.searchMessages('is the').length).toBe(15)
    expect(store.searchMessages('?!')).toEqual([])
  })

  it('finds Chinese words inside of a sentence', () => {
    const { store, say } = chat()
    say('s', '今天天气很好')
    const roof = say('s', '师傅说新屋顶的价格是八千四百五十元，下周开始')
    say('s', '价格不重要')
    expect(store.searchMessages('屋顶价格')[0]).toMatchObject({ messageId: roof, snippet: expect.stringContaining('[屋顶]的价格') })
  })

  it('ranks a bilingual match before newer Chinese hits and returns it only once', () => {
    const { store, say } = chat()
    const both = say('s', 'Astra 部署成功')
    const other = say('s', '其他部署进行中')
    const guide = say('s', '部署指南')
    expect(store.searchMessages('Astra 部署', 1)).toEqual([{ sessionId: 's', messageId: both, snippet: 'Astra [部署]成功' }])
    expect(store.searchMessages('Astra 部署').map(hit => hit.messageId)).toEqual([both, guide, other])
    expect(store.searchMessages('部署').map(hit => hit.messageId)).toEqual([guide, other, both])
    store.close()
  })

  it('ranks all words plus Chinese before partial matches without repeating messages', () => {
    const { store, say } = chat()
    const success = say('s', 'Astra Linux 部署成功')
    const draft = say('s', 'Astra 部署草稿')
    const guide = say('s', 'Linux 部署指南')
    const query = 'Astra Linux 部署'
    expect(store.searchMessages(query, 1)).toEqual([{ sessionId: 's', messageId: success, snippet: 'Astra Linux [部署]成功' }])
    expect(store.searchMessages(query).map(hit => hit.messageId)).toEqual([success, guide, draft])

    const signs = say('s', '部署说明')
    const words = say('s', 'Astra Linux')
    expect(store.searchMessages(query).map(hit => hit.messageId)).toEqual([success, guide, draft, signs, words])
    store.close()
  })

  it('ranks complete bilingual matches within an exact bot chat only', () => {
    const { store, say } = chat()
    const bot = 'app-with-scout--main'
    const scope = { chats: false, work: [], exact: [bot] }
    const query = 'Astra Linux 部署'
    const complete = say(bot, 'Astra Linux 部署成功')
    const partial = say(bot, 'Astra 部署草稿')
    say('app-with-scout--other', 'Astra Linux 部署指南')
    say('app-1', 'Astra Linux 部署完成')
    expect(store.searchMessages(query, 1, scope).map(hit => hit.messageId)).toEqual([complete])
    expect(store.searchMessages(query, 15, scope).map(hit => hit.messageId)).toEqual([complete, partial])
    store.close()
  })

  it('finds a bilingual hit beyond both single-script limits after exclusions', () => {
    const { store, say } = chat()
    const both = say('s', 'Astra finished the production rollout 部署成功')
    for (let i = 0; i < 100; i += 1) {
      say('s', 'Astra')
      say('s', '部署指南')
    }
    say('s', 'Astral 部署')
    say('goal:hidden', 'Astra 部署')
    for (const toolName of ['memory_recall', 'session_recall']) say('s', 'Astra 部署', { role: 'tool', toolName })
    const asked = say('s', 'Astra 部署')
    const reach = { chats: true, work: [], asked }
    expect(store.searchMessages('部署 astra', 1, reach).map(hit => hit.messageId)).toEqual([both])
    store.close()
  })

  it('looks into goals, plans and helpers only from the work that they belong to', () => {
    const { store, say } = chat()
    const goal = 'goal_0a1b2c3d-0000-4000-8000-000000000001'
    say('app-1', 'Start it')
    store.appendMessage('app-1', { role: 'tool', toolCallId: 'c', toolName: 'goal_start', content: JSON.stringify({ id: goal }) })
    store.appendMessage('app-1', { role: 'tool', toolCallId: 'd', toolName: 'schedule_manage', content: JSON.stringify({ id: 'tsk_0a1b2c3d' }) })
    const sessions = { turn: `goal:${goal}:turn:1`, helper: 'app-1:sub:abc', plan: 'job:tsk_0a1b2c3d', other: 'goal:goal_other:turn:1' }
    const ids = Object.fromEntries(Object.entries(sessions).map(([name, id]) => [name, say(id, 'The orchid costs 40')]))
    const found = (from: string, onlyOwn = false): number[] => store.searchMessages('orchid', 15, store.reachOf(from, onlyOwn)).map(({ messageId }) => messageId).sort((a, b) => a - b)
    expect(found('app-1')).toEqual([ids.turn, ids.helper, ids.plan])
    expect(found('app-2')).toEqual([])
    expect(found(`goal:${goal}:turn:2`)).toEqual([ids.turn])
    expect(store.searchMessages('orchid')).toEqual([])
    // Somebody who may use only some tools reads neither the owner's chats nor the chat that it works for.
    const helper = store.reachOf('app-1:sub:abc', true)
    expect(reaches(helper, 'app-1:sub:abc')).toBe(true)
    expect(reaches(helper, 'app-1')).toBe(false)
    expect(reaches(store.reachOf('app-1:sub:abc', false), 'app-1')).toBe(true)
  })

  it('keeps named handoff internals and derived plans out of direct, CJK and full text recall', () => {
    const { store, say } = chat()
    const child = 'app-main:sub:editor:abcde123'
    const delegated = 'goal_0a1b2c3d-0000-4000-8000-000000000004'
    const sibling = 'app-main:sub:deafbeef'
    const own = 'app-with-ledger--main'
    const plan = store.scheduleTask({ sessionId: 'job:fe012345', helperId: 'editor', prompt: 'Confidential' })
    const marker = 'Orchid 兰花'
    const request = say('app-main', marker + ' request')
    const answer = store.appendMessage('app-main', { role: 'tool', toolName: 'teammate_handoff', content: marker + ' answer' }).id
    const delivery = store.appendMessage('app-main', { role: 'assistant', content: marker + ' delivered', helperId: 'editor', fromWork: delegated }).id
    const anonymous = say(sibling + ':sub:aaaabbbb', marker + ' anonymous')
    say(child, marker + ' private')
    say(child + ':sub:abcdef12', marker + ' private steps')
    say(sibling + ':sub:editor:abcdef12', marker + ' private handoff')
    store.appendMessage(child, { role: 'tool', toolName: 'schedule_manage', content: JSON.stringify({ id: plan.id }) })
    store.appendMessage('app-main', { role: 'tool', toolName: 'goal_start', helperId: 'editor', content: JSON.stringify({ id: delegated }) })
    const hidden = [child, child + ':sub:abcdef12', sibling + ':sub:editor:abcdef12', 'goal:' + delegated + ':turn:1', 'job:' + plan.id, plan.sessionId, 'event:' + plan.id + ':120']
    for (const session of hidden.slice(3)) say(session, marker + ' private work')
    const privateChat = say(own, marker + ' bot')
    const helper = say(own + ':sub:aaaa1111', marker + ' own helper')
    say(own + ':sub:editor:11111111', marker + ' another bot')
    say('app-main', 'Search for earlier work')
    say(own, 'Which?')
    const main = store.reachOf('app-main', false)
    for (const id of hidden) expect(reaches(main, id), id).toBe(false)
    const ledger = store.reachOf(own, true)
    for (const q of ['orchid', '兰花', 'orchid 兰花']) {
      const found = (reach?: typeof main) => store.searchMessages(q, 50, reach).map(hit => hit.messageId).sort((a, b) => a - b)
      expect(found(main)).toEqual([request, answer, delivery, anonymous])
      expect(found(ledger)).toEqual([privateChat, helper])
      expect(found()).toEqual([request, answer, delivery, privateChat])
    }
    store.close()
  })

  it('knows a plan that she made for a goal by its chat, and takes none from a list for her own', () => {
    const { store, say } = chat()
    const goal = 'goal_0a1b2c3d-0000-4000-8000-000000000001'
    const mine = store.scheduleTask({ sessionId: 'job:0a1b2c3d', prompt: 'Look at the orchids' })
    const other = store.scheduleTask({ sessionId: 'job:ffffffff', prompt: 'Read the mail' })
    say(`goal:${goal}:turn:1`, 'Go on')
    const bring = (content: object): void => { store.appendMessage(`goal:${goal}:turn:1`, { role: 'tool', toolCallId: 'c', toolName: 'schedule_manage', content: JSON.stringify(content) }) }
    bring({ id: mine.id, title: '', prompt: 'Look at the orchids' })
    bring({ plans: [{ id: mine.id }, { id: other.id }] })
    // The handoff reply remains here, but not the recipient’s internal goal turns.
    store.appendMessage(`goal:${goal}:turn:1`, { role: 'tool', toolCallId: 'd', toolName: 'teammate_handoff', content: JSON.stringify({ started: true, id: 'goal_0a1b2c3d-0000-4000-8000-000000000002', note: 'It goes on.' }) })
    expect(reaches(store.reachOf(`goal:${goal}:check:1`, true), 'goal:goal_0a1b2c3d-0000-4000-8000-000000000002:turn:1')).toBe(false)
    const reach = store.reachOf(`goal:${goal}:check:1`, true)
    expect(['job:0a1b2c3d', `job:${mine.id}`, 'job:ffffffff', `job:${other.id}`].map(id => reaches(reach, id))).toEqual([true, true, false, false])
  })
})

describe('notes on parts of a conversation', () => {
  const note = (from: number, upTo: number, text = 'x') => ({ from, upTo, parts: [[from, upTo] as const], text })

  it('go beside each other, and leave every message where it is', () => {
    const { store, say } = chat()
    for (let i = 0; i < 10; i += 1) say('s', `m${i}`)
    store.notes.put('s', note(3, 4))
    store.notes.put('s', note(1, 2))
    store.notes.put('other', note(5, 6))
    expect(store.notes.list('s').map(({ from }) => from)).toEqual([1, 3])
    expect(store.listStanding('s').map(({ id }) => id)).toEqual([5, 6, 7, 8, 9, 10])
    store.notes.put('s', { ...note(1, 5, 'All of it'), sourceKinds: [] })
    // An empty source list means she checked the whole range. Older notes have no provenance at all.
    expect(store.notes.list('s')).toEqual([{ ...note(1, 5, 'All of it'), contextRefs: [], sourceKinds: [] }])
    expect(store.listMessages('s')).toHaveLength(10)
  })

  it('go away together with the messages that the owner takes back, and hold back what they cover', () => {
    const { store, say } = chat()
    say('s', 'first'); const last = say('s', 'second')
    for (let i = 0; i < 4; i += 1) store.appendMessage('s', { role: 'assistant', content: `a${i}` })
    store.notes.put('s', note(last + 1, last + 2))
    expect(store.takeBackFrom('s', last)).toHaveLength(5)
    expect(store.notes.list('s')).toEqual([])
    const again = say('s', 'third')
    store.notes.put('s', note(1, again))
    expect(store.takeBackFrom('s', again)).toBeUndefined()
  })

  it('take over the one note of an earlier version, once', () => {
    const folder = mkdtempSync(join(tmpdir(), 'nyx-notes-'))
    const path = join(folder, 'agent.sqlite')
    const before = new AgentSessionStore(path)
    before.ensureSession({ id: 'x' }); before.appendMessage('x', { role: 'user', content: 'elsewhere' })
    before.ensureSession({ id: 's' })
    for (let i = 0; i < 6; i += 1) before.appendMessage('s', { role: i % 2 === 0 ? 'user' : 'assistant', content: `m${i}` })
    before.close()
    const db = new DatabaseSync(path)
    db.exec("DROP TABLE context_notes; DROP TABLE context_short; INSERT INTO conversation_notes VALUES ('s', 5, 'The code word is marigold.', 1), ('empty', 3, 'Of a chat without messages', 1)")
    db.close()
    for (let start = 0; start < 2; start += 1) {
      const store = new AgentSessionStore(path)
      expect(store.notes.list('s')).toEqual([note(2, 5, 'The code word is marigold.')])
      expect(store.notes.list('empty')).toEqual([])
      expect(store.listStanding('s').map(({ id }) => id)).toEqual([6, 7])
      store.close()
    }
    rmSync(folder, { recursive: true, force: true })
  })
})
