/**
 * One connection to a mail server: encrypted, read line by line or by a number of bytes.
 * @module @nyx-os/adapters/mail/wire
 */

import { connect as connectPlain, isIP, type Socket } from 'node:net'
import { connect as connectTls } from 'node:tls'
import { openLine, readWayOut } from '@nyx-os/kernel'
import { isThisComputer, type MailSignIn, type ServerAddress } from '@nyx-os/slots'

const MAX_BYTES = 40_000_000
const MAX_LINE = 4_000_000
class SocketReset extends Error {}
/** How long a server may take to accept a whole mail (RFC 5321, 4.5.3.2.6). */
export const FOR_A_WHOLE_MAIL = 600_000

export class Wire {
  private readonly chunks: Buffer[] = []
  private size = 0
  private problem: Error | undefined
  private wake: (() => void) | undefined
  private socket: Socket
  private readonly host: string
  private readonly signal: AbortSignal | undefined
  private readonly abort = (): void => {
    this.fail(new Error('Mail request cancelled.'))
    this.socket.destroy()
  }
  /** How long to wait for the next piece of an answer. */
  timeoutMs: number
  isSafe: boolean

  private constructor(socket: Socket, address: ServerAddress, timeoutMs: number, signal?: AbortSignal) {
    this.socket = socket
    this.host = address.host
    this.timeoutMs = timeoutMs
    this.isSafe = address.security === 'tls' || isThisComputer(address.host)
    this.listen()
    this.signal = signal
    signal?.addEventListener('abort', this.abort, { once: true })
    if (signal?.aborted) this.abort()
  }

  static async open(address: ServerAddress, timeoutMs: number = 20_000, signal?: AbortSignal): Promise<Wire> {
    signal?.throwIfAborted()
    if (address.security === 'none' && !isThisComputer(address.host)) throw new Error('A connection without encryption works only on this computer.')
    const { host, port } = address
    const isTls = address.security === 'tls'
    const wayOut = isThisComputer(host) ? undefined : readWayOut()
    if (wayOut !== undefined) {
      const line = await openLine(wayOut.owner, { host, port }, { timeoutMs, ...(signal === undefined ? {} : { signal }) })
      if (signal?.aborted) { line.destroy(); signal.throwIfAborted() }
      const socket = isTls ? connectTls({ socket: line, ...nameOf(host) }) : line
      if (isTls) await ready(socket, 'secureConnect', host, timeoutMs, signal)
      return new Wire(socket, address, timeoutMs, signal)
    }
    const socket = isTls ? connectTls({ host, port, ...nameOf(host) }) : connectPlain({ host, port })
    await ready(socket, isTls ? 'secureConnect' : 'connect', host, timeoutMs, signal)
    return new Wire(socket, address, timeoutMs, signal)
  }

  private listen(): void {
    const { socket } = this
    // Questions are short, and each one waits for its answer.
    socket.setNoDelay(true)
    socket.on('data', (data: Buffer) => {
      this.chunks.push(data)
      this.size += data.length
      if (this.size > MAX_BYTES) this.fail(new Error('The mail server sent too much at once.'))
      this.wake?.()
    })
    socket.on('error', (error: NodeJS.ErrnoException) => {
      const message = `The connection to ${this.host} broke: ${error.message}`
      this.fail(error.code === 'ECONNRESET' ? new SocketReset(message) : new Error(message))
    })
    socket.on('close', () => { this.fail(new Error(`${this.host} closed the connection.`)) })
  }

  private fail(error: Error): void {
    this.problem ??= error
    this.wake?.()
  }

  /** Only the socket can attest a TCP reset. A partial line or literal is already a reply. */
  resetWithoutData(error: unknown): boolean {
    return this.problem === error && error instanceof SocketReset && this.size === 0
  }

  /** Go on encrypted. Whatever came before that doesn't count any more. */
  async startTls(): Promise<void> {
    this.socket.removeAllListeners()
    this.chunks.length = 0
    this.size = 0
    this.socket = connectTls({ socket: this.socket, ...nameOf(this.host) })
    await ready(this.socket, 'secureConnect', this.host, this.timeoutMs, this.signal)
    this.isSafe = true
    this.listen()
  }

  private async more(): Promise<void> {
    if (this.problem !== undefined) throw this.problem
    let timer: ReturnType<typeof setTimeout> | undefined
    await new Promise<void>((resolve) => {
      this.wake = resolve
      timer = setTimeout(() => { this.fail(new Error(`${this.host} didn't answer in time.`)) }, this.timeoutMs)
    })
    clearTimeout(timer)
    this.wake = undefined
  }

  private all(): Buffer {
    if (this.chunks.length > 1) this.chunks.splice(0, this.chunks.length, Buffer.concat(this.chunks))
    return this.chunks[0] ?? Buffer.alloc(0)
  }

  private take(count: number): Buffer {
    const data = this.all()
    const taken = Buffer.from(data.subarray(0, count))
    const rest = data.subarray(count)
    this.chunks.splice(0, this.chunks.length, ...(rest.length === 0 ? [] : [rest]))
    this.size = rest.length
    return taken
  }

  async readLine(): Promise<Buffer> {
    for (;;) {
      const end = this.all().indexOf('\r\n')
      if (end !== -1) return this.take(end + 2).subarray(0, end)
      if (this.size > MAX_LINE) throw new Error('The mail server sent too much at once.')
      await this.more()
    }
  }

  async readBytes(count: number): Promise<Buffer> {
    if (count > MAX_BYTES) throw new Error('This mail is too large to read.')
    while (this.size < count) await this.more()
    return this.take(count)
  }

  write(data: string | Buffer): void { this.socket.write(data) }

  close(): void {
    this.signal?.removeEventListener('abort', this.abort)
    this.socket.removeAllListeners()
    this.socket.on('error', () => undefined)
    this.socket.end()
    setTimeout(() => { this.socket.destroy() }, 1000).unref()
  }
}

/** Whose certificate it has to be. On this computer, as with a mail bridge, a self-made one is fine. */
const nameOf = (host: string): { servername?: string, rejectUnauthorized: boolean } => ({ ...(isIP(host) === 0 ? { servername: host } : {}), rejectUnauthorized: !isThisComputer(host) })

async function ready(socket: Socket, event: string, host: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const abort = (): void => { cleanup(); socket.destroy(); reject(new Error('Mail request cancelled.')) }
    const timer = setTimeout(() => { cleanup(); socket.destroy(); reject(new Error(`${host} didn't answer in time.`)) }, timeoutMs)
    const cleanup = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', abort) }
    socket.once(event, () => { cleanup(); socket.removeAllListeners('error'); resolve() })
    socket.once('error', (error: NodeJS.ErrnoException) => {
      cleanup()
      reject(new Error(error.code === 'ENOTFOUND' ? `Nobody knows the server ${host}.` : `${host} can't be reached: ${error.message}`))
    })
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
}

export const xoauth2 = ({ user, token = '' }: MailSignIn): string => Buffer.from(`user=${user}\x01auth=Bearer ${token}\x01\x01`).toString('base64')
export const plainSignIn = ({ user, password = '' }: MailSignIn): string => Buffer.from(`\0${user}\0${password}`).toString('base64')
