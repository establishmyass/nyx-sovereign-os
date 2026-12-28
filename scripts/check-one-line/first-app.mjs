/** The fresh guest uses the same connection request as the Web and App first-model screen.
 * Keep failures free of HTTP bodies, provider requests and the doctor's full output. */
function expect(ok, label) {
  if (!ok) throw new Error(label)
}

function timing(output) {
  expect(/^Set up\. /m.test(output), 'The doctor could not inspect this installation')
  const lines = output.split(/\r?\n/).filter(line => line.startsWith('Installation to first app reply:'))
  if (!lines.length) return undefined
  const match = /^Installation to first app reply: ([1-9]\d*) ms \((within|over) 10 minutes\)$/.exec(lines[0])
  const ms = Number(match?.[1])
  expect(lines.length === 1 && Number.isSafeInteger(ms) && match[2] === (ms <= 600_000 ? 'within' : 'over'),
    'Expected a single installation time and a matching ten-minute classification')
  return ms
}

export function checkFirstReplyTime(output, firstMs) {
  expect(Number.isSafeInteger(firstMs) && timing(output) === firstMs, 'The first reply timer changed or disappeared')
}

export async function firstAppReply({ call, doctor, model, key, recipient }) {
  const checkWire = count => {
    expect(model.requests.length === count && model.refusals.length === 0, 'Unexpected model call count during setup')
    expect(model.requests.every(r => r.model === 'deepseek-flash' && r.reasoning_effort === 'max' &&
      r.thinking?.type === 'enabled' && !JSON.stringify(r).includes(key)), 'Expected Flash max with no key in the request body')
  }
  const options = await call('/api/setup/models')
  const provider = options.data.providers?.find(p => p.id === 'deepseek')
  expect(options.status === 200 && options.data.first === true && provider?.configured === false &&
    provider.recipient === recipient && provider.models[0]?.id === 'deepseek-flash', 'Check the fresh model selection and test destination')
  checkWire(0)
  const connection = await call('/api/setup/connect', {
    provider: provider.id, model: provider.models[0].id, recipient: provider.recipient, key, address: '',
  })
  expect(connection.status === 200 && connection.data.ok && connection.data.route === 'deepseek/deepseek-flash',
    'The first model connection failed')
  checkWire(1)
  expect(timing(doctor()) === undefined, 'The setup probe incorrectly counted as a conversation')

  const sent = await call('/api/messages', { sessionId: 'check', text: 'Hi' })
  expect(sent.status === 200 && sent.data.ok && sent.data.runId, 'The first app message could not start')
  const response = await call('/api/runs/stream?id=' + encodeURIComponent(sent.data.runId))
  expect(response.status === 200, 'The first app reply stream was unavailable')
  const events = response.text.split(/\r?\n\r?\n/).flatMap(block => {
    const type = /^event: (.+)$/m.exec(block)?.[1]
    if (!type) return []
    try { return [{ type, data: JSON.parse(/^data: (.+)$/m.exec(block)?.[1] ?? '') }] }
    catch { throw new Error('Malformed event in the first app reply') }
  })
  const reply = events.filter(e => e.type === 'text-delta').map(e => e.data.delta).join('')
  expect(events.at(-1)?.type === 'end' && events.at(-1).data.status === 'done' && reply.trim() === 'Hello from her.' &&
    !events.some(e => e.type === 'tool-start'), 'Expected a complete direct reply from the test model')
  checkWire(2)
  const firstMs = timing(doctor())
  expect(firstMs !== undefined, 'The doctor did not record the first app reply')
  return firstMs
}
