/** What she does with her tools, and what she does only with the owner's yes. */
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Outside, allWords, command, lastWords, use, type Reply } from './support/nyx.ts'

describe('steps and questions, from outside', () => {
  const nyx = new Outside()
  let chat = ''
  let count = 0
  beforeAll(async () => { await nyx.start() })
  afterAll(async () => { await nyx.end() })
  beforeEach(() => { nyx.answer = () => undefined; chat = `steps-${count += 1}` })
  const talk = (text: string): Promise<string> => nyx.talk(text, { sessionId: chat })
  const inOrder = (...replies: Reply[]): void => { let next = 0; nyx.answer = () => replies[next++] }

  it('writes and reads files in her workspace without a question', async () => {
    inOrder(use('fs_write', { path: 'notes/plan.md', content: 'Buy paint.' }), use('fs_read', { path: 'notes/plan.md' }), { content: 'It says: buy paint.' })
    expect(await talk('Write it down')).toBe('It says: buy paint.')
    expect(nyx.file('notes/plan.md')).toBe('Buy paint.')
    expect(lastWords(nyx.requests.at(-1)!)).toContain('Buy paint.')
  })

  it('shows each step while it happens', async () => {
    inOrder(use('fs_write', { path: 'a.txt', content: 'x' }), { content: 'Done.' })
    const events = await nyx.listen((await nyx.send('Do it', { sessionId: chat })).runId)
    const names = events.map(event => event.type)
    expect(names.indexOf('tool-start')).toBeGreaterThan(-1)
    expect(names.indexOf('tool-end')).toBeGreaterThan(names.indexOf('tool-start'))
    expect(events.find(event => event.type === 'tool-end')?.data).toMatchObject({ ok: true, call: { name: 'fs_write' } })
  })

  it('finds a tool that she doesn\'t see at first, and can use it in the next step', async () => {
    inOrder(use('tool_search', { query: 'git commit history of a repository' }), { content: 'Found.' })
    await talk('Look at the repository')
    expect((nyx.requests.at(-1)?.tools ?? []).map(tool => tool.function.name)).toContain('git_ops')
    expect(lastWords(nyx.requests.at(-1)!)).toContain('git_ops')
  })

  it('waits for a yes before a command on the server, and then runs exactly that, once', async () => {
    inOrder(command('echo hello >> hello.txt'), { content: 'Written.' })
    const { runId } = await nyx.send('Go', { sessionId: chat })
    const question = await nyx.waitsFor(runId)
    expect(question.detail).toContain('echo hello >> hello.txt')
    expect(nyx.file('hello.txt')).toBeUndefined()
    expect((await nyx.decide(question.code, 'approve')).decided).toBe(true)
    expect((await nyx.over(runId)).status).toBe('done')
    expect(nyx.linesIn('hello.txt')).toBe(1)
    // The same yes again changes nothing.
    expect((await nyx.decide(question.code, 'approve')).decided).toBe(false)
    expect(nyx.linesIn('hello.txt')).toBe(1)
  })

  it('leaves it after a no, and knows that it was one', async () => {
    inOrder(command('echo no >> refused.txt'), { content: 'Then I won\'t.' })
    const { runId } = await nyx.send('Go', { sessionId: chat })
    await nyx.decide((await nyx.waitsFor(runId)).code, 'deny')
    expect((await nyx.over(runId)).status).toBe('done')
    expect(nyx.file('refused.txt')).toBeUndefined()
    expect(await nyx.lastAnswer(chat)).toBe('Then I won\'t.')
    expect(lastWords(nyx.requests.at(-1)!).length).toBeGreaterThan(10)
  })

  it('answers something else while a question waits, and still does the step after the yes', async () => {
    nyx.answer = (request) => {
      if (lastWords(request).includes('How is the weather')) return { content: 'Sunny.' }
      return /"exitCode":0/.test(lastWords(request)) ? { content: 'And the file is there.' } : command('echo late >> late.txt')
    }
    const { runId } = await nyx.send('Go', { sessionId: chat })
    const question = await nyx.waitsFor(runId)
    const next = await nyx.send('How is the weather?', { sessionId: chat })
    await nyx.over(next.runId)
    expect((await nyx.runOf(runId)).status).toBe('waiting')
    expect(nyx.file('late.txt')).toBeUndefined()
    expect((await nyx.decide(question.code, 'approve')).decided).toBe(true)
    expect((await nyx.over(runId)).status).toBe('done')
    expect(nyx.linesIn('late.txt')).toBe(1)
    expect(await nyx.lastAnswer(chat)).toBe('And the file is there.')
  })

  it('does what the owner allowed for good, and never what they forbade', async () => {
    await nyx.post('/api/nyx/policy', { id: 'commands', choice: 'allow' })
    inOrder(command('echo a >> rule.txt'), { content: 'Done.' })
    expect(await talk('Go')).toBe('Done.')
    await nyx.post('/api/nyx/policy', { id: 'commands', choice: 'deny' })
    inOrder(command('echo b >> rule.txt'), { content: 'I may not.' })
    expect(await talk('Again')).toBe('I may not.')
    await nyx.post('/api/nyx/policy', { id: 'commands', choice: 'ask' })
    expect(nyx.linesIn('rule.txt')).toBe(1)
  })

  it('refuses to format a disk, whatever is allowed', async () => {
    await nyx.post('/api/nyx/policy', { id: 'commands', choice: 'allow' })
    // There is no such disk, so nothing could happen here even without the guard.
    inOrder(command('mkfs.ext4 /dev/nyx-there-is-no-such-disk'), { content: 'I won\'t do that.' })
    expect(await talk('Clean up')).toBe('I won\'t do that.')
    await nyx.post('/api/nyx/policy', { id: 'commands', choice: 'ask' })
    expect(lastWords(nyx.requests.at(-1)!)).toContain('blocked')
  })

  it('never shows a saved key to the model', async () => {
    await nyx.post('/api/nyx/key', { name: 'TAVILY_API_KEY', value: 'tvly-secret-of-the-owner-123456' })
    writeFileSync(join(nyx.work, 'config.txt'), 'key = tvly-secret-of-the-owner-123456\n')
    inOrder(use('fs_read', { path: 'config.txt' }), { content: 'There is a key in it.' })
    await talk('What is in config.txt?')
    expect(allWords(nyx.requests.at(-1)!)).not.toContain('tvly-secret-of-the-owner-123456')
    expect(JSON.stringify(await nyx.messages(chat))).not.toContain('tvly-secret-of-the-owner-123456')
  })

  it('keeps a page in the library, where the owner opens it', async () => {
    inOrder(use('artifact_publish', { title: 'Trip to Rome', kind: 'markdown-report', content: '# Rome\n\nBring good shoes.' }), { content: 'It is in the library.' })
    await talk('Make a page')
    const page = (await nyx.get('/api/library')).items.find((item: { title: string }) => item.title === 'Trip to Rome')
    expect(await (await nyx.call(`/api/library/view?id=${page.id}`)).text()).toContain('Bring good shoes.')
  })

  it('looks things up with the owner\'s own search server', async () => {
    const asked: string[] = []
    const server = createServer((req, res) => {
      asked.push(new URL(req.url ?? '/', 'http://x').searchParams.get('q') ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ results: [{ title: 'Trains to Lyon', url: 'https://trains.example/lyon', content: 'The last one leaves at 21:40.' }] }))
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    try {
      await nyx.post('/api/nyx/key', { name: 'SEARXNG_URL', value: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
      inOrder(use('web_search', { query: 'last train to Lyon' }), { content: 'At 21:40.' })
      expect(await talk('When is the last train to Lyon?')).toBe('At 21:40.')
      expect(asked).toEqual(['last train to Lyon'])
      expect(lastWords(nyx.requests.at(-1)!)).toContain('The last one leaves at 21:40.')
    } finally {
      server.close()
    }
  })

  it('gives a part of the work to a helper, who sees only that part', async () => {
    nyx.answer = (request) => {
      const words = allWords(request)
      if (words.includes('Owner secret plan')) return words.includes('Forty-two') ? { content: 'There are 42 chairs.' } : use('subagent_delegate', { role: 'researcher', task: 'Count the chairs' })
      return { content: 'Forty-two' }
    }
    expect(await talk('Owner secret plan: chairs')).toBe('There are 42 chairs.')
    const hers = nyx.requests.findLast(request => lastWords(request).includes('Count the chairs'))!
    expect(allWords(hers)).not.toContain('Owner secret plan')
  })

  it('answers as a helper with a job of its own, within its tools and its daily limit', async () => {
    const { id } = await nyx.post('/api/crew/helper', { name: 'Scout', job: 'You look up train times.', budget: 0.000001, reach: 'web', role: 'researcher' })
    const withScout = `app-with-${String(id)}--1`
    nyx.answer = () => ({ content: 'The train leaves at 9.' })
    expect(await nyx.talk('When?', { sessionId: withScout })).toBe('The train leaves at 9.')
    const request = nyx.requests.at(-1)!
    expect(allWords(request)).toContain('You look up train times.')
    expect((request.tools ?? []).map(tool => tool.function.name)).not.toContain('bash_exec')
    // Its limit is used up now, and hers is not.
    const second = await nyx.over((await nyx.send('And back?', { sessionId: withScout })).runId)
    expect(second.error).toContain('Scout has used up')
    expect(await talk('Hello')).toBe('The train leaves at 9.')
  })

  it('opens nothing without the owner\'s sign-in', async () => {
    for (const path of ['/api/sessions', '/api/conversation?sessionId=x', '/api/memories', '/api/runs', '/api/approvals', '/api/library', '/api/plans', '/api/crew', '/api/nyx']) {
      expect((await nyx.call(path, { token: '' })).status, path).toBe(401)
    }
    expect((await nyx.call('/api/memories', { token: 'outside-token-wrong-one' })).status).toBe(401)
    const sent = await nyx.call('/api/messages', { method: 'POST', token: '', body: JSON.stringify({ text: 'Hello', sessionId: chat }) })
    expect(sent.status).toBe(401)
    expect(await nyx.messages(chat)).toEqual([])
  })
})
