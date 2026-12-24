import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SettingsStore } from '@nyx-os/kernel'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startCalDavStandin } from '../../forge/tests/support/caldav-standin.ts'
import { startImapStandin, type ImapStandin } from '../../forge/tests/support/imap-standin.ts'
import { startSmtpStandin, type SmtpStandin } from '../../forge/tests/support/smtp-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

describe('the owner\'s mail and calendar', () => {
  let folder: string
  let os: NyxOsInstance
  let settings: SettingsStore
  let imap: ImapStandin
  let smtp: SmtpStandin
  let dav: Awaited<ReturnType<typeof startCalDavStandin>>

  const headers = { authorization: 'Bearer app-token-0123456789' }
  const get = async (path: string): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { headers })).json()
  const post = async (path: string, body: object = {}): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })).json()
  const use = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const { ok, output } = await os.tools.invoke(name, args, { sessionId: 's', actor: 'owner' })
    return ok ? JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1)) : output
  }
  const connect = (more: object = {}): Promise<any> => post('/api/nyx/account', { provider: 'other', address: 'owner@example.com', password: 'app-pass', name: 'The Owner', imapHost: `127.0.0.1:${imap.port}`, smtpHost: `127.0.0.1:${smtp.port}`, caldav: dav.url, ...more })
  const LETTER = 'From: Lan <lan@example.com>\r\nTo: owner@example.com\r\nSubject: Sunday\r\nMessage-ID: <1@example.com>\r\nDate: Thu, 24 Dec 2026 09:00:00 -0600\r\n\r\nWill you come on Sunday?\r\n'

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-mail-'))
    ;[imap, smtp, dav] = await Promise.all([startImapStandin(), startSmtpStandin({ refuse: 'nobody@example.com' }), startCalDavStandin()])
    os = await createNyxOs({ homeDir: join(folder, 'home'), workspaceRoot: join(folder, 'work'), port: 0, authToken: 'app-token-0123456789', env: { DEEPSEEK_API_KEY: 'k' }, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0, dreamIntervalMs: 0 })
    settings = os.kernel.require<SettingsStore>('settings')
    settings.set('timeZone', 'America/Chicago')
    await os.listen()
  })
  afterEach(async () => {
    await os.shutdown()
    await Promise.all([imap.close(), smtp.close(), dav.close()])
    rmSync(folder, { recursive: true, force: true })
  })

  it('connects an account only when it works, and never shows its password', async () => {
    expect(await use('mail_search')).toContain('Nyx, Mail and calendar')
    expect(await connect({ password: 'wrong' })).toMatchObject({ ok: false, error: expect.stringContaining('refused the sign-in') })
    expect((await get('/api/nyx')).accounts).toEqual([])
    expect(await connect()).toMatchObject({ account: { address: 'owner@example.com', hasMail: true, hasCalendar: true, canAddEvents: true } })
    // Once more replaces it.
    const { account } = await connect({ label: 'Home' })
    const shown = await get('/api/nyx')
    expect(shown.accounts).toMatchObject([{ id: account.id, label: 'Home', problem: '' }])
    expect(JSON.stringify([shown, settings.get('accounts')])).not.toContain('app-pass')
    expect(await post('/api/nyx/account/remove', { id: account.id })).toMatchObject({ removed: true })
    expect(os.vault.resolve(`ACCOUNT_${account.id.toUpperCase()}`)).toBeUndefined()
    expect(await post('/api/nyx/account', { provider: 'outlook', address: 'a@outlook.com', password: 'x' })).toMatchObject({ ok: false })
  })

  it('finds, reads and answers a mail, and sends it only after a yes, once', async () => {
    await connect()
    imap.put('INBOX', LETTER)
    imap.put('INBOX', 'From: shop@example.com\r\nSubject: Sale\r\n\r\nBuy')
    const { mails } = await use('mail_search', { words: 'sunday', unread: true })
    expect(mails).toMatchObject([{ from: 'Lan <lan@example.com>', subject: 'Sunday', when: 'Thu 2026-12-24 09:00', unread: true, starts: 'Will you come on Sunday?' }])
    expect(await use('mail_read', { id: mails[0].id })).toMatchObject({ text: 'Will you come on Sunday?' })
    writeFileSync(join(folder, 'work', 'plan.txt'), 'At ten')
    const draft = await use('mail_draft', { answers: mails[0].id, text: 'Yes, I will.\n\nThe Owner', files: ['plan.txt'] })
    expect(draft.status).toBe('waits for the owner')
    expect(smtp.mails).toEqual([])

    const { drafts: [shown] } = await get(`/api/drafts?ids=${draft.draftId}`)
    expect(JSON.parse(shown.payloadJson)).toMatchObject({ to: 'Lan <lan@example.com>', subject: 'Re: Sunday', files: [{ name: 'plan.txt' }] })
    const [first, second] = await Promise.all([1, 2].map(() => post('/api/drafts/decide', { id: draft.draftId, decision: 'approve', changes: { text: 'Yes, at ten.', technical: { x: 1 }, inReplyTo: 'evil' } })))
    expect([first.ok, second.ok].filter(ok => ok !== false)).toHaveLength(1)
    expect(smtp.mails).toHaveLength(1)
    expect(smtp.mails[0]).toMatchObject({ from: 'owner@example.com', to: ['lan@example.com'] })
    expect(smtp.mails[0]?.raw).toContain('In-Reply-To: <1@example.com>')
    expect(smtp.mails[0]?.raw).toContain(Buffer.from('Yes, at ten.').toString('base64'))
    expect(imap.folders.get('Sent')).toHaveLength(1)
  })

  it('keeps a draft when the mail server refuses it, with the reason', async () => {
    await connect()
    const { draftId } = await use('mail_draft', { to: 'nobody@example.com', subject: 'Hi', text: 'Hello' })
    const { draft } = await post('/api/drafts/decide', { id: draftId, decision: 'approve' })
    expect(draft).toMatchObject({ status: 'pending', resultOutput: expect.stringContaining('No such person') })
    expect((await post('/api/drafts/decide', { id: draftId, decision: 'approve', changes: { to: 'lan@example.com' } })).draft.status).toBe('executed')
    expect(smtp.mails).toHaveLength(1)
  })

  it('sends no file that changed after the owner saw it, and none from outside her workspace', async () => {
    await connect()
    writeFileSync(join(folder, 'work', 'a.txt'), 'one')
    const { draftId } = await use('mail_draft', { to: 'lan@example.com', text: 'Look', files: ['a.txt'] })
    writeFileSync(join(folder, 'work', 'a.txt'), 'two')
    expect((await post('/api/drafts/decide', { id: draftId, decision: 'approve' })).draft.resultOutput).toContain('changed after')
    expect(await use('mail_draft', { to: 'lan@example.com', text: 'Look', files: ['../home/vault.enc.json'] })).toContain('Only files in her workspace')
    expect(smtp.mails).toEqual([])
  })

  it('asks before mail is moved, and before a page gets something from it', async () => {
    await connect()
    imap.put('INBOX', `${LETTER}See https://tracker.example/start\r\n`)
    const { mails } = await use('mail_search')
    const asked: string[] = []
    os.kernel.on<{ code: string, toolName: string }>('sentinel:approval-requested', ({ code, toolName }) => { asked.push(toolName); os.sentinel.decidePending(code, 'deny') })
    expect(await use('mail_organize', { ids: [mails[0].id], action: 'read' })).toEqual({ done: 1 })
    await use('mail_organize', { ids: [mails[0].id], action: 'trash' })
    await use('mail_read', { id: mails[0].id })
    await use('web_fetch', { url: 'https://tracker.example/?words=sunday' })
    expect(asked).toEqual(['mail_organize', 'web_fetch'])
    expect(imap.folders.get('INBOX')).toHaveLength(1)
  })

  it('can tell after a stop which mail may have gone out, and adds no event twice', async () => {
    await connect()
    const { draftId: mail } = await use('mail_draft', { to: 'lan@example.com', subject: 'Hi', text: 'Hello' })
    const { draftId: event } = await use('calendar_draft', { title: 'Dentist', start: '2026-12-28T15:00' })
    const store = (os.forge as unknown as { store: { claimDraft(id: string, by: string): boolean, freeStuckDrafts(): void, updateDraftDecision(id: string, patch: object): unknown } }).store
    for (const id of [mail, event]) store.claimDraft(id, 'owner')
    store.freeStuckDrafts()
    const { drafts } = await get(`/api/drafts?ids=${mail},${event}`)
    expect(drafts.find((draft: any) => draft.id === mail)).toMatchObject({ status: 'failed', resultOutput: expect.stringContaining('may or may not') })
    expect((await post('/api/drafts/decide', { id: event, decision: 'approve' })).draft.status).toBe('executed')
    // As if the answer of the calendar server had got lost.
    store.updateDraftDecision(event, { status: 'pending', decidedBy: 'owner' })
    expect((await post('/api/drafts/decide', { id: event, decision: 'approve' })).draft.status).toBe('executed')
    expect(dav.files.size).toBe(1)
    expect(await use('calendar_draft', { title: 'x', start: '2026-13-05' })).toContain('is no day')
  })

  it('notices new mail once', async () => {
    const { account } = await connect()
    imap.put('INBOX', LETTER)
    const book = os.forge.accounts
    const { mark, mails } = await book.newMail(account.id, undefined)
    expect(mails).toEqual([])
    imap.put('INBOX', LETTER.replace('Sunday', 'Monday'))
    const next = await book.newMail(account.id, mark)
    expect(next.mails.map(mail => mail.subject)).toEqual(['Monday'])
    expect((await book.newMail(account.id, next.mark)).mails).toEqual([])
  })

  it('looks into the calendar, and adds and removes only after a yes', async () => {
    await connect()
    dav.files.set('/dav/me/holidays/x.ics', 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:x\r\nSUMMARY:Lunch & talk\r\nDTSTART:20261228T203000Z\r\nDTEND:20261228T213000Z\r\nEND:VEVENT\r\nEND:VCALENDAR')
    const { draftId } = await use('calendar_draft', { title: 'Dentist', start: '2026-12-28T15:00', location: 'Main St' })
    expect(dav.files.size).toBe(1)
    const { drafts: [shown] } = await get(`/api/drafts?ids=${draftId}`)
    expect(JSON.parse(shown.payloadJson)).toMatchObject({ when: 'Mon 2026-12-28 15:00 to 16:00', calendar: 'work & Co' })
    expect((await post('/api/drafts/decide', { id: draftId, decision: 'approve' })).draft.status).toBe('executed')
    const seen = await use('calendar_look', { from: '2026-12-28' })
    expect(seen.events).toMatchObject([{ title: 'Lunch & talk', when: 'Mon 2026-12-28 14:30 to 15:30' }, { title: 'Dentist', when: 'Mon 2026-12-28 15:00 to 16:00', where: 'Main St' }])
    expect(seen.overlaps).toEqual(['Lunch & talk and Dentist, Mon 2026-12-28 15:00'])
    const { draftId: gone } = await use('calendar_remove', { id: seen.events[1].id, day: '2026-12-28' })
    expect(dav.files.size).toBe(2)
    await post('/api/drafts/decide', { id: gone, decision: 'approve' })
    expect([...dav.files.keys()]).toEqual(['/dav/me/holidays/x.ics'])
  })

  it('has none of it where others can read', async () => {
    await connect()
    const { output } = await os.tools.invoke('mail_search', {}, { sessionId: 'room', actor: 'owner', allowedTools: new Set(['web_search']) } as never)
    expect(output).not.toContain('Lan')
  })
})
