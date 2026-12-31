/** What the owner sees when the AI provider, a tool or she herself is in trouble. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Outside, command, lastWords, use, type Reply } from './support/nyx.ts'

describe('trouble, from outside', () => {
  const nyx = new Outside()
  let chat = ''
  let count = 0
  beforeAll(async () => { await nyx.start(); await nyx.allowCommands() })
  afterAll(async () => { await nyx.end() })
  beforeEach(() => { nyx.answer = () => undefined; chat = `trouble-${count += 1}` })
  const talk = (text: string): Promise<string> => nyx.talk(text, { sessionId: chat })
  /** One answer after the other. */
  const inOrder = (...replies: Reply[]): void => { let next = 0; nyx.answer = () => replies[next++] }

  it('asks a provider again that fails for a moment', async () => {
    inOrder({ status: 500 }, { content: 'Here again.' })
    expect(await talk('Hello')).toBe('Here again.')
  })

  it('says in plain words that a key is wrong, also to a device that comes later', async () => {
    nyx.answer = () => ({ status: 401, errorMessage: 'Authentication Fails' })
    const { runId } = await nyx.send('Hello', { sessionId: chat })
    const run = await nyx.over(runId)
    expect(run.status).toBe('failed')
    expect(run.error).toMatch(/key/i)
    expect((await nyx.get(`/api/conversation?sessionId=${chat}`)).problem).toBe(run.error)
  })

  it('asks once more after an empty answer', async () => {
    inOrder({ content: '' }, { content: 'Now I know.' })
    expect(await talk('Hello')).toBe('Now I know.')
    expect((await nyx.messages(chat))).toHaveLength(2)
  })

  it('preserves the beginning on a length cut-off and continues automatically from 5.1', async () => {
    // The upgrade job also exercises the previous release through this same public API.
    if (process.env.NYX_OUTSIDE_BIN && /^Nyx OS v(?:4[.]2|5[.]0)[.]0$/m.test(nyx.run('version').out)) {
      inOrder({ content: 'A very long', finishReason: 'length' })
      expect(await talk('Write a book')).toMatch(/^A very long[\s\S]*go on/)
      return
    }
    inOrder({ content: 'A very long', finishReason: 'length' }, {content:' story.'})
    expect(await talk('Write a book')).toBe('A very long story.')
  })

  it('never takes a declined answer for a good one', async () => {
    nyx.answer = () => ({ content: '', finishReason: 'content_filter' })
    const run = await nyx.over((await nyx.send('Hello', { sessionId: chat })).runId)
    expect(run).toMatchObject({ status: 'failed', error: expect.stringContaining('declined') })
  })

  it('tells the model when a command failed, and goes on', async () => {
    inOrder(command('ls /there/is/no/such/folder'), { content: 'It is not there.' })
    expect(await talk('Look')).toBe('It is not there.')
    expect(lastWords(nyx.requests.at(-1)!)).toMatch(/No such file/)
  })

  it('runs nothing from a call with broken arguments', async () => {
    inOrder({ toolCalls: [{ name: 'bash_exec', arguments: '{"command": "echo x > broken.txt' }] }, { content: 'Sorry.' })
    expect(await talk('Go')).toBe('Sorry.')
    expect(nyx.file('broken.txt')).toBeUndefined()
    expect(lastWords(nyx.requests.at(-1)!)).toContain('did not run')
  })

  it('goes on after a call for a tool that doesn\'t exist', async () => {
    inOrder(use('make_coffee', {}), { content: 'I can\'t make coffee.' })
    expect(await talk('Coffee, please')).toBe('I can\'t make coffee.')
  })

  it('doesn\'t go round in circles for ever', async () => {
    nyx.answer = request => (request.tools?.length ?? 0) > 0 && nyx.requests.length < 200 ? command('true') : { content: 'I stop here.' }
    const run = await nyx.over((await nyx.send('Work', { sessionId: chat })).runId, 30_000)
    expect(run.steps).toBeLessThanOrEqual(30)
    expect(run.toolCalls).toBeLessThanOrEqual(30)
  }, 40_000)

  it('makes no paid call once the daily limit is reached', async () => {
    await nyx.post('/api/nyx/daily-limit', { usd: 0.000001 })
    try {
      await nyx.over((await nyx.send('One', { sessionId: chat })).runId)
      const before = nyx.requests.length
      const run = await nyx.over((await nyx.send('Two', { sessionId: chat })).runId)
      expect(run.status).toBe('failed')
      expect(run.error).toMatch(/limit/i)
      expect(nyx.requests.length).toBe(before)
    } finally {
      await nyx.post('/api/nyx/daily-limit', { usd: 10 })
    }
  })
})
