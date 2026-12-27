/** The chat apps in which the owner writes to her, and their account at X. Each is tried for real before it counts. */

import { call, callPatiently } from './api.js'
import { ask, chooseFrom, go, h, say, toast, when } from './dom.js'
import { t } from './i18n.js'
import { group, row, switchRow } from './parts.js'

/** @typedef {{ name: string, label: string, isKey?: boolean, example?: string, options?: [string, string][] }} Field */
/** @typedef {{ steps: string[], fields: Field[], accounts: string, example: string, people?: string, after?: string[] }} Plan */

/** @type {Record<string, string>} */
export const APPS = { telegram: 'Telegram', discord: 'Discord', slack: 'Slack', whatsapp: 'WhatsApp', feishu: 'Feishu', qq: 'QQ', sms: 'SMS' }
const TOKEN = { name: 'token', label: 'Token', isKey: true }
/** `after` is what is left to do at the app once she is connected. @type {Record<string, Plan>} */
const PLANS = {
  telegram: {
    steps: ['In Telegram, open @BotFather and send /newbot. Any name works.', 'Copy the token that it gives you to here.', 'To allow somebody by their ID, let them write to @userinfobot. It answers with it.'],
    fields: [TOKEN], accounts: 'Your ID. More than one with commas between them.', example: '123456789',
  },
  discord: {
    steps: ['At discord.com/developers, make an application, and in it a bot.', 'Under Bot, turn on "Message Content Intent" and copy the token to here.', 'In Discord, turn on the developer mode, then hold or right-click your name and copy your user ID.'],
    fields: [TOKEN], accounts: 'Your ID. More than one with commas between them.', example: '123456789012345678',
  },
  slack: {
    steps: ['At api.slack.com/apps, make an app for your workspace.', 'Under OAuth & Permissions, give its bot these rights: app_mentions:read, chat:write, files:read and im:history. Then install it.', 'Copy the Bot User OAuth Token, and the Signing Secret under Basic Information.', 'Your member ID stands in your Slack profile, behind the three dots.'],
    fields: [{ name: 'token', label: 'Bot User OAuth Token', isKey: true, example: 'xoxb-…' }, { name: 'secret', label: 'Signing Secret', isKey: true }], accounts: 'Your member ID. More than one with commas between them.', example: 'U012AB3CD',
    after: ['Under Event Subscriptions, switch events on and paste this address.', 'There, add the bot events app_mention and message.im, and save.', 'Under App Home, allow messages to the app.'],
  },
  whatsapp: {
    steps: ['Use a Meta business app with WhatsApp, a WhatsApp Business Account and a business phone number.', 'Nyx needs a public HTTPS address to receive messages.', 'In WhatsApp → API Setup, copy the phone number ID.', 'Give a system user access to this business account and create a long-lived token with whatsapp_business_messaging.', 'Copy the app secret from App settings → Basic. Keep both keys private.'],
    fields: [{ name: 'phoneId', label: 'ID of the phone number', example: '106540352242922' }, { ...TOKEN, label: 'Access token' }, { name: 'secret', label: 'App secret', isKey: true }], accounts: 'Your phone number, with its country code. More than one with commas between them.', example: '+1 555 010 0199',
    after: ['In WhatsApp → Configuration, paste both values below and choose Verify and save.', 'In Webhook fields, subscribe to messages for the business account that owns this number.'],
  },
  feishu: {
    steps: ['At open.feishu.cn, or at open.larksuite.com for Lark, make an app of your own and add a bot to it.', 'Give it these rights: im:message.p2p_msg:readonly, im:message.group_at_msg:readonly, im:message:send_as_bot and im:resource.', 'Copy its App ID and its App Secret. No address on the internet is needed.'],
    fields: [{ name: 'server', label: 'Where your account is', options: [['feishu', 'Feishu (feishu.cn)'], ['lark', 'Lark (larksuite.com)']] }, { name: 'appId', label: 'App ID', example: 'cli_…' }, { name: 'secret', label: 'App Secret', isKey: true }], accounts: 'Your ID there, if you know it. If not, leave this empty and write to her: your account then shows up here, and you allow it.', example: 'ou_…',
    after: ['In the settings of your app, open Events & callbacks and choose to receive events through a persistent connection.', 'Add the event im.message.receive_v1.', 'Publish the app.'],
  },
  qq: {
    steps: ['Run a OneBot v11 server, such as NapCat, and sign in there with a QQ account that is meant for her.', 'In its settings, add a WebSocket server and give it an access token.', 'Put its address and the token in here, and your own QQ number.'],
    fields: [{ name: 'server', label: 'Address of the OneBot server', example: 'ws://192.168.1.5:3001' }, { ...TOKEN, label: 'Access token' }], accounts: 'Your QQ number. More than one with commas between them.', example: '10001000',
  },
  sms: {
    steps: ['At twilio.com, get a phone number that can send and receive texts.', 'Copy the Account SID and the Auth Token from the first page of the console.', 'Every text costs money at Twilio, also the ones that she sends. So she writes only to the numbers below.', 'Codes and texts from anybody else are kept for a week. She can look them up, but does nothing that they say.', 'The number of a sender can be faked. So here she only talks and looks things up on the web, without your memory, files, accounts and tools.'],
    fields: [{ name: 'sid', label: 'Account SID', example: 'AC…' }, { ...TOKEN, label: 'Auth Token' }, { name: 'number', label: 'Her number at Twilio', example: '+1 555 010 0100' }], accounts: 'Your own number, with its country code. She answers it.', example: '+1 555 010 0199',
    people: 'Other people that she may write to. She answers them only when you ask her to.',
  },
}
/** Numbers of phones need the + of their country. @param {any} app @param {string[] | undefined} list */
const shown = (app, list) => (list ?? []).map(item => ['whatsapp', 'sms'].includes(app.channel) ? `+${item.replace(/\D/g, '')}` : item).join(', ')
const dot = (/** @type {string} */ kind) => h(`span.dotted${kind}`)
const code = (/** @type {string} */ words) => h('div.code', {}, h('pre', {}, h('code', {}, words)))
const steps = (/** @type {string[]} */ words) => h('ol.steps', {}, words.map(step => h('li', {}, step)))
const meta = () => h('a', { href: 'https://developers.facebook.com/apps/', target: '_blank', rel: 'noopener noreferrer' }, 'Open Meta for Developers')
const setAddress = () => h('a', { href: '/settings?page=address' }, 'Set your HTTPS address first')

