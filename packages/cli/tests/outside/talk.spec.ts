/** A conversation, as the owner has it: words come and go, and nothing is lost, said twice or mixed up. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Outside, allWords, lastWords, readEvents, until, wait, wordsOf } from './support/nyx.ts'

describe('a conversation, from outside', () => {
  const nyx = new Outside()
  let chat = ''
  let count = 0
  beforeAll(async () => { await nyx.start() })
  afterAll(async () => { await nyx.end() })
  beforeEach(() => { nyx.answer = () => undefined; chat = `talk-${count += 1}` })
  const talk = (text: string, more: object = {}): Promise<string> => nyx.talk(text, { sessionId: chat, ...more })

  it('answers, and keeps both messages', async () => {
    nyx.answer = () => ({ content: 'Hello Joseph.' })
    expect(await talk('Hi Nyx')).toBe('Hello Joseph.')
    expect((await nyx.messages(chat)).map(({ role, content }) => [role, content])).toEqual([['user', 'Hi Nyx'], ['assistant', 'Hello Joseph.']])
  })

  it('shows the words as they come, and a second device that joins later sees all of them', async () => {
    nyx.answer = () => ({ content: 'One two three four five six seven eight.', chunkSize: 4, chunkDelayMs: 25 })
    const { runId } = await nyx.send('Count', { sessionId: chat })
    const early = nyx.listen(runId)
    await until('she is speaking', async () => (await nyx.runOf(runId)).status === 'running')
    await wait(120)
    const late = nyx.listen(runId)
    for (const events of [await early, await late]) {
      expect(events.filter(event => event.type === 'text-delta').map(event => event.data.delta).join('')).toBe('One two three four five six seven eight.')
      expect(events.at(-1)).toMatchObject({ type: 'end', data: { status: 'done' } })
    }
    expect((await early).filter(event => event.type === 'text-delta').length).toBeGreaterThan(3)
  })

  it('goes on from where a phone lost the connection, with nothing twice', async () => {
    nyx.answer = () => ({ content: 'Alpha beta gamma delta epsilon.', chunkSize: 4, chunkDelayMs: 25 })
    const { runId } = await nyx.send('Letters', { sessionId: chat })
    const phone = new AbortController()
    const reader = (await nyx.call(`/api/runs/stream?id=${runId}`, { signal: phone.signal })).body!.getReader()
    let seen = ''
    while (!seen.includes('text-delta')) seen += new TextDecoder().decode((await reader.read()).value)
    phone.abort()
    const first = readEvents(seen)
    const rest = await nyx.listen(runId, first.at(-1)?.id ?? 0)
    const words = [...first, ...rest].filter(event => event.type === 'text-delta').map(event => event.data.delta).join('')
    expect(words).toBe('Alpha beta gamma delta epsilon.')
  })

  it('takes a message that was sent twice as one', async () => {
    const first = await nyx.send('Once', { sessionId: chat, clientKey: 'key-1' })
    expect(await nyx.send('Once', { sessionId: chat, clientKey: 'key-1' })).toEqual(first)
    await nyx.over(first.runId)
    expect((await nyx.messages(chat)).filter(message => message.role === 'user')).toHaveLength(1)
  })

  it('answers two messages of one chat in their order', async () => {
    nyx.answer = request => ({ content: `Answer to ${/(first|second) question$/.exec(lastWords(request))?.[1] ?? '?'}.`, delayMs: 120 })
    const first = await nyx.send('The first question', { sessionId: chat })
    const second = await nyx.send('The second question', { sessionId: chat })
    await Promise.all([nyx.over(first.runId), nyx.over(second.runId)])
    expect((await nyx.messages(chat)).map(message => message.content)).toEqual(['The first question', 'Answer to first.', 'The second question', 'Answer to second.'])
  })

  it('works on two chats at the same time, and mixes nothing up', async () => {
    let most = 0
    let open = 0
    nyx.answer = async (request) => {
      most = Math.max(most, open += 1)
      await wait(150)
      open -= 1
      return { content: allWords(request).includes('about cats') ? 'Cats.' : 'Dogs.' }
    }
    const [cats, dogs] = await Promise.all([nyx.send('Talk about cats', { sessionId: `${chat}-a` }), nyx.send('Talk about dogs', { sessionId: `${chat}-b` })])
    await Promise.all([nyx.over(cats.runId), nyx.over(dogs.runId)])
    expect(most).toBe(2)
    expect([await nyx.lastAnswer(`${chat}-a`), await nyx.lastAnswer(`${chat}-b`)]).toEqual(['Cats.', 'Dogs.'])
  })

  it('knows what was said before in the chat', async () => {
    nyx.answer = () => ({ content: 'The blue one.' })
    await talk('Which bike did we choose?')
    await talk('Why?')
    const words = nyx.requests.at(-1)!.messages.map(wordsOf)
    expect(words.some(text => text.includes('Which bike did we choose?'))).toBe(true)
    expect(words.some(text => text.includes('The blue one.'))).toBe(true)
  })

  it('answers a changed message anew, and the old one is gone', async () => {
    nyx.answer = request => ({ content: lastWords(request).includes('Rome') ? 'Take the train to Rome.' : 'Take the train to Paris.' })
    await talk('How do I get to Paris?')
    const [first] = await nyx.messages(chat)
    expect(await talk('How do I get to Rome?', { replaces: first!.id })).toBe('Take the train to Rome.')
    expect((await nyx.messages(chat)).map(message => message.content)).toEqual(['How do I get to Rome?', 'Take the train to Rome.'])
  })

  it('finds, renames and deletes a chat', async () => {
    await talk('Where is the platypus?')
    expect((await nyx.get('/api/sessions/search?q=platypus')).hits[0]).toMatchObject({ sessionId: chat })
    await nyx.post('/api/sessions/rename', { id: chat, title: 'Animals' })
    expect((await nyx.get('/api/sessions')).sessions).toContainEqual(expect.objectContaining({ id: chat, title: 'Animals' }))
    expect(await (await nyx.call(`/api/sessions?id=${chat}`, { method: 'DELETE' })).json()).toMatchObject({ deleted: true })
    expect((await nyx.get('/api/sessions')).sessions).not.toContainEqual(expect.objectContaining({ id: chat }))
    expect((await nyx.get('/api/sessions/search?q=platypus')).hits).toEqual([])
  })

  it('reads a text that the owner attached', async () => {
    const file = { kind: 'document', mimeType: 'text/plain', filename: 'list.txt', dataBase64: Buffer.from('Milk, bread and 12 eggs').toString('base64') }
    await talk('What is on it?', { attachments: [file] })
    expect(allWords(nyx.requests.at(-1)!)).toContain('Milk, bread and 12 eggs')
  })

  it('stops at once, and keeps the words that were already there', async () => {
    const all = 'This is a long answer that nobody needs any more.'
    nyx.answer = () => ({ content: all, chunkSize: 5, chunkDelayMs: 60 })
    const { runId } = await nyx.send('Tell me a story', { sessionId: chat })
    await until('she is speaking', async () => (await nyx.runOf(runId)).status === 'running')
    await wait(250)
    await nyx.post('/api/runs/stop', { runId })
    expect((await nyx.over(runId)).status).toBe('stopped')
    const kept = await nyx.lastAnswer(chat)
    expect(kept.length).toBeGreaterThan(0)
    expect(all.startsWith(kept)).toBe(true)
    expect(kept).not.toBe(all)
    nyx.answer = () => ({ content: 'Sure.' })
    expect(await talk('Something else')).toBe('Sure.')
  })

  it('writes nothing more into a chat that was deleted while she worked', async () => {
    nyx.answer = () => ({ content: 'Too late.', delayMs: 300 })
    const { runId } = await nyx.send('Quick', { sessionId: chat })
    await until('she works', async () => (await nyx.runOf(runId)).status === 'running')
    await nyx.call(`/api/sessions?id=${chat}`, { method: 'DELETE' })
    await wait(500)
    expect(await nyx.messages(chat)).toEqual([])
    expect((await nyx.get('/api/sessions')).sessions).not.toContainEqual(expect.objectContaining({ id: chat }))
  })
})
