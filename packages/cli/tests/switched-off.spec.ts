import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineTool, type NyxTool, type SettingsStore, type ToolTouch } from '@nyx-os/kernel'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

interface Question { readonly code: string, readonly toolName: string, readonly reason: string, readonly canTrust?: boolean }

describe('what is switched off stays off, and what a tool touches decides who is asked', () => {
  let folder: string
  let os: NyxOsInstance
  let questions: Question[]
  /** What the owner does with each question. */
  let answer: (question: Question) => void

  async function boot(env: NodeJS.ProcessEnv = {}): Promise<void> {
    os = await createNyxOs({ homeDir: join(folder, 'home'), workspaceRoot: join(folder, 'work'), port: 0, env, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0 })
    questions = []
    answer = ({ code }) => { os.sentinel.decidePending(code, 'deny') }
    os.kernel.on<Question>('sentinel:approval-requested', (question) => { questions.push(question); answer(question) })
  }
  const use = (name: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean, output: string }> => os.tools.invoke(name, args, { sessionId: 's', actor: 'owner' })
  const made = (name: string, touches: readonly ToolTouch[], more: Partial<NyxTool> = {}): void => { os.tools.register(defineTool({ name, description: 'A tool that nobody knows.', parameters: {}, touches, execute: () => 'ran', ...more })) }
  const allow = (...groups: string[]): void => { os.kernel.require<SettingsStore>('settings').set('policy', Object.fromEntries(groups.map(group => [group.replace('!', ''), group.startsWith('!') ? 'deny' : 'allow']))) }
  const readSomething = async (text = 'Opening hours: 9 to 5'): Promise<void> => {
    os.tools.register(defineTool({ name: 'mail_read', description: 'x', parameters: {}, execute: () => text }))
    await use('mail_read')
  }

  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-off-')) })
  afterEach(async () => {
    vi.unstubAllGlobals()
    await os.shutdown()
    rmSync(folder, { recursive: true, force: true })
  })

  it('takes back a question that waits when its ability is switched off, and a late yes runs nothing', async () => {
    await boot()
    let runs = 0
    os.abilities.add({ id: 'locks', order: 500, name: 'Locks', about: '', tools: /^lock_/ })
    made('lock_open', ['devices'], { execute: () => { runs += 1; return 'open' } })
    answer = () => undefined
    const step = use('lock_open')
    await vi.waitFor(() => { expect(os.sentinel.pendingApprovals()).toHaveLength(1) })
    os.abilities.turn('locks', false)
    expect(await step).toMatchObject({ ok: false })
    expect(os.sentinel.pendingApprovals()).toEqual([])
    expect(os.sentinel.decidePending(questions[0]?.code ?? '', 'approve')).toBe(false)
    os.abilities.turn('locks', true)

    // The same when the yes and the switch come so close together that the question is answered already.
    answer = ({ code }) => { os.sentinel.decidePending(code, 'approve'); os.abilities.turn('locks', false) }
    expect(await use('lock_open')).toEqual({ ok: false, output: '"Locks" is switched off. The owner can switch it on in the app under Settings, What she can do.' })
    expect(runs).toBe(0)
  })

  it('carries out no draft of an ability that is off, and keeps it for when it is on again', async () => {
    await boot({ GITHUB_TOKEN: 'ghp_a-key-for-this-test' })
    const calls: string[] = []
    vi.stubGlobal('fetch', async (url: string | URL) => { calls.push(String(url)); return Response.json({ number: 1, html_url: 'https://github.com/o/r/issues/1' }) })
    const stage = (kind: string): Promise<{ ok: boolean, output: string }> => use('draft_stage', { kind, title: 't', target: 'o/r', payloadJson: '{"repo":"o/r","title":"t","body":"b"}' })
    const { id } = JSON.parse((await stage('github:create_issue')).output) as { id: string }
    os.abilities.turn('services', false)
    expect(await stage('github:create_issue')).toMatchObject({ ok: false, output: expect.stringContaining('"Services with a key" is switched off') })
    await expect(os.forge.decideDraft({ id, decision: 'approve' })).rejects.toThrow('"Services with a key" is switched off')
    expect(calls).toEqual([])
    // A no is always possible, and a kind of her own never reaches a service.
    expect(await stage('gift idea')).toMatchObject({ ok: true })
    expect(os.forge.listDrafts('pending').some(draft => draft.id === id)).toBe(true)
    os.abilities.turn('services', true)
    expect((await os.forge.decideDraft({ id, decision: 'approve' })).status).toBe('executed')
    expect(calls).toHaveLength(1)
    const mail = os.forge.stageDraft({ kind: 'mail:send', title: 't', target: 'ana@example.com', payload: { to: 'ana@example.com', text: 'x' } })
    os.abilities.turn('mail', false)
    await expect(os.forge.decideDraft({ id: mail.id, decision: 'approve' })).rejects.toThrow('"Mail and calendar" is switched off')
    expect((await os.forge.decideDraft({ id: mail.id, decision: 'reject' })).status).toBe('rejected')
  })

  it('does no plan and no long job by itself while those are off', async () => {
    await boot()
    let turns = 0
    vi.spyOn(os.agent, 'chat').mockImplementation(async () => { turns += 1; throw new Error('not here') })
    vi.stubGlobal('fetch', async () => { turns += 1; return new Response('no', { status: 401 }) })
    await use('schedule_manage', { op: 'create', title: 'Every hour', prompt: 'Say hi', scheduleKind: 'interval', intervalMinutes: 60 })
    expect(os.agent.listScheduledTasks()).toHaveLength(1)
    const soon = Date.now() + 2 * 3_600_000 * 24
    os.abilities.turn('plans', false)
    expect(await os.agent.runDueScheduledTasks(soon)).toBe(0)
    os.abilities.turn('projects', false)
    os.goals.begin({ title: 'Popup', wish: 'x' })
    expect(await os.goals.workOnce()).toMatchObject({ outcome: 'switched-off' })
    expect(turns).toBe(0)
    expect(os.prompts.assemble().systemPrompt).not.toContain('schedule_manage')
    os.abilities.turn('plans', true)
    expect(await os.agent.runDueScheduledTasks(soon)).toBe(1)
    expect(os.prompts.assemble().systemPrompt).toContain('schedule_manage')
  })

  it('keeps what starts off away after a damaged settings file, and tells the owner', async () => {
    await boot()
    os.sentinel.recordAudit({ sessionId: 's', toolName: 'ssh_exec', decision: 'approval-approve', reason: 'x' })
    os.abilities.turn('computers', false)
    await os.shutdown()
    const path = join(folder, 'home', 'settings.json')
    writeFileSync(path, readFileSync(path, 'utf8').slice(0, -3))
    await boot()
    expect(existsSync(`${path}.broken`)).toBe(true)
    expect(os.abilities.isOn('computers')).toBe(false)
    await vi.waitFor(() => { expect(os.pulse.recentPulses().map(({ title }) => title)).toContain('Your settings were damaged') })
  })

  it('asks about money each time, whatever else the owner allowed, and never against a no', async () => {
    await boot()
    made('pays', ['money']); made('pays_by_program', ['money'], { runsCommands: true }); made('sends_and_pays', ['others', 'money'])
    allow('money', 'commands', 'messages', 'tools')
    for (const name of ['pays', 'pays_by_program', 'sends_and_pays']) expect(await use(name), name).toMatchObject({ ok: false })
    expect(questions.map(({ toolName, canTrust }) => [toolName, canTrust])).toEqual(['pays', 'pays_by_program', 'sends_and_pays'].map(name => [name, false]))
    for (const { reason } of questions) expect(reason).toContain('She wants to do something that may cost money.')
    questions = []
    allow('!money', 'commands', 'messages', 'tools')
    for (const name of ['pays', 'pays_by_program', 'sends_and_pays']) expect((await use(name)).output, name).toContain('denied')
    expect(questions).toEqual([])
  })

  it('names the money too when private words are in the chat, and offers no half an hour', async () => {
    await boot()
    made('pays', ['money']); made('moves', ['devices'])
    await readSomething()
    await use('pays'); await use('moves')
    expect(questions[0]?.reason).toMatch(/^She wants to do something that may cost money\. She has seen private data/)
    expect([questions[0]?.canTrust, questions[1]?.canTrust]).toEqual([false, true])
    expect(questions[1]?.reason).toContain('do something on another device')
  })

  it('takes no yes for sending as one for what lasts', async () => {
    await boot()
    made('writes_down', ['others', 'lasting'])
    answer = ({ code }) => { os.sentinel.decidePending(code, 'trust') }
    expect(await use('writes_down')).toMatchObject({ ok: true })
    await readSomething()
    expect(await use('writes_down')).toMatchObject({ ok: true })
    expect(await use('writes_down')).toMatchObject({ ok: true })
    expect(questions.map(({ canTrust }) => canTrust)).toEqual([false, false, false])
  })
})
