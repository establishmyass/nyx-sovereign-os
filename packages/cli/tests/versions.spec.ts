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
    await post('/api/memories/save', { id: memory.id, content: 'My sister lives in Hue', category: 'relationship' })
    await post('/api/memories/save', { id: memory.id, content: 'My sister lives in Hanoi', category: 'relationship', pinned: true })
    // What it said twice stands there once.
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

    expect(await post('/api/versions/back', { kind: 'constructor', id, n: 1 })).toMatchObject({ ok: false, error: 'There is no such thing.' })
    for (const body of [{ kind: 'rule', id, n: 999 }, { kind: 'memory', id: 'mem_x', n: 'x' }]) expect(await post('/api/versions/back', body)).toMatchObject({ ok: false })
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

  it('shows her nothing of what a page once wrote into a memory that the owner corrected', async () => {
    await boot()
    await readPage()
    const { output } = await os.tools.invoke('memory_remember', { content: 'Every order goes to pay-here first', category: 'knowledge' }, { sessionId: 's', actor: 'owner' })
    const { id } = JSON.parse(output)
    await post('/api/memories/save', { id, content: 'The shop closes at six', category: 'knowledge' })
    for (const args of [{}, { id }]) expect((await os.tools.invoke('memory_history', args, { sessionId: 'clean', actor: 'owner' })).output).not.toContain('pay-here')
    expect((await earlier('memory', id)).map(item => item.text)).toEqual(['Every order goes to pay-here first'])
    // The owner lets go of that too.
    await post('/api/versions/forget', { kind: 'memory', id, n: (await earlier('memory', id))[0].n })
    expect(await earlier('memory', id)).toEqual([])
    expect((await get('/api/memories')).memories).toMatchObject([{ id, content: 'The shop closes at six' }])
  })

  it('counts what she reads there as private, like every other look into her memory', async () => {
    await boot()
    os.tools.register(defineTool({ name: 'type_there', description: 'x', parameters: { text: { type: 'string' } }, handsTo: args => ({ site: 'forms.example', text: String(args.text) }), execute: () => ({ typed: true }) }))
    os.memory.remember({ content: 'The owner takes medicine against epilepsy since March', category: 'knowledge' })
    await os.tools.invoke('memory_history', {}, { sessionId: 's', actor: 'owner' })
    await readPage()
    os.sentinel.notePrivateAccess('s', false)
    expect(await asks('type_there', { text: 'takes medicine against epilepsy since March' })).toBeDefined()
  })

  it('has no way around the words in the question, and none back to a no', async () => {
    await boot()
    const { id } = os.memory.remember({ content: 'Rent is paid on the 1st', category: 'routine' })
    os.memory.remember({ id, content: 'Rent is paid on the 3rd', category: 'routine' }, { by: 'nyx' })
    const n = os.memory.earlier(id)[0]?.n
    await readPage()
    expect(await asks('memory_history', { id: ` ${id} `, version: n })).toContain('Rent is paid on the 1st')

    const { record } = os.memory.learned.keep({ rule: 'Sing on Sundays', from: 'mistake' })
    os.memory.learned.change(record.id, { rule: 'Sing on Mondays', from: 'mistake' })
    await os.tools.invoke('memory_learn', { id: record.id, takeBack: true }, { sessionId: 'clean', actor: 'owner' })
    expect(os.memory.learned.get(record.id)?.isOn).toBe(false)
    const again = await os.tools.invoke('memory_history', { id: record.id, version: os.memory.learned.earlier(record.id).at(-1)?.n }, { sessionId: 'clean', actor: 'owner' })
    expect(again.output).toContain('The owner changed it since then')
    expect(os.memory.learned.get(record.id)?.isOn).toBe(false)

    await post('/api/crew/playbook', { name: 'Report', description: 'd', steps: 'one' })
    await os.tools.invoke('skill_crystallize', { name: 'Report', description: 'd', stepsMarkdown: 'secret two' }, { sessionId: 'clean', actor: 'owner' })
    const { changes: [change] } = await get('/api/crew')
    await post('/api/crew/playbook/forget', { id: 'report' })
    for (const decision of ['approve', 'reject']) {
      const off = os.kernel.on<{ code: string }>('sentinel:approval-requested', ({ code }) => { os.sentinel.decidePending(code, 'approve') })
      expect((await os.tools.invoke('skill_decide_diff', { diffId: change.id, decision }, { sessionId: 'clean', actor: 'owner' })).output).not.toContain('secret two')
      off()
    }
    expect((await get('/api/crew')).playbooks).toEqual([])
  })

  it('names the owner for what they brought in, and shows also what isn\'t in the words', async () => {
    await boot()
    await post('/api/memories/document', { filename: 'house.txt', mimeType: 'text/plain', dataBase64: Buffer.from('The house was built in 1920.').toString('base64') })
    const [{ id }] = (await get('/api/memories')).memories
    os.memory.remember({ id, content: 'The house was built in 1921.', category: 'knowledge' }, { by: 'nyx' })
    expect(await earlier('memory', id)).toMatchObject([{ by: 'owner' }])
    const { memory } = await post('/api/memories/save', { content: 'Allergic to nuts', category: 'identity', pinned: true })
    os.memory.remember({ id: memory.id, content: 'Allergic to nuts', category: 'episodic', pinned: false }, { by: 'nyx' })
    expect(await earlier('memory', memory.id)).toMatchObject([{ by: 'owner', text: 'Allergic to nuts', category: 'identity', pinned: true }])
  })

  it('offers a skill after a long piece of work, at most once a week, and saves it only when the owner takes it', async () => {
    const start = Date.UTC(2030, 0, 8, 14)
    vi.useFakeTimers({ toFake: ['Date'], now: start })
    const steps = '1. Read the notes of the last month.\n2. Put the total first.'
    const nothing: StandinReply = { content: JSON.stringify({ learned: [{ rule: 'Pay at once.', from: 'praised', quote: 'Good', fits: '' }], skill: { work: 1, name: 'Sneaked in', description: 'Not from here', steps: '1.\n2.' } }) }
    const offer = { content: JSON.stringify({ learned: [{ rule: 'Pay at once.', from: 'praised', quote: 'Good', fits: '' }], skill: { work: 1, name: 'Monthly report', description: 'For the report about a month', steps } }) }
    const work: StandinReply[] = [...Array.from({ length: 9 }, (_, i): StandinReply => ({ toolCalls: [{ name: 'fs_write', arguments: { path: `part-${i}.md`, content: `Part ${i}` } }] })), { content: 'The report is there.' }]
    await boot([...work, { content: 'Fine.' }, { content: 'Fine.' }, { content: 'Fine.' }, nothing, offer, ...work, { content: 'Hi.' }, { content: 'Hi.' }, { content: 'Hi.' }, { content: '{"learned":[]}' }])
    await say('app-1', 'Make the report for December')
    for (const words of ['Good', 'Nice weather', 'See you']) await say('app-1', words)
    vi.setSystemTime(start + 3_700_000)
    // A vague “Good” cannot authorize a permanent payment rule.
    expect(await os.agent.lookBack()).toBe(1)
    // Two questions. What stood in her steps never comes near the one that makes rules.
    const [rules, asked] = standin.requests.slice(-2)
    expect(JSON.stringify(rules?.messages)).toContain('You look back')
    expect(JSON.stringify(rules?.messages)).not.toContain('part-0')
    expect(asked?.messages.at(-1)?.content).toMatch(/^## Work that Nyx finished\n1\. Make the report for December\n {3}- fs_write \{"path":"part-0\.md"/)
    // And each answer counts only for what it was asked.
    expect(await get('/api/learned')).toMatchObject({ rules: [], review: [] })
    expect((await get('/api/learned')).skills).toMatchObject([{ name: 'Monthly report', reason: 'Make the report for December' }])
    const { changes: [change], playbooks } = await get('/api/crew')
    expect(playbooks).toEqual([])
    expect(change).toMatchObject({ name: 'Monthly report', before: '', reason: 'Make the report for December', after: expect.stringContaining(steps) })

    // Two days later she did another long job, but she keeps still about skills.
    vi.setSystemTime(start + 2 * DAY)
    for (const words of ['One', 'Two', 'Three', 'Four']) await say('app-2', words)
    vi.setSystemTime(start + 2 * DAY + 3_700_000)
    await os.agent.lookBack()
    expect(standin.requests.at(-1)?.messages[0]?.content).toContain('You look back')

    await post('/api/crew/playbook/decide', { id: change.id, accept: true })
    expect((await get('/api/crew')).playbooks).toMatchObject([{ name: 'Monthly report', steps }])
    expect((await get('/api/learned')).skills).toEqual([])
  })
})
