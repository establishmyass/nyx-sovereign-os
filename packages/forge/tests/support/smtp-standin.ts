/** A small SMTP server for tests. It keeps what it gets and sends nothing anywhere. */

import { createServer, type AddressInfo, type Socket } from 'node:net'

export interface SmtpStandin {
  readonly port: number
  readonly submissions: number
  readonly bodyBytes: number
  readonly mails: { readonly from: string, readonly to: string[], readonly raw: string }[]
  readonly signIns: string[]
  close(): Promise<void>
}

export async function startSmtpStandin(options: { readonly refuse?: string, readonly acceptance?: string | null, readonly disconnectBeforeStore?: boolean, readonly before354?: () => void, readonly xoauth2?: { readonly user: string, readonly token: string } } = {}): Promise<SmtpStandin> {
  let submissions = 0
  let bodyBytes = 0
  const mails: SmtpStandin['mails'] = []
  const signIns: string[] = []
  const sockets = new Set<Socket>()
  const talk = (socket: Socket): void => {
    let from = ''
    let to: string[] = []
    let data: string | undefined
    let rest = ''
    const say = (line: string): void => { socket.write(`${line}\r\n`) }
    socket.on('error', () => undefined)
    socket.on('data', (chunk: Buffer) => {
      if (data !== undefined) bodyBytes += chunk.length
      rest += chunk.toString('latin1')
      for (;;) {
        if (data !== undefined) {
          const end = rest.indexOf('\r\n.\r\n')
          if (end === -1) return
          // Both disconnect points consume the entire DATA block and send no final reply.
          submissions++
          if (options.disconnectBeforeStore) { socket.destroy(); return }
          mails.push({ from, to, raw: rest.slice(0, end).replace(/^\.\./gm, '.') })
          rest = rest.slice(end + 5)
          data = undefined
          if (options.acceptance === null) { socket.destroy(); return }
          say(options.acceptance ?? '250 Kept')
          continue
        }
        const end = rest.indexOf('\r\n')
        if (end === -1) return
        const line = rest.slice(0, end)
        rest = rest.slice(end + 2)
        if (/^EHLO/i.test(line)) say(`250-standin\r\n250 AUTH PLAIN LOGIN XOAUTH2`)
        else if (line.startsWith('AUTH XOAUTH2 ')) {
          const auth = Buffer.from(line.slice(13), 'base64').toString()
          const expectedUser = options.xoauth2?.user ?? 'owner@example.invalid'
          const expectedToken = options.xoauth2?.token ?? 'standin-token'
          const user = auth === `user=${expectedUser}\x01auth=Bearer ${expectedToken}\x01\x01` ? expectedUser : ''
          if (user) signIns.push(user)
          say(user ? '235 Welcome' : '535 Invalid test token')
        }
        else if (/^AUTH PLAIN /i.test(line)) {
          const [, user, password] = Buffer.from(line.slice(11), 'base64').toString().split('\0')
          signIns.push(user ?? '')
          say(password === 'app-pass' ? '235 Welcome' : '535 5.7.8 Wrong user or password')
        } else if (/^MAIL FROM:/i.test(line)) { from = /<(.*)>/.exec(line)?.[1] ?? ''; to = []; say('250 OK') }
        else if (/^RCPT TO:/i.test(line)) {
          const who = /<(.*)>/.exec(line)?.[1] ?? ''
          if (who === options.refuse) say('550 No such person')
          else { to.push(who); say('250 OK') }
        } else if (/^DATA/i.test(line)) {
          data = ''
          bodyBytes += rest.length
          options.before354?.()
          say('354 Go on')
        }
        else if (/^QUIT/i.test(line)) { say('221 Bye'); socket.end() }
        else say('500 What?')
      }
    })
  }
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.setNoDelay(true)
    socket.on('close', () => sockets.delete(socket))
    socket.write('220 standin\r\n')
    talk(socket)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    get submissions() { return submissions },
    get bodyBytes() { return bodyBytes },
    mails,
    signIns,
    close: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => { resolve() }) }),
  }
}
