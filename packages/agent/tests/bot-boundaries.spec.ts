import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NyxKernel, SettingsStore, SystemPromptRegistry, ToolRegistry, defineTool } from '@nyx-os/kernel'
import { NyxLlmService, saveInferencePolicy, type LlmStreamRequest } from '@nyx-os/llm'
import { NyxAgentService } from '../src/service.ts'
import { RunStore } from '../src/runs.ts'
import { ONLY_OWN_WORK } from '../src/audience.ts'

const main = 'app-main'
const scout = 'app-with-scout--main'
const old = 'app-with-scout--abc'
const other = 'app-with-scout--other--main'
const actor = 'web-app:owner'
const profile = { name: 'Scout', role: 'companion', personaPrompt: 'Find trains.' } as const

describe('bot conversation boundaries', () => {
  let folder: string
  let database: string
  let kernel: NyxKernel
  let tools: ToolRegistry
  let agent: NyxAgentService
  let requests: LlmStreamRequest[]
  let pause: boolean

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-bot-chat-'))
    database = join(folder, 'agent.sqlite')
    kernel = new NyxKernel()
    tools = new ToolRegistry(kernel)
    kernel.provide('tools', tools)
    kernel.provide('prompts', new SystemPromptRegistry())
    const llm = await kernel.mount(new NyxLlmService())
    requests = []
    pause = false
    llm.setDriver('deepseek', async function* (_endpoint, request) {
      requests.push(request)
      if (pause && requests.length === 1) {
        yield { type: 'tool-call', call: { id: 'one', name: 'pause', arguments: {} } }
        yield { type: 'done', stopReason: 'tool_use', routeUsed: request.route }
        return
      }
      yield { type: 'text-delta', delta: request.systemPrompt?.includes(profile.personaPrompt) ? 'Scout answers.' : 'Nyx answers.' }
      yield { type: 'done', stopReason: 'end_turn', routeUsed: request.route }
    })
    agent = await kernel.mount(new NyxAgentService({ dbPath: database, workspaceRoot: folder, schedulerIntervalMs: 0 }))
  })

  afterEach(async () => {
    await kernel.shutdown()
    rmSync(folder, { recursive: true, force: true })
  })

  it('protects a description after an old image drops out of the model history without tagging other sessions', async () => {
    const settings = new SettingsStore()
    kernel.provide('settings', settings)
    const chat = (message: string) => agent.chat({ sessionId: main, message, actor })
    await chat('Unrelated first question.')
    await agent.chat({ sessionId: main, actor, message: 'Describe the parcel.', attachments: [{ kind: 'image', mimeType: 'image/png', dataBase64: 'AAAA' }] })
    await chat('Continue.')
    await chat('Continue again.')
    await chat('One more question.')
    const latest = requests.at(-1)!
    expect(latest.messages.some(row => row.attachments?.length)).toBe(false)
    expect(latest.sourceKinds).toContain('image')
    saveInferencePolicy(settings, { restricted: false, origins: [], noAttachments: true, noToolResults: false })
    const before = requests.length
    await expect(chat('Repeat the description.')).rejects.toMatchObject({ code: 'MODEL_PRIVACY_BLOCKED' })
    expect(requests).toHaveLength(before)
    await agent.chat({ sessionId: 'app-clean', message: 'A separate task.', actor })
    expect(requests.at(-1)?.sourceKinds).toEqual([])
    const previous = agent.listMessages(main)
    expect(previous[1]?.sourceKinds?.length ?? 0).toBe(0)
    expect(previous[3]?.sourceKinds).toEqual(['image'])
    expect(previous.filter(row => row.role === 'user').some(row => row.sourceKinds?.length)).toBe(false)
  })

  it('marks assistant excerpts from a document when searching or opening a message after attachment access is disabled', async () => {
    const settings = new SettingsStore()
    kernel.provide('settings', settings)
    const llm = kernel.require<NyxLlmService>('llm')
    const fixture = 'Amberparcel'
    llm.setDriver('deepseek', async function* (_endpoint, request) {
      requests.push(request)
      yield { type: 'text-delta', delta: request.sessionId === main ? fixture : 'Fine.' }
      yield { type: 'done', stopReason: 'end_turn', routeUsed: request.route }
    })
    await agent.chat({ sessionId: main, actor, message: 'Read the manifest.', attachments: [{
      kind: 'document', filename: 'manifest.txt', mimeType: 'text/plain', dataBase64: Buffer.from('Fictional shipping record').toString('base64'),
    }] })
    const id = agent.listMessages(main).find(row => row.role === 'assistant')!.id
    const sessionId = 'app-second'
    await agent.chat({ sessionId, message: 'Open another task.', actor })
    saveInferencePolicy(settings, { restricted: false, origins: [], noAttachments: true, noToolResults: false })
    const before = requests.length
    for (const args of [{ query: fixture }, { number: id }, { number: id, to: id + 1 }]) {
      const hit = await tools.invoke('session_recall', args, { sessionId, actor })
      expect(hit.ok).toBe(true)
      expect(hit.output).toContain(fixture)
      await expect(llm.complete({ route: 'deepseek/deepseek-flash', messages: [{ role: 'tool', content: hit.output }] }))
        .rejects.toMatchObject({ code: 'MODEL_PRIVACY_BLOCKED' })
    }
    expect(requests).toHaveLength(before)
    const unrelated = await tools.invoke('session_recall', { number: agent.listMessages(sessionId)[1]!.id }, { sessionId, actor })
    expect(unrelated.output).toContain('Fine.')
    expect(unrelated.output).not.toContain('Attached Document')
  })

  it('filters text search, message numbers and ranges before exposing another bot or the main transcript', async () => {
    agent.upsertTeammate(profile)
    agent.upsertTeammate({ ...profile, id: 'scout--other', name: 'Other' })
    for (const sessionId of [main, scout, old, other, 'tg:7']) {
      await agent.chat({ sessionId, message: 'Railroad 铁路 ' + sessionId, actor })
    }
    // The search excludes the current question.
    for (const sessionId of [main, scout]) await agent.chat({ sessionId, message: 'A later question.', actor })
    const recall = async (sessionId: string, args: Record<string, unknown>, context: object = {}) => {
      const result = await tools.invoke('session_recall', args, { sessionId, actor, ...context })
      expect(result.ok).toBe(true)
      return (JSON.parse(result.output) as { hits: { sessionId: string }[] }).hits.map(item => item.sessionId).sort()
    }
    const sessions = [old, scout].sort()
    for (const query of ['Railroad', '铁路']) {
      expect(await recall(scout, { query })).toEqual(sessions)
      expect(await recall(main, { query }, { helperId: 'scout' })).toEqual(sessions)
      expect(await recall('app-main:sub:scout:abcd1234', { query })).toEqual(sessions)
      expect(await recall(scout, { query }, { allowedTools: new Set([ONLY_OWN_WORK, 'session_recall']) })).toEqual([scout])
      expect(await recall(main, { query })).toEqual([main, 'tg:7'])
      expect(agent.searchSessions(query).map(hit => hit.sessionId).sort()).toEqual([main, scout, old, other, 'tg:7'].sort())
    }
    const first = (session: string): number => agent.listMessages(session)[0]!.id
    for (const session of [main, other, 'tg:7']) {
      expect(await recall(scout, { number: first(session) })).toEqual([])
      expect(await recall(main, { number: first(session), to: 999 }, { helperId: 'scout' })).toEqual([])
    }
    expect(await recall(scout, { number: first(old) })).toEqual([old])
    expect(await recall(main, { number: first(other) })).toEqual([])
    expect(await recall(main, { number: first(old), to: 999 })).toEqual([])
  })

  it.each([true, false])('keeps adjacent messages for different bots in separate turns (bot first = %s)', async botFirst => {
    agent.upsertTeammate({ ...profile, allowedTools: ['pause'] })
    const started = Promise.withResolvers<void>()
    const ready = Promise.withResolvers<void>()
    pause = true
    tools.register(defineTool({ name: 'pause', description: 'Wait.', parameters: {}, execute: async () => { started.resolve(); await ready.promise; return 'Done.' } }))
    // Request the same optional schema on both turns to check the scope after a switch.
    const start = (message: string) => agent.chat({ sessionId: main, actor, message: message + ' (bash_exec)' })
    const first = start(botFirst ? '@Scout wait' : 'Wait')
    await started.promise
    const second = start(botFirst ? 'Next question' : '@Scout next question')
    ready.resolve()
    const answers = (await Promise.all([first, second])).map(item => item.text)
    expect(answers).toEqual(botFirst ? ['Scout answers.', 'Nyx answers.'] : ['Nyx answers.', 'Scout answers.'])
    expect(requests).toHaveLength(3)
    expect(JSON.stringify(requests[1]?.messages).toLowerCase()).not.toContain('next question')
    const hasShell = (index: number) => requests[index]?.tools?.some(tool => tool.name === 'bash_exec')
    expect([hasShell(1), hasShell(2)]).toEqual([!botFirst, botFirst])
  })

  it('refuses deleted bot requests before the first model step, including durable work resumed from disk', async () => {
    agent.upsertTeammate({ ...profile, allowedTools: ['web_search'] })
    const request = { sessionId: scout, actor, teammateId: 'scout', message: 'Find me a train.', durable: true }
    const queued = agent.chat(request)
    agent.deleteTeammate('scout')
    await expect(queued).rejects.toThrow('no longer available')
    const runs = new RunStore(database)
    runs.add({ id: 'restart', parentId: '', sessionId: scout, actor, title: request.message, durable: true, requestJson: JSON.stringify(request), now: Date.now() })
    runs.close()
    expect(agent.resumeInterruptedRuns()).toBe(1)
    await expect.poll(() => agent.getRun('restart')?.status).toBe('failed')
    expect(agent.getRun('restart')?.error).toContain('no longer available')
    expect(requests).toEqual([])
    expect(agent.listMessages(scout)).toEqual([])
    await agent.chat({ ...request, actor: 'scheduler', durable: false, allowedTools: new Set(['web_search']) })
    expect(requests[0]?.tools?.map(tool => tool.name)).not.toContain('bash_exec')
  })
})
