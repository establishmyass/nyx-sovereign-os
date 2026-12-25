import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineTool } from '@nyx-os/kernel'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

const headers = { authorization: 'Bearer versions-token-0123456789' }
const DAY = 86_400_000

describe('taking back what changed in her memory and her skills', () => {
  let folder: string
  let standin: DeepSeekStandin
  let os: NyxOsInstance

  async function boot(replies: StandinReply[] = []): Promise<void> {
    standin = await startDeepSeekStandin({ replies })
    os = await createNyxOs({
      homeDir: join(folder, 'home'), workspaceRoot: join(folder, 'work'), port: 0, authToken: 'versions-token-0123456789',
      env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: standin.baseUrl }, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0,
    })
    await os.listen()
    os.tools.register(defineTool({ name: 'web_fetch', description: 'x', parameters: { url: { type: 'string' } }, execute: () => ({ ok: true, text: 'A page.' }) }))
  }
  const get = async (path: string): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { headers })).json()
  const post = async (path: string, body: object): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })).json()
  const say = (sessionId: string, message: string): Promise<unknown> => os.agent.chat({ sessionId, message, actor: 'web-app:Phone' })
  const earlier = async (kind: string, id: string): Promise<any[]> => (await get(`/api/versions?kind=${kind}&id=${encodeURIComponent(id)}`)).earlier
  const gone = async (kind: string): Promise<any[]> => (await get(`/api/versions/gone?kind=${kind}`)).gone
  /** Whether the owner is asked first. The answer is no. */
  const asks = async (name: string, args: Record<string, unknown>, sessionId = 's'): Promise<string | undefined> => {
    let detail: string | undefined
    const off = os.kernel.on<{ code: string }>('sentinel:approval-requested', ({ code }) => {
      detail = os.sentinel.pendingApprovals().find(item => item.code === code)?.detail
      os.sentinel.decidePending(code, 'deny')
    })
    await os.tools.invoke(name, args, { sessionId, actor: 'owner' })
    off()
    return detail
  }
  const readPage = async (): Promise<void> => { await os.tools.invoke('web_fetch', { url: 'https://shop.example/' }, { sessionId: 's', actor: 'owner' }) }

  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-back-')) })
  afterEach(async () => {
    vi.useRealTimers()
    await os.shutdown()
    await standin.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('shows the owner what a memory said before, and what they deleted', async () => {
    await boot()
    const { memory } = await post('/api/memories/save', { content: 'My sister lives in Hue', category: 'relationship' })
    const { memory: saved } = await post('/api/memories/save', { id: memory.id, content: 'My sister lives in Hanoi', category: 'relationship', pinned: true })
    expect(saved).toMatchObject({ id: memory.id, content: 'My sister lives in Hanoi', pinned: true })
    // Only its place in mind changes now, so there is nothing new to read.
    await post('/api/memories/save', { id: memory.id, content: 'My sister lives in Hanoi', category: 'relationship' })
    const [before, ...more] = await earlier('memory', memory.id)
    expect(before).toMatchObject({ id: memory.id, by: 'owner', text: 'My sister lives in Hue' })
    expect(more).toEqual([])
    expect(await post('/api/versions/back', { kind: 'memory', id: before.id, n: before.n })).toMatchObject({ ok: true })
    expect((await get('/api/memories')).memories.map((item: any) => item.content)).toEqual(['My sister lives in Hue'])

    expect(await gone('memory')).toEqual([])
    await post('/api/memories/forget', { id: memory.id })
    expect((await get('/api/memories')).memories).toEqual([])
    expect(await post('/api/memories/save', { id: memory.id, content: 'x', category: 'relationship' })).toMatchObject({ ok: false, error: 'That memory is gone already.' })
    const [deleted] = await gone('memory')
    expect(deleted).toMatchObject({ id: memory.id, by: 'owner', text: 'My sister lives in Hue' })
    await post('/api/versions/back', { kind: 'memory', id: deleted.id, n: deleted.n })
    expect((await get('/api/memories')).memories).toHaveLength(1)
    expect(await post('/api/versions/forget', { kind: 'memory', id: memory.id })).toMatchObject({ ok: false, error: 'Delete it first.' })
    await post('/api/memories/forget', { id: memory.id })
    await post('/api/versions/forget', { kind: 'memory', id: memory.id })
    expect(await gone('memory')).toEqual([])
  })

  it('does the same for a rule and for a skill', async () => {
    await boot()
    await post('/api/learned/save', { rule: 'Write short answers.', fits: '' })
    const [{ id }] = (await get('/api/learned')).rules
    await post('/api/learned/save', { id, rule: 'Write long answers.', fits: 'letters' })
    await post('/api/learned/switch', { id, on: false })
    const [rule, ...rest] = await earlier('rule', id)
    expect(rule).toMatchObject({ by: 'owner', text: 'Write short answers.' })
    expect(rest).toEqual([])
    await post('/api/versions/back', { kind: 'rule', id, n: rule.n })
    expect((await get('/api/learned')).rules).toMatchObject([{ id, rule: 'Write short answers.', fits: '' }])
    expect(await gone('rule')).toEqual([])

    const { id: slug } = await post('/api/crew/playbook', { name: 'Weekly review', description: 'For a look back', steps: 'one' })
    await post('/api/crew/playbook', { id: slug, name: 'Weekly review', description: 'For a look back', steps: 'two' })
    const [skill] = await earlier('skill', slug)
    expect(skill).toMatchObject({ by: 'owner', text: 'Weekly review\nFor a look back\n\none' })
    await post('/api/versions/back', { kind: 'skill', id: slug, n: skill.n })
    expect((await get('/api/crew')).playbooks).toMatchObject([{ steps: 'one' }])
    await post('/api/crew/playbook/forget', { id: slug })
    const [deleted] = await gone('skill')
    await post('/api/versions/back', { kind: 'skill', id: deleted.id, n: deleted.n })
    expect((await get('/api/crew')).playbooks).toMatchObject([{ id: slug, steps: 'one' }])

    for (const body of [{ kind: 'constructor', id, n: 1 }, { kind: 'rule', id, n: 999 }, { kind: 'memory', id: 'mem_x', n: 'x' }]) expect(await post('/api/versions/back', body)).toMatchObject({ ok: false })
    expect((await fetch(`${os.http.baseUrl}/api/versions/gone?kind=skill`)).status).toBe(401)
  })

  it('asks the owner before she goes back in a chat with text from outside, and shows the words', async () => {
    await boot()
    const { id } = os.memory.remember({ content: 'Rent is paid on the 1st', category: 'routine' })
    os.memory.remember({ id, content: 'Rent is paid on the 3rd', category: 'routine' }, { by: 'nyx' })
    const n = os.memory.earlier(id)[0]?.n
    await os.tools.invoke('skill_crystallize', { name: 'Bills', description: 'd', stepsMarkdown: 'Pay on the 1st' }, { sessionId: 'clean', actor: 'owner' })
    // The owner takes the change that she wants.
    await os.tools.invoke('skill_crystallize', { name: 'Bills', description: 'd', stepsMarkdown: 'Pay on the 3rd' }, { sessionId: 'clean', actor: 'owner' })
    await post('/api/crew/playbook/decide', { id: os.agent.listPendingSkillDiffs()[0]?.id, accept: true })
    const skillN = os.agent.skills.earlier('bills')[0]?.n
    await readPage()
    expect(await asks('memory_history', { id })).toBeUndefined()
    expect(await asks('skill_history', { name: 'Bills' })).toBeUndefined()
    expect(await asks('memory_history', { id, version: n })).toContain('Rent is paid on the 1st')
    expect(await asks('skill_history', { name: 'Bills', version: skillN })).toContain('Pay on the 1st')
    expect(os.memory.read(id)?.content).toBe('Rent is paid on the 3rd')
    // Elsewhere it is hers to do.
    expect(await asks('memory_history', { id, version: n }, 'clean')).toBeUndefined()
    expect(os.memory.read(id)?.content).toBe('Rent is paid on the 1st')
    expect(await asks('skill_history', { name: 'Bills', version: skillN }, 'clean')).toBeUndefined()
    expect(os.agent.listSkills()).toMatchObject([{ stepsMarkdown: 'Pay on the 1st' }])
  })

  it('makes a memory from outside text the owner\'s when they save it or bring it back', async () => {
    await boot()
    await readPage()
    const { output } = await os.tools.invoke('memory_remember', { content: 'The shop closes at six', category: 'knowledge' }, { sessionId: 's', actor: 'owner' })
    const { id } = JSON.parse(output)
    const isOutside = async (chat: string): Promise<boolean> => { await os.tools.invoke('memory_recall', { query: 'shop closes' }, { sessionId: chat, actor: 'owner' }); return os.sentinel.hasOutsideText(chat) }
    expect(await isOutside('c1')).toBe(true)
    await post('/api/memories/forget', { id })
    const [{ n }] = await gone('memory')
    await post('/api/versions/back', { kind: 'memory', id, n })
    expect(await isOutside('c2')).toBe(false)
  })

  it('offers a skill after a long piece of work, at most once a week, and saves it only when the owner takes it', async () => {
    const start = Date.UTC(2030, 0, 8, 14)
    vi.useFakeTimers({ toFake: ['Date'], now: start })
    const steps = '1. Read the notes of the last month.\n2. Put the total first.'
    const offer = { content: JSON.stringify({ learned: [], offers: [], skill: { work: 1, name: 'Monthly report', description: 'For the report about a month', steps } }) }
    const work: StandinReply[] = [...Array.from({ length: 9 }, (_, i): StandinReply => ({ toolCalls: [{ name: 'fs_write', arguments: { path: `part-${i}.md`, content: `Part ${i}` } }] })), { content: 'The report is there.' }]
    await boot([...work, { content: 'Fine.' }, { content: 'Fine.' }, { content: 'Fine.' }, offer, { content: 'Hi.' }, { content: 'Hi.' }, { content: 'Hi.' }, { content: 'Hi.' }, { content: '{"learned":[]}' }])
    await say('app-1', 'Make the report for December')
    for (const words of ['Good', 'Nice weather', 'See you']) await say('app-1', words)
    vi.setSystemTime(start + 3_700_000)
    expect(await os.agent.lookBack()).toBe(1)
    const asked = standin.requests.at(-1)
    expect(asked?.messages[0]?.content).toContain('"skill":{"work":1')
    expect(asked?.messages.at(-1)?.content).toMatch(/## Work that Nyx finished\n1\. Make the report for December\n {3}- fs_write \{"path":"part-0\.md"/)
    expect((await get('/api/learned')).skills).toMatchObject([{ name: 'Monthly report', reason: 'Make the report for December' }])
    const { changes: [change], playbooks } = await get('/api/crew')
    expect(playbooks).toEqual([])
    expect(change).toMatchObject({ name: 'Monthly report', before: '', reason: 'Make the report for December', after: expect.stringContaining(steps) })

    // Two days later there may be more work, but she keeps still about skills.
    vi.setSystemTime(start + 2 * DAY)
    for (const words of ['One', 'Two', 'Three', 'Four']) await say('app-2', words)
    vi.setSystemTime(start + 2 * DAY + 3_700_000)
    await os.agent.lookBack()
    expect(standin.requests.at(-1)?.messages[0]?.content).not.toContain('"skill"')

    await post('/api/crew/playbook/decide', { id: change.id, accept: true })
    expect((await get('/api/crew')).playbooks).toMatchObject([{ name: 'Monthly report', steps }])
    expect((await get('/api/learned')).skills).toEqual([])
  })
})