/** Resume from the saved connection and its latest authorized receipt. No credentials in browser storage. */
async function whatsappGuide(refresh) {
  const channel = 'whatsapp'
  const read = async () => {
    const data = await call('/api/nyx')
    const app = data.connections.find(item => item.channel === channel)
    return { app, blocked: data.turnedAway.some(item => item.channel === channel) }
  }
  const { wayIn } = await call('/api/nyx/chat-app/way-in', { channel })
  const status = h('div', { role: 'status' })
  const show = async () => {
    const { app, blocked } = await read()
    if (!app?.connected) { status.closest('dialog')?.close(); return }
    const last = app.lastExchange
    status.replaceChildren(h('b', { dir: 'ltr' }, shown(app, app.accounts)),
      h('p', {}, 'From one of these accounts, send a short private message to your business number. Check for a reply on that phone. Meta fees may apply.'),
      app.problem ? h('p.bad', {}, app.problem) : '',
      last ? h('p', {}, 'Received', ' · ', h('bdi', { dir: 'ltr' }, '+' + last.account), ' · ', when(last.receivedAt), h('br'),
        last.repliedAt ? ['Reply accepted', ' · ', when(last.repliedAt)] : 'Reply not confirmed') : '',
      h('p.note', {}, !last ? blocked ? 'A message arrived from an unlisted account. Check the number before allowing it.' : 'No private message received yet. Check the allowed number, callback URL and messages subscription.'
        : last.repliedAt ? 'The service accepted the reply. Check delivery on your phone.' : 'No reply confirmed yet. Check the model and the messaging permission, then try again.'))
  }
  const again = h('button.small', { type: 'button', onclick: async () => {
    again.disabled = true
    try { await show(); await refresh() } catch (error) { status.textContent = t(error instanceof Error ? error.message : String(error)) }
    finally { again.disabled = false }
  } }, 'Refresh connection status')
  const parts = PLANS.whatsapp?.after ?? []
  await show()
  await ask({
    title: 'Now at WhatsApp', about: meta(), fields: [
      h('b', {}, '4 · Verify the callback at Meta'), h('p', {}, parts[0]),
      wayIn?.address?.startsWith('https://') ? h('div', {}, h('label', {}, 'Callback URL'), code(wayIn.address),
        h('details', {}, h('summary', {}, 'Show verify token'), h('p', {}, 'Keep this token private. Meta uses it to check the callback URL.'), code(wayIn.word ?? ''))) : setAddress(),
      h('b', {}, '5 · Subscribe to messages'), h('p', {}, parts[1]),
      h('b', {}, '6 · Try both directions'), status, again, h('p.note', {}, 'Checking status only. No message will be sent.'),
    ], action: 'Done', cancel: null, submit: refresh,
  })
}

