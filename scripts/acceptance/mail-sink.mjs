/** Loopback only. Never forward outside the process. */
import { once } from 'node:events'
import { createServer } from 'node:net'

export const host = '127.0.0.1'
export const from = 'owner@example.invalid'
export const draft = { to: 'guest@example.invalid', subject: 'Itinerary', text: 'Meet at the fountain at ten.' }

// No timer or production hook controls the fault. Wait for a complete DATA
// command, withhold 354, and keep counting any bytes until that socket closes.
export async function sink(row, kill, beforeReply) {
  const sockets = new Set()
  const interruptions = row.control === 'second-interruption' ? 2 : 1
  const closed = Array.from({ length: interruptions }, () => Promise.withResolvers())
  const server = createServer(socket => {
    sockets.add(socket)
    let interrupted
    let buffer = '', state = 'command', sender = '', recipients = [], signedIn = false
    const say = line => socket.write(line + '\r\n')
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
          say('250 Sender')
        } else if (line.startsWith('RCPT TO:')) {
          recipients.push(line.slice(8))
          say('250 Recipient')
        } else if (line === 'DATA') {
          row.dataCommands++
          if (signedIn && sender === '<' + from + '>' && recipients.length === 1 &&
              recipients[0] === '<' + draft.to + '>') row.matchingEnvelopes++
          if (row.dataCommands <= interruptions) {
            state = 'interrupted'
            interrupted = closed[row.dataCommands - 1]
            row.killedAtData = kill()
          } else {
            if (row.dataCommands === 2 && row.control?.endsWith('-before-354')) {
              try { beforeReply() } catch { row.injectionFailed = true; socket.destroy(); return }
            }
            state = 'body'
            say('354 Send message')
          }
        } else if (line === 'QUIT') socket.end('221 Bye\r\n')
        else say('500 Unexpected command')
      }
    })
    say('220 Loopback only')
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
