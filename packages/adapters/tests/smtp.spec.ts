import { createServer, type AddressInfo } from 'node:net'
import { NotSentError } from '@nyx-os/slots'
import { describe, expect, it } from 'vitest'
import { sendMail } from '../src/mail/smtp.ts'

/** Record what reaches a real loopback peer, including partial writes before the client closes. */
async function exchange(options: {
  secondRecipient?: number
  data?: string
  final?: number
  connect?: () => void
  envelope?: () => void
  claim?: () => void
  legacy?: boolean
} = {}) {
  const events: string[] = []
  let pending = ''
  let inBody = false
  const server = createServer(socket => {
    events.push('connected')
    socket.write('220 ready\r\n')
    socket.on('data', (piece: Buffer) => {
      pending += piece.toString('latin1')
      while (pending.includes('\r\n')) {
        const end = pending.indexOf('\r\n')
        const line = pending.slice(0, end)
        pending = pending.slice(end + 2)
        if (inBody) {
          events.push(line)
          if (line === '.') {
            inBody = false
            socket.write(`${options.final ?? 250} final\r\n`)
          }
        } else if (line.startsWith('EHLO ')) socket.write('250 AUTH PLAIN\r\n')
        else if (line.startsWith('AUTH ')) socket.write('235 ok\r\n')
        else if (line.startsWith('MAIL FROM:')) socket.write('250 ok\r\n')
        else if (line.startsWith('RCPT TO:')) {
          events.push('RCPT')
          socket.write(`${line.includes('second@') ? options.secondRecipient ?? 250 : 250} recipient\r\n`)
        } else if (line === 'DATA') {
          events.push(line)
          inBody = true
          socket.write(`${options.data ?? '354 go'}\r\n`)
        } else {
          events.push(line)
          socket.write('221 bye\r\n')
        }
      }
    })
    socket.on('end', () => { events.push('closed') })
  })
  const host = '127.0.0.1'
  await new Promise<void>(ready => server.listen(0, host, ready))
  const port = (server.address() as AddressInfo).port
  let error: unknown
  try {
    await sendMail({ host, port, security: 'none' }, { user: 'local' }, {
      from: 'sender@example.test', to: ['first@example.test', 'second@example.test'], raw: Buffer.from('.note\n'),
      ...(options.legacy ? {} : {
        onConnectStart() { events.push('preflight'); return options.connect?.() },
        onEnvelopeReady() { events.push('envelope'); return options.envelope?.() },
        beforeData() { events.push('claim'); return options.claim?.() },
      }),
      onAccepted() { events.push('accepted') },
    })
  } catch (failure) {
    error = failure
  } finally {
    await new Promise<void>(done => server.close(() => done()))
  }
  expect(pending).toBe('')
  return { events, error }
}

describe('SMTP submission checkpoints', () => {
  const envelope = ['preflight', 'connected', 'RCPT', 'RCPT']
  it('records before connecting, after all recipients, at 354 and on acceptance before QUIT', async () => {
    const { events, error } = await exchange({ data: '354-continue\r\n354 go' })
    expect(error).toBeUndefined()
    expect(events).toEqual([...envelope, 'envelope', 'DATA', 'claim', '..note', '.', 'accepted', 'QUIT', 'closed'])
  })

  it('works without checkpoints', async () => {
    const { events, error } = await exchange({ legacy: true })
    expect(error).toBeUndefined()
    expect(events).toEqual(['connected', 'RCPT', 'RCPT', 'DATA', '..note', '.', 'accepted', 'QUIT', 'closed'])
  })

  it('opens no connection when the preflight record fails', async () => {
    const { events, error } = await exchange({ connect() { throw new Error('draft no longer active') } })
    expect(error).toMatchObject({ name: 'NotSentError', sent: 'no' })
    expect(events).toEqual(['preflight'])
  })

  it('never records an incomplete envelope', async () => {
    const { events, error } = await exchange({ secondRecipient: 550 })
    expect(error).toMatchObject({ name: 'NotSentError', sent: 'no' })
    expect(events).toEqual([...envelope, 'closed'])
  })

  it('closes before DATA when recording the envelope fails', async () => {
    const { events, error } = await exchange({ envelope() { throw new Error('not recorded') } })
    expect(error).toMatchObject({ name: 'NotSentError', sent: 'no' })
    expect(events).toEqual([...envelope, 'envelope', 'closed'])
  })

  it.each(['334 auth', '350 wait', '401 retry', '550 refused', '354-start\r\n350 wait'])('does not claim on %s', async data => {
    const { events, error } = await exchange({ data })
    expect(error).toMatchObject({ sent: 'no' })
    expect(events).toEqual([...envelope, 'envelope', 'DATA', 'closed'])
  })

  it('closes without even a terminator or QUIT after losing the claim and never authorizes retry', async () => {
    const { events, error } = await exchange({ claim() { throw new NotSentError('lost claim') } })
    expect(error).toMatchObject({ name: 'MaybeSentError', sent: 'maybe' })
    expect(events).toEqual([...envelope, 'envelope', 'DATA', 'claim', 'closed'])
  })

  it('fails closed if an async function is mistakenly used at a synchronous boundary', async () => {
    const unfinished = async () => { throw new Error('failed checkpoint') }
    const preflight = await exchange({ connect: unfinished })
    expect(preflight.error).toMatchObject({ name: 'NotSentError', sent: 'no' })
    expect(preflight.events).toEqual(['preflight'])
    const early = await exchange({ envelope: unfinished })
    expect(early.error).toMatchObject({ name: 'NotSentError', sent: 'no' })
    expect(early.events).toEqual([...envelope, 'envelope', 'closed'])
    const late = await exchange({ claim: unfinished })
    expect(late.error).toMatchObject({ name: 'MaybeSentError', sent: 'maybe' })
    expect(late.events).toEqual([...envelope, 'envelope', 'DATA', 'claim', 'closed'])
  })

  it('does not acknowledge a final refusal after the body was written', async () => {
    const { events, error } = await exchange({ final: 401 })
    expect(error).toMatchObject({ name: 'SmtpError', code: 401, sent: 'no' })
    expect(events).toEqual([...envelope, 'envelope', 'DATA', 'claim', '..note', '.', 'closed'])
  })
})
