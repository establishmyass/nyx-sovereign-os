import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CredentialsVault, SettingsStore } from '@nyx-os/kernel'
import { LocalWorkspace } from '@nyx-os/workspace'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AccountBook, PROVIDERS } from '../src/index.ts'
import { startImapStandin, type ImapStandin } from './support/imap-standin.ts'
import { startSmtpStandin, type SmtpStandin } from './support/smtp-standin.ts'

const code = (digits: string): string => `From: Shop <no-reply@shop.example>\r\nSubject: Your code\r\n\r\nYour code is ${digits}.`
const justNow = (): string => new Date().toUTCString().replace(/^\w+, (\d+) (\w+) (\d+) (.+) GMT$/, '$1-$2-$3 $4 +0000')

describe('looking for mail', () => {
  let folder: string
  let imap: ImapStandin
  let hers: ImapStandin
  let smtp: SmtpStandin
  let book: AccountBook

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-accounts-'))
    ;[imap, hers, smtp] = await Promise.all([startImapStandin(), startImapStandin(), startSmtpStandin()])
    book = new AccountBook({ settings: new SettingsStore(), vault: new CredentialsVault({ homeDir: folder }), workspace: new LocalWorkspace({ root: folder }), timeZone: () => 'UTC', lookEveryMs: 20 })
    const account = { provider: 'other', password: 'app-pass', smtpHost: `127.0.0.1:${smtp.port}` }
    await book.add({ ...account, address: 'owner@example.com', imapHost: `127.0.0.1:${imap.port}` })
    await book.add({ ...account, address: 'nyx@example.org', imapHost: `127.0.0.1:${hers.port}`, isHers: true })
  })
  afterEach(async () => {
    await Promise.all([imap.close(), hers.close(), smtp.close()])
    rmSync(folder, { recursive: true, force: true })
  })

  it('waits for a new mail that fits, and ends as soon as it comes', async () => {
    hers.put('INBOX', code('111111'))
    const startedAt = Date.now()
    setTimeout(() => { hers.put('INBOX', 'From: news@shop.example\r\nSubject: Sale\r\n\r\nBuy') }, 60)
    setTimeout(() => { hers.put('INBOX', code('222222')) }, 150)
    const found = await book.search({ account: 'own', subject: 'code', wait: 60 })
    expect(found).toMatchObject({ isNew: true, mails: [{ starts: 'Your code is 222222.', account: 'your own mailbox' }] })
    expect(found.mails).toHaveLength(1)
    expect(Date.now() - startedAt).toBeLessThan(5000)
  })

  it('takes a mail that came just before, but not one that she saw already', async () => {
    hers.put('INBOX', code('111111'), justNow())
    expect(await book.search({ wait: 60 })).toMatchObject({ isNew: true, mails: [{ starts: 'Your code is 111111.' }] })
    // After "send it again" the old one doesn't count.
    setTimeout(() => { hers.put('INBOX', code('222222'), justNow()) }, 60)
    expect((await book.search({ wait: 60 })).mails.map(mail => mail.starts)).toEqual(['Your code is 222222.'])
  })

  it('ends when the time is over or the owner stops her, and shows what is there', async () => {
    hers.put('INBOX', code('111111'))
    const late = await book.search({ account: 'own', wait: 0.1 })
    expect(late.isNew).toBeUndefined()
    expect(late.mails).toHaveLength(1)
    const startedAt = Date.now()
    await book.search({ wait: 60, signal: AbortSignal.timeout(50) })
    expect(Date.now() - startedAt).toBeLessThan(5000)
  })

  it('looks everywhere with "all", also where no folder has everything', async () => {
    imap.put('INBOX', code('1'))
    imap.put('Sent', code('2'))
    imap.put('Trash', code('3'))
    expect((await book.search({ account: 'owner', folder: 'all' })).mails.map(mail => mail.starts).toSorted()).toEqual(['Your code is 1.', 'Your code is 2.'])
  })

  it('knows the servers of the providers that the app recommends for her', () => {
    expect(PROVIDERS.filter(item => item.isForHer).map(item => [item.id, item.imap?.host, item.smtp?.host])).toEqual([['agentmail', 'imap.agentmail.to', 'smtp.agentmail.to'], ['purelymail', 'imap.purelymail.com', 'smtp.purelymail.com']])
  })
})
