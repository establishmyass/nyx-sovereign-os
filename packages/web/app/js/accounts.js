/** Personal mail and calendars, and separate mailboxes for Nyx. */

import { call } from './api.js'
import { ask, chooseFrom, h, toast } from './dom.js'
import { t } from './i18n.js'
import { group, row, selectRow } from './parts.js'

/** @param {string} href @param {string} words */
const link = (href, words) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, words)
/** @param {string} label @param {Record<string, unknown>} props */
const field = (label, props) => {
  const id = `account-${props.name}`
  return h('div', {}, h('label', { for: id }, label), h('input', { id, type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', ...props }))
}
const PASSWORD = { type: 'password', name: 'password', required: true }

/** @typedef {{ id: string, label: string, about: string, steps?: unknown[], fields: (herName?: string) => any[] }} Way */

/** @type {Way[]} */
const WAYS = [
  {
    id: 'gmail', label: 'Gmail', about: 'Mail. Add your Google calendar as a link.',
    steps: ['Turn on 2-Step Verification for your Google account.', h('span', {}, 'Make an app password at ', link('https://myaccount.google.com/apppasswords', 'Google'), '. Your normal password doesn\'t work here.')],
    fields: () => [field('Gmail address', { name: 'address', type: 'email', required: true }), field('App password', PASSWORD), field('Your name on mails', { name: 'name' })],
  },
  {
    id: 'outlook', label: 'Outlook', about: 'Mail. Takes a few more steps, because Microsoft asks for them.',
    steps: [
      h('span', {}, 'Microsoft lets only registered programs read mail. Register one for yourself at ', link('https://entra.microsoft.com', 'Microsoft Entra'), ', under App registrations. Any name works.'),
      'Allow accounts in any organization and personal Microsoft accounts.', 'Under Authentication, allow public client flows.', 'Copy the Application (client) ID to here.', 'In Outlook on the web, allow IMAP under Settings, Mail, Forwarding and IMAP.',
    ],
    fields: () => [field('Outlook address', { name: 'address', type: 'email', required: true }), field('Application ID', { name: 'client', required: true }), field('Your name on mails', { name: 'name' })],
  },
  {
    id: 'icloud', label: 'iCloud', about: 'Mail and calendar.',
    steps: [h('span', {}, 'Make an app-specific password at ', link('https://account.apple.com', 'Apple'), ', under Sign-In and Security.')],
    fields: () => [field('iCloud address', { name: 'address', type: 'email', required: true }), field('App-specific password', PASSWORD), field('Your name on mails', { name: 'name' })],
  },
  {
    id: 'yahoo', label: 'Yahoo', about: 'Mail and calendar.',
    steps: ['In your Yahoo account, under Security, make an app password.'],
    fields: () => [field('Yahoo address', { name: 'address', type: 'email', required: true }), field('App password', PASSWORD), field('Your name on mails', { name: 'name' })],
  },
  {
    id: 'fastmail', label: 'Fastmail', about: 'Mail and calendar.',
    steps: ['In Fastmail, under Settings, Privacy and Security, make an app password for mail and calendars.'],
    fields: () => [field('Fastmail address', { name: 'address', type: 'email', required: true }), field('App password', PASSWORD), field('Your name on mails', { name: 'name' })],
  },
  {
    id: 'other', label: 'Another provider', about: 'Any mail with IMAP, and calendars with CalDAV, such as Nextcloud.',
    fields: () => [
      field('Mail address', { name: 'address', type: 'email', required: true }), field('Password', PASSWORD), field('Your name on mails', { name: 'name' }),
      h('details', {}, h('summary', {}, 'Servers'), h('p', {}, 'Your provider\'s help pages name them. Empty means imap. and smtp. before your domain.'),
        field('Mail in (IMAP)', { name: 'imapHost', placeholder: 'imap.example.com' }), field('Mail out (SMTP)', { name: 'smtpHost', placeholder: 'smtp.example.com' }),
        field('User name', { name: 'user', placeholder: 'Your mail address' }), field('Calendar (CalDAV)', { name: 'caldav', placeholder: 'https://cloud.example.com/remote.php/dav' })),
    ],
  },
  {
    id: 'link', label: 'Calendar link', about: 'Any calendar that gives a private link. Nyx can read it, but not add to it.',
    steps: ['Google: calendar settings, "Secret address in iCal format".', 'Outlook: Settings, Calendar, Shared calendars, publish it, then the ICS link.'],
    fields: () => [field('Name', { name: 'label', placeholder: 'Work' }), field('Link', { name: 'link', type: 'url', required: true })],
  },
]

/** @param {string} [name] */
const herName = name => field('Sender name', { name: 'name', placeholder: name })
const TERMS = 'The account is yours, so you read its terms and agree to them.'

/** Providers for a mailbox of her own. Prices and terms were looked up on December 25, 2026. The guide has the sources. @type {Way[]} */
const HER_WAYS = [
  {
    id: 'agentmail', label: 'AgentMail', about: 'The easiest one, made for AI assistants. Free for up to 100 mails a day.',
    steps: [
      h('span', {}, 'Make an account at ', link('https://console.agentmail.to', 'AgentMail'), '. It needs no card.'), TERMS,
      'Under Inboxes, make an inbox. That is the server address.', 'Under API Keys, make a key without restrictions. It is the password here.',
    ],
    fields: name => [field('Email address', { name: 'address', type: 'email', required: true, placeholder: 'nyx@agentmail.to' }), field('API key', PASSWORD), herName(name)],
  },
  {
    id: 'purelymail', label: 'Purelymail', about: 'An ordinary mailbox, also with a domain of your own. $10 a year.',
    steps: [
      h('span', {}, 'Make an account at ', link('https://purelymail.com', 'Purelymail'), '.'), TERMS,
      'Under Users, make a user for Nyx, such as nyx@purelymail.com.', 'Write that address and its password here. With two-factor sign-in it needs an app password.',
    ],
    fields: name => [field('Email address', { name: 'address', type: 'email', required: true, placeholder: 'nyx@purelymail.com' }), field('Password', PASSWORD), herName(name)],
  },
  {
    id: 'gmail', label: 'A second Gmail account', about: 'Free, and every website knows it. Google may want a phone number.',
    steps: [
      h('span', {}, 'Make a new account for Nyx at ', link('https://accounts.google.com/signup', 'Google'), '.'), TERMS, 'Turn on 2-Step Verification there.',
      h('span', {}, 'Make an app password at ', link('https://myaccount.google.com/apppasswords', 'Google'), '. The normal password doesn\'t work here.'),
    ],
    fields: name => [field('Email address', { name: 'address', type: 'email', required: true, placeholder: 'nyx@gmail.com' }), field('App password', PASSWORD), herName(name)],
  },
  {
    id: 'other', label: 'Another provider', about: 'Any mailbox with IMAP, if its terms allow mail that a program writes. Those of Fastmail, Migadu and Zoho don\'t.',
    fields: name => [
      field('Email address', { name: 'address', type: 'email', required: true }), field('Password', PASSWORD), herName(name),
      h('details', {}, h('summary', {}, 'Servers'), h('p', {}, 'Your provider\'s help pages name them. Empty means imap. and smtp. before the domain.'),
        field('Mail in (IMAP)', { name: 'imapHost', placeholder: 'imap.example.com' }), field('Mail out (SMTP)', { name: 'smtpHost', placeholder: 'smtp.example.com' }),
        field('User name', { name: 'user', placeholder: 'Email address' })),
    ],
  },
]

/** Microsoft's own page takes the password. Here is only a code. @param {any} start */
function signInWithMicrosoft({ id, code, url }) {
  let isOpen = true
  const state = h('p', { role: 'status' }, 'Waiting for Microsoft…')
  const done = ask({
    title: 'Sign in with Microsoft',
    about: h('div', {}, h('p', {}, 'Open ', link(url, 'Microsoft\'s page'), ' and write this code there:'), h('p.big-code', {}, code), state),
    action: 'Close', cancel: null, submit: () => undefined,
  }).then(() => { isOpen = false })
  const look = async () => {
    while (isOpen) {
      await new Promise((resolve) => { setTimeout(resolve, 5000) })
      if (!isOpen) return
      const { account } = await call('/api/nyx/account/microsoft/finish', { id })
      if (account !== null) { state.textContent = t('It works. You can close this.'); return }
    }
  }
  look().catch((error) => { state.textContent = t(error instanceof Error ? error.message : String(error)) })
  return done
}

/** @param {Way} way @param {() => unknown} refresh @param {string} [forHer] her name, when the mailbox is to be hers */
async function connect(way, refresh, forHer) {
  /** @type {any} */
  let microsoft
  const done = await ask({
    title: way.label,
    about: way.steps === undefined ? way.about : h('ol.steps', {}, way.steps.map(step => h('li', {}, step))),
    fields: way.fields(forHer),
    action: 'Connect',
    submit: async (form) => {
      const values = Object.fromEntries(form.entries())
      if (way.id === 'outlook') microsoft = await call('/api/nyx/account/microsoft', values)
      else await call('/api/nyx/account', { ...values, provider: way.id, isHers: forHer !== undefined })
    },
  })
  if (!done) return
  if (microsoft !== undefined) await signInWithMicrosoft(microsoft)
  else toast('Connected')
  await refresh()
}

/** One line for each way to connect an account. @param {() => unknown} refresh */
export const accountWays = refresh => WAYS.map(way => row({ title: way.label, sub: way.about, lead: way.id === 'link' ? 'calendar' : 'mail', onclick: () => connect(way, refresh) }))

/** @param {any} account @param {string} sub @param {string} about what stays after a disconnect @param {() => unknown} refresh */
const accountRow = (account, sub, about, refresh) => {
  const name = account.address || account.label
  const receipt = account.sentCheck === 'gmail'
    ? 'When allowed, Nyx can check Gmail for a matching sent copy after an interruption. Large messages and Bcc may need review. A copy cannot confirm receipt by the recipient.'
    : account.sentCheck && account.sentCheck !== 'none'
      ? 'When allowed, Nyx can check this provider\'s Sent folder for a matching sent copy after an interruption. Large messages and Bcc may need review. A copy cannot confirm receipt by the recipient.'
      : 'If sending is interrupted, check the Sent folder before trying again. Nyx cannot automatically verify sent copies for this connection.'
  const remove = async () => {
    if (await ask({ title: `Disconnect ${name}?`, about, action: 'Disconnect', danger: true, submit: () => call('/api/nyx/account/remove', { id: account.id }) })) await refresh()
  }
  return row({
    title: name, lead: account.hasMail ? 'mail' : 'calendar', sub: account.problem ? h('small.bad', {}, account.problem) : sub, label: `More about ${name}`,
    onclick: () => chooseFrom({ title: name, about: account.hasMail ? receipt : undefined, options: [['trash', 'Disconnect', remove, { danger: true }]] }),
  })
}

/** The account ID determines the role at the server. Calendar links never participate.
 * @param {any[]} accounts @param {() => unknown} refresh */
function senderChoice(accounts, refresh) {
  const mail = accounts.filter(item => item.hasMail)
  if (!mail.length || mail.some(item => typeof item.defaultSender !== 'boolean')) return ''
  const title = mail[0].isHers ? 'Default dedicated sender' : 'Default personal sender'
  if (mail.length === 1) return row({ title, value: mail[0].address })
  const current = mail.find(item => item.defaultSender)
  return selectRow({
    title, value: current?.id ?? '',
    sub: current ? 'For new messages' : 'Specify the sender address for each new message.',
    options: [['', 'No default'], ...mail.map(item => /** @type {[string, string]} */ ([item.id, item.address]))],
    async change(value) {
      const id = value || current?.id
      if (!id || !mail.some(item => item.id === id)) throw new Error('This mailbox is no longer available. Refresh and try again.')
      await call('/api/nyx/account/default-sender', { id, enabled: value !== '' })
      await refresh()
    },
  })
}

const replies = 'Replies use the receiving mailbox unless you specify another sender.'

/** @param {any} data @param {() => unknown} refresh */
export function accountsGroup({ accounts }, refresh) {
  const own = accounts.filter((/** @type {any} */ account) => !account.isHers)
  const add = () => chooseFrom({ title: 'Connect an account', options: WAYS.map(way => [way.id === 'link' ? 'calendar' : 'mail', way.label, () => connect(way, refresh), { sub: way.about }]) })
  return group('Mail and calendar', [
    ...own.map((/** @type {any} */ account) => accountRow(account,
      account.hasMail ? account.canAddEvents ? 'Mail and calendar' : account.hasCalendar ? 'Mail and calendar, only reading' : 'Mail' : account.canAddEvents ? 'Calendar' : 'Calendar, only reading',
      'Nyx forgets the password. Your mail and events stay where they are.', refresh)),
    senderChoice(own, refresh),
    row({ title: own.length === 0 ? 'Connect an account' : 'Another account', sub: own.length === 0 ? 'Gmail, Outlook, iCloud, Yahoo, Fastmail and others' : '', lead: 'plus', onclick: add }),
  ], { note: [own.some(item => item.hasMail) ? [replies, ' '] : '', 'Nyx reads them only when it helps you. Nyx sends nothing without your yes, unless you allow it. What Nyx reads goes to your AI model.'], id: 'accounts' })
}

const withoutAccount = () => ask({
  title: 'Without a new account',
  about: h('div.stack', {},
    h('p', {}, 'With Gmail and many others, whatever you write after a plus sign still reaches you. So Nyx can sign up with you+nyx@gmail.com, and find the code in your mailbox when it is connected above.'),
    h('p', {}, 'Nyx can\'t write to people from the dedicated account that way, and some websites refuse a plus sign.')),
  action: 'Close', cancel: null, submit: () => undefined,
})

/** @param {any} data @param {() => unknown} refresh */
export function herMailboxGroup({ accounts, persona }, refresh) {
  const hers = accounts.filter((/** @type {any} */ account) => account.isHers)
  const give = () => chooseFrom({
    title: 'Add a dedicated mailbox',
    about: 'Then Nyx can sign up to websites, get the codes that they send, and write to people from the dedicated account. Nyx writes under the dedicated name, and tells somebody new that Nyx is your AI assistant. Your own mail stays apart from it.',
    options: [...HER_WAYS.map((/** @type {Way} */ way) => /** @type {any} */ (['mail', way.label, () => connect(way, refresh, persona.agentName), { sub: way.about }])),
      ['plus', 'Without a new account', withoutAccount, { sub: 'Only for signing up. Free, with your own address.' }]],
  })
  return group('Dedicated mailbox', [
    ...hers.map((/** @type {any} */ account) => accountRow(account, 'For messages sent as Nyx', 'Nyx forgets the password. The mailbox stays at its provider until you close it there.', refresh)),
    senderChoice(hers, refresh),
    row({ title: 'Add a dedicated mailbox', sub: hers.length === 0 ? 'Sign up for services and receive verification codes' : '', lead: 'plus', onclick: give }),
  ], { note: hers.length === 0 ? '' : [replies, ' ', 'Your choice about sending mail counts here too. You find it under Settings, Permissions.'], id: 'her-mailbox' })
}
