/** A very small IMAP server for tests, with one mailbox. The real thing is tried by scripts/check-mail. */

import { createServer, type AddressInfo, type Socket } from 'node:net'

export interface ImapStandin {
  readonly port: number
  readonly folders: Map<string, { uid: number, raw: Buffer, flags: Set<string>, receivedAt: string }[]>
  readonly commands: string[]
  /** `receivedAt` is written like "24-Dec-2026 09:00:00 -0600". */
  put(folder: string, raw: string | Buffer, receivedAt?: string): number
  close(): Promise<void>
}

export async function startImapStandin(options: {
  readonly gmail?: boolean
  readonly hang?: string
  readonly change?: (line: string) => string
  readonly fault?: (command: string) => 'reset' | 'reject' | 'close' | 'unavailable' | undefined
} = {}): Promise<ImapStandin> {
  const folders: ImapStandin['folders'] = new Map([['INBOX', []], ['Sent', []], ['Trash', []]])
  const commands: string[] = []
  const sockets = new Set<Socket>()
  let lastUid = 0
  const put = (folder: string, raw: string | Buffer, receivedAt: string = '24-Dec-2026 09:00:00 -0600'): number => {
    lastUid += 1
    folders.get(folder)?.push({ uid: lastUid, raw: Buffer.from(raw as string), flags: new Set(), receivedAt })
    return lastUid
  }
  const talk = (socket: Socket): void => {
    let rest = Buffer.alloc(0)
    let command = ''
    let folder = 'INBOX'
    const literals: Buffer[] = []
    const say = (line: string): void => { socket.write(`${options.change?.(line) ?? line}\r\n`) }
    const run = (line: string): void => {
      const [, tag = '', name = '', about = ''] = /^(\S+) (UID \w+|\w+)\s?(.*)$/s.exec(line) ?? []
      const box = folders.get(folder) ?? []
      const uids = (/^([\d,]+)/.exec(about)?.[1] ?? '').split(',').map(Number)
      const chosen = box.filter(mail => uids.includes(mail.uid))
      commands.push(`${name} ${about}`.replace(/LOGIN.*/, 'LOGIN'))
      if (name === options.hang) return
      const fault = options.fault?.(name)
      if (fault === 'reset') { socket.resetAndDestroy(); return }
      if (fault === 'close') { socket.end(); return }
      if (fault === 'reject') { say(`${tag} NO [NOPERM] ECONNRESET`); return }
      if (fault === 'unavailable') { say(`${tag} NO [UNAVAILABLE] Temporarily unavailable`); return }
      if (name === 'CAPABILITY') say(`* CAPABILITY IMAP4rev1 MOVE UIDPLUS${options.gmail ? ' X-GM-EXT-1' : ''}`)
      if (name === 'LOGIN' && literals[1]?.toString() !== 'app-pass') { say(`${tag} NO [AUTHENTICATIONFAILED] Wrong user or password`); return }
      if (name === 'LIST') for (const item of folders.keys()) say(`* LIST (\\HasNoChildren${item === 'INBOX' ? '' : ` \\${item}`}) "/" "${item}"`)
      if (name === 'SELECT' || name === 'EXAMINE') { folder = literals[0]?.toString() ?? ''; say(`* OK [UIDVALIDITY 7] OK`); say(`* OK [UIDNEXT ${lastUid + 1}] Next`) }
      if (name === 'UID SEARCH') {
        const after = Number(/UID (\d+):\*/.exec(about)?.[1] ?? 0)
        const words = literals.map(item => item.toString().toLowerCase())
        say(`* SEARCH ${box.filter(mail => mail.uid >= after && (!about.includes('UNSEEN') || !mail.flags.has('\\Seen')) && words.every(word => mail.raw.toString().toLowerCase().includes(word))).map(mail => mail.uid).join(' ')}`)
      }
      if (name === 'UID FETCH') {
        const limit = Number(/<0\.(\d+)>/.exec(about)?.[1] ?? 1e9)
        for (const mail of chosen) {
          const part = mail.raw.subarray(0, limit)
          const extra = options.gmail && about.includes('X-GM-MSGID') ? ` X-GM-MSGID 1784829130478156201 X-GM-LABELS (\\${folder})` : ''
          say(`* 1 FETCH (UID ${mail.uid} FLAGS (${[...mail.flags].join(' ')})${extra} INTERNALDATE "${mail.receivedAt}" RFC822.SIZE ${mail.raw.length} BODY[]${about.includes('<0.') ? '<0>' : ''} {${part.length}}`)
          socket.write(part)
          say(')')
        }
      }
      if (name === 'UID STORE') for (const mail of chosen) for (const flag of /\(([^)]*)\)/.exec(about)?.[1]?.split(' ') ?? []) if (about.includes('+FLAGS')) mail.flags.add(flag); else mail.flags.delete(flag)
      if (name === 'UID MOVE') {
        folders.set(folder, box.filter(mail => !chosen.includes(mail)))
        for (const mail of chosen) put(literals[0]?.toString() ?? '', mail.raw)
      }
      if (name === 'APPEND') put(literals[0]?.toString() ?? '', literals[1] ?? '')
      say(`${tag} OK ${name === 'EXAMINE' ? '[READ-ONLY] ' : ''}Done`)
      if (name === 'LOGOUT') socket.end()
    }
    socket.on('error', () => undefined)
    socket.on('data', (chunk: Buffer) => {
      rest = Buffer.concat([rest, chunk])
      for (;;) {
        const end = rest.indexOf('\r\n')
        const wanted = /\{(\d+)\}$/.exec(command)
        if (wanted !== null) {
          const size = Number(wanted[1])
          if (rest.length < size) return
          literals.push(Buffer.from(rest.subarray(0, size)))
          rest = rest.subarray(size)
          command = command.slice(0, wanted.index)
          continue
        }
        if (end === -1) return
        command += rest.subarray(0, end).toString()
        rest = rest.subarray(end + 2)
        if (/\{\d+\}$/.test(command)) { say('+ Go on'); continue }
        const line = command
        command = ''
        run(line)
        literals.length = 0
      }
    })
  }
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.setNoDelay(true)
    socket.on('close', () => sockets.delete(socket))
    socket.write('* OK Ready\r\n')
    talk(socket)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port, folders, commands, put,
    close: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => { resolve() }) }),
  }
}
