/** Loopback only. Never forward outside the process. */
import { once } from 'node:events'
import { createServer } from 'node:net'

export const host = '127.0.0.1'
export const from = 'owner@example.invalid'
export const draft = { to: 'guest@example.invalid', subject: 'Itinerary', text: 'Meet at the fountain at ten.' }
export const phases = ['greeting', 'mail', 'rcpt', 'data']

// Each interrupted connection reaches the chosen command but never gets its
// reply. A successful retry contributes one full set of commands.
function exactCounts(row, interrupted, completed) {
  const at = phases.indexOf(row.phase ?? 'data')
  const expected = index => completed + (at >= index ? interrupted : 0)
  return at >= 0 && row.killedAt === phases[at] && row.interruptions === interrupted &&
    row.before354Bytes === 0 && row.envelopes === expected(1) && row.recipientCommands === expected(2) &&
    row.dataCommands === expected(3) && row.matchingEnvelopes === expected(3) &&
    row.submissions === completed && row.matchingBodies === completed
}
export const interruptedExactly = (row, count = 1) => exactCounts(row, count, 0)
export const submittedExactly = row => exactCounts(row, 1, 1)

// Account setup also signs in to SMTP. Arm the greeting fault only after the
// scripted model gets the first goal request, never during the account probe.
export async function sink(row, kill, beforeReply, isSending) {
  const phase = row.phase ?? 'data'
  if (!phases.includes(phase) || (phase === 'greeting' && !isSending)) throw new Error('Invalid SMTP interruption phase')
  row.recipientCommands = 0
  row.interruptions = 0
  const sockets = new Set()
  const interruptions = row.control === 'second-interruption' ? 2 : 1
  const closed = Array.from({ length: interruptions }, () => Promise.withResolvers())
  const server = createServer(socket => {
    sockets.add(socket)
    const armed = isSending?.() ?? true
    let interrupted
    let buffer = '', state = 'command', sender = '', recipients = [], signedIn = false
    const say = line => socket.write(line + '\r\n')
    const matchingSender = () => signedIn && sender === '<' + from + '>'
    const matchingEnvelope = () => matchingSender() && recipients.length === 1 && recipients[0] === '<' + draft.to + '>'
    const interrupt = at => {
      if (!armed || phase !== at || row.interruptions >= interruptions) return false
      state = 'interrupted'
      interrupted = closed[row.interruptions++]
      const killed = kill()
      if (killed) row.killedAt = at
      if (at === 'data') row.killedAtData = killed
      return true
    }
    socket.on('error', () => {})
    socket.on('close', () => {
      sockets.delete(socket)
      interrupted?.resolve()
    })
    socket.on('data', chunk => {
      buffer += chunk.toString('latin1')
      for (;;) {
        if (state === 'interrupted') {
          row.before354Bytes += buffer.length
          buffer = ''
          return
        }
        if (state === 'body') {
          if (row.control) row.unexpectedBytes = Math.max(row.unexpectedBytes, buffer.length)
          const end = buffer.indexOf('\r\n.\r\n')
          if (end < 0) return
          const raw = buffer.slice(0, end)
          buffer = buffer.slice(end + 5)
          row.submissions++
          if (raw.includes('\r\nSubject: ' + draft.subject + '\r\n') &&
              raw.split('\r\n\r\n')[1] === Buffer.from(draft.text).toString('base64')) row.matchingBodies++
          say('250 Stored locally')
          state = 'command'
          continue
        }
        const end = buffer.indexOf('\r\n')
        if (end < 0) return
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        if (line.startsWith('EHLO ')) say('250-loopback\r\n250 AUTH PLAIN')
        else if (line.startsWith('AUTH PLAIN ')) {
          const [, user, pass] = Buffer.from(line.slice(11), 'base64').toString().split('\0')
          signedIn = user === from && pass === 'app-pass'
          say(signedIn ? '235 Welcome' : '535 Invalid test account')
        } else if (line.startsWith('MAIL FROM:')) {
          row.envelopes++
          sender = line.slice(10)
          recipients = []
          if (!matchingSender() || !interrupt('mail')) say('250 Sender')
        } else if (line.startsWith('RCPT TO:')) {
          row.recipientCommands++
          recipients.push(line.slice(8))
          if (!matchingEnvelope() || !interrupt('rcpt')) say('250 Recipient')
        } else if (line === 'DATA') {
          row.dataCommands++
          if (matchingEnvelope()) row.matchingEnvelopes++
          if (!interrupt('data')) {
            if (row.dataCommands === (phase === 'data' ? 2 : 1) && row.control?.endsWith('-before-354')) {
              try { beforeReply() } catch { row.injectionFailed = true; socket.destroy(); return }
            }
            state = 'body'
            say('354 Send message')
          }
        } else if (line === 'QUIT') socket.end('221 Bye\r\n')
        else say('500 Unexpected command')
      }
    })
    if (!interrupt('greeting')) say('220 Loopback only')
  })
  server.listen(0, host)
  await once(server, 'listening')
  return {
    port: server.address().port, closed,
    close: () => new Promise(resolve => {
      for (const socket of sockets) socket.destroy()
      server.close(resolve)
    }),
  }
}
