import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineTool } from '@nyx-os/kernel'
import { countText, type LlmMessage, type LlmStreamEvent, type LlmStreamRequest, type NyxLlmService } from '@nyx-os/llm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply, type StandinRequest } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

const file = (name: number, lines: number): string => Array.from({ length: lines }, (_, line) => `line ${name}-${line} of the file`).join('\n')
const NOTES = /^You are taking notes/
const TOLD = /Your context is (\d+)% full, and \d+% is #(\d+) to #(\d+)/

/** How many characters a provider reads for the full price, when it remembers the beginning of the last requests. */
function fullPrice(requests: readonly StandinRequest[]): { readonly read: number, readonly full: number } {
  const texts = requests.map(({ tools, messages }) => JSON.stringify([tools ?? [], messages]))
  const known = (text: string, before: string): number => { let at = 0; while (at < text.length && text[at] === before[at]) at += 1; return at }
  return {
    read: texts.reduce((sum, text) => sum + text.length, 0),
    full: texts.reduce((sum, text, index) => sum + text.length - Math.max(0, ...texts.slice(Math.max(0, index - 4), index).map(before => known(text, before))), 0),
  }
}

describe('a long job', () => {
  let folder: string
  let model: DeepSeekStandin
  let os: NyxOsInstance

  async function boot(replies: (req: StandinRequest, index: number) => StandinReply): Promise<void> {
    model = await startDeepSeekStandin({ replies })
    os = await createNyxOs({ homeDir: join(folder, 'home'), workspaceRoot: join(folder, 'work'), port: 0, env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: model.baseUrl }, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0 })
    os.tools.register(defineTool({ name: 'look', description: 'Look.', parameters: { at: { type: 'integer' } }, execute: ({ at }: { at: number }) => at === 1 ? `${file(1, 250)}\nThe invoice of the roofer is INV-20931.\n${file(2, 250)}` : file(at, 550) }))
    os.tools.register(defineTool({ name: 'save', description: 'Save.', parameters: { text: { type: 'string' } }, execute: () => 'saved' }))
  }
  const say = (message: string, more: object = {}): Promise<{ text: string }> => os.agent.chat({ sessionId: 's', message, actor: 'owner', maxSteps: 60, ...more })
  const lastOf = (req: StandinRequest): string => String(req.messages.at(-1)?.content)
  const tokensOf = (req: StandinRequest): number => countText(JSON.stringify([req.tools ?? [], req.messages]), os.llm.profile('deepseek/deepseek-flash'))
  /** One step after the other: she looks, saves long texts, and ends each part with a word. */
  function worker(steps: number): (req: StandinRequest) => StandinReply {
    let done = 0
    return () => {
      done += 1
      if (done % (steps + 1) === 0) return { content: 'That part is done.' }
      return { toolCalls: [done % 3 === 0 ? { name: 'save', arguments: { text: file(done, 550) } } : { name: 'look', arguments: { at: done } }] }
    }
  }

  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-job-')) })
  afterEach(async () => {
    await os.shutdown()
    await model.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('goes on for 200 messages with her own notes, and can still open everything from its beginning', async () => {
    const work = worker(9)
    let folds = 0
    let find: ((req: StandinRequest) => StandinReply) | undefined
    await boot((req) => {
      const [, , from, to] = TOLD.exec(lastOf(req)) ?? []
      if (find === undefined && from !== undefined) {
        folds += 1
        return { toolCalls: [{ name: 'context_fold', arguments: { from: Number(from), to: Number(to), note: `Done: the files up to #${to} are read. ${'One more fact with its number. '.repeat(40)}` } }] }
      }
      return find === undefined ? work(req) : find(req)
    })
    await say('The code word for the garden gate is marigold-4471. Now read the files, part 0.')
    for (let part = 1; part < 10; part += 1) await say(`Go on with part ${part}`)

    expect(os.agent.listMessages('s', 1000).length).toBeGreaterThanOrEqual(200)
    expect(folds).toBeGreaterThanOrEqual(3)
    // The stand-in refuses a call without its result, and a result without its call.
    expect(model.refusals).toEqual([])
    expect(Math.max(...model.requests.map(tokensOf))).toBeLessThan(110_000)
    // She made room in time each time, so nobody had to take notes for her.
    expect(model.requests.some(req => NOTES.test(String(req.messages[0]?.content)))).toBe(false)
    const { read, full } = fullPrice(model.requests)
    expect(full / read).toBeLessThan(0.14)

    // The notes stand beside each other, each in its place.
    const last = model.requests.at(-1)
    const notes = (last?.messages ?? []).filter(({ content }) => String(content).startsWith('[Your own notes on the messages #'))
    expect(notes).toHaveLength(folds)
    expect(JSON.stringify(last?.messages)).not.toMatch(/marigold-4471|INV-20931/)

    const steps: ((req: StandinRequest) => StandinReply)[] = [
      () => ({ toolCalls: [{ name: 'memory_recall', arguments: { where: 'chats', query: 'what was the code word for the gate?' } }, { name: 'memory_recall', arguments: { where: 'chats', query: 'invoice of the roofer' } }] }),
      req => ({ toolCalls: req.messages.slice(-2).map(({ content }) => ({ name: 'memory_recall', arguments: { number: Number(/"messageId":(\d+)/.exec(String(content))?.[1]) } })) }),
      req => ({ content: req.messages.slice(-2).map(({ content }) => /marigold-\d+|INV-\d+/.exec(String(content))?.[0]).join(' ') }),
    ]
    find = req => steps.shift()?.(req) ?? { content: 'Nothing.' }
    expect((await say('What is the code word, and which invoice was it?')).text).toBe('marigold-4471 INV-20931')
  }, 60_000)

  it('makes room by itself when she doesn\'t, in big steps, so that the beginning of one long turn stays the same', async () => {
    await boot((req) => NOTES.test(String(req.messages[0]?.content)) ? { content: 'Open: nothing. #2' } : worker40(req))
    const worker40 = worker(40)
    await say('Read and write forty files')
    expect(model.refusals).toEqual([])
    expect(Math.max(...model.requests.map(tokensOf))).toBeLessThan(120_000)
    // Before, each step past the limit changed the beginning, and 45% were read for the full price.
    const { read, full } = fullPrice(model.requests)
    expect(full / read).toBeLessThan(0.15)
    const [first, second] = model.requests.slice(-2).map(({ messages }) => messages)
    expect(second?.slice(0, first?.length)).toEqual(first)
    // Long arguments are short too, and say where the rest is.
    expect(JSON.stringify(first)).toMatch(/characters left out\. #\d+ has all of it/)

    // The next message finds the conversation as this one left it, also after a restart.
    const short = model.requests.at(-1)?.messages.slice(1, 40)
    await os.shutdown()
    await model.close()
    await boot(() => ({ content: 'Fine.' }))
    await say('Thanks')
    expect(model.requests.at(-1)?.messages.slice(1, 40)).toEqual(short)
  }, 60_000)

  it('fits a small model too, whatever comes, and parts no call from its result', async () => {
    await boot(() => ({ content: 'Never asked.' }))
    const llm: NyxLlmService = os.llm
    llm.upsertCustomProvider({ id: 'home', name: 'Home', protocol: 'openai', baseUrl: 'http://127.0.0.1:1/v1', models: ['tiny'], updatedAt: 0 })
    const requests: LlmStreamRequest[] = []
    let step = 0
    llm.setDriver('home', async function* (_endpoint, req): AsyncGenerator<LlmStreamEvent, void> {
      requests.push(req)
      const calls = NOTES.test(req.systemPrompt ?? '') || step >= 24 ? [] : [1, 2].map(n => ({ id: `c${step}-${n}`, name: n === 2 && step % 4 === 0 ? 'save' : 'look', arguments: n === 2 && step % 4 === 0 ? { text: file(step, 2000) } : { at: step * 10 + n } }))
      if (calls.length === 0) yield { type: 'text-delta', delta: 'Decided: go on. #1' }
      else step += 1
      for (const call of calls) yield { type: 'tool-call', call }
      yield { type: 'done', stopReason: 'stop', routeUsed: 'home/tiny' }
    })
    const profile = llm.profile('home/tiny')
    expect(profile.window).toBe(32_768)
    await say(`Read this. ${'今天天气很好。'.repeat(8000)}`, { routeOverride: 'home/tiny' })
    await say('And once more', { routeOverride: 'home/tiny' })
    expect(requests.length).toBeGreaterThan(25)
    for (const { messages, systemPrompt, tools } of requests) {
      expect(countText(`${systemPrompt}${JSON.stringify(tools ?? [])}${messages.map(({ content, toolCalls }) => `${content}${JSON.stringify(toolCalls ?? [])}`).join('')}`, profile)).toBeLessThan(profile.window)
      expectWhole(messages)
    }
    expect(JSON.stringify(requests.at(-1)?.messages)).not.toContain('Tool execution interrupted')
  }, 60_000)
})

function expectWhole(messages: readonly LlmMessage[]): void {
  let open = new Set<string>()
  for (const { role, toolCallId = '', toolCalls = [] } of messages) {
    if (role === 'tool') { expect(open.delete(toolCallId)).toBe(true); continue }
    expect(open.size).toBe(0)
    open = new Set(toolCalls.map(({ id }) => id))
  }
  expect(open.size).toBe(0)
}