/** What is left to do at the app itself. @param {string} channel @param {{ address: string, word?: string } | null} wayIn */
async function showRest(channel, wayIn) {
  const plan = PLANS[channel]
  if (plan?.after === undefined) return
  await ask({
    title: `Now at ${APPS[channel]}`, about: steps([...plan.after, 'Send a private message from your allowed account, then check for a reply.']),
    fields: wayIn === null ? [] : [code(wayIn.address), ...(wayIn.word === undefined ? [] : [h('p', {}, 'Verify token'), code(wayIn.word)])],
    action: 'Done', cancel: null, submit: () => undefined,
  })
}

/** @param {any} app @param {() => unknown} refresh */
async function connect(app, refresh) {
  const plan = /** @type {Plan} */ (PLANS[app.channel])
  const name = APPS[app.channel] ?? ''
  /** @type {any} */
  let said
  const whatsapp = app.channel === 'whatsapp'
  const address = whatsapp ? (await call('/api/address')).url : ''
  const done = await ask({
    title: name, about: app.channel === 'whatsapp'
      ? h('div', {}, h('b', {}, '1 · Prepare Meta'), meta(), steps(plan.steps.slice(0, 2)),
        address?.startsWith('https://') ? '' : setAddress(), h('b', {}, '2 · Check the number and keys'), steps(plan.steps.slice(2)))
      : steps(plan.steps),
    fields: [
      ...plan.fields.map(field => h('div', {}, h('label', { for: `app-${field.name}` }, field.label), field.options === undefined
        ? h('input', { id: `app-${field.name}`, name: field.name, type: field.isKey === true ? 'password' : 'text', placeholder: app.connected ? t('Empty keeps the one from before') : field.example, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', required: !app.connected })
        : h('select', { id: `app-${field.name}`, name: field.name }, [...(app.connected ? [['', 'As before']] : []), ...field.options].map(([id, words]) => h('option', { value: id }, words))))),
      whatsapp ? h('div', {}, h('b', {}, '3 · Choose who can give instructions'), h('p', {}, 'Use your personal phone here. Anyone listed can give Nyx instructions and ask about your private information.')) : '',
      h('div', {}, h('label', { for: 'app-accounts' }, plan.accounts), h('input', { id: 'app-accounts', name: 'accounts', type: 'text', placeholder: plan.example, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', required: app.channel !== 'feishu', value: shown(app, app.accounts) })),
      whatsapp ? h('p.note', {}, 'Connect checks the credentials with Meta. Next, verify the callback, subscribe to messages and try a private chat.') : '',
      plan.people === undefined ? '' : h('div', {}, h('label', { for: 'app-people' }, plan.people), h('input', { id: 'app-people', name: 'people', type: 'text', placeholder: plan.example, autocomplete: 'off', value: shown(app, app.people) })),
    ],
    action: 'Connect',
    submit: async (form) => { said = await call('/api/nyx/chat-app', { channel: app.channel, ...Object.fromEntries(form) }) },
  })
  if (!done) return
  toast(plan.after === undefined ? `Connected. Write to her on ${name}.` : 'The keys work.')
  await refresh()
  if (whatsapp) await whatsappGuide(refresh)
  else if (!app.connected) await showRest(app.channel, said.wayIn)
}

/** @param {any} app @param {() => unknown} refresh */
function open(app, refresh) {
  const name = APPS[app.channel] ?? ''
  if (app.channel === 'telegram' && (!app.connected || app.allowedCount === 0)) { go('/connections?part=telegram'); return }
  if (!app.connected) { void connect(app, refresh).catch(say); return }
  void chooseFrom({ title: name, options: [
    ...(['telegram', 'whatsapp'].includes(app.channel) ? [/** @type {any} */ (['again', 'Refresh connection status', refresh, { sub: app.accounts.join(', ') }])] : []),
    ['edit', 'Change the keys or the accounts', () => app.channel === 'telegram' ? go('/connections?part=telegram') : connect(app, refresh)],
    app.channel === 'whatsapp' ? ['list', 'What to do at WhatsApp', () => whatsappGuide(refresh), { sub: 'Continue WhatsApp setup' }] : undefined,
    ...(PLANS[app.channel]?.after === undefined || app.channel === 'whatsapp' ? [] : [/** @type {any} */ (['list', `What to do at ${name}`, async () => { await showRest(app.channel, (await call('/api/nyx/chat-app/way-in', { channel: app.channel })).wayIn) }])]),
    ['trash', 'Disconnect', async () => {
      const about = app.channel === 'whatsapp' ? 'Nyx keeps your chats and allowed numbers. Replies and scheduled sends through WhatsApp will stop. Remove the webhook and revoke the token in Meta too.'
        : app.channel === 'telegram' ? 'Nyx keeps your chats and allowed account IDs. Telegram replies, alerts and approvals will stop. Revoke the token in BotFather if you no longer use this bot.'
          : 'She forgets the keys and no longer answers there. Your chats stay.'
      if (await ask({ title: `Disconnect ${name}?`, about, action: 'Disconnect', danger: true, submit: () => call('/api/nyx/chat-app', { channel: app.channel, remove: true }) })) await refresh()
    }, { danger: true }],
  ] }).catch(say)
}

/** @param {any} app */
function stateOf(app) {
  if (!app.connected) {
    const sub = app.channel === 'telegram' ? (sessionStorage.getItem('nyx.telegram.pending') ? 'Continue pairing' : 'Create a bot with BotFather, then confirm your account.')
      : app.channel === 'whatsapp' ? 'Requires a Meta business app, a phone number and a public callback.' : ''
    return { sub, value: 'Connect' }
  }
  if (app.problem !== undefined) return { sub: h('small.bad', {}, app.problem), value: [dot('.bad'), 'Doesn\'t work'] }
  if (app.allowedCount && ['telegram', 'whatsapp'].includes(app.channel)) {
    const last = app.lastExchange
    if (!last) return { value: [dot('.busy'), 'Not tested'], sub: 'Send a private message from your allowed account, then check for a reply.' }
    const sub = h('small', {}, h('span', { dir: 'auto' }, last.account), ' · ', 'Received', ' ', when(last.receivedAt), h('br'),
      last.repliedAt ? ['Reply accepted', ' ', when(last.repliedAt)] : 'Reply not confirmed')
    return { sub, value: [dot(last.repliedAt ? '.good' : '.busy'), `${app.allowedCount} ${app.allowedCount === 1 ? 'account' : 'accounts'}`] }
  }
  if (!app.hasHeard) return { sub: 'The keys work, but nothing came in yet. Write to her there once.', value: [dot('.busy'), 'Finish'] }
  if (app.allowedCount === 0) return { sub: h('small.bad', {}, 'She answers nobody there yet. Add your account.'), value: 'Finish' }
  return { value: [dot('.good'), `${app.allowedCount} ${app.allowedCount === 1 ? 'account' : 'accounts'}`] }
}

/** The owner signs in at X in a page of its own. This waits until they are back. @param {{ url: string, state: string }} open */
async function signInAtX(open) {
  const words = h('p.trying', { role: 'status' }, 'Waiting for you to come back…')
  let isOver = false
  let name = ''
  const wait = async () => {
    try {
      while (!isOver) {
        const { username } = await callPatiently('/api/nyx/x/wait', { state: open.state })
        if (username === null) continue
        name = username
        words.closest('dialog')?.close()
        return
      }
    } catch (error) {
      words.className = 'trying bad'
      words.textContent = t(error instanceof Error ? error.message : String(error))
    }
  }
  void wait()
  await ask({
    title: 'Sign in at X', about: 'You sign in at x.com and say yes there. She never gets your password.',
    fields: [h('a.button.primary', { href: open.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open the sign-in'), words], action: 'Close', cancel: null, submit: () => undefined,
  })
  isOver = true
  return name
}

/** @param {() => unknown} refresh */
async function connectX(refresh) {
  const { address } = await call('/api/nyx/x/way-back', {})
  /** @type {any} */
  let begun
  await ask({
    title: 'X', about: steps(['At console.x.com, make a project with an app. X charges for each post and each thing that she reads, so buy a little credit there.', 'In the app, set up the user authentication: Read, write and direct messages, as a web app.', 'Paste this address as the callback address.', 'Copy the Client ID and the Client Secret to here.']),
    fields: [code(address),
      h('div', {}, h('label', { for: 'x-id' }, 'Client ID'), h('input', { id: 'x-id', name: 'clientId', type: 'text', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', required: true })),
      h('div', {}, h('label', { for: 'x-secret' }, 'Client Secret'), h('input', { id: 'x-secret', name: 'clientSecret', type: 'password', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' }))],
    action: 'Go on', submit: async (form) => { begun = await call('/api/nyx/x', Object.fromEntries(form)) },
  })
  if (begun === undefined) return
  const name = await signInAtX(begun)
  if (name !== '') toast(`Connected as @${name}.`)
  await refresh()
}

/** @param {any} data what `/api/nyx` says @param {() => unknown} refresh @returns {any[]} */
export function chatAppGroups(data, refresh) {
  const apps = [...data.connections].sort((a, b) => Object.keys(APPS).indexOf(a.channel) - Object.keys(APPS).indexOf(b.channel))
  const decide = (/** @type {object} */ choice) => call('/api/nyx/chat-app/decides', choice)
  return [
    group('Chat apps', apps.map(app => row({ title: APPS[app.channel] ?? app.channel, label: APPS[app.channel] ?? app.channel,
      lead: h(`span.service-mark.${app.channel}`, { 'aria-hidden': 'true' }, /** @type {Record<string,string>} */ ({ telegram: 'T', whatsapp: 'W', discord: 'D', slack: 'S', feishu: 'F', qq: 'Q', sms: '…' })[app.channel] ?? ''), ...stateOf(app), onclick: () => open(app, refresh) })), { note: 'There she answers only the accounts that you allow.' }),
    !apps.some(app => app.channel === 'telegram' && app.connected) ? '' : group('Your yes in Telegram', [
      switchRow({ title: 'Answer her questions in Telegram too', on: data.telegramDecides.questions, change: questions => decide({ questions }) }),
      switchRow({ title: 'Decide about drafts in Telegram too', on: data.telegramDecides.drafts, change: drafts => decide({ drafts }) }),
    ], { note: 'When this is off, you only get a notice there, with a link to the app. When it is on, whoever gets into your Telegram can say yes for you.' }),
    data.turnedAway.length === 0 ? '' : group('Got no answer', data.turnedAway.slice(0, 5).map((/** @type {any} */ item) => row({ title: item.senderName || item.senderId, sub: `Wrote on ${APPS[item.channel] ?? item.channel}. Account ${item.senderId}`, onclick: async () => {
      if (await ask({ title: `Allow ${item.senderName || item.senderId}?`, about: 'She then does what this account asks for, like for you. Allow only yourself, or somebody that you trust with everything that she knows.', action: 'Allow', submit: () => call('/api/nyx/chat-app/allow', { channel: item.channel, account: item.senderId }) })) await refresh()
    } })), { note: 'If one of these is you, press it to allow the account.' }),
    group('Your account at X', [row({ title: 'X', sub: 'Posts, answers, mentions and messages, with your own account.', value: data.x === '' ? 'Connect' : [dot('.good'), `@${data.x}`], onclick: () => data.x === '' ? connectX(refresh) : chooseFrom({ title: `@${data.x}`, options: [
      ['edit', 'Sign in again', () => connectX(refresh)],
      ['trash', 'Disconnect', async () => { if (await ask({ title: 'Disconnect X?', about: 'She forgets your sign-in. What was posted stays.', action: 'Disconnect', danger: true, submit: () => call('/api/nyx/x/remove', {}) })) await refresh() }, { danger: true }],
    ] }) })]),
  ]
}
