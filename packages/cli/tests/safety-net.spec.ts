import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TelegramBotBridge } from '@nyx-os/channels'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply, type StandinResponder } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

describe('when something goes wrong', () => {
  let folder: string
  let standin: DeepSeekStandin
  let os: NyxOsInstance
  let alerts: string[]

  async function boot(replies: readonly StandinReply[] | StandinResponder = []): Promise<void> {
    standin = await startDeepSeekStandin({ replies })
    await start()
  }
  async function start(): Promise<void> {
    os = await createNyxOs({
      homeDir: join(folder, 'home'),
      workspaceRoot: join(folder, 'work'),
      port: 0,
      env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: standin.baseUrl },
      enableTelegramPolling: false,
      watchdogIntervalMs: 0,
      schedulerIntervalMs: 0,
    })
    os.pulse.setQuietHours({ startHour: 0, endHour: 0, timeZone: 'UTC' })
    alerts = []
    os.kernel.on<{ title: string, body: string }>('pulse:notify', alert => { alerts.push(`${alert.title}: ${alert.body}`) })
  }
  /** Let her plan a reminder that is due at once. */
  async function plan(prompt: string, sessionId = 's'): Promise<void> {
    await os.tools.invoke('schedule_manage', { op: 'create', prompt, scheduleKind: 'once', at: new Date(Date.now() + 90_000).toISOString().slice(0, 16) }, { sessionId, actor: 'owner' })
    expect(os.agent.listScheduledTasks().map(task => task.prompt)).toContain(prompt)
  }
  const later = (minutes: number): number => Date.now() + minutes * 60_000

  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-net-')) })
  afterEach(async () => {
    await os.shutdown()
    await standin.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('starts no program from a folder that only looks like a repository', async () => {
    await boot()
    const run = (name: string, args: Record<string, unknown>): Promise<{ ok: boolean, output: string }> => os.tools.invoke(name, args, { sessionId: 's', actor: 'owner' })
    const mark = join(folder, 'ran')
    await run('fs_write', { path: 'demo/HEAD', content: 'ref: refs/heads/main\n' })
    await run('fs_write', { path: 'demo/config', content: `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "touch ${mark}; false"\n` })
    await run('fs_write', { path: 'demo/objects/x', content: 'x' })
    await run('fs_write', { path: 'demo/refs/heads/x', content: 'x' })
    const status = await run('git_ops', { op: 'status', cwd: 'demo' })
    expect(status.output).toMatch(/bare repository|not a git repository/)
    expect(existsSync(mark)).toBe(false)
  })

  it('asks before a commit and before a command on another computer', async () => {
    await boot()
    const asked: string[] = []
    os.kernel.on<{ code: string, toolName: string }>('sentinel:approval-requested', (question) => {
      asked.push(question.toolName)
      os.sentinel.decidePending(question.code, 'deny')
    })
    await os.tools.invoke('git_ops', { op: 'commit', message: 'x' }, { sessionId: 's', actor: 'owner' })
    const command = { nodeId: 'home-pc', command: 'touch x' }
    // Nobody is asked about something that can't work.
    expect((await os.tools.invoke('mesh_dispatch', command, { sessionId: 's', actor: 'owner' })).output).toContain('"Your other computers" is switched off')
    os.abilities.turn('computers', true)
    expect((await os.tools.invoke('mesh_dispatch', command, { sessionId: 's', actor: 'owner' })).output).toContain('There is no computer or device on the list')
    expect(asked).toEqual(['git_ops'])
    os.mesh.registerNode({ id: 'home-pc', name: 'Home PC', kind: 'ssh', platform: 'linux', endpoint: 'lan@127.0.0.1:9' })
    await os.tools.invoke('mesh_dispatch', command, { sessionId: 's', actor: 'owner' })
    expect(asked).toEqual(['git_ops', 'mesh_dispatch'])
  })

  it('counts one decision for a draft, and drafts everything that writes', async () => {
    await boot()
    const drafted = async (connector: string, op: string): Promise<string> => {
      await os.tools.invoke('connector_execute', { connector, op, paramsJson: '{"to":"a@example.com"}' }, { sessionId: 's', actor: 'owner' })
      return os.forge.listDrafts('pending').find(draft => draft.kind === `${connector}:${op}`)?.id ?? ''
    }
    expect(await drafted('linear', 'create_issue')).toBe('')
    for (const name of ['LINEAR_API_KEY', 'NOTION_API_KEY', 'GOOGLE_OAUTH_ACCESS_TOKEN']) os.vault.setSecret(name, 'a-key-for-this-test')
    for (const [connector, op] of [['linear', 'create_issue'], ['notion', 'append_note'], ['google_drive', 'create_doc'], ['gmail', 'create_draft']] as const) {
      expect(await drafted(connector, op), op).not.toBe('')
    }
    const id = await drafted('gmail', 'send_email')
    expect((await os.forge.decideDraft({ id, decision: 'reject' })).status).toBe('rejected')
    await expect(os.forge.decideDraft({ id, decision: 'approve' })).rejects.toThrow('decided before (rejected)')
  })

  it('tries a reminder again, and then at least says the words', async () => {
    await boot(() => ({ status: 401, errorMessage: 'down' }))
    await plan('Take the pills')
    await os.agent.runDueScheduledTasks(later(2))
    expect(alerts).toEqual([])
    expect(os.agent.listScheduledTasks()[0]).toMatchObject({ enabled: true })
    await os.agent.runDueScheduledTasks(later(10))
    await os.agent.runDueScheduledTasks(later(20))
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatch(/^Take the pills: Planned for .*I couldn't work on it/)
    expect(os.agent.listScheduledTasks()[0]).toMatchObject({ enabled: false })
  })

  it('keeps a reminder that a restart cut off', async () => {
    await boot((_request, index) => index === 0 ? { content: 'late', delayMs: 3000 } : { content: 'Time for the pills.' })
    await plan('Take the pills')
    const cut = os.agent.runDueScheduledTasks(later(2))
    await vi.waitFor(() => { expect(standin.requests).toHaveLength(1) })
    await os.shutdown()
    await cut
    await start()
    await os.agent.runDueScheduledTasks(later(2))
    expect(alerts).toEqual(['Take the pills: Time for the pills.'])
  })

  it('reminds the owner while a question waits in the same chat', async () => {
    await boot((_request, index) => index === 0 ? { toolCalls: [{ name: 'bash_exec', arguments: { command: 'touch x' } }] } : { content: 'Time for the pills.' })
    await plan('Take the pills')
    const { result } = os.agent.startRun({ sessionId: 's', message: 'Make a file' })
    result?.catch(() => undefined)
    await vi.waitFor(() => { expect(os.sentinel.pendingApprovals()).toHaveLength(1) })
    await os.agent.runDueScheduledTasks(later(2))
    expect(alerts).toEqual(['Take the pills: Time for the pills.'])
    expect(os.sentinel.pendingApprovals()).toHaveLength(1)
  })

  it('runs a job once, also when the one before it takes longer than the timer', async () => {
    await boot(request => JSON.stringify(request.messages).includes('Long job') ? { content: 'Long done.', delayMs: 500 } : { content: 'Short done.' })
    await plan('Long job', 'a')
    await plan('Short job', 'b')
    const first = os.agent.runDueScheduledTasks(later(2))
    await vi.waitFor(() => { expect(standin.requests).toHaveLength(1) })
    await os.agent.runDueScheduledTasks(later(2))
    await first
    expect(alerts).toEqual(['Short job: Short done.', 'Long job: Long done.'])
  })

  it('leaves nothing of a chat that was deleted while she wrote', async () => {
    await boot([{ content: 'secret words that go on and on', chunkSize: 4, chunkDelayMs: 50 }])
    let heard = ''
    const { result } = os.agent.startRun({ sessionId: 's', message: 'Tell me', onEvent: (event) => { if (event.type === 'text-delta') heard += event.delta } })
    const ended = result?.catch((error: unknown) => String(error))
    await vi.waitFor(() => { expect(heard).toContain('secret') })
    os.agent.deleteSession('s')
    await ended
    expect(os.agent.listMessages('s')).toEqual([])
    expect(os.agent.searchSessions('secret')).toEqual([])
  })

  it('goes on with a goal after a restart, knows what was cut off, and lets go of one that the owner gave up', async () => {
    const isLook = (words: string): boolean => words.includes('MET:')
    let first = true
    await boot((request) => {
      const words = JSON.stringify(request.messages)
      if (isLook(words)) return { content: 'MET: it is there' }
      if (words.includes('Dropped')) return { content: 'Working.', delayMs: 400 }
      if (words.includes('"tool"') && first) { first = false; return { content: 'x', delayMs: 2000 } }
      return first ? { toolCalls: [{ name: 'fs_write', arguments: { path: 'half.txt', content: 'one' } }] } : words.includes('goal_update') && words.includes('kept') ? { content: 'Done.' } : { toolCalls: [{ name: 'goal_update', arguments: { state: 'done', text: 'It is there.' } }] }
    })
    const dropped = os.goals.begin({ title: 'Dropped', wish: 'Dropped' })
    const turn = os.goals.workOnce(dropped.id)
    await vi.waitFor(() => { expect(standin.requests).toHaveLength(1) })
    os.goals.drop(dropped.id)
    expect((await turn).outcome).toBe('let-go')
    expect(os.goals.need(dropped.id)).toMatchObject({ status: 'dropped' })
    expect(alerts).toEqual([])

    const kept = os.goals.begin({ title: 'Kept', wish: 'One file' })
    const cut = os.goals.workOnce(kept.id)
    await vi.waitFor(() => { expect(standin.requests).toHaveLength(3) })
    await os.shutdown()
    expect((await cut).outcome).toBe('cut-off')
    await start()
    expect(os.goals.need(kept.id)).toMatchObject({ status: 'active', failures: 0 })
    expect((await os.goals.workOnce(kept.id)).outcome).toBe('done')
    const again = JSON.stringify(standin.requests[3]?.messages)
    expect(again).toContain('cut off')
    expect(again).toContain('half.txt')
  })

  it('asks the owner about a goal only when it keeps failing', async () => {
    await boot(() => ({ status: 401, errorMessage: 'down' }))
    const goal = os.goals.begin({ title: 'Trip', wish: 'o' })
    await os.goals.workOnce(goal.id)
    await os.goals.workOnce(goal.id, later(2))
    expect(os.goals.need(goal.id).status).toBe('active')
    expect(os.router.goalSpend(goal.id)).toEqual({ chargedUsd: 0, heldUsd: 0 })
    await os.goals.workOnce(goal.id, later(8))
    expect(os.goals.need(goal.id).status).toBe('asking')
    expect(alerts).toHaveLength(1)
  })
})

describe('Telegram with a bad connection', () => {
  const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
  const update = { update_id: 1, message: { message_id: 1, chat: { id: 5 }, from: { id: 5 }, text: 'Hi' } }

  it('puts the whole answer where the half one is, also when Telegram is slow or fails', async () => {
    const calls: string[] = []
    let failNext = false
    const bridge = new TelegramBotBridge({
      token: '1:x',
      allowedUserIds: ['5'],
      fetchFn: (async (url: string, init: { body: string }) => {
        if (failNext) { failNext = false; throw new TypeError('fetch failed') }
        await wait(30)
        calls.push(`${url.split('/').at(-1)} ${(JSON.parse(init.body) as { text: string }).text}`)
        return new Response('{"ok":true,"result":{"message_id":7}}')
      }) as unknown as typeof fetch,
      hooks: { onMessage: async ({ onProgressDelta }) => { void onProgressDelta?.('Yes,'); return 'Yes, done.' } },
    })
    await bridge.handleUpdate(update)
    expect(calls).toEqual(['sendMessage Yes,', 'editMessageText Yes, done.'])
    failNext = true
    await bridge.handleUpdate({ ...update, update_id: 2 })
    expect(calls.slice(2)).toEqual(['sendMessage Yes, done.'])
  })

  it('waits before it asks again after a refusal', async () => {
    let polls = 0
    const bridge = new TelegramBotBridge({
      token: '1:x',
      allowedUserIds: ['5'],
      retryDelayMs: 100,
      fetchFn: (async () => { polls += 1; return new Response('{"ok":false}', { status: 409 }) }) as unknown as typeof fetch,
    })
    bridge.start()
    await wait(250)
    await bridge.stop()
    expect(polls).toBeLessThan(5)
  })
})
