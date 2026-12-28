import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { imapWay } from '../../adapters/src/index.ts'
import { CredentialsVault, SettingsStore, Slot } from '@nyx-os/kernel'
import type { MailPlace, MailWay } from '@nyx-os/slots'
import { LocalWorkspace } from '@nyx-os/workspace'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AccountBook } from '../src/accounts/index.ts'
import type { SentEvidence } from '../src/accounts/sent.ts'
import { startImapStandin, type ImapStandin } from './support/imap-standin.ts'
import { startSmtpStandin, type SmtpStandin } from './support/smtp-standin.ts'

const sender = { address: 'trial@gmail.com', provider: 'gmail', password: 'app-pass' }
const draft = { to: 'owner@example.org', cc: 'editor@example.org', subject: 'Status', text: 'Private notes.' }
const signal = new AbortController().signal

describe('a lost SMTP reply and the provider’s Sent copy', () => {
  let folder: string
  let smtp: SmtpStandin
  let imap: ImapStandin
  let settings: SettingsStore
  let vault: CredentialsVault
  let book: AccountBook
  let reopen: () => AccountBook
  let change: (line: string) => string
  let fault: (command: string) => 'reset' | 'reject' | 'close' | 'unavailable' | undefined
  let id: string

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-sent-'))
    change = line => line
    fault = () => undefined
    imap = await startImapStandin({ gmail: true, change: line => change(line), fault: name => fault(name) })
    smtp = await startSmtpStandin({ acceptance: null })
    // Keep the production address and account checks. Only dial local test listeners.
    const local = (place: MailPlace): MailPlace => ({
      ...place, imap: { host: '127.0.0.1', port: imap.port, security: 'none' },
      smtp: { host: '127.0.0.1', port: smtp.port, security: 'none' },
    })
    const way: MailWay = {
      ...imapWay,
      open: (place, who) => imapWay.open(local(place), who),
      tryToSend: (place, who) => imapWay.tryToSend(local(place), who),
      send: (place, who, mail) => imapWay.send(local(place), who, mail),
      sentOriginal: (place, who, messageId, abort, check) => imapWay.sentOriginal!(local(place), who, messageId, abort, check),
    }
    settings = new SettingsStore()
    vault = new CredentialsVault({ homeDir: folder })
    reopen = () => new AccountBook({ ways: new Slot({ id: 'mail-ways', secret: () => undefined }, [way]), settings, vault,
      workspace: new LocalWorkspace({ root: folder }), timeZone: () => 'UTC' })
    book = reopen()
    id = (await book.add(sender)).id
    imap.commands.length = 0
  })
  afterEach(async () => {
    await Promise.all([imap.close(), smtp.close()])
    rmSync(folder, { recursive: true, force: true })
  })

  const loseReply = async (payload: Record<string, unknown> = draft): Promise<{ proof: SentEvidence, raw: string }> => {
    let proof: SentEvidence | undefined
    const before = smtp.mails.length
    await expect(book.send(payload, undefined, (data) => {
      expect(smtp.mails).toHaveLength(before)
      proof = data
    })).rejects.toMatchObject({ name: 'MaybeSentError', sent: 'maybe' })
    const raw = smtp.mails[before]?.raw
    if (!raw || !proof) throw new Error('Missing test message or pre-submit evidence.')
    return { proof, raw }
  }

  it('matches only one original after reopening, without touching flags, writing copies or reconnecting SMTP', async () => {
    const { proof, raw } = await loseReply()
    expect(JSON.stringify(proof)).not.toMatch(/app-pass|trial@|example\.org|Private notes|Status/)
    expect(raw).toContain(`Message-ID: ${proof.messageId}`)
    imap.put('INBOX', raw)
    expect(await book.confirmSent(proof, signal)).toBe(false)
    imap.put('Sent', `Received: from local by smtp.gmail.com with ESMTPSA id x;\nX-Received: by mail\n${raw.replaceAll('\r\n', '\n')}\n`)
    expect(await reopen().confirmSent(JSON.parse(JSON.stringify(proof)) as SentEvidence, signal)).toBe(true)
    expect(imap.commands).toContain('EXAMINE ')
    expect(imap.commands).toContain('UID SEARCH HEADER Message-ID ')
    expect(imap.commands.some(cmd => cmd.includes('BODY.PEEK[]'))).toBe(true)
    expect(imap.commands.some(cmd => /^(SELECT|APPEND|UID (MOVE|COPY|STORE|EXPUNGE))/.test(cmd))).toBe(false)
    expect(imap.folders.get('Sent')?.[0]?.flags.size).toBe(0)
    expect(smtp.signIns).toHaveLength(2) // Account check and the only handoff.
    expect(smtp.mails).toHaveLength(1)
  })

  it('uses distinct unpredictable IDs even when the drafts match and rejects a duplicate search result', async () => {
    const first = await loseReply()
    const second = await loseReply()
    expect(first.proof.messageId).not.toBe(second.proof.messageId)
    imap.put('Sent', first.raw)
    expect(await book.confirmSent(second.proof, signal)).toBe(false)
    imap.put('Sent', first.raw)
    expect(await book.confirmSent(first.proof, signal)).toBe(false)
    expect(imap.commands.some(cmd => cmd.includes('FETCH'))).toBe(false)
    expect(smtp.mails).toHaveLength(2)
  })

  it('includes every attachment and folded UTF-8 header in the comparison', async () => {
    const content = Buffer.from([0, 9, 13, 255, 77, 42])
    writeFileSync(join(folder, 'report.bin'), content)
    const { payload } = await book.prepareMail({ ...draft, subject: '附件完整性'.repeat(8), files: ['report.bin'] })
    const { proof, raw } = await loseReply(payload)
    expect(raw).toContain(content.toString('base64'))
    imap.put('Sent', raw.replace(content.toString('base64'), 'aGVsbG8='))
    expect(await book.confirmSent(proof, signal)).toBe(false)
    imap.folders.set('Sent', [])
    imap.put('Sent', raw)
    expect(await book.confirmSent(proof, signal)).toBe(true)
    expect(smtp.mails).toHaveLength(1)
  })

  it.each([
    ['different body', (mail: string) => mail + 'YQ=='],
    ['different sender', (mail: string) => mail.replace('trial@', 'other@')],
    ['different recipient', (mail: string) => mail.replace('owner@', 'other@')],
    ['different Cc', (mail: string) => mail.replace('editor@', 'other@')],
    ['different subject', (mail: string) => mail.replace('Status', 'Other')],
    ['different MIME', (mail: string) => mail.replace('text/plain', 'text/html')],
    ['inbound copy', (mail: string) => `Delivered-To: trial@gmail.com\r\n${mail}`],
    ['inbound trace', (mail: string) => `Received: from smtp.gmail.com by mx.google.com\r\n${mail}`],
    ['extra Message-ID', (mail: string) => `message-id: <forged@fake.example>\r\n${mail}`],
    ['quoted original', (mail: string) => `Subject: Status\r\n\r\n${mail}`],
    ['truncated fetch', (mail: string) => mail + 'a'.repeat(524288)],
  ] as const)('leaves the result unknown for %s', async (_, alter) => {
    const { proof, raw } = await loseReply()
    imap.put('Sent', alter(raw))
    expect(await book.confirmSent(proof, signal)).toBe(false)
    expect(smtp.mails).toHaveLength(1)
  })

  it.each([
    ['no Gmail extensions', 'X-GM-EXT-1', 'OTHER'],
    ['Sent by name only', ' \\Sent)', ')'],
    ['wrong access mode', '[READ-ONLY]', '[READ-WRITE]'],
    ['draft', 'FLAGS ()', 'FLAGS (\\Draft)'],
    ['deleted', 'FLAGS ()', 'FLAGS (\\Deleted)'],
    ['a missing Sent label', 'X-GM-LABELS (\\Sent)', 'X-GM-LABELS ()'],
    ['mixed incoming label', 'X-GM-LABELS (\\Sent)', 'X-GM-LABELS (\\Sent \\Inbox)'],
    ['no provider ID', 'X-GM-MSGID', 'OTHER-ID'],
    ['out of range provider ID', '1784829130478156201', '18446744073709551616'],
    ['wrong UID', 'FETCH (UID 1', 'FETCH (UID 2'],
    ['duplicate UID', 'FETCH (UID 1', 'FETCH (UID 1 UID 1'],
    ['unclosed FETCH statement', 'FETCH (UID', 'FETCH ((UID'],
    ['unbalanced FLAGS', 'FLAGS ()', 'FLAGS ('],
    ['duplicate Sent labels', 'X-GM-LABELS (\\Sent)', 'X-GM-LABELS (\\Sent \\Sent)'],
    ['trailing FETCH data', 'FETCH (UID', 'FETCH unexpected (UID'],
  ] as const)('rejects a matching message with %s', async (_, from, to) => {
    const { proof, raw } = await loseReply()
    imap.put('Sent', raw)
    change = line => line.replace(from, to)
    expect(await book.confirmSent(proof, signal)).toBe(false)
    expect(smtp.mails).toHaveLength(1)
  })

  it('requires the FETCH literal to be followed by a complete, balanced response', async () => {
    const { proof, raw } = await loseReply()
    imap.put('Sent', raw)
    change = line => line === ')' ? '' : line
    expect(await book.confirmSent(proof, signal)).toBe(false)
  })

  it('never queries a different account, changed credential, custom endpoint, or re-added identity', async () => {
    const { proof, raw } = await loseReply()
    imap.put('Sent', raw)
    const [saved] = settings.get('accounts') as Record<string, unknown>[]
    for (const mutation of [
      { provider: 'other' }, { address: 'other@gmail.com', user: 'other@gmail.com' }, { user: 'alias@gmail.com' },
      { isHers: true }, { imap: { host: 'example.org', port: 993, security: 'tls' } },
      { smtp: { host: 'smtp.gmail.com', port: 465, security: 'none' } },
    ]) {
      settings.set('accounts', [{ ...saved, ...mutation }])
      expect(await book.confirmSent(proof, signal)).toBe(false)
    }
    settings.set('accounts', [saved])
    vault.setSecret(`ACCOUNT_${id.toUpperCase()}`, 'changed')
    expect(await book.confirmSent(proof, signal)).toBe(false)
    expect(imap.commands).toHaveLength(0)
    book.remove(id)
    await book.add(sender)
    imap.commands.length = 0
    expect(await book.confirmSent(proof, signal)).toBe(false)
    expect(imap.commands).toHaveLength(0)
  })

  it('checks the live grant before login, each query and the final read', async () => {
    const { proof, raw } = await loseReply()
    imap.put('Sent', raw)
    expect(await book.confirmSent(proof, AbortSignal.abort())).toBe(false)
    expect(await book.confirmSent(proof, signal, () => false)).toBe(false)
    expect(await book.confirmSent({ ...proof, messageId: proof.messageId + '\r\nAPPEND' }, signal)).toBe(false)
    expect(imap.commands).toHaveLength(0)
    for (const [last, forbidden] of [['CAPABILITY', 'LOGIN'], ['LIST', 'EXAMINE'], ['UID SEARCH', 'UID FETCH'], ['UID FETCH', 'APPEND']] as const) {
      imap.commands.length = 0
      expect(await book.confirmSent(proof, signal, () => !imap.commands.some(cmd => cmd.startsWith(last)))).toBe(false)
      expect(imap.commands.some(cmd => cmd.startsWith(last))).toBe(true)
      expect(imap.commands.some(cmd => cmd.startsWith(forbidden))).toBe(false)
    }
    expect(smtp.mails).toHaveLength(1)
  })

  it.each([
    ['UID SEARCH', 'reset'], ['UID FETCH', 'reset'],
    ['UID SEARCH', 'unavailable'], ['UID FETCH', 'unavailable'],
  ] as const)('defers %s after %s only until a fresh authorized probe', async (command, action) => {
    const { proof, raw } = await loseReply()
    imap.put('Sent', raw)
    let pending = 0
    fault = name => name === command ? action : undefined
    expect(await book.confirmSent(proof, signal, () => true, () => pending++)).toBe(false)
    expect(pending).toBe(1)
    expect(imap.commands.filter(cmd => cmd.startsWith(command))).toHaveLength(1)
    expect(imap.commands).toContain('EXAMINE ')
    const before = imap.commands.length
    fault = () => undefined
    expect(await reopen().confirmSent(proof, signal, () => false, () => pending++)).toBe(false)
    expect(imap.commands).toHaveLength(before)
    expect(await reopen().confirmSent(proof, signal, () => true, () => pending++)).toBe(true)
    expect(imap.commands.filter(cmd => cmd.startsWith('UID SEARCH'))).toHaveLength(2)
    expect(pending).toBe(1)
    expect(smtp.mails).toHaveLength(1)
  })

  it('requires the current tagged NO [UNAVAILABLE] as the first response to a complete read-only query', async () => {
    const { proof, raw } = await loseReply()
    imap.put('Sent', raw)
    let pending = 0
    const probe = () => book.confirmSent(proof, signal, () => true, () => pending++)
    for (const command of ['LOGIN', 'LIST', 'EXAMINE']) {
      imap.commands.length = 0
      fault = name => name === command ? 'unavailable' : undefined
      expect(await probe()).toBe(false)
      expect(imap.commands.some(cmd => cmd.startsWith(command))).toBe(true)
    }
    fault = name => name === 'UID SEARCH' ? 'unavailable' : undefined
    for (const altered of [
      'BAD [UNAVAILABLE] Invalid', 'NO [NOPERM] [UNAVAILABLE]', 'NO [LIMIT] Busy', 'NO [AUTHENTICATIONFAILED] Unavailable',
      'NO [UNAVAILABLE]suffix', 'NO Temporarily [UNAVAILABLE]', 'NO [UNAVAILABLE] {2}\r\nOK',
    ]) {
      change = line => line.replace('NO [UNAVAILABLE] Temporarily unavailable', altered)
      expect(await probe()).toBe(false)
    }
    for (const prefix of ['* SEARCH 1', '* NO [UNAVAILABLE] Busy', 'Other NO [UNAVAILABLE] Busy']) {
      change = line => line.includes('NO [UNAVAILABLE]') ? prefix + '\r\n' + line : line
      expect(await probe()).toBe(false)
    }
    // Reject before the synchronized Message-ID literal is sent.
    imap.commands.length = 0
    change = line => line === '+ Go on' && imap.commands.at(-1) === 'EXAMINE '
      ? 'N' + (imap.commands.length + 1) + ' NO [UNAVAILABLE] Too early' : line
    expect(await probe()).toBe(false)
    expect(imap.commands.at(-1)).toBe('EXAMINE ')
    expect(pending).toBe(0)
    expect(smtp.mails).toHaveLength(1)
  })

  it('does not defer an early reset, a protocol refusal posing as a reset, orderly close, revocation or ambiguous evidence', async () => {
    const { proof, raw } = await loseReply()
    imap.put('Sent', raw)
    let pending = 0
    const probe = (allowed: () => boolean = () => true) => book.confirmSent(proof, signal, allowed, () => pending++)
    for (const [command, action] of [['LOGIN', 'reset'], ['EXAMINE', 'reset'], ['UID SEARCH', 'reject'], ['UID FETCH', 'close']] as const) {
      imap.commands.length = 0
      fault = name => name === command ? action : undefined
      expect(await probe()).toBe(false)
      expect(imap.commands.some(cmd => cmd.startsWith(command))).toBe(true)
    }
    let allowed = true
    fault = name => {
      if (name === 'UID SEARCH') { allowed = false; return 'reset' }
      return undefined
    }
    expect(await probe(() => allowed)).toBe(false)
    expect(allowed).toBe(false)
    fault = () => undefined
    imap.put('Sent', raw)
    expect(await probe()).toBe(false)
    expect(pending).toBe(0)
    expect(smtp.mails).toHaveLength(1)
  })

  it('aborts a stalled connection without a second SMTP attempt', async () => {
    const { proof } = await loseReply()
    await imap.close()
    imap = await startImapStandin({ gmail: true, hang: 'UID SEARCH' })
    const start = Date.now()
    expect(await book.confirmSent(proof, AbortSignal.timeout(350))).toBe(false)
    expect(imap.commands.some(cmd => cmd.includes('UID SEARCH'))).toBe(true)
    expect(Date.now() - start).toBeLessThan(2000)
    expect(smtp.mails).toHaveLength(1)
  })

  it('enforces its own total deadline even without a caller timeout', { timeout: 12_000 }, async () => {
    const { proof, raw } = await loseReply()
    await imap.close()
    imap = await startImapStandin({ gmail: true, hang: 'UID FETCH' })
    imap.put('Sent', raw)
    const start = Date.now()
    expect(await book.confirmSent(proof, signal)).toBe(false)
    expect(imap.commands.some(cmd => cmd.includes('UID FETCH'))).toBe(true)
    expect(Date.now() - start).toBeLessThan(10_000)
    expect(smtp.mails).toHaveLength(1)
  })

  it('stops before SMTP on journal failure and never tries to prove a Bcc delivery from the copy', async () => {
    await expect(book.send(draft, undefined, () => { throw new Error('Journal full') })).rejects.toThrow('Journal full')
    expect(smtp.mails).toHaveLength(0)
    let prepared = false
    await expect(book.send({ ...draft, bcc: 'hidden@example.org' }, undefined, () => { prepared = true })).rejects.toMatchObject({ name: 'MaybeSentError', sent: 'maybe' })
    expect(prepared).toBe(false)
    expect(smtp.mails).toHaveLength(1)
    expect(imap.commands).toHaveLength(0)
  })
})

