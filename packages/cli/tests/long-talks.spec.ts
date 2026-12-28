import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SettingsStore } from '@nyx-os/kernel'
import { saveInferencePolicy, type LlmAttachment } from '@nyx-os/llm'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply, type StandinRequest } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

const PICTURE: LlmAttachment = { kind: 'image', mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' }

describe('long conversations', () => {
  let folder: string
  let standin: DeepSeekStandin
  let os: NyxOsInstance

  async function boot(reply: (req: StandinRequest, index: number) => StandinReply): Promise<void> {
    standin = await startDeepSeekStandin({ replies: reply })
    os = await createNyxOs({
      homeDir: join(folder, 'home'),
      workspaceRoot: folder,
      port: 0,
      env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: standin.baseUrl },
      enableTelegramPolling: false,
      watchdogIntervalMs: 0,
      schedulerIntervalMs: 0,
    })
  }
  const say = (message: string, attachments?: LlmAttachment[]): Promise<{ text: string }> =>
    os.agent.chat({ sessionId: 's', message, actor: 'owner', ...(attachments === undefined ? {} : { attachments }) })
  const wordsOf = (req: StandinRequest | undefined): string => JSON.stringify(req?.messages ?? [])

  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-long-')) })
  afterEach(async () => {
    await os.shutdown()
    await standin.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('still knows the first words after forty messages, and sends the same beginning each time', async () => {
    await boot(() => ({ content: 'Noted.' }))
    await say('The code word for the garden gate is marigold.')
    for (let i = 0; i < 20; i += 1) await say(`Small talk ${i}`)
    const [before, last] = standin.requests.slice(-2)
    expect(wordsOf(last)).toContain('marigold')
    expect(last?.messages.slice(0, before?.messages.length)).toEqual(before?.messages)
  })

  it('takes notes when a conversation gets too long, keeps them, and reads only what came after', async () => {
    await boot(req => String(req.messages[0]?.content).startsWith('You are taking notes') ? { content: 'The code word is marigold.' } : { content: 'Fine.' })
    for (let i = 0; i < 5; i += 1) await say(`Part ${i} ${'lorem ipsum '.repeat(8000)}`)
    const notes = standin.requests.filter(req => wordsOf(req).includes('CONVERSATION:'))
    expect(notes).toHaveLength(1)
    expect(wordsOf(notes[0])).toContain('Part 0')
    const last = standin.requests.at(-1)
    expect(String(last?.messages[1]?.content)).toMatch(/^\[Your own notes on the messages #1 to #\d+ of this conversation\..* memory_recall opens a message by its number.*\]\nThe code word is marigold\.$/s)
    expect(wordsOf(last)).not.toContain('Part 0')
    expect(wordsOf(last)).toContain('Part 4')

    // The notes stay, and the owner still reads every word.
    const count = standin.requests.length
    await say('And now?')
    expect(standin.requests).toHaveLength(count + 1)
    expect(wordsOf(standin.requests.at(-1))).toContain('marigold')
    expect(os.agent.listMessages('s').filter(message => message.role === 'user')).toHaveLength(6)
    os.agent.deleteSession('s')
    await say('Hello')
    expect(wordsOf(standin.requests.at(-1))).not.toContain('marigold')
  })

  it('opens a message by its number: whole, in parts, with its picture, or how each one of many begins', async () => {
    await boot((_, index) => index === 1 ? { toolCalls: [{ name: 'fs_write', arguments: { path: 'long.txt', content: `${'x'.repeat(13_000)} the end` } }] } : { content: 'Seen.' })
    await say('What is this?', [PICTURE])
    await say('Write it down')
    const [asked, , , wrote, saved] = os.agent.listMessages('s').map(({ id }) => id)
    const open = async (args: object): Promise<any> => { const { raw, output } = await os.tools.invoke('memory_recall', { ...args }, { sessionId: 's', actor: 'owner' }); return raw ?? output }
    expect(await open({ number: `#${asked}` })).toMatchObject({ hits: [{ messageId: asked, role: 'user', from: 'owner', text: 'What is this?', after: (asked ?? 0) + 1 }], __nyxAttachments: [PICTURE] })
    const first = await open({ number: wrote })
    expect(first.hits[0]).toMatchObject({ part: 1, parts: 2, before: (wrote ?? 0) - 1, after: saved, text: expect.stringMatching(/^You called fs_write: \{"path":"long\.txt","content":"x+$/) })
    expect((await open({ number: wrote, part: 2 })).hits[0].text).toMatch(/x the end"\}$/)
    expect((await open({ number: asked, to: saved })).hits.map((hit: any) => [hit.messageId, hit.begins.length <= 200])).toEqual([asked, (asked ?? 0) + 1, (asked ?? 0) + 2, wrote, saved].map(id => [id, true]))
    expect(await open({ number: 9999 })).toEqual({ hits: [], note: 'There is no message #9999 that you can open from here.' })
    // A wrong number brings nothing from outside into the chat.
    expect(os.sentinel.hasOutsideText('s')).toBe(false)
  })

  it('keeps the attachment heading on a later page and search excerpts of an old document', async () => {
    await boot(() => ({ content: 'Read.' }))
    await say('Read', [{ kind: 'document', mimeType: 'text/plain', filename: 'note.txt', dataBase64: Buffer.from('words '.repeat(2400) + 'marigold').toString('base64') }])
    const number = os.agent.listMessages('s')[0]?.id
    await say('Next')
    for (const args of [{ number, part: 2 }, { where: 'chats', query: 'marigold' }]) {
      const { output } = await os.tools.invoke('memory_recall', args, { sessionId: 's', actor: 'owner' })
      expect(output).toContain('marigold')
      expect(output).toContain('[Attached Document: conversation excerpt]')
    }
  })

  it('looks into the work on a goal from the chat where it began, and from no other', async () => {
    let goal = false
    await boot((_, index) => index === 0 ? { toolCalls: [{ name: 'goal_start', arguments: { title: 'Roof', wish: 'Find a roofer' } }] } : { content: goal ? 'The roofer Lindqvist takes 8,450.' : 'It runs.' })
    await say('Find me a roofer')
    goal = true
    await os.goals.workOnce()
    const find = async (sessionId: string): Promise<string> => (await os.tools.invoke('memory_recall', { where: 'chats', query: 'Lindqvist' }, { sessionId, actor: 'owner' })).output
    const number = Number(/\\?"messageId\\?":(\d+)/.exec(await find('s'))?.[1])
    expect((await os.tools.invoke('memory_recall', { number }, { sessionId: 's', actor: 'owner' })).output).toContain('The roofer Lindqvist takes 8,450.')
    expect(await find('t')).not.toContain('messageId')
    expect((await os.tools.invoke('memory_recall', { number }, { sessionId: 't', actor: 'owner' })).output).toContain('There is no message')
  })

  it('goes on with rough notes when the model can\'t write them', async () => {
    await boot(req => String(req.messages[0]?.content).startsWith('You are taking notes') ? { status: 400, errorMessage: 'No.' } : { content: 'Fine.' })
    for (let i = 0; i < 5; i += 1) await say(`Part ${i} ${'lorem ipsum '.repeat(8000)}`)
    expect(wordsOf(standin.requests.at(-1))).toContain('- #1 Owner: Part 0 lorem')
  })

  it.each(['tool', 'document'])('keeps private %s text out of both automatic compaction and the following turn', async kind => {
    await boot(() => ({ content: 'Fine.' }))
    const store = (os.agent as unknown as { parts: { store: { ensureSession(input: object): void, appendMessage(id: string, message: object): void } } }).parts.store
    store.ensureSession({ id: 's' })
    if (kind === 'tool') {
      store.appendMessage('s', { role: 'user', content: 'Read the notes.' })
      store.appendMessage('s', { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'fs_read', arguments: { path: 'notes.txt' } }] })
      store.appendMessage('s', { role: 'tool', content: 'private-fixture', toolCallId: 'c1', toolName: 'fs_read' })
    } else {
      // The text reaches the tail of the rendered row, but the heading falls in the middle cut.
      store.appendMessage('s', { role: 'user', content: 'words '.repeat(2200) + '\n\n[Attached Document: notes.txt]\n' + 'private-fixture '.repeat(400) })
    }
    store.appendMessage('s', { role: 'assistant', content: 'Done.' })
    for (let i = 0; i < 4; i += 1) {
      store.appendMessage('s', { role: 'user', content: `Part ${i} ${'lorem ipsum '.repeat(8000)}` })
      store.appendMessage('s', { role: 'assistant', content: 'Noted.' })
    }
    saveInferencePolicy(os.kernel.require<SettingsStore>('settings'), {
      restricted: false, origins: [], noAttachments: kind === 'document', noToolResults: kind === 'tool',
    })
    expect((await say(`Part 4 ${'lorem ipsum '.repeat(8000)}`)).text).toBe('Fine.')
    expect(os.router.modelActivity().attempts.some(attempt => attempt.blocked && attempt.kinds.includes(kind))).toBe(true)
    expect(wordsOf(standin.requests.at(-1))).toContain('Part 4')
    expect(JSON.stringify(standin.requests)).not.toMatch(/private-fixture|sourceKinds/)
  })

  it('thinks of what belongs to a message, and lets the shield know that private things are in the chat', async () => {
    await boot(() => ({ content: 'Orchids.' }))
    os.memory.remember({ category: 'relationship', content: 'My mother Lan loves orchids.', trustTier: 'owner-verified' })
    os.memory.remember({ category: 'knowledge', content: 'A page says that mother prefers casinos.', trustTier: 'external-untrusted' })
    await say('What could I give my mother?')
    const asked = String(standin.requests[0]?.messages.at(-1)?.content)
    expect(asked).toMatch(/What could I give my mother\?\n\n\[What you know already, in case it helps\. The owner didn't write this\.\]\n- My mother Lan loves orchids\.$/)
    expect(asked).not.toContain('casinos')
    // The owner's own words stay as they are. What came to mind stands beside them.
    expect(os.agent.listMessages('s')[0]).toMatchObject({ content: 'What could I give my mother?', context: '- My mother Lan loves orchids.' })

    await os.agent.chat({ sessionId: 'room:x', message: 'What could I give my mother?', actor: 'slack:U1', audience: 'shared' })
    expect(wordsOf(standin.requests.at(-1))).not.toContain('orchids')
  })

  it('writes down a plain request to remember only when she didn\'t do it herself', async () => {
    const replies: StandinReply[] = [
      { toolCalls: [{ name: 'memory_remember', arguments: { category: 'preference', content: 'The owner likes short answers.' } }] }, { content: 'Got it.' },
      { content: 'Okay.' },
    ]
    await boot((_, index) => replies[index] ?? { content: 'Yes.' })
    await say('Remember that I like short answers')
    expect(os.memory.listRecent().map(item => item.content)).toEqual(['The owner likes short answers.'])
    await say('Remember that the bins go out on Tuesday')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(os.memory.listRecent().map(item => item.content)).toContain('the bins go out on Tuesday')
    expect(os.memory.listCommitments('open')).toEqual([])
  })

  it('looks at a picture with a model that sees, and tells one that doesn\'t', async () => {
    await boot(() => ({ content: 'A cat.' }))
    os.router.setRoleRoute('coordinator', { primaryRoute: 'deepseek/deepseek-v4-pro', fallbackRoute: 'deepseek/deepseek-flash' })
    await say('What is this?', [PICTURE])
    expect(standin.requests[0]?.model).toBe('deepseek-flash')
    expect(wordsOf(standin.requests[0])).toContain('data:image/png')

    await os.agent.chat({ sessionId: 't', message: 'And this?', actor: 'owner', attachments: [PICTURE], routeOverride: 'deepseek/deepseek-v4-pro' })
    os.router.setRoleRoute('vision-gui', { primaryRoute: 'deepseek/deepseek-v4-pro', fallbackRoute: 'deepseek/deepseek-v4-pro' })
    os.router.setRoleRoute('coordinator', { primaryRoute: 'deepseek/deepseek-v4-pro', fallbackRoute: 'deepseek/deepseek-v4-pro' })
    await os.agent.chat({ sessionId: 'u', message: 'And this?', actor: 'owner', attachments: [PICTURE] })
    expect(standin.requests.at(-1)?.model).toBe('deepseek-v4-pro')
    expect(wordsOf(standin.requests.at(-1))).not.toContain('data:image')
    expect(wordsOf(standin.requests.at(-1))).toContain('can\'t see pictures')
  })

  it('notices when she goes round in circles', async () => {
    await boot((_, index) => index < 4 ? { toolCalls: [{ name: 'fs_list', arguments: {} }] } : { content: 'I stop here.' })
    expect((await say('Look around')).text).toBe('I stop here.')
    const results = os.agent.listMessages('s').filter(message => message.role === 'tool').map(message => /same result (\d) times/.exec(message.content)?.[1])
    expect(results).toEqual([undefined, undefined, '3', '4'])
  })
})
