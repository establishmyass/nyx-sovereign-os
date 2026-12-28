/** What the owner wrote in a chat app gets its answer there also when the power goes in the wrong moment, and only once. */
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { STANDIN_TOKEN, startTelegramStandin, type TelegramStandin } from '../../channels/tests/support/telegram-standin.ts'
import { Outside, allWords, until, use, wait } from './outside/support/nyx.ts'

describe('a restart while somebody waits in a chat app', { timeout: 60_000 }, () => {
  let nyx: Outside
  let telegram: TelegramStandin
  const isOver = async (): Promise<boolean> => ((await nyx.get('/api/runs')).runs as { status: string }[]).every(({ status }) => ['done', 'failed'].includes(status))
  const texts = (): string[] => telegram.sent.map(({ text }) => text)

  beforeEach(async () => {
    telegram = await startTelegramStandin()
    nyx = new Outside()
    nyx.env = { TELEGRAM_API_URL: telegram.url, TELEGRAM_BOT_TOKEN: STANDIN_TOKEN, TELEGRAM_ALLOWED_USER_IDS: '7' }
  })
  afterEach(async () => { await nyx.end(); await telegram.close() })

  it('brings an answer that stood already when the chat app hadn\'t got it, once for all messages that it answers', async () => {
    nyx.answer = (request) => {
      if (allWords(request).includes('and the cake')) return { content: 'Both are ordered.' }
      return request.messages.at(-1)?.role === 'tool' ? { content: 'Only the soup is ordered.' } : { ...use('fs_write', { path: 'order.txt', content: 'soup' }), content: 'I write it down.', delayMs: 1000 }
    }
    telegram.isDeaf = true
    await nyx.start()
    telegram.write(7, 'Order the soup')
    await until('she is at work', () => nyx.requests.length === 1)
    telegram.write(7, 'and the cake')
    await until('both are answered', async () => nyx.requests.length > 1 && await isOver())
    await nyx.stop('SIGKILL')
    expect(texts()).toEqual([])
    telegram.isDeaf = false
    await nyx.start()
    await until('the answer is there', () => texts().length > 0)
    for (const _again of [1, 2]) {
      await wait(500)
      await nyx.stop()
      await nyx.start()
    }
    expect(texts()).toEqual(['Both are ordered.'])
  })

  it('brings the whole answer when only its beginning had arrived', async () => {
    nyx.answer = () => ({ content: 'The soup is ordered for tomorrow.', chunkSize: 4, chunkDelayMs: 100 })
    await nyx.start()
    telegram.write(7, 'Order the soup')
    await until('she begins to answer', () => texts().length > 0)
    telegram.isDeaf = true
    await until('it is answered', isOver)
    await wait(300)
    await nyx.stop('SIGKILL')
    telegram.isDeaf = false
    await nyx.start()
    await until('the answer is there', () => texts().includes('The soup is ordered for tomorrow.'))
    expect(telegram.removed).toEqual([1])
  })

  it('says an answer once that a cut-off turn finds right after the start', async () => {
    // Its beginning stands in the chat already. To take that back takes longer than the rest of the answer.
    // Hold after the role and the first text delta until SIGKILL closes the stream.
    // The test controls the crash point, independent of the request index and machine load.
    const content = 'The soup is ordered for tomorrow.'
    nyx.answer = () => ({ content, chunkSize: 8, holdAfterChunks: 2 })
    await nyx.start()
    telegram.write(7, 'Order the soup')
    await until('she begins to answer', () => texts().length > 0)
    // Telegram records the send before Nyx receives and commits the ID needed to retract it.
    const db = new DatabaseSync(join(nyx.home, 'state', 'channels.sqlite'), { readOnly: true, timeout: 1000 })
    try {
      const pending = db.prepare('SELECT half FROM inbound_open WHERE source = ? AND message_key = ?')
      await until('the partial reply ID is committed', () => pending.get(`telegram-${STANDIN_TOKEN.split(':')[0]}`, '1')?.half === 1)
    } finally { db.close() }
    expect(texts()).toEqual(['The soup'])
    await nyx.stop('SIGKILL')
    nyx.answer = () => ({ content, chunkSize: 4 })
    telegram.slowMs = 700
    await nyx.start()
    await until('the answer is there', () => texts().includes('The soup is ordered for tomorrow.'))
    await wait(2500)
    expect(texts().filter(text => text === 'The soup is ordered for tomorrow.')).toHaveLength(1)
    expect(telegram.removed).toEqual([1])
  })

  it('says it when a message that she took up again after the start can\'t be answered', async () => {
    nyx.answer = (_request, index) => index === 0 ? { content: 'Too late.', delayMs: 20_000 } : { status: 402, errorMessage: 'Insufficient Balance' }
    await nyx.start()
    telegram.write(7, 'Order the soup')
    await until('she is at work', () => nyx.requests.length === 1)
    await nyx.stop('SIGKILL')
    await nyx.start()
    expect(await until('she says it', () => texts()[0])).toContain('I couldn\'t finish this. ')
    await nyx.stop()
    await nyx.start()
    await wait(500)
    expect(texts()).toHaveLength(1)
  })
})
