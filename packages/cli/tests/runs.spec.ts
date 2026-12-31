import { writeFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentChatEvent } from '@nyx-os/agent'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

const until = async (what: string, check: () => boolean): Promise<void> => {
  const end = Date.now() + 5000
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out: ${what}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe('runs', () => {
  let folder: string
  let home: string
  let standin: DeepSeekStandin
  let open: NyxOsInstance[]

  async function boot(homeDir: string = home, goalsEveryMs = 0): Promise<NyxOsInstance> {
    const os = await createNyxOs({
      homeDir, goalsEveryMs,
      workspaceRoot: folder,
      port: 0,
      authToken: 'runs-token-0123456789',
      env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: standin.baseUrl },
      enableTelegramPolling: false,
      watchdogIntervalMs: 0,
      schedulerIntervalMs: 0,
    })
    open.push(os)
    await os.listen()
    return os
  }
  async function script(replies: StandinReply[]): Promise<void> {
    standin = await startDeepSeekStandin({ replies })
  }

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-runs-'))
    home = join(folder, 'home')
    open = []
  })
  afterEach(async () => {
    for (const os of open) await os.shutdown()
    await standin.close()
    rmSync(folder, { recursive: true, force: true })
  })

  const headers = { authorization: 'Bearer runs-token-0123456789' }
  const post = async (os: NyxOsInstance, path: string, body: object): Promise<Record<string, unknown>> =>
    (await fetch(`${os.http.baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })).json() as Promise<Record<string, unknown>>
  const read = async (os: NyxOsInstance, path: string): Promise<Record<string, unknown>> =>
    (await fetch(`${os.http.baseUrl}${path}`, { headers })).json() as Promise<Record<string, unknown>>
  const parse = (stream: string): { id: number, type: string, data: AgentChatEvent & { delta?: string } }[] => stream.split('\n\n').flatMap((block) => {
    const type = /^event: (.*)$/m.exec(block)?.[1]
    if (type === undefined) return []
    return [{ id: Number(/^id: (.*)$/m.exec(block)?.[1] ?? 0), type, data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? '{}') as AgentChatEvent }]
  })
  const command = (text: string): StandinReply => ({ reasoning: 'Run it.', toolCalls: [{ name: 'bash_exec', arguments: { command: text } }] })
  const lines = (name: string): number => existsSync(join(folder, name)) ? readFileSync(join(folder, name), 'utf8').trim().split('\n').length : 0

  it('binds each receipt to the original message, kind, attachments and target after restart', async () => {
    await script([{ content: 'Ready' }])
    const os = await boot(home, 30_000)
    const body = { sessionId: 'app-main', clientKey: 'receipt', text: 'Check this', attachments: [{ kind: 'image', mimeType: 'image/png', dataBase64: 'YWJj' }] }
    const receipt = await post(os, '/api/messages', body)
    expect(receipt.runId).toMatch(/^run_/)
    await until('first answer', () => os.agent.openRuns(body.sessionId).length === 0)
    await os.shutdown()
    open.pop()
    const restarted = await boot(home, 30_000)
    expect(await post(restarted, '/api/messages', { ...body, confirmedAt: Date.now() })).toEqual(receipt)
    for (const change of [{ text: 'Different' }, { sessionId: 'app-other' }, { reasoningEffort: 'max' }, { attachments: [] }, { attachments: [{ ...body.attachments[0], dataBase64: 'YWJk' }] }]) {
      expect(await post(restarted, '/api/messages', { ...body, ...change })).toMatchObject({ ok: false })
    }
    expect(await post(restarted, '/api/messages', { ...body, clientKey: 'x'.repeat(101) })).toMatchObject({ ok: false })
    expect(await post(restarted, '/api/tasks', { ...body, attachments: [] })).toMatchObject({ ok: false })
    expect(restarted.goals.list()).toHaveLength(0)
    expect(restarted.agent.listSessions().some(row => row.id === 'app-other')).toBe(false)
    expect(standin.requests).toHaveLength(1)
  })

  it('starts an independent task during a blocked chat, accepts new chat during work and deduplicates the outbox across restarts', async () => {
    const chat = Promise.withResolvers<void>()
    const work = Promise.withResolvers<void>()
    const seen: string[] = []
    standin = await startDeepSeekStandin({ replies: async (request, index) => {
      const body = JSON.stringify(request.messages)
      seen.push(body)
      if (index === 0) await chat.promise
      if (body.includes('[Goal check]')) return { content: 'MET: answer verified' }
      if (body.includes('[Goal]')) {
        await work.promise
        if (!request.messages.some(row => row.role === 'tool')) return { toolCalls: [{ name: 'goal_update', arguments: { state: 'done', text: 'Background result.' } }] }
      }
      return { content: 'Answer.' }
    } })
    const os = await boot(home, 30_000)
    const sessionId = 'app-main'
    const task = { clientKey: 'one-task', sessionId, text: 'Check INVENTORY-88', limitUsd: 7.5 }
    try {
      await post(os, '/api/messages', { sessionId, text: 'CHAT-73' })
      await until('model received chat', () => seen.length > 0)
      const { goalId } = await post(os, '/api/tasks', task)
      expect(goalId).toMatch(/^goal_/)
      await until('background request dispatched', () => seen.length > 1)
      expect(seen[1]).toContain('INVENTORY-88')
      expect(seen[1]).not.toContain('CHAT-73')
      expect(os.goals.need(String(goalId))).toMatchObject({ chat: sessionId, limitUsd: 7.5 })
      expect(await post(os, '/api/tasks', task)).toMatchObject({ goalId })
      chat.resolve()
      await until('first answer', () => os.agent.openRuns(sessionId).length === 0)
      await post(os, '/api/messages', { sessionId, text: 'Now a different question.' })
      await until('ordinary chat still works', () => seen.length >= 3 && os.agent.openRuns(sessionId).length === 0)
      expect(seen[2]).not.toContain('INVENTORY-88')
      work.resolve()
      await until('delivered to same bot', () => os.agent.listMessages(sessionId).some(row => row.fromWork === goalId && row.content.includes('Background result.')))
      await os.shutdown()
      open.pop()
      const restored = await boot(home, 30_000)
      expect(await post(restored, '/api/tasks', task)).toMatchObject({ goalId })
      expect(await post(restored, '/api/tasks', { ...task, text: 'Changed scope' })).toMatchObject({ ok: false })
      expect(await post(restored, '/api/tasks', { ...task, limitUsd: 15 })).toMatchObject({ ok: false })
      expect(await post(restored, '/api/messages', task)).toMatchObject({ ok: false })
      expect(restored.goals.list()).toHaveLength(1)
      expect(restored.agent.deleteSession(sessionId)).toBe(true)
      expect(await post(restored, '/api/tasks', task)).toMatchObject({ goalId })
      expect(restored.agent.listSessions().some(row => row.id === sessionId)).toBe(false)
    } finally {
      chat.resolve()
      work.resolve()
    }
  })

  it('rejects disabled, stale, mixed and non-bot tasks, and preserves the selected bot tool ceiling', async () => {
    await script([{ content: 'ok' }])
    const task = { clientKey: 'task', sessionId: 'app-main', text: 'Research this.' }
    const off = await boot()
    expect(await post(off, '/api/tasks', task)).toMatchObject({ ok: false })
    await off.shutdown()
    open.pop()
    const os = await boot(home, 30_000)
    for (const extra of [{ sessionId: 'goal:x:y' }, { sessionId: 'app-with-deleted--main' }, { attachments: [{}] }, { computerTask: {} }, { replaces: 1 }, { limitUsd: 0 }, { limitUsd: -3 }, { limitUsd: null }, { limitUsd: '2' }, { clientKey: '' }]) {
      expect(await post(os, '/api/tasks', { ...task, ...extra })).toMatchObject({ ok: false })
    }
    expect(os.goals.list()).toHaveLength(0)
    os.agent.upsertTeammate({ id: 'scout', name: 'Scout', role: 'companion', personaPrompt: 'Research.', allowedTools: ['web_search'] })
    const { goalId } = await post(os, '/api/tasks', { ...task, sessionId: 'app-with-scout--main' })
    expect(os.goals.need(String(goalId))).toMatchObject({ helper: 'scout', tools: 'web_search', limitUsd: 0 })
    expect(await post(os, '/api/tasks', task)).toMatchObject({ ok: false })
  })

  it.each([0, 2])('commits the answer and every run before publishing done (%i messages taken up)', async extra => {
    const gate = Promise.withResolvers<void>()
    const answer = 'One complete answer.'
    standin = await startDeepSeekStandin({ replies: async (_request, index) => {
      // Register the subscriber and queue follow-ups before the model can finish.
      await gate.promise
      if (extra && index === 0) return { toolCalls: [{ name: 'fs_read', arguments: { list: true } }] }
      return { content: answer }
    } })
    const os = await boot()
    const inputs = Array.from({ length: 1 + extra }, (_, i) => ({ text: `Question ${i}`, sessionId: 's', clientKey: `key-${i}` }))
    const sent: Record<string, unknown>[] = []
    const snapshots: unknown[] = []
    const reader = new DatabaseSync(join(home, 'state', 'agent.sqlite'), { readOnly: true })
    try {
      for (const input of inputs) sent.push(await post(os, '/api/messages', input))
      let ended = false
      os.agent.followRun(String(sent[0]?.runId), 0, ({ event }) => {
        if (event.type !== 'done') return
        // No await here. Even one microtask could hide a write made after the event.
        snapshots.push({
          answer: event.text,
          runs: reader.prepare(`SELECT id,client_key,status,ended_at>0 AS ended,message_saved FROM runs
            WHERE session_id=? ORDER BY rowid`).all('s'),
          messages: reader.prepare(`SELECT role,content FROM messages WHERE session_id=?
            AND (role='user' OR (role='assistant' AND content<>'')) ORDER BY id`).all('s'),
        })
      }, () => { ended = true })
      gate.resolve()
      await until('the observed run ends', () => ended)
    } finally { gate.resolve(); reader.close() }
    expect(snapshots).toEqual([{
      answer,
      runs: inputs.map(({ clientKey }, i) => ({ id: sent[i]?.runId, client_key: clientKey, status: 'done', ended: 1, message_saved: 1 })),
      messages: [...inputs.map(({ text }) => ({ role: 'user', content: text })), { role: 'assistant', content: answer }],
    }])
    const history = os.agent.listMessages('s')
    await os.shutdown()
    const after = await boot()
    for (const [i, input] of inputs.entries()) expect(await post(after, '/api/messages', input)).toEqual(sent[i])
    expect(after.agent.listRuns({ sessionId: 's' }).map(run => run.status)).toEqual(inputs.map(() => 'done'))
    expect(after.agent.listMessages('s')).toEqual(history)
    expect(standin.requests).toHaveLength(extra ? 2 : 1)
  })

  it('passes 60 model turns, keeps tools, and retries a premature delivery until reviewed', async () => {
    let steps = 0
    let reviews = 0
    let plans = 0
    standin = await startDeepSeekStandin({ replies: request => {
      if (String(request.messages[0]?.content).includes('You are the planner')) {
        expect(request.tools?.length ?? 0).toBe(0)
        const data = JSON.parse(String(request.messages.at(-1)?.content))
        if (data.stage === 'review') reviews++
        else plans++
        return {content:JSON.stringify({states:[reviews >= 2 ? 'done' : 'continue'], next:'Verify the remaining items.'})}
      }
      if (steps < 63) return {toolCalls:[{name:'fs_read',arguments:{path:'item'+steps++}}]}
      if (reviews===0) return {content:'Premature.'}
      if (steps++===63) return {toolCalls:[{name:'fs_read',arguments:{path:'last'}}]}
      return {content:'Checked all items.'}
    } })
    const os=await boot()
    for (let i=0;i<63;i++) writeFileSync(join(folder,'item'+i),'value '+i)
    writeFileSync(join(folder,'last'),'last')
    const seen:string[]=[]
    const r=os.agent.startRun({sessionId:'app-main',message:'Verify the items.',durable:true,onEvent:e=>{
      if (e.type==='text-delta') seen.push(e.delta)
    }})
    const result=await r.result
    expect(result?.text).toBe('Checked all items.')
    expect(os.agent.getRun(r.runId)).toMatchObject({status:'done',toolCalls:64})
    expect(os.agent.listMessages('app-main').some(row=>row.content==='Premature.')).toBe(false)
    expect(seen.join('')).not.toContain('Premature.')
    expect(os.agent.getRun(r.runId)?.coordination).toMatchObject({reviews:2,invalid:0,verdict:'done'})
    expect(reviews).toBe(2)
    expect(plans).toBeGreaterThan(1)
  },60000)

  it('streams a clipped prefix just once when a short answer grows into reviewed work', async () => {
    const chunks=['One ','two ','three ','four.']
    let i=0
    standin=await startDeepSeekStandin({replies:request=>{
      if (String(request.messages[0]?.content).includes('You are the planner')) {
        const data=JSON.parse(String(request.messages.at(-1)?.content))
        return {content:JSON.stringify({states:[data.stage==='plan'?'continue':'done'],next:'Finish.'})}
      }
      const content=chunks[i++] ?? ''
      return {content,finishReason:i<chunks.length?'length':'stop'}
    }})
    const os=await boot()
    const seen:string[]=[]
    const r=os.agent.startRun({sessionId:'app-main',message:'Count to four.',durable:true,onEvent:e=>{
      if (e.type==='text-delta') seen.push(e.delta)
    }})
    expect((await r.result)?.text).toBe(chunks.join(''))
    expect(seen.join('')).toBe(chunks.join(''))
  })

  it('replans once on unchanged evidence before stopping a stalled executor',async()=>{
    let steps=0, repairs=0
    standin=await startDeepSeekStandin({replies:request=>{
      if (String(request.messages[0]?.content).includes('You are the planner')) {
        const data=JSON.parse(String(request.messages.at(-1)?.content))
        if (data.stage==='plan' && data.consecutiveStepsWithoutNewEvidence) repairs++
        return {content:JSON.stringify({states:[data.stage==='plan'?'continue':'done'],next:'Change method.'})}
      }
      if (steps++<9) return {toolCalls:[{name:'fs_read',arguments:{path:'missing'+steps}}]}
      if (steps===10) return {toolCalls:[{name:'fs_read',arguments:{list:true}}]}
      return {content:'Listed.'}
    }})
    const os=await boot()
    const r=os.agent.startRun({sessionId:'app-main',message:'Check the directory.',durable:true})
    await r.result
    expect(os.agent.getRun(r.runId)?.status).toBe('done')
    expect(repairs).toBe(1)
  })

  it('keeps distinct outcomes for owner requests answered together', async () => {
    const entered=Promise.withResolvers<void>()
    const release=Promise.withResolvers<void>()
    let work=0
    standin=await startDeepSeekStandin({replies:async request=>{
      if (String(request.messages[0]?.content).includes('You are the planner')) {
        const data=JSON.parse(String(request.messages.at(-1)?.content))
        return {content:JSON.stringify({states:data.stage==='plan'?['continue','continue']:['done','needs_input'],ownerBlockers:[null,{requiredNow:true,question:'Which address?',missing:'Delivery destination'}],next:'Check both.'})}
      }
      if (work++===0) {
        entered.resolve()
        await release.promise
        return {toolCalls:[{name:'fs_read',arguments:{list:true}}]}
      }
      return {content:'Listed. Which address?'}
    }})
    const os=await boot()
    const submit=(message:string)=>os.agent.startRun({sessionId:'app-main',message,durable:true})
    const a=submit('List files')
    await entered.promise
    const b=submit('And prepare a delivery')
    release.resolve()
    await Promise.all([a.result,b.result])
    expect(os.agent.getRun(a.runId)?.status).toBe('done')
    expect(os.agent.getRun(b.runId)?.status).toBe('needs_input')
    expect(os.agent.listMessages('app-main').at(-1)?.content).toContain('#2 Needs your input')
  })

  it.each([0,1])('stops just objective %i and resumes the survivor without replaying the shared step',async stop=>{
    const entered=Promise.withResolvers<void>()
    const release=Promise.withResolvers<void>()
    const shared=Promise.withResolvers<void>()
    let tools=0
    standin=await startDeepSeekStandin({replies:async request=>{
      if (String(request.messages[0]?.content).includes('You are the planner')) {
        const data=JSON.parse(String(request.messages.at(-1)?.content))
        return {content:JSON.stringify({states:data.owner.map(()=>data.stage==='plan'?'continue':'done'),next:'Verify.'})}
      }
      if (tools===0) {
        entered.resolve()
        await release.promise
        tools++
        return {toolCalls:[{name:'fs_read',arguments:{list:true}}]}
      }
      if (String(request.messages.at(-1)?.content).includes('Other requests in history are inactive')) return {content:'Survivor finished.'}
      shared.resolve()
      return {content:'Shared.',delayMs:500}
    }})
    const os=await boot()
    const submit=(message:string)=>os.agent.startRun({sessionId:'app-main',message,durable:true})
    const a=submit('Objective A')
    await entered.promise
    const b=submit('Objective B')
    const finished=Promise.allSettled([a.result,b.result])
    release.resolve()
    await shared.promise
    const chosen=stop===0?a:b
    const other=stop===0?b:a
    expect(os.agent.stopRun(chosen.runId)).toBe(true)
    await finished
    expect(os.agent.getRun(chosen.runId)?.status).toBe('stopped')
    expect(os.agent.getRun(other.runId)?.status).toBe('done')
    expect(os.agent.listMessages('app-main').at(-1)?.content).toBe('Survivor finished.')
    expect(tools).toBe(1)
  })

  it('goes on when the page closes, and any device can join from the start or from where it stopped', async () => {
    await script([{ content: 'One two three four five six seven eight nine ten.', chunkSize: 4, chunkDelayMs: 15 }])
    const os = await boot()
    const sent = await post(os, '/api/messages', { text: 'Count', sessionId: 's', clientKey: 'k1' })
    const phone = new AbortController()
    const first = await fetch(`${os.http.baseUrl}/api/runs/stream?id=${String(sent.runId)}`, { headers, signal: phone.signal })
    let seen = ''
    const reader = first.body!.getReader()
    while (!seen.includes('text-delta')) seen += new TextDecoder().decode((await reader.read()).value)
    phone.abort()

    // The same message again, as a phone sends it after a lost connection.
    expect(await post(os, '/api/messages', { text: 'Count', sessionId: 's', clientKey: 'k1' })).toEqual(sent)

    const lastSeen = parse(seen).at(-1)?.id ?? 0
    const [whole, rest] = await Promise.all([
      fetch(`${os.http.baseUrl}/api/runs/stream?id=${String(sent.runId)}`, { headers }).then(res => res.text()).then(parse),
      fetch(`${os.http.baseUrl}/api/runs/stream?id=${String(sent.runId)}`, { headers: { ...headers, 'last-event-id': String(lastSeen) } }).then(res => res.text()).then(parse),
    ])
    const textOf = (events: ReturnType<typeof parse>): string => events.filter(event => event.type === 'text-delta').map(event => event.data.delta).join('')
    expect(textOf(whole)).toBe('One two three four five six seven eight nine ten.')
    expect(textOf(parse(seen).filter(event => event.id <= lastSeen)) + textOf(rest)).toBe(textOf(whole))
    expect(whole.at(-1)).toMatchObject({ type: 'end', data: { status: 'done' } })
    expect(standin.requests).toHaveLength(1)
    expect(os.agent.listMessages('s').map(message => message.role)).toEqual(['user', 'assistant'])
  })

  it('answers two messages one after the other', async () => {
    await script([{ content: 'First answer.', chunkSize: 2, chunkDelayMs: 10 }, { content: 'Second answer.' }])
    const os = await boot()
    await post(os, '/api/messages', { text: 'First', sessionId: 's' })
    await post(os, '/api/messages', { text: 'Second', sessionId: 's' })
    await until('the first run is under way', () => os.agent.openRuns('s')[0]?.status === 'running')
    const now = await read(os, '/api/conversation?sessionId=s') as { messages: { content: string }[], openRuns: { status: string, message: string }[] }
    expect(now.openRuns.map(run => `${run.status}: ${run.message}`)).toEqual(['running: First', 'queued: Second'])
    expect(now.messages.map(message => message.content)).toEqual(['First'])
    await until('both are answered', () => os.agent.openRuns('s').length === 0)
    expect(os.agent.listMessages('s').map(message => message.content)).toEqual(['First', 'First answer.', 'Second', 'Second answer.'])
  })

  it('still says why an answer failed when the owner comes later', async () => {
    // She tries her second model too.
    await script([{ status: 402, errorMessage: 'Insufficient Balance' }, { status: 402, errorMessage: 'Insufficient Balance' }, { content: 'Now it works.' }])
    const os = await boot()
    await post(os, '/api/messages', { text: 'Hello', sessionId: 's' })
    await until('it failed', () => os.agent.openRuns('s').length === 0)
    expect(await read(os, '/api/conversation?sessionId=s')).toMatchObject({ openRuns: [], problem: expect.stringContaining('no money left') })
    await post(os, '/api/messages', { text: 'Again', sessionId: 's' })
    await until('it is answered', () => os.agent.openRuns('s').length === 0 && os.agent.listMessages('s').length === 3)
    expect(await read(os, '/api/conversation?sessionId=s')).toMatchObject({ problem: '' })
  })

  it('sees the newest messages of a long conversation', async () => {
    await script([])
    const os = await boot()
    const store = (os.agent as unknown as { parts: { store: { ensureSession(input: object): void, appendMessage(id: string, message: object): void } } }).parts.store
    store.ensureSession({ id: 'long' })
    for (let i = 1; i <= 350; i += 1) store.appendMessage('long', { role: 'user', content: `m${i}` })
    const newest = os.agent.listMessages('long', 300)
    expect([newest[0]?.content, newest.at(-1)?.content]).toEqual(['m51', 'm350'])
    expect(os.agent.listMessages('long', 10, newest[0]?.id).at(-1)?.content).toBe('m50')
  })

  /** What the model reads last, and what the steps of a request brought. */
  const lastWords = (index: number = -1): string => String(standin.requests.at(index)?.messages.at(-1)?.content)
  const results = (index: number = -1): string[] => (standin.requests.at(index)?.messages ?? []).filter(({ role }) => role === 'tool').map(({ content }) => String(content))

  it('reads what the owner adds before her next step, and answers all of it in one go', async () => {
    let add = async (): Promise<unknown> => undefined
    standin = await startDeepSeekStandin({ replies: async (_request, index) => {
      if (index > 0) return { content: 'Two files, and it is sunny.' }
      await add()
      return { toolCalls: [{ name: 'fs_read', arguments: { list: true } }] }
    } })
    const os = await boot()
    let second: Record<string, unknown> = {}
    add = async () => { second = await post(os, '/api/messages', { text: 'And how is the weather?', sessionId: 's', clientKey: 'k2' }) }
    const first = await post(os, '/api/messages', { text: 'Which files are there?', sessionId: 's' })
    await until('all is answered', () => os.agent.openRuns('s').length === 0 && standin.requests.length === 2)
    expect(lastWords()).toContain('And how is the weather?')
    expect(results()).toHaveLength(1)
    expect(os.agent.listMessages('s').map(({ role, content }) => role === 'tool' ? role : content)).toEqual(['Which files are there?', '', 'tool', 'And how is the weather?', 'Two files, and it is sunny.'])
    expect([first, second].map(({ runId }) => os.agent.getRun(String(runId))?.status)).toEqual(['done', 'done'])
    // Sent again after a lost connection, it is still the same message.
    expect(await post(os, '/api/messages', { text: 'And how is the weather?', sessionId: 's', clientKey: 'k2' })).toEqual(second)
    // The screen of the first message shows where the second one was read, and whoever follows the second is led there.
    const stream = async (runId: unknown, after = 0): Promise<ReturnType<typeof parse>> => parse(await (await fetch(`${os.http.baseUrl}/api/runs/stream?id=${String(runId)}&after=${after}`, { headers })).text())
    const whole = await stream(first.runId)
    expect(whole.map(({ type }) => type).filter(type => ['tool-end', 'owner-wrote', 'done'].includes(type))).toEqual(['tool-end', 'owner-wrote', 'done'])
    const taken = (await stream(second.runId)).find(({ type }) => type === 'taken-up')?.data as unknown as { runId: string, after: number }
    expect(taken.runId).toBe(first.runId)
    expect((await stream(taken.runId, taken.after)).filter(({ type }) => type === 'text-delta').map(({ data }) => data.delta).join('')).toBe('Two files, and it is sunny.')
  })

  it('continues concurrent owner work during approval without closing either request or repeating the effect', async () => {
    const release = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    let index = 0
    standin = await startDeepSeekStandin({ replies: async request => {
      if (String(request.messages[0]?.content).includes('You are the planner')) {
        const data = JSON.parse(String(request.messages.at(-1)?.content))
        return {content:JSON.stringify({states:data.owner.map(() => data.stage === 'review' ? 'done' : 'continue'),next:'Check both results.'})}
      }
      switch (index++) {
        case 0:
          started.resolve()
          await release.promise
          return {toolCalls:[{name:'fs_read', arguments:{path:'info.txt'}}]}
        case 1: return command('echo once >> ran.txt')
        case 2: return {toolCalls:[{name:'fs_read', arguments:{path:'second.txt'}}]}
        case 3: return {content:'Read the other document. Waiting for approval.'}
        default: return {content:'Both verified.'}
      }
    } })
    const os = await boot()
    writeFileSync(join(folder,'info.txt'),'First')
    writeFileSync(join(folder,'second.txt'),'Independent')
    const first = os.agent.startRun({ sessionId:'app-main', message:'Run the first job', durable:true })
    await started.promise
    const second = os.agent.startRun({ sessionId:'app-main', message:'Read the separate document too', durable:true })
    release.resolve()
    await until('independent work completed', () => index >= 4)
    expect(os.sentinel.pendingApprovals()).toHaveLength(1)
    expect(existsSync(join(folder,'ran.txt'))).toBe(false)
    expect(os.agent.getRun(second.runId)?.status).not.toBe('done')
    os.sentinel.decidePending(os.sentinel.pendingApprovals()[0]!.code, 'approve')
    await Promise.all([first.result,second.result])
    expect(readFileSync(join(folder,'ran.txt'),'utf8')).toBe('once\n')
    expect(os.agent.getRun(second.runId)?.status).toBe('done')
  })

  it('talks about something else while a question waits, and does the step once after the yes', async () => {
    await script([command('echo a >> ran.txt'), { content: 'Sunny.' }, { content: 'Now it is done.' }])
    const os = await boot()
    const told: string[] = []
    os.kernel.on<{ text: string }>('agent:answer', ({ text }) => { told.push(text) })
    const first = os.agent.startRun({ sessionId: 's', message: 'Do it', durable: true })
    await until('she asks', () => os.sentinel.pendingApprovals().length === 1)
    const second = os.agent.startRun({ sessionId: 's', message: 'How is the weather?', durable: true })
    expect((await second.result)?.text).toBe('Sunny.')
    expect(results()[0]).toMatch(/^\[#\d+\]\n\[Not done yet\] This step waits for the owner's yes/)
    expect(os.sentinel.pendingApprovals()).toHaveLength(1)
    expect(os.agent.openRuns('s').map(({ status }) => status)).toEqual(['waiting'])
    expect(lines('ran.txt')).toBe(0)
    os.sentinel.decidePending(os.sentinel.pendingApprovals()[0]?.code ?? '', 'approve')
    // Whoever sent the first message gets the end of it, and not the weather.
    expect((await first.result)?.text).toBe('Now it is done.')
    expect(lines('ran.txt')).toBe(1)
    expect(results()).toHaveLength(2)
    expect(results()[1]).toContain('"exitCode":0')
    expect(told).toEqual(['Sunny.', 'Now it is done.'])
    expect(os.agent.listRuns({ sessionId: 's' }).map(({ status }) => status)).toEqual(['done', 'done'])
  })

  it('says later why the rest failed, though what was asked meanwhile got its answer', async () => {
    await script([command('echo a >> ran.txt'), { content: 'Sunny.' }, { status: 402, errorMessage: 'Insufficient Balance' }, { status: 402, errorMessage: 'Insufficient Balance' }])
    const os = await boot()
    const { runId } = await post(os, '/api/messages', { text: 'Do it', sessionId: 's' })
    await until('she asks', () => os.sentinel.pendingApprovals().length === 1)
    const next = await post(os, '/api/messages', { text: 'How is the weather?', sessionId: 's' })
    await until('she answers', () => os.agent.getRun(String(next.runId))?.status === 'done')
    // A run of the same millisecond has no order.
    await new Promise(resolve => setTimeout(resolve, 5))
    os.sentinel.decidePending(os.sentinel.pendingApprovals()[0]?.code ?? '', 'approve')
    await until('it fails', () => os.agent.getRun(String(runId))?.status === 'failed')
    expect(await read(os, '/api/conversation?sessionId=s')).toMatchObject({ openRuns: [], problem: expect.stringContaining('no money left') })
  })

  it('takes a step back that the owner doesn\'t want any more, and stops all of it when they press Stop', async () => {
    standin = await startDeepSeekStandin({ replies: (request) => {
      const said = JSON.stringify(request.messages.findLast(({ role }) => role === 'user')?.content)
      const [id] = /step_\d+_\d+/.exec(JSON.stringify(request.messages.at(-2)?.content ?? '')) ?? []
      return said.includes('Forget it') ? id === undefined ? { content: 'All right.' } : { toolCalls: [{ name: 'step_change', arguments: { id, do: 'stop' } }] } : said.includes('Hello') ? { content: 'Hello.' } : command('echo a >> ran.txt')
    } })
    const os = await boot()
    const first = os.agent.startRun({ sessionId: 's', message: 'Do it' })
    await until('she asks', () => os.sentinel.pendingApprovals().length === 1)
    const [question] = os.sentinel.pendingApprovals()
    expect((await os.agent.chat({ sessionId: 's', message: 'Forget it' })).text).toBe('All right.')
    expect((await first.result)?.leftToTell).toBe('')
    expect(os.sentinel.pendingApprovals()).toEqual([])
    expect(os.sentinel.decidePending(question?.code ?? '', 'approve')).toBe(false)

    const again = os.agent.startRun({ sessionId: 's', message: 'Do it' })
    await until('she asks', () => os.sentinel.pendingApprovals().length === 1)
    expect((await os.agent.chat({ sessionId: 's', message: 'Hello' })).text).toBe('Hello.')
    os.agent.stopRun(again.runId)
    await expect(again.result).rejects.toThrow('Stopped by the owner')
    expect(os.sentinel.pendingApprovals()).toEqual([])
    expect(lines('ran.txt')).toBe(0)
    // The conversation says how it ended, so that she doesn't wait for it later.
    expect(os.agent.listMessages('s').at(-1)).toMatchObject({ role: 'tool', content: expect.not.stringContaining('[Not done yet]') as string })
  })

  it('keeps the owner\'s message in line while a plan is at work, and answers it there with her own tools', async () => {
    await script([command('echo a >> ran.txt'), { content: 'Sunny.' }, { content: 'The rent is paid.' }])
    const os = await boot()
    const plan = os.agent.scheduleTask({ sessionId: 's', title: 'Rent', prompt: 'Pay the rent', scheduleKind: 'once', delayMs: 1000 })
    const work = os.agent.runDueScheduledTasks(Date.now() + 5000)
    await until('she asks', () => os.sentinel.pendingApprovals().length === 1)
    expect((await os.agent.chat({ sessionId: 's', message: 'How is the weather?' })).text).toBe('Sunny.')
    expect(lastWords(1)).toContain('busy with a plan')
    os.sentinel.decidePending(os.sentinel.pendingApprovals()[0]?.code ?? '', 'approve')
    await work
    // Talking about something else was no reason to give the plan up.
    expect(os.agent.listScheduledTasks().find(({ id }) => id === plan.id)).toMatchObject({ lastStatus: 'ok' })
    expect(lines('ran.txt')).toBe(1)
  })

  it('runs an approved step once when two devices answer at the same time', async () => {
    await script([command('echo a >> ran.txt'), { content: 'Done.' }])
    const os = await boot()
    const sent = await post(os, '/api/messages', { text: 'Do it', sessionId: 's' })
    await until('she asks', () => os.sentinel.pendingApprovals().length === 1)
    const code = os.sentinel.pendingApprovals()[0]?.code
    const answers = await Promise.all([
      post(os, '/api/approvals/decide', { code, decision: 'approve' }),
      post(os, '/api/approvals/decide', { code, decision: 'approve' }),
      post(os, '/api/approvals/decide', { code, decision: 'deny' }),
    ])
    expect(answers.filter(answer => answer.decided === true)).toHaveLength(1)
    await until('the run ends', () => os.agent.getRun(String(sent.runId))?.status === 'done')
    expect(lines('ran.txt')).toBe(1)
    expect(os.sentinel.recentApprovals()[0]?.status).toBe('finished')
  })

  it.each(['a normal restart', 'a crash'])('keeps a question through %s, and runs the step once after the yes', async (kind) => {
    await script([command('echo a >> ran.txt'), { content: 'It is done.' }])
    const before = await boot()
    const sent = await post(before, '/api/messages', { text: 'Do it', sessionId: 's' })
    await until('she asks', () => before.sentinel.pendingApprovals().length === 1)
    const asked = before.sentinel.pendingApprovals()[0]

    let next = home
    if (kind === 'a crash') {
      // The files as a power cut would leave them, with nothing written on the way out.
      next = join(folder, 'after')
      cpSync(home, next, { recursive: true })
    } else {
      await before.shutdown()
    }
    const after = await boot(next)
    expect(after.sentinel.pendingApprovals()).toEqual([asked])
    await until('she waits again', () => after.agent.getRun(String(sent.runId))?.status === 'waiting')
    // A device that joins now sees the question in the conversation.
    const shown: string[] = []
    after.agent.followRun(String(sent.runId), 0, ({ event }) => { if (event.type === 'approval') shown.push(event.approval.code) }, () => undefined)?.()
    expect(shown).toEqual([asked?.code])
    expect(standin.requests).toHaveLength(1)
    expect(lines('ran.txt')).toBe(0)

    expect((await post(after, '/api/approvals/decide', { code: asked?.code, decision: 'approve' })).decided).toBe(true)
    await until('the run ends', () => after.agent.getRun(String(sent.runId))?.status === 'done')
    expect(lines('ran.txt')).toBe(1)
    expect(after.agent.listMessages('s').map(message => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(after.agent.listMessages('s').at(-1)?.content).toBe('It is done.')
    // One question is one line in the log, with the answer that it got.
    const { steps } = await read(after, '/api/log') as { steps: { tool: string, outcome: string }[] }
    expect(steps.map(({ tool, outcome }) => [tool, outcome])).toEqual([['bash_exec', 'yes']])
  })

  it.each(['before the owner writes something else', 'after it'])('keeps a question over a restart, %s', async (when) => {
    await script([command('echo a >> ran.txt'), { content: 'Sunny.' }, { content: 'It is done.' }])
    const before = await boot()
    const { runId } = await post(before, '/api/messages', { text: 'Do it', sessionId: 's' })
    await until('she asks', () => before.sentinel.pendingApprovals().length === 1)
    const talk = async (os: NyxOsInstance): Promise<void> => {
      const next = await post(os, '/api/messages', { text: 'How is the weather?', sessionId: 's' })
      await until('she answers', () => os.agent.getRun(String(next.runId))?.status === 'done')
    }
    if (when === 'after it') await talk(before)
    await before.shutdown()
    const after = await boot()
    await until('she waits again', () => after.agent.getRun(String(runId))?.status === 'waiting')
    if (when !== 'after it') await talk(after)
    expect(lines('ran.txt')).toBe(0)
    expect(after.sentinel.pendingApprovals()).toHaveLength(1)
    after.sentinel.decidePending(after.sentinel.pendingApprovals()[0]?.code ?? '', 'approve')
    await until('the run ends', () => after.agent.getRun(String(runId))?.status === 'done')
    expect(lines('ran.txt')).toBe(1)
    expect(after.agent.listMessages('s').filter(({ role }) => role !== 'tool').map(({ content }) => content)).toEqual(['Do it', '', 'How is the weather?', 'Sunny.', '', 'It is done.'])
    expect(standin.requests).toHaveLength(3)
  })

  it('lets a question wait through any number of restarts, and still counts what cuts off her work', async () => {
    await script([command('echo a >> ran.txt'), { content: 'A long answer that takes a while.', chunkSize: 1, chunkDelayMs: 100 }, { content: 'It is done.' }])
    let os = await boot()
    const runId = String((await post(os, '/api/messages', { text: 'Do it', sessionId: 's' })).runId)
    for (let i = 0; i < 5; i += 1) {
      await until('she waits', () => os.agent.getRun(runId)?.status === 'waiting')
      await os.shutdown()
      os = await boot()
    }
    await until('she waits again', () => os.agent.getRun(runId)?.status === 'waiting')
    // The step comes from the stream of the run, and doesn't stand in the conversation as well.
    const { messages } = await read(os, '/api/conversation?sessionId=s')
    expect((messages as { role: string, toolCalls?: object[] }[]).map(({ role, toolCalls = [] }) => [role, toolCalls.length])).toEqual([['user', 0], ['assistant', 0]])
    const seen: string[] = []
    os.agent.followRun(runId, 0, ({ event }) => { seen.push(event.type) }, () => undefined)?.()
    expect(seen.filter(type => type === 'tool-start')).toHaveLength(1)
    // It is one question, however often she had to ask it.
    const logged = async (): Promise<unknown> => (await read(os, '/api/log')).steps
    expect(await logged()).toMatchObject([{ tool: 'bash_exec', outcome: 'waiting', step: expect.stringContaining('ran.txt') as string }])
    os.sentinel.decidePending(os.sentinel.pendingApprovals()[0]?.code ?? '', 'approve')
    await until('she writes', () => standin.requests.length === 2)
    expect(await logged()).toMatchObject([{ tool: 'bash_exec', outcome: 'yes' }])
    await os.shutdown()
    os = await boot()
    await until('the run ends', () => os.agent.getRun(runId)?.status === 'done')
    expect(lines('ran.txt')).toBe(1)
    expect(os.agent.listMessages('s').at(-1)?.content).toBe('It is done.')

    const db = new DatabaseSync(join(home, 'state', 'agent.sqlite'))
    db.prepare("UPDATE runs SET status = 'running', resumes = waited + 3 WHERE id = ?").run(runId)
    db.close()
    await os.shutdown()
    os = await boot()
    expect(os.agent.getRun(runId)).toMatchObject({ status: 'failed', error: expect.stringContaining('restarted several times') as string })
  })

  it('answers a message once that a restart found taken up', async () => {
    await script([command('echo a >> ran.txt'), { content: 'A long answer about the weather.', chunkSize: 2, chunkDelayMs: 60 }, { content: 'Sunny.' }, { content: 'It is done.' }])
    const before = await boot()
    const { runId } = await post(before, '/api/messages', { text: 'Do it', sessionId: 's' })
    await until('she asks', () => before.sentinel.pendingApprovals().length === 1)
    const next = await post(before, '/api/messages', { text: 'How is the weather?', sessionId: 's' })
    await until('she writes', () => standin.requests.length === 2)
    await before.shutdown()
    const after = await boot()
    await until('she answers', () => after.agent.listMessages('s').at(-1)?.content === 'Sunny.')
    expect(after.agent.getRun(String(next.runId))?.status).toBe('done')
    after.sentinel.decidePending(after.sentinel.pendingApprovals()[0]?.code ?? '', 'approve')
    await until('the run ends', () => after.agent.getRun(String(runId))?.status === 'done')
    expect(lines('ran.txt')).toBe(1)
    expect(after.agent.listMessages('s').filter(({ content }) => content === 'How is the weather?')).toHaveLength(1)
    expect(standin.requests).toHaveLength(4)
  })

  it('says to everybody who waits that she shuts down, also about a message that was taken up', async () => {
    // The step is over soon, and then she is in the middle of the answer to both.
    await script([command('sleep 0.3'), { content: 'To both of you, word for word.', chunkSize: 3, chunkDelayMs: 100 }])
    const os = await boot()
    await post(os, '/api/nyx/policy', { id: 'commands', choice: 'allow' })
    const ask = (message: string): Promise<string> => os.agent.chat({ sessionId: 'tg:7', message, actor: 'telegram:7', durable: true }).then(({ text }) => `answered ${text}`, (error: Error) => error.message)
    const first = ask('one')
    await until('she asks', () => os.sentinel.pendingApprovals().length === 1)
    const second = ask('two')
    os.sentinel.decidePending(os.sentinel.pendingApprovals()[0]?.code ?? '', 'approve', 'owner')
    await until('she answers both', () => standin.requests.length >= 2 && JSON.stringify(standin.requests.at(-1)).includes('two'))
    await os.shutdown()
    expect(await Promise.all([first, second])).toEqual(['Nyx is shutting down.', 'Nyx is shutting down.'])
  })

  it('never starts a step again that a crash cut off', async () => {
    await script([command('echo a >> ran.txt; sleep 1'), { content: 'I will check first.' }])
    const before = await boot()
    await post(before, '/api/messages', { text: 'Do it', sessionId: 's' })
    await until('she asks', () => before.sentinel.pendingApprovals().length === 1)
    before.sentinel.decidePending(before.sentinel.pendingApprovals()[0]?.code ?? '', 'approve')
    await until('the command has started', () => lines('ran.txt') === 1)
    cpSync(home, join(folder, 'after'), { recursive: true })
    const after = await boot(join(folder, 'after'))
    await until('the run ends', () => after.agent.listRuns({ sessionId: 's' })[0]?.status === 'done')
    expect(lines('ran.txt')).toBe(1)
    const result = after.agent.listMessages('s').find(message => message.role === 'tool')
    expect(result?.content).toContain('It may or may not have finished')
  })

  it('writes an answer again that a restart cut off, and keeps the message only once', async () => {
    await script([{ content: 'A long answer that takes a while.', chunkSize: 2, chunkDelayMs: 40 }, { content: 'The whole answer.' }])
    const before = await boot()
    await post(before, '/api/messages', { text: 'Tell me', sessionId: 's' })
    await until('she writes', () => standin.requests.length === 1)
    await before.shutdown()
    const answers: { text: string }[] = []
    const after = await createNyxOs({
      homeDir: home, workspaceRoot: folder, port: 0,
      env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: standin.baseUrl },
      enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0,
    })
    open.push(after)
    after.kernel.on<{ text: string }>('agent:resumed-answer', (answer) => { answers.push(answer) })
    // A second program on the same files, such as `nyx doctor`, leaves the owner's turns alone.
    expect(after.agent.listRuns({ open: true })).toHaveLength(1)
    expect(standin.requests).toHaveLength(1)
    await after.listen()
    await until('the answer comes', () => answers.length === 1)
    expect(answers[0]?.text).toBe('The whole answer.')
    expect(after.agent.listMessages('s').map(message => message.content)).toEqual(['Tell me', 'The whole answer.'])
    // A phone that saw the start of the first try learns that it was cut off, instead of missing the new one.
    const seen: string[] = []
    after.agent.followRun(after.agent.listRuns({ sessionId: 's' })[0]?.id ?? '', 7, ({ event }) => { seen.push(event.type) }, () => { seen.push('end') })
    expect(seen[0]).toBe('resumed')
    expect(seen).toContain('text-delta')
    expect(seen.at(-1)).toBe('end')
  })

  it('doesn\'t go on with jobs that start again by themselves', async () => {
    await script([command('echo a >> ran.txt')])
    const before = await boot()
    const job = before.agent.startRun({ sessionId: 'job', message: 'Scheduled', actor: 'scheduler' })
    job.result?.catch(() => undefined)
    await until('she asks', () => before.sentinel.pendingApprovals().length === 1)
    await before.shutdown()
    const after = await boot()
    expect(after.sentinel.pendingApprovals()).toEqual([])
    expect(after.agent.getRun(job.runId)?.status).toBe('interrupted')
  })

  it('keeps what was written when the model breaks off or the owner stops her', async () => {
    await script([
      { content: 'Half an answer that breaks', chunkSize: 5, chunkDelayMs: 10, dropAfterChunks: 4 },
      { content: 'A slow answer that the owner stops.', chunkSize: 4, chunkDelayMs: 30 },
    ])
    const os = await boot()
    const broken = os.agent.startRun({ sessionId: 's', message: 'One', durable: true })
    await expect(broken.result).rejects.toThrow()
    expect(os.agent.getRun(broken.runId)).toMatchObject({ status: 'failed' })
    expect(os.agent.listMessages('s').at(-1)).toMatchObject({ role: 'assistant', content: expect.stringMatching(/^Half/) as string })

    const slow = os.agent.startRun({ sessionId: 's', message: 'Two', onEvent: (event) => { if (event.type === 'text-delta') os.agent.stopRun(slow.runId) } })
    await expect(slow.result).rejects.toThrow()
    expect(os.agent.getRun(slow.runId)?.status).toBe('stopped')
    expect(os.agent.listMessages('s').at(-1)?.content).toMatch(/^A sl/)
  })
})
