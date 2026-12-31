/** What a stuck model and a key in a file do to her, seen from outside. An older version doesn't know these things yet. */

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Outside, allWords, command, lastWords, until, use, type Reply } from './support/nyx.ts'

describe.skipIf(process.env.NYX_OUTSIDE_BIN !== undefined)('when the model is stuck', () => {
  let nyx: Outside
  beforeEach(async () => { nyx = new Outside(); await nyx.start() })
  afterEach(async () => { await nyx.end() })
  const inOrder = (...replies: readonly Reply[]): void => { let at = 0; nyx.answer = () => replies[at++] }
  const endless: Reply = { reasoning: 'Write it.', toolCalls: [{ name: 'bash_exec', arguments: `{"command":"${'time '.repeat(20_000)}"}` }], chunkSize: 60 }

  it('stops a call that repeats itself, tells the model, and goes on', async () => {
    inOrder({ ...endless, chunkDelayMs: 1 }, use('fs_write', { path: 'proof.txt', content: 'done' }), { content: 'Now it is done.' })
    expect(await nyx.talk('Write the program')).toBe('Now it is done.')
    expect(lastWords(nyx.requests[1]!)).toMatch(/did not run.*"time ".*without end/s)
    expect(nyx.file('proof.txt')).toBe('done')
    // It didn't wait for the rest, because the rest costs money.
    const [left] = await until('the stand-in notices', () => nyx.ai.leftEarly.length > 0 && nyx.ai.leftEarly)
    expect(left?.pieces).toBeLessThan(1000)
  })

  it('gives up after three such calls in a row, and says so', async () => {
    nyx.answer = () => endless
    const { runId } = await nyx.send('Write the program')
    expect(await nyx.over(runId)).toMatchObject({ status: 'failed', error: expect.stringMatching(/repeated the same piece.*another model/s) as string })
    expect(nyx.requests).toHaveLength(3)
  })

  it('asks once more when a thought goes round in circles', async () => {
    const circle: Reply = { reasoning: 'Let me think about that once more from the beginning. '.repeat(400), content: 'Never read.', chunkSize: 100 }
    inOrder(circle, { content: 'Forty-two.' })
    expect(await nyx.talk('What is it?')).toBe('Forty-two.')
    expect(allWords(nyx.requests[1]!)).not.toContain('from the beginning')
    inOrder(circle, circle)
    const { runId } = await nyx.send('And now?')
    expect((await nyx.over(runId)).error).toMatch(/round in circles/)
  })

  it('ends an answer that repeats itself, and keeps what stands there', async () => {
    inOrder({ content: `Here it is: ${'ha '.repeat(20_000)}`, chunkSize: 100 })
    const {runId,sessionId}=await nyx.send('Laugh')
    expect((await nyx.over(runId)).status).toBe('blocked')
    const answer = await nyx.lastAnswer(sessionId)
    expect(answer).toMatch(/^Here it is: ha ha/)
    expect(answer).toMatch(/began to repeat myself/)
    expect(answer.length).toBeLessThan(25_000)
  })

  it.each([['ls nothing-here', 5], ['ls .', 13]] as const)('stops unchanged commands with a shorter retry window for a nonzero exit: %s', async (cmd, requests) => {
    nyx.answer = request => /again and again, and nothing changed/.test(allWords(request)) ? { content: 'The file never came.' } : command(cmd)
    const { runId, sessionId } = await nyx.send('Wait for the file')
    expect((await nyx.over(runId)).status).toBe('blocked')
    expect(await nyx.lastAnswer(sessionId)).toContain('The file never came.')
    // A separate planning request must not increase the number of attempts.
    expect(nyx.requests.filter(r => !allWords(r).includes('You are the planner'))).toHaveLength(requests)
  })

  it('counts what a stopped answer cost', async () => {
    inOrder({ content: 'ha '.repeat(20_000), chunkSize: 100 })
    expect((await nyx.over((await nyx.send('Laugh')).runId)).status).toBe('blocked')
    expect((await nyx.get('/api/activity')).spend.todayUsd).toBeGreaterThan(0.0005)
  })
})

describe.skipIf(process.env.NYX_OUTSIDE_BIN !== undefined)('a key in a file', () => {
  let nyx: Outside
  beforeEach(async () => { nyx = new Outside(); await nyx.start() })
  afterEach(async () => { await nyx.end() })
  // Shaped like the real thing, valid nowhere.
  const key = ['gh', 'p_', 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789'].join('')

  it('never reaches the model or the chat, and still works in a command', async () => {
    writeFileSync(join(nyx.work, 'app.env'), `NAME=shop\nGITHUB_TOKEN=${key}\nDB_PASSWORD=hunter22\n`)
    nyx.answer = (request, index) => {
      const sign = /\{\{hidden:[0-9a-f]{10}\}\}/.exec(lastWords(request))?.[0]
      if (index === 0) return use('fs_read', { path: 'app.env' })
      if (index === 1) return command(`grep -c "${sign}" app.env > count.txt; echo "${sign}"`)
      return { content: 'It stands in there once.' }
    }
    const { runId } = await nyx.send('Is the token in app.env?')
    const question = await nyx.waitsFor(runId)
    expect(question.detail).toContain('{{hidden:')
    await nyx.decide(question.code, 'approve')
    expect((await nyx.over(runId)).status).toBe('done')
    expect(nyx.file('count.txt')).toBe('1\n')
    const everything = JSON.stringify([question, nyx.requests, await nyx.messages(), nyx.said])
    expect(everything).toContain('NAME=shop')
    expect(everything).not.toContain(key)
    expect(everything).not.toContain('hunter22')
  })
})
