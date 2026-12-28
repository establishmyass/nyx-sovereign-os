/**
 * Sending mail over SMTP.
 * @module @nyx-os/adapters/mail/smtp
 */

import { isPromise } from 'node:util/types'
import { MaybeSentError, NotSentError, isThisComputer, type MailSignIn, type OutgoingMail, type ServerAddress } from '@nyx-os/slots'
import { FOR_A_WHOLE_MAIL, Wire, plainSignIn, xoauth2 } from './wire.ts'

/** The server said no, so it didn't take the mail. */
export class SmtpError extends NotSentError {
  readonly code: number
  constructor(code: number, message: string) {
    super(message)
    this.name = 'SmtpError'
    this.code = code
  }
}

async function answer(wire: Wire): Promise<{ readonly code: number, readonly lines: readonly string[] }> {
  const lines: string[] = []
  let code: number | undefined
  for (;;) {
    const line = (await wire.readLine()).toString('utf8')
    if (!/^\d{3}(?:[ -]|$)/.test(line) || lines.length >= 256) throw new Error('Malformed SMTP response.')
    code ??= Number(line.slice(0, 3))
    if (Number(line.slice(0, 3)) !== code) throw new Error('Inconsistent SMTP status.')
    lines.push(line.slice(4))
    if (line[3] !== '-') return { code, lines }
  }
}

async function ask(wire: Wire, command: string, expected: 2 | 3 | 354): Promise<readonly string[]> {
  wire.write(`${command}\r\n`)
  const { code, lines } = await answer(wire)
  if ((expected === 354 ? code : Math.floor(code / 100)) !== expected) throw new SmtpError(code, lines.join(' ').slice(0, 400))
  return lines
}

async function signIn(address: ServerAddress, who: MailSignIn): Promise<Wire> {
  const wire = await Wire.open(address)
  try {
    const { code, lines } = await answer(wire)
    if (code !== 220) throw new SmtpError(code, lines.join(' '))
    let abilities = await ask(wire, 'EHLO [127.0.0.1]', 2)
    if (address.security === 'starttls') {
      const isOffered = abilities.some(line => /^STARTTLS$/i.test(line.trim()))
      if (!isOffered && !isThisComputer(address.host)) throw new Error(`${address.host} offers no encryption, so nothing was sent there.`)
      if (isOffered) {
        await ask(wire, 'STARTTLS', 2)
        await wire.startTls()
        abilities = await ask(wire, 'EHLO [127.0.0.1]', 2)
      }
    }
    if (!wire.isSafe) throw new Error('The connection is not encrypted.')
    const ways = abilities.find(line => /^AUTH[ =]/i.test(line))?.toUpperCase() ?? ''
    if (who.token !== undefined) await ask(wire, `AUTH XOAUTH2 ${xoauth2(who)}`, 2)
    else if (ways.includes('PLAIN') || !ways.includes('LOGIN')) await ask(wire, `AUTH PLAIN ${plainSignIn(who)}`, 2)
    else {
      await ask(wire, 'AUTH LOGIN', 3)
      await ask(wire, Buffer.from(who.user).toString('base64'), 3)
      await ask(wire, Buffer.from(who.password ?? '').toString('base64'), 2)
    }
    return wire
  } catch (error) {
    wire.close()
    throw error
  }
}

/** Sign in and leave again. */
export async function testSmtp(address: ServerAddress, who: MailSignIn): Promise<void> {
  const wire = await signIn(address, who)
  await ask(wire, 'QUIT', 2).catch(() => undefined)
  wire.close()
}

/** Until the last sign of a mail is out, no server delivers it. */
async function surely<T>(work: () => Promise<T>): Promise<T> {
  try { return await work() }
  catch (error) { throw error instanceof NotSentError ? error : new NotSentError(error instanceof Error ? error.message : String(error)) }
}

// TypeScript allows async functions where a void callback is expected. Never send on an unfinished decision.
function checkpoint(hook: (() => void) | undefined): void {
  const result: unknown = hook?.()
  if (isPromise(result)) {
    void result.catch(() => undefined)
    throw new Error('SMTP checkpoints must be synchronous.')
  }
}

export async function sendMail(address: ServerAddress, who: MailSignIn, mail: OutgoingMail): Promise<void> {
  for (const item of [mail.from, ...mail.to]) if (/[\s<>]/.test(item)) throw new NotSentError(`"${item}" is no mail address.`)
  const wire = await surely(() => {
    checkpoint(mail.onConnectStart)
    return signIn(address, who)
  })
  try {
    await surely(async () => {
      await ask(wire, `MAIL FROM:<${mail.from}>`, 2)
      // One wrong address stops the whole mail, so that nobody gets it while another one doesn't.
      for (const to of mail.to) {
        await ask(wire, `RCPT TO:<${to}>`, 2).catch((error: unknown) => { throw new Error(`${address.host} doesn't accept ${to}: ${error instanceof Error ? error.message : String(error)}`) })
      }
      checkpoint(mail.onEnvelopeReady)
      await ask(wire, 'DATA', 354)
    })
    const body = Buffer.from(mail.raw.toString('latin1').replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..').replace(/(?:\r\n)*$/, ''), 'latin1')
    // A wrong "it broke" would make the owner send it twice.
    wire.timeoutMs = FOR_A_WHOLE_MAIL
    // Another sender may own the claim already. Even a NotSentError here must not authorize a retry.
    try { checkpoint(mail.beforeData) } catch { throw new MaybeSentError(address.host) }
    wire.write(body)
    // Only an unambiguous final 250 acknowledges this DATA, never a continuation or malformed status.
    wire.write('\r\n.\r\n')
    const { code, lines } = await answer(wire).catch(() => { throw new MaybeSentError(address.host) })
    if (code >= 400 && code < 600) throw new SmtpError(code, lines.join(' ').slice(0, 400))
    if (code !== 250) throw new MaybeSentError(address.host)
    mail.onAccepted?.()
    wire.timeoutMs = 5000
    await ask(wire, 'QUIT', 2).catch(() => undefined)
  } finally {
    wire.close()
  }
}
