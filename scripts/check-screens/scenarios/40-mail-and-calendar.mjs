import { startCalDavStandin } from '../../../packages/forge/tests/support/caldav-standin.ts'
import { startImapStandin } from '../../../packages/forge/tests/support/imap-standin.ts'
import { startSmtpStandin } from '../../../packages/forge/tests/support/smtp-standin.ts'

export const title = 'The owner connects mail, reads and answers one, and adds an event'

export default async function ({ page, api, answer, wait, until }) {
  const [imap, smtp, dav] = await Promise.all([startImapStandin(), startSmtpStandin(), startCalDavStandin()])
  imap.put('INBOX', 'From: Lan <lan@example.com>\r\nTo: owner@example.com\r\nSubject: Sunday\r\nMessage-ID: <1@example.com>\r\n\r\nWill you come for lunch on Sunday?')
  imap.put('INBOX', 'From: Fern Dental <hello@dental.example>\r\nTo: owner@example.com\r\nSubject: Your appointment on Monday\r\n\r\nMonday, December 28 at 3 PM.')
  try {
    for (const size of ['phone', 'desktop']) {
      for (const account of (await api('/api/nyx')).accounts) await api('/api/nyx/account/remove', { id: account.id })
      await page.size(size)
      await page.open('/connections')
      await page.sees('Gmail, Outlook')
      await page.press('Connect an account')
      await page.shot('40-ways')
      await page.press('Gmail')
      await page.shot('41-gmail')
      await page.press('Cancel')
      await page.press('Connect an account')
      await page.press('Another provider')
      await page.fill('Mail address', 'owner@example.com')
      await page.fill('Password', 'wrong')
      await page.fill('Your name on mails', 'The Owner')
      await page.press('Servers')
      await page.fill('Mail in (IMAP)', `127.0.0.1:${imap.port}`)
      await page.fill('Mail out (SMTP)', `127.0.0.1:${smtp.port}`)
      await page.fill('Calendar (CalDAV)', dav.url)
      await page.press('Connect')
      await page.sees('refused the sign-in')
      await page.shot('42-wrong-password')
      // The browser also notes a refusal that was meant to happen.
      page.problems.length = 0
      await page.fill('Password', 'app-pass')
      await page.press('Connect')
      await page.sees(/owner@example\.com\s+Mail and calendar/)
      await page.shot('43-connected')

      const { accounts: [account] } = await api('/api/nyx')
      answer(/anything new in my mail/,
        { toolCalls: [{ name: 'mail_search', arguments: { unread: true } }] },
        { toolCalls: [{ name: 'mail_draft', arguments: { answers: `${account.id}:INBOX:1`, text: 'Hi Mom,\n\nYes, I will come on Sunday. Can I bring something?\n\nSee you then' } }, { name: 'calendar_draft', arguments: { title: 'Dentist', start: '2026-12-28T15:00', location: 'Fern Dental' } }] },
        { content: 'Two things:\n\n- **Lan** asks whether you come for lunch on Sunday. An answer is ready below.\n- **Fern Dental** confirms Monday at 3 PM. I prepared it for your calendar.' })
      await page.openArchive('calendar')
      await page.write('Is there anything new in my mail?')
      await page.sees('Hi Mom')
      await page.sees('Monday, December 28, 3:00 PM to 4:00 PM')
      await page.shot('44-drafts')
      await page.press('Change')
      await until('The draft still identifies the sender without an editable From field', () => page.run(`(() => {
        const card = document.querySelector('.draft:has(.fields textarea[name="text"])')
        return card?.querySelector('dd')?.textContent === 'owner@example.com' && !card.querySelector('[name="from"]')
      })()`))
      await page.fill('Mail', 'Hi Mom,\n\nYes! I bring dessert.')
      await page.shot('45-change')
      const sent = smtp.mails.length
      await page.press('Send')
      await until('The mail is out', () => smtp.mails.length > sent)
      await page.sees('Sent.')
      await wait(1600)
      await page.write('yes')
      await page.sees('It is in your calendar.')
      await page.shot('46-done')
      if (dav.files.size === 0) throw new Error('There is no event.')
      await page.open('/activity')
      await page.shot('47-activity')

      // All new accounts point at the same local fixture. Sender settings never send mail.
      const count = smtp.mails.length
      const connect = async (address, isHers) => (await api('/api/nyx/account', {
        provider: 'other', address, isHers, password: 'app-pass',
        imapHost: `127.0.0.1:${imap.port}`, smtpHost: `127.0.0.1:${smtp.port}`,
      })).account
      const work = await connect('work@example.com', false)
      await connect('bot@example.com', true)
      const reports = await connect('reports@example.com', true)
      const expectDefaults = (...addresses) => until('The saved personal and dedicated senders match the selectors', async () => {
        const defaults = (await api('/api/nyx')).accounts.filter(item => item.defaultSender).map(item => item.address)
        const shown = await page.run(`[...document.querySelectorAll('#accounts .pick, #her-mailbox .pick')]
          .filter(row => row.querySelector('small').textContent === 'For new messages')
          .map(row => row.querySelector('select').selectedOptions[0].textContent)`)
        return [defaults, shown].every(list => list.length === addresses.length && addresses.every(address => list.includes(address)))
      })
      await page.open('/connections?part=email')
      await page.sees('Specify the sender address for each new message.')
      await expectDefaults()
      await page.press('More about work@example.com')
      await page.sees('Nyx cannot automatically verify sent copies for this connection.')
      await page.press('Close')
      await page.fill('Default personal sender', work.id)
      await expectDefaults(work.address)
      await page.fill('Default dedicated sender', reports.id)
      await expectDefaults(work.address, reports.address)
      await page.open('/connections?part=email')
      await expectDefaults(work.address, reports.address)
      if (size === 'phone' && !await page.run(`[...document.querySelectorAll('#accounts .pick .value, #her-mailbox .pick .value')]
        .every(value => value.getBoundingClientRect().top >= value.previousElementSibling.getBoundingClientRect().bottom &&
          value.scrollWidth <= value.clientWidth && value.clientHeight < 2 * parseFloat(getComputedStyle(value).fontSize))`)) {
        throw new Error('The selected sender is split or clipped on mobile.')
      }
      await page.shot('48-senders')
      await page.fill('Default personal sender', '')
      await expectDefaults(reports.address)
      await page.fill('Default dedicated sender', '')
      await expectDefaults()
      if (smtp.mails.length !== count) throw new Error('Editing sender preferences sent mail.')
    }
  } finally {
    await Promise.all([imap.close(), smtp.close(), dav.close()])
  }
}