describe('multi-provider read-only Sent verification (Outlook, Yahoo, AgentMail, custom SMTP)', () => {
  let folder: string
  let smtp: SmtpStandin
  let imap: ImapStandin
  let settings: SettingsStore
  let vault: CredentialsVault
  let way: MailWay

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-sent-multi-'))
    imap = await startImapStandin({ gmail: false })
    smtp = await startSmtpStandin({ acceptance: null, xoauth2: { user: 'owner@outlook.com', token: 'standin-token' } })
    const local = (place: MailPlace): MailPlace => ({
      ...place,
      imap: { host: '127.0.0.1', port: imap.port, security: 'none' },
      smtp: { host: '127.0.0.1', port: smtp.port, security: 'none' },
    })
    way = {
      ...imapWay,
      open: (place, who) => imapWay.open(local(place), who),
      tryToSend: (place, who) => imapWay.tryToSend(local(place), who),
      send: (place, who, mail) => imapWay.send(local(place), who, mail),
      sentOriginal: (place, who, messageId, abort, check) => imapWay.sentOriginal!(local(place), who, messageId, abort, check),
    }
    settings = new SettingsStore()
    vault = new CredentialsVault({ homeDir: folder })
  })
  afterEach(async () => {
    await Promise.all([imap.close(), smtp.close()])
    rmSync(folder, { recursive: true, force: true })
  })

  const makeBook = (fetchFn?: typeof fetch): AccountBook => new AccountBook({
    ways: new Slot({ id: 'mail-ways', secret: () => undefined }, [way]),
    settings, vault, workspace: new LocalWorkspace({ root: folder }), timeZone: () => 'UTC',
    ...(fetchFn ? { fetchFn } : {}),
  })

  it('verifies Yahoo and AgentMail sent copies read-only and rejects inbound or altered copies', async () => {
    const book = makeBook()
    const yahoo = await book.add({ provider: 'yahoo', address: 'trial@yahoo.com', password: 'app-pass' })
    const agent = await book.add({ provider: 'agentmail', address: 'nyx@agentmail.to', password: 'app-pass', isHers: true })
    expect(yahoo.sentCheck).toBe('yahoo')
    expect(agent.sentCheck).toBe('agentmail')

    let yahooProof: SentEvidence | undefined
    await expect(book.send({ ...draft, from: 'trial@yahoo.com' }, undefined, data => { yahooProof = data }))
      .rejects.toMatchObject({ name: 'MaybeSentError', sent: 'maybe' })
    expect(yahooProof).toBeDefined()
    const yahooRaw = smtp.mails[0]!.raw
    imap.put('Sent', `Delivered-To: trial@yahoo.com\r\n${yahooRaw}`)
    expect(await book.confirmSent(yahooProof!, signal)).toBe(false)
    imap.folders.set('Sent', [])
    imap.put('Sent', `Received: from client by smtp.mail.yahoo.com with ESMTPSA\r\nX-YMail-OSG: abc\r\n${yahooRaw}`)
    expect(await makeBook().confirmSent(yahooProof!, signal)).toBe(true)

    let agentProof: SentEvidence | undefined
    await expect(book.send({ ...draft, from: 'nyx@agentmail.to' }, undefined, data => { agentProof = data }))
      .rejects.toMatchObject({ name: 'MaybeSentError', sent: 'maybe' })
    expect(agentProof).toBeDefined()
    const agentRaw = smtp.mails[1]!.raw
    imap.folders.set('Sent', [])
    imap.put('Sent', `Received: from host by evil.example with ESMTPSA\r\n${agentRaw}`)
    expect(await book.confirmSent(agentProof!, signal)).toBe(false)
    imap.folders.set('Sent', [])
    imap.put('Sent', `Received: from app by smtp.agentmail.to with ESMTPSA\r\nX-AgentMail-Id: 123\r\n${agentRaw}`)
    expect(await makeBook().confirmSent(agentProof!, signal)).toBe(true)
    expect(smtp.mails).toHaveLength(2)
  })

  it('verifies Outlook OAuth sent copies after restart without mutating the stored refresh token', async () => {
    let refreshes = 0
    const mockFetch: typeof fetch = async (url, init) => {
      const body = String(init?.body ?? '')
      if (String(url).endsWith('/devicecode')) {
        return new Response(JSON.stringify({ device_code: 'dev-1', user_code: 'ABCD', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900 }))
      }
      if (body.includes('grant_type=refresh_token')) {
        refreshes += 1
        return new Response(JSON.stringify({ access_token: 'access-2', refresh_token: 'rotated-should-not-overwrite', expires_in: 3600 }))
      }
      return new Response(JSON.stringify({ access_token: 'standin-token', refresh_token: 'refresh-1', expires_in: 3600 }))
    }
    const book = makeBook(mockFetch)
    const login = await book.startMicrosoft({ client: '11111111-2222-3333-4444-555555555555', address: 'owner@outlook.com' })
    const added = await book.finishMicrosoft(login.id)
    expect(added?.sentCheck).toBe('outlook')

    let proof: SentEvidence | undefined
    await expect(book.send({ ...draft, from: 'owner@outlook.com' }, undefined, data => { proof = data }))
      .rejects.toMatchObject({ name: 'MaybeSentError', sent: 'maybe' })
    expect(proof).toBeDefined()
    const raw = smtp.mails[0]!.raw
    imap.put('Sent', `Received: from local by smtp-mail.outlook.com with ESMTPSA\r\nX-MS-Exchange-Organization-AuthAs: Internal\r\n${raw}`)

    // Reopen fresh AccountBook (empty access-token cache) to simulate restart recovery.
    const reopened = makeBook(mockFetch)
    expect(await reopened.confirmSent(proof!, signal)).toBe(true)
    expect(refreshes).toBe(1)
    // Vault refresh token must remain untouched by read-only verification.
    expect(vault.resolve(`ACCOUNT_${added!.id.toUpperCase()}`)).toBe('refresh-1')
    expect(smtp.mails).toHaveLength(1)
  })

  it('keeps generic custom SMTP accounts on safe manual pause with sentCheck none', async () => {
    const book = makeBook()
    const custom = await book.add({
      provider: 'other', address: 'user@custom.example', password: 'app-pass',
      imapHost: `127.0.0.1:${imap.port}`, smtpHost: `127.0.0.1:${smtp.port}`,
    })
    expect(custom.sentCheck).toBe('none')
    let prepared = false
    await expect(book.send({ ...draft, from: 'user@custom.example' }, undefined, () => { prepared = true }))
      .rejects.toMatchObject({ name: 'MaybeSentError', sent: 'maybe' })
    expect(prepared).toBe(false)
    expect(smtp.mails).toHaveLength(1)
  })
})
