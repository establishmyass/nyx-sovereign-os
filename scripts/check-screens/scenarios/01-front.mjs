import { startCalDavStandin } from '../../../packages/forge/tests/support/caldav-standin.ts'
import { startImapStandin } from '../../../packages/forge/tests/support/imap-standin.ts'
import { startSmtpStandin } from '../../../packages/forge/tests/support/smtp-standin.ts'

export const title = 'The pictures of the front page'

export default async function ({ page, api, answer, wait }) {
  const [imap, smtp, dav] = await Promise.all([startImapStandin(), startSmtpStandin(), startCalDavStandin()])
  imap.put('INBOX', 'From: Lan <lan@example.com>\r\nTo: owner@example.com\r\nSubject: Sunday\r\nMessage-ID: <1@example.com>\r\n\r\nWill you come for lunch on Sunday?')
  const look = scheme => page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] })
  try {
    await look('dark')
    await page.size('phone')
    for (const content of ['Lan is my mother. Her birthday is on March 3.', 'My mother Lan loves orchids.']) await api('/api/memories/save', { content, category: 'person', pinned: false }).catch(error => console.log(String(error)))
    await page.open('/connections')
    await page.press('Connect an account')
    await page.press('Another provider')
    await page.fill('Mail address', 'owner@example.com')
    await page.fill('Password', 'app-pass')
    await page.fill('Your name on mails', 'The Owner')
    await page.press('Servers')
    await page.fill('Mail in (IMAP)', `127.0.0.1:${imap.port}`)
    await page.fill('Mail out (SMTP)', `127.0.0.1:${smtp.port}`)
    await page.fill('Calendar (CalDAV)', dav.url)
    await page.press('Connect')
    await page.sees(/owner@example\.com\s+Mail and calendar/)
    const { accounts: [account] } = await api('/api/nyx')

    answer(/tidy my notes/, { content: 'All tidy. Nothing had to move.' })
    answer(/my mother for her birthday/, { content: 'An orchid, clearly. Three ideas for **Lan**:\n\n1. A white moth orchid, easy to care for\n2. A visit to an orchid show together\n3. A book on growing them\n\n| Idea | Price |\n| --- | --- |\n| Orchid | about $35 |\n| Show | about $20 each |\n\nWant me to remind you a week before March 3?' })
    answer(/headphones under/, { content: 'The Tern 2 is the best pick under $150. Two testers liked its sound, and it folds.' })
    answer(/skipped my run/, { content: 'One skipped run is no lost week. How about twenty easy minutes tomorrow before breakfast?' })
    answer(/any new mail/,
      { toolCalls: [{ name: 'mail_search', arguments: { unread: true } }] },
      { toolCalls: [{ name: 'mail_draft', arguments: { answers: `${account.id}:INBOX:1`, text: 'Hi Mom,\n\nYes, I will come on Sunday. Can I bring something?' } }] },
      { content: '**Lan** asks whether you come for lunch on Sunday. An answer is ready below.' })

    await api('/api/setup/hide', {})
    await page.open('/?new=1')
    await page.write('Please tidy my notes')
    await page.sees('Nothing had to move')
    await page.open('/?new=1')
    await page.write('What could I get my mother for her birthday?')
    await page.sees('Want me to remind you')
    await wait(1200)
    await page.shot('front-chat')
    for (const [name, job, shape, color, words, seen] of [
      ['Scout', 'Look things up and compare them.', 'circle', 'arctic', 'Which headphones under $150?', 'Tern 2'],
      ['Coach', 'Help me keep my habits.', 'capsule', 'jade', 'I skipped my run', 'no lost week'],
    ]) {
      const { id } = await api('/api/crew/helper', { name, job, role: 'companion', reach: 'all', budget: 1, look: { shape, color, expression: name === 'Coach' ? 'happy' : 'curious', accessory: 'none', customImage: '' } })
      await page.open(`/helpers?id=${id}`)
      await page.press(`Talk with ${name}`)
      await page.write(words)
      await page.sees(seen)
      await wait(400)
    }
    await page.open('/?new=1')
    await page.write('Is there any new mail?')
    await page.sees('Hi Mom')
    await page.sees('ready below')
    await wait(1200)
    await page.shot('front-question')
    await page.open('/')
    await wait(800)
    await page.shot('front-home')
    await look('light')
    await page.size('desktop')
    await page.open('/')
    await page.press('What could I get my mother')
    await page.sees('Want me to remind you')
    await wait(1200)
    await page.shot('front')
  } finally {
    await Promise.all([imap.close(), smtp.close(), dav.close()])
  }
}
