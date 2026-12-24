/**
 * Sending mail over SMTP.
 * @module @nyx-os/forge/accounts/smtp
 */

import { FOR_A_WHOLE_MAIL, Wire, isThisComputer, plainSignIn, xoauth2, type MailSignIn, type ServerAddress } from './wire.ts'

export class SmtpError extends Error {
  readonly code: number
  constructor(code: number, message: string) {
    super(message)
    this.name = 'SmtpError'
    this.code = code
  }
}

/** The connection broke at the one moment when nobody can tell whether the mail went out. */
export class MaybeSentError extends Error {
  constructor(host: string) {
    super(`The connection to ${host} broke at the very end. The mail may or may not have gone out, so look under Sent first.`)
    this.name = 'MaybeSentError'
  }
}

async function answer(wire: Wire): Promise<{ readonly code: number, readonly lines: readonly string[] }> {
  const lines: string[] = []
  for (;;) {
    const line = (await wire.readLine()).toString('utf8')
    lines.push(line.slice(4))
    if (line[3] !== '-') return { code: Number(line.slice(0, 3)), lines }
  }
}

async function ask(wire: Wire, command: string, expected: number): Promise<readonly string[]> {
  wire.write(`${command}\r\n`)
  const { code, lines } = await answer(wire)
  if (Math.floor(code / 100) !== expected) throw new SmtpError(code, lines.join(' ').slice(0, 400))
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

export async function sendMail(address: ServerAddress, who: MailSignIn, mail: { readonly from: string, readonly to: readonly string[], readonly raw: Buffer }): Promise<void> {
  for (const item of [mail.from, ...mail.to]) if (/[\s<>]/.test(item)) throw new Error(`"${item}" is no mail address.`)
  const wire = await signIn(address, who)
  try {
    await ask(wire, `MAIL FROM:<${mail.from}>`, 2)
    // One wrong address stops the whole mail, so that nobody gets it while another one doesn't.
    for (const to of mail.to) {
      await ask(wire, `RCPT TO:<${to}>`, 2).catch((error: unknown) => { throw new Error(`${address.host} doesn't accept ${to}: ${error instanceof Error ? error.message : String(error)}`) })
    }
    await ask(wire, 'DATA', 3)
    const body = mail.raw.toString('latin1').replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..').replace(/(?:\r\n)*$/, '')
    // A wrong "it broke" would make the owner send it twice.
    wire.timeoutMs = FOR_A_WHOLE_MAIL
    wire.write(Buffer.from(body, 'latin1'))
    await ask(wire, '\r\n.', 2).catch((error: unknown) => { throw error instanceof SmtpError ? error : new MaybeSentError(address.host) })
    wire.timeoutMs = 5000
    await ask(wire, 'QUIT', 2).catch(() => undefined)
  } finally {
    wire.close()
  }
}
