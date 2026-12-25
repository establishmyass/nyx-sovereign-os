// Uses Nyx's mail and calendar with the real servers from servers.sh: a sign-in over an encrypted line, searching,
// reading, sorting, a copy under Sent, new mail, and events that repeat.
//
//   node scripts/check-mail/check.mjs

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountBook } from '../../packages/forge/dist/index.js'
import { LocalWorkspace } from '../../packages/workspace/dist/index.js'
import { Imap } from '../../packages/forge/dist/accounts/imap.js'
import { buildMail } from '../../packages/forge/dist/accounts/mime.js'
import { startSmtpStandin } from '../../packages/forge/tests/support/smtp-standin.ts'
import { CredentialsVault, SettingsStore } from '../../packages/kernel/dist/index.js'

const USER = 'owner@nyx.test'
const DAY = 86_400_000
const folder = mkdtempSync(join(tmpdir(), 'nyx-check-mail-'))
const smtp = await startSmtpStandin()
function check(isRight, what, seen) {
  if (!isRight) throw new Error(`${what}\nInstead: ${JSON.stringify(seen)}`)
  console.log(`ok  ${what}`)
}
const put = async (mail) => {
  const imap = await Imap.open({ host: '127.0.0.1', port: 1143, security: 'starttls' }, { user: USER, password: 'app-pass' })
  await imap.append('INBOX', Buffer.isBuffer(mail) ? mail : buildMail({ to: [{ name: '', address: USER }], ...mail }).raw)
  await imap.close()
}

try {
  const book = new AccountBook({ settings: new SettingsStore(), vault: new CredentialsVault({ homeDir: folder }), workspace: new LocalWorkspace({ root: folder }), timeZone: () => 'America/Chicago' })
  const account = { provider: 'other', address: USER, name: 'The Owner', imapHost: '127.0.0.1:1143', smtpHost: `127.0.0.1:${smtp.port}`, caldav: 'http://127.0.0.1:5232/' }
  const refusal = await book.add({ ...account, password: 'wrong' }).catch(error => error.message)
  check(/refused the sign-in/.test(refusal), 'A wrong password is refused', refusal)
  const { id, hasCalendar } = await book.add({ ...account, password: 'app-pass' })
  check(hasCalendar, 'Mail and calendar are connected')

  const { mark } = await book.newMail(id, undefined)
  await put({ from: { name: 'Lan Phạm', address: 'lan@example.com' }, subject: 'Kế hoạch cho Chủ nhật', text: 'Chào con,\n.\nHẹn gặp lúc 10 giờ.', attachments: [{ filename: 'lịch.txt', mimeType: 'text/plain', content: Buffer.from('10:00') }] })
  await put(Buffer.from('From: shop@example.com\r\nSubject: =?iso-8859-1?Q?Gr=FC=DFe?=\r\nContent-Type: text/html\r\n\r\n<p>Only &euro;5</p>\r\n'))
  const fresh = await book.newMail(id, mark)
  check(fresh.mails.length === 2 && (await book.newMail(id, fresh.mark)).mails.length === 0, 'New mail is noticed once', fresh)
  const { mails: [letter] } = await book.search({ words: 'gặp giờ', from: 'lan' })
  check(letter?.subject === 'Kế hoạch cho Chủ nhật' && letter.from === 'Lan Phạm <lan@example.com>', 'A mail is found by words outside English', letter)
  const read = await book.read(letter.id)
  check(read.text === 'Chào con,\n.\nHẹn gặp lúc 10 giờ.' && read.files[0].name === 'lịch.txt', 'It reads the way it was written', read)
  check((await book.read(letter.id, 1)).size === 5, 'Its file is saved')
  check((await book.search({ subject: 'Grüße' })).mails[0]?.starts === 'Only €5', 'A mail that is only a web page is readable')

  writeFileSync(join(folder, 'plan.txt'), 'At ten')
  const draft = await book.prepareMail({ answers: letter.id, text: 'Dạ, con đến.', files: ['plan.txt'] })
  await book.send(draft.payload)
  check(smtp.mails[0]?.to[0] === 'lan@example.com' && (await book.search({ folder: 'sent' })).mails[0]?.subject === 'Re: Kế hoạch cho Chủ nhật', 'An answer goes out, and a copy is under Sent')

  await book.organize([letter.id], 'read')
  check((await book.search({ unread: true })).mails.every(mail => mail.id !== letter.id), 'A mail is marked as read')
  await book.organize([letter.id], 'trash')
  check((await book.search({ folder: 'trash' })).mails.length === 1 && (await book.search({ from: 'lan' })).mails.length === 0, 'A mail is moved to the trash')

  const start = Date.parse('2027-03-08T06:00:00Z')
  await book.addEvent((await book.prepareEvent({ title: 'Răng; dentist, 2nd', start: '2027-03-08T15:00', repeat: 'FREQ=WEEKLY;COUNT=2', location: 'Main St' })).payload)
  await book.addEvent((await book.prepareEvent({ title: 'Trip', start: '2027-03-09', end: '2027-03-10' })).payload)
  const { events, problems } = await book.events(start, start + 14 * DAY)
  // The clocks change between the two.
  check(events.map(event => new Date(event.start).toISOString()).join() === '2027-03-08T21:00:00.000Z,2027-03-09T06:00:00.000Z,2027-03-15T20:00:00.000Z' && events[0].title === 'Răng; dentist, 2nd', 'Events are where they belong, also after the clocks change', { events, problems })
  await book.removeEvent({ technical: { id: events[0].id, etag: events[0].etag } })
  check((await book.events(start, start + 14 * DAY)).events.length === 1, 'An event is removed')
  console.log('\nMail and calendar work with real servers.')
} finally {
  await smtp.close()
  rmSync(folder, { recursive: true, force: true })
}
