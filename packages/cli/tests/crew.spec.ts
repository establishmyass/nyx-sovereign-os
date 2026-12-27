import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startDeepSeekStandin, type DeepSeekStandin } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

describe('playbooks and helpers', () => {
  let folder: string
  let standin: DeepSeekStandin
  let os: NyxOsInstance

  const headers = { authorization: 'Bearer app-token-0123456789' }
  const get = async (path: string): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { headers })).json()
  const post = async (path: string, body: object = {}): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })).json()
  const talk = async (sessionId: string, text: string): Promise<any> => {
    const { runId } = await post('/api/messages', { sessionId, text })
    for (let i = 0; i < 400; i += 1) {
      const run = (await get(`/api/runs?sessionId=${sessionId}`)).runs.find((item: any) => item.id === runId)
      if (run?.status === 'done' || run?.status === 'failed') return run
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    throw new Error('No end.')
  }
  const sent = (): any => standin.requests.at(-1)
  const system = (): string => String(sent()?.messages[0]?.content)

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-crew-'))
    standin = await startDeepSeekStandin({ replies: () => ({ content: 'Okay.' }) })
    os = await createNyxOs({ homeDir: join(folder, 'home'), workspaceRoot: join(folder, 'work'), port: 0, authToken: 'app-token-0123456789', env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: standin.baseUrl }, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0 })
    await os.listen()
  })
  afterEach(async () => {
    await os.shutdown()
    await standin.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('follows a playbook of the owner, and knows about the others', async () => {
    const { id } = await post('/api/crew/playbook', { name: 'Đi chợ', description: 'How I shop for food', steps: '1. Look into the fridge first.' })
    await post('/api/crew/playbook', { name: '買い物', description: 'Something else', steps: 'x' })
    await post('/api/crew/playbook', { name: '旅行', description: 'Trips', steps: 'y' })
    expect((await get('/api/crew')).playbooks).toHaveLength(3)
    await talk('app-1', 'Hello')
    await talk('app-1', 'Help me, we need to đi chợ')
    // Its steps stand beside the message, so what stands above the conversation stays the same.
    const before = system()
    const asked = (): string => String(sent().messages.findLast((message: any) => message.role === 'user').content)
    expect(before).not.toContain('Look into the fridge first')
    expect(before).toContain('- 旅行: Trips')
    expect(before).toContain('- Đi chợ: How I shop for food')
    expect(asked()).toMatch(/đi chợ\n\n\[What you know already.*\]\n## Skills that may fit this message\n.*\n### Đi chợ\n1\. Look into the fridge first\.$/)
    await talk('app-1', 'Tell me a joke')
    expect(system()).toBe(before)
    expect(asked()).not.toContain('Skills that may fit')
    await talk('app-1', 'Another đi chợ')
    expect(asked()).toContain('Its steps stand with an earlier message')
    expect(asked()).not.toContain('Look into the fridge first')

    // Another name keeps it one playbook.
    await post('/api/crew/playbook', { id, name: 'Shopping', description: 'a\n---\nb', steps: 'z' })
    const { playbooks } = await get('/api/crew')
    expect(playbooks).toHaveLength(3)
    expect(playbooks.find((item: any) => item.id === id)).toEqual({ id, name: 'Shopping', description: 'a --- b', steps: 'z' })
    expect((await post('/api/crew/playbook', { name: 'shopping', steps: 'q' })).ok).toBe(false)
    expect((await post('/api/crew/playbook', { name: 'Empty', steps: ' ' })).ok).toBe(false)
    expect((await post('/api/crew/playbook/forget', { id: '../../state' })).removed).toBe(false)
    expect((await post('/api/crew/playbook/forget', { id })).removed).toBe(true)
  })

  it('lets the owner decide about a change that she wants', async () => {
    await post('/api/crew/playbook', { name: 'Report', description: 'd', steps: 'Old way' })
    const save = (steps: string): Promise<unknown> => os.tools.invoke('skill_crystallize', { name: 'Report', description: 'd', stepsMarkdown: steps }, { sessionId: 's', actor: 'owner' })
    await save('New way')
    const { changes: [change], playbooks: [before] } = await get('/api/crew')
    // Every call of the tool is hers, whoever the conversation is with.
    expect(before.steps).toBe('Old way')
    expect(change.after).toContain('New way')
    await post('/api/crew/playbook/decide', { id: change.id, accept: true })
    expect((await get('/api/crew')).playbooks[0].steps).toBe('New way')
    expect((await get('/api/crew')).changes).toEqual([])
  })

  it('lets nothing take the place of something else that only looks the same', async () => {
    const names = async (): Promise<string[]> => { const crew = await get('/api/crew'); return [...crew.playbooks, ...crew.helpers].map((item: any) => `${item.name}: ${item.steps ?? item.job}`).sort() }
    for (const [name, job] of [['Ân', 'one'], ['An', 'two']]) await post('/api/crew/helper', { name, job, budget: 1, reach: 'web' })
    const manage = async (args: object): Promise<string> => (await os.tools.invoke('teammate_manage', args as Record<string, unknown>, { sessionId: 's', actor: 'owner' })).output
    expect(await manage({ op: 'create', name: 'an', personaPrompt: 'three' })).toContain('already')
    const { helpers } = await get('/api/crew')
    // What she doesn't name stays.
    await manage({ op: 'update', id: helpers.find((helper: any) => helper.name === 'An').id, dailyBudgetUsd: 2 })
    expect(await names()).toEqual(['An: two', 'Ân: one'])

    const { id } = await post('/api/crew/playbook', { name: 'Old name', steps: 'a' })
    await post('/api/crew/playbook', { id, name: 'New name', steps: 'a' })
    expect((await post('/api/crew/playbook', { name: 'Old name', steps: 'b' })).id).not.toBe(id)
    // She wrote her change for a text that the owner has changed since.
    await os.tools.invoke('skill_crystallize', { name: 'New name', description: '', stepsMarkdown: 'hers' }, { sessionId: 's', actor: 'nyx' })
    await post('/api/crew/playbook', { id, name: 'New name', steps: 'mine' })
    const { changes: [change] } = await get('/api/crew')
    expect((await post('/api/crew/playbook/decide', { id: change.id, accept: true })).error).toContain('changed after')
    expect(await names()).toEqual(['An: two', 'New name: mine', 'Old name: b', 'Ân: one'])
    await post('/api/crew/playbook/decide', { id: change.id, accept: false })
    expect((await get('/api/crew')).changes).toEqual([])
  })

  it('reads a playbook from another assistant into the form', async () => {
    const read = await post('/api/crew/playbook/read', { file: '---\r\nname: "pdf-forms"\r\ndescription: >-\r\n  Fill in forms.\r\n  Use it for PDF files.\r\nlicense: MIT\r\n---\r\n\r\n# Forms\r\nDo this.' })
    expect(read).toMatchObject({ name: 'pdf-forms', description: 'Fill in forms. Use it for PDF files.', steps: '# Forms\r\nDo this.' })
    expect((await get('/api/crew')).playbooks).toEqual([])
  })

  it('lets the owner choose how well a helper thinks, and keeps the model of one from before', async () => {
    const roles = (): Record<string, string> => Object.fromEntries(os.agent.listTeammates().map(({ name, role }) => [name, role]))
    os.agent.upsertTeammate({ id: 'old', name: 'Scout', role: 'researcher', personaPrompt: 'You look things up.' })
    os.agent.upsertTeammate({ id: 'older', name: 'Smith', role: 'coder', personaPrompt: 'You write code.' })
    const { helpers } = await get('/api/crew')
    expect(helpers.map((helper: any) => [helper.name, helper.thinks])).toEqual([['Scout', 'strong'], ['Smith', 'usual']])
    await post('/api/crew/helper', { id: 'old', name: 'Scout', job: 'You look things up.', thinks: 'strong', budget: 2, reach: 'web' })
    await post('/api/crew/helper', { id: 'older', name: 'Smith', job: 'You write code.', thinks: 'strong', budget: 1 })
    expect(roles()).toEqual({ Scout: 'researcher', Smith: 'architect' })
    await post('/api/crew/helper', { id: 'old', name: 'Scout', job: 'You look things up.', thinks: 'usual', budget: 2, reach: 'web' })
    await os.tools.invoke('teammate_manage', { op: 'create', name: 'Ada', personaPrompt: 'You add.' }, { sessionId: 's', actor: 'owner' })
    expect(roles()).toEqual({ Ada: 'companion', Scout: 'companion', Smith: 'architect' })
    const { output } = await os.tools.invoke('teammate_manage', { op: 'list' }, { sessionId: 's', actor: 'owner' })
    expect(output).toContain('"thinks":"usual"')
    expect(output).not.toContain('companion')
  })

  it('gives a helper a job, a chat, its own reach and its own limit', async () => {
    const { id } = await post('/api/crew/helper', { name: 'Coach', job: 'Help me run more.', reach: 'web', budget: '0.5' })
    expect((await get('/api/crew')).helpers).toMatchObject([{ id, name: 'Coach', job: 'Help me run more.', reach: 'web', budget: 0.5, spent: 0 }])
    expect((await get(`/api/conversation?sessionId=app-with-${id}--abc`)).helper).toBe('Coach')
    expect((await talk(`app-with-${id}--abc`, 'Hello')).status).toBe('done')
    expect(system()).toContain('You are Coach, a helper')
    expect(system()).toContain('Help me run more.')
    expect(sent().tools.map((tool: any) => tool.function.name).sort()).toEqual(['context_fold', 'session_recall', 'tool_search', 'web_fetch', 'web_search'])
    expect((await get('/api/crew')).helpers[0].spent).toBeGreaterThan(0)

    await post('/api/crew/helper', { id, name: 'Coach', job: 'Help me run more.', reach: 'web', budget: 0.0000001 })
    expect((await talk(`app-with-${id}--abc`, 'And now?')).status).toBe('failed')
    expect(JSON.stringify(await get(`/api/conversation?sessionId=app-with-${id}--abc`))).toContain('Coach has used up')

    expect((await post('/api/crew/helper', { name: 'coach', job: 'x', budget: 1 })).ok).toBe(false)
    await post('/api/crew/helper/forget', { id })
    await talk(`app-with-${id}--abc`, 'Still there?')
    expect(system()).not.toContain('You are Coach')
  })
})
