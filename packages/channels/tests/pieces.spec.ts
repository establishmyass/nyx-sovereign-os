import { describe, expect, it } from 'vitest'
import { TelegramBotBridge } from '../src/index.ts'
import { splitMessage } from '../src/pieces.ts'
import { toTelegramHtml } from '../src/telegram-html.ts'

describe('long answers', () => {
  it('are split where a reader would pause, and nothing is lost', () => {
    const text = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} says something about the garden. It has two sentences.`).join('\n\n')
    const pieces = splitMessage(text, 500)
    expect(pieces.every(piece => piece.length <= 500)).toBe(true)
    expect(pieces.every(piece => piece.startsWith('Paragraph') && piece.endsWith('sentences.'))).toBe(true)
    expect(pieces.join('\n\n')).toBe(text)
  })

  it('keep code in a block, and don\'t break a word or a sign in two', () => {
    const code = `Look:\n\`\`\`js\n${Array.from({ length: 30 }, (_, i) => `const value${i} = ${i}`).join('\n')}\n\`\`\`\nDone.`
    const pieces = splitMessage(code, 200)
    expect(pieces.every(piece => piece.length <= 200 && (piece.match(/^```/gm) ?? []).length % 2 === 0)).toBe(true)
    expect(pieces[1]).toMatch(/^```js\nconst value/)
    expect(splitMessage('🌙'.repeat(300), 100).join('')).toBe('🌙'.repeat(300))
    expect(splitMessage('  ', 100)).toEqual([])
    expect(splitMessage('short', 100)).toEqual(['short'])
  })

  it('look right in Telegram', () => {
    expect(toTelegramHtml('## Plan\n- **Buy** milk & <eggs>\n- run `a < b`\n[site](https://example.com/x)\n```sh\nls <x>\n```'))
      .toBe('<b>Plan</b>\n• <b>Buy</b> milk &amp; &lt;eggs&gt;\n• run <code>a &lt; b</code>\n<a href="https://example.com/x">site</a>\n<pre>ls &lt;x&gt;</pre>')
    expect(toTelegramHtml('[x](javascript:alert(1)) <b>no</b>')).not.toContain('<b>')
  })
})

describe('Telegram', () => {
  /** A Telegram server that hands out the updates one by one. */
  function telegram(updates: object[]): { fetchFn: typeof fetch, sent: { method: string, body: Record<string, unknown> }[] } {
    const sent: { method: string, body: Record<string, unknown> }[] = []
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      const method = String(url).split('/').at(-1) ?? ''
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      if (method === 'getUpdates') {
        await new Promise(resolve => setTimeout(resolve, 5))
        const next = updates.shift()
        return Response.json({ ok: true, result: next === undefined ? [] : [next] })
      }
      sent.push({ method, body })
      return Response.json({ ok: true, result: { message_id: 50 } })
    }) as typeof fetch
    return { fetchFn, sent }
  }
  const message = (id: number, text: string): object => ({ update_id: id, message: { message_id: id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text } })

  it('takes the answer to a question while she waits for it', async () => {
    const { fetchFn, sent } = telegram([
      message(1, 'Clean up'),
      { update_id: 2, callback_query: { id: 'c', from: { id: 7 }, data: 'sentinel:approve:AB12CD', message: { message_id: 9, chat: { id: 7 } } } },
    ])
    let decide: (action: string) => void = () => undefined
    const asked = new Promise<string>((resolve) => { decide = resolve })
    const bridge = new TelegramBotBridge({
      token: 't',
      allowedUserIds: ['7'],
      fetchFn,
      hooks: {
        onMessage: async () => `Your answer was ${await asked}.`,
        onApprovalDecision: (_code, action) => { decide(action); return true },
      },
    })
    bridge.start()
    const end = Date.now() + 2000
    while (!sent.some(item => item.body.text === 'Your answer was approve.') && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 5))
    await bridge.stop()
    expect(sent.map(item => item.body.text)).toContain('Your answer was approve.')
  })

  it('says it when a turn fails', async () => {
    const { fetchFn, sent } = telegram([])
    const bridge = new TelegramBotBridge({ token: 't', allowedUserIds: ['7'], fetchFn, hooks: { onMessage: async () => { throw new Error('The model is down.') } } })
    await bridge.handleUpdate(message(1, 'Hi') as Parameters<TelegramBotBridge['handleUpdate']>[0])
    expect(sent[0]?.body.text).toBe('I couldn\'t finish this. The model is down.')
  })
})
