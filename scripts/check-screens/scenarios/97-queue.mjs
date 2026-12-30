export const title = 'Concurrent senders preserve ordering and check receipts for chat and tasks'

export default async function ({ page }) {
  await page.open('/settings')
  await page.sees('Sign out')
  await page.run(`(async () => {
    const original = window.fetch
    const ids = ['one', 'later', 'other', 'missing', 'temp'].map(id => 'queue-' + id)
    const calls = []
    const origin = Date.now()
    const add = (n, sessionId, background = false) => NyxDb.addToOutbox({
      clientKey: ids[n], createdAt: origin + n, sessionId, background, attachments: [], text: ids[n],
    })
    try {
      await NyxDb.prepareOutbox()
      window.fetch = async (path, init) => {
        if (!['/api/tasks', '/api/messages'].includes(path)) return original(path, init)
        const { clientKey } = JSON.parse(init.body)
        calls.push(clientKey)
        await new Promise(done => setTimeout(done, 20))
        if (clientKey === ids[0]) return Response.json({ ok: false, error: 'Check the destination.' }, { status: 409 })
        if (clientKey === ids[2] && path === '/api/tasks') return Response.json({ ok: true, goalId: 'goal_test' })
        if (clientKey === ids[3]) return new Response('Login page')
        if (clientKey === ids[4]) return new Response(null, { status: 503 })
        throw Error('Unexpected delivery')
      }
      await add(0, 'queue-chat')
      await add(1, 'queue-chat')
      await add(2, 'other-bot', true)
      await Promise.all([NyxDb.sendNext(), NyxDb.sendNext()])
      if (calls.join() !== [ids[0], ids[2]].join()) throw Error('Duplicate or misordered delivery: ' + calls)
      await add(3, 'third')
      await NyxDb.sendNext()
      await add(4, 'fourth')
      if (await NyxDb.sendNext() !== 'retry') throw Error('Transient failure was treated as success.')
      const remaining = new Map((await NyxDb.outbox()).map(row => [row.clientKey, row]))
      if (remaining.get(ids[0])?.problem !== 'Check the destination.' || !remaining.get(ids[1])?.problem ||
        remaining.has(ids[2]) || !remaining.get(ids[3])?.problem || !remaining.has(ids[4]) || remaining.get(ids[4]).problem) {
        throw Error('The delivery state did not match the server responses.')
      }
    } finally {
      window.fetch = original
      for (const id of ids) await NyxDb.dropFromOutbox(id)
    }
  })()`)
}
