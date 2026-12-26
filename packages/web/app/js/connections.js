/**
 * Everything that she got besides herself, in one place: what she can reach (mail, calendars, chat apps, web search and
 * the owner's computers), the plugins that give her more tools, and the skills that say how a job is done.
 */

import { accountsGroup, herMailboxGroup } from './accounts.js'
import { call, load } from './api.js'
import { ask, chooseFrom, go, h, icon, say, toast, when } from './dom.js'
import { t } from './i18n.js'
import { editKey } from './models.js'
import { toolsGroup } from './own-tools.js'
import { group, nothing, page, row } from './parts.js'
import { pluginScreen, pluginsPart } from './plugins.js'
import { skillsPart } from './skills.js'
import { telegramScreen } from './telegram.js'

/** @type {Record<string, string>} */
const APPS = { telegram: 'Telegram', discord: 'Discord', slack: 'Slack', whatsapp: 'WhatsApp', feishu: 'Feishu' }
/** @type {Record<string, string[]>} */
const STEPS = {
  telegram: ['In Telegram, open @BotFather and send /newbot. Any name works.', 'Copy the token that it gives you to here.', 'To allow somebody by their ID, let them write to @userinfobot. It answers with it.'],
  discord: ['At discord.com/developers, make an application, and in it a bot.', 'Under Bot, turn on "Message Content Intent" and copy the token to here.', 'In Discord, turn on the developer mode, then hold or right-click your name and copy your user ID.'],
}
const dot = (/** @type {string} */ kind) => h(`span.dotted${kind}`)

/** @type {Record<string, [any, string, string, () => { el: HTMLElement, close: () => void }]>} */
const PARTS = {
  apps: ['plug', 'Apps', 'What she can reach. You decide what she may do there.', appsPart],
  plugins: ['plugin', 'Plugins', 'More tools for her, from services that you use.', () => { const part = pluginsPart(); return { ...part, el: h('div.stack', {}, part.el, toolsGroup()) } }],
  skills: ['book', 'Skills', 'How a kind of job is done, step by step.', skillsPart],
}

export function connectionsScreen() {
  const params = new URLSearchParams(location.search)
  const id = params.get('id')
  if (id !== null) return pluginScreen(id)
  const chosen = params.get('part') ?? 'apps'
  if (chosen === 'telegram') return telegramScreen()
  const [, , about, open] = PARTS[Object.hasOwn(PARTS, chosen) ? chosen : 'apps'] ?? []
  const part = /** @type {() => { el: HTMLElement, close: () => void }} */ (open)()
  const { el } = page({ title: 'Connections', back: '/', ...(about === undefined ? {} : { about }) },
    h('nav.sides', { 'aria-label': 'Connections' }, Object.entries(PARTS).map(([name, [image, label]]) => h('a', { href: name === 'apps' ? '/connections' : `/connections?part=${name}`, data: { nav: '1' }, 'aria-current': name === chosen ? 'page' : undefined }, icon(image), h('span', {}, label)))),
    part.el)
  return { el, close: part.close }
}

function appsPart() {
  let closed = false
  const body = h('div.stack')
  const computers = h('div.card')

  /** @param {any} app */
  async function connectApp(app) {
    const name = APPS[app.channel] ?? app.channel
    const steps = STEPS[app.channel]
    if (steps === undefined) {
      await ask({ title: name, about: `${name} needs an address on the internet for its messages, so you set it up on the server. The guide says how.`, fields: [h('a.button', { href: 'https://github.com/establishmyass/nyx-sovereign-os/blob/main/docs/guide.md#chat-apps', target: '_blank', rel: 'noopener noreferrer' }, 'Open the guide')], action: 'Close', cancel: null, submit: () => undefined })
      return
    }
    const done = await ask({
      title: name,
      about: h('ol.steps', {}, steps.map(step => h('li', {}, step))),
      fields: [
        h('div', {}, h('label', { for: 'app-token' }, app.connected ? 'New token, or empty to keep the one from before' : 'Token'), h('input', { id: 'app-token', type: 'password', name: 'token', autocomplete: 'off', required: !app.connected })),
        h('div', {}, h('label', { for: 'app-accounts' }, 'Your ID. More than one with commas between them.'), h('input', { id: 'app-accounts', type: 'text', name: 'accounts', inputmode: 'numeric', autocomplete: 'off', required: true, value: app.accounts ?? '' })),
      ],
      action: 'Connect',
      submit: form => call('/api/nyx/chat-app', { channel: app.channel, token: form.get('token'), accounts: form.get('accounts') }),
    })
    if (done) { toast(`Connected. Write to her on ${name}.`); await refresh() }
  }

  /** @param {any} app */
  const openApp = app => app.channel === 'telegram' && (!app.connected || app.allowedCount === 0) ? go('/connections?part=telegram') : !app.connected || STEPS[app.channel] === undefined ? connectApp(app) : chooseFrom({ title: APPS[app.channel] ?? '', options: [
    ['edit', 'Change the token or the accounts', () => connectApp(app)],
    ['trash', 'Disconnect', async () => {
      if (await ask({ title: `Disconnect ${APPS[app.channel]}?`, about: 'She forgets the token and no longer answers there. Your chats stay.', action: 'Disconnect', danger: true, submit: () => call('/api/nyx/chat-app', { channel: app.channel, remove: true }) })) await refresh()
    }, { danger: true }],
  ] })

  /** @param {any} key */
  const openSearch = key => !key.configured ? editKey(key, refresh) : chooseFrom({ title: key.label, options: [
    ['arrow', 'Ask this one first', async () => { await call('/api/slots/first', { slot: 'search', maker: key.id }); await refresh() }],
    ['edit', 'Change the key or remove it', () => editKey(key, refresh)],
  ] })

  /** @param {any} data */
  function show(data) {
    const result = h('small', { role: 'status' }, 'She looks something up and says whether it worked.')
    const trySearch = async (/** @type {any} */ event) => {
      const button = event.currentTarget
      button.disabled = true
      result.textContent = t('Searching…')
      try {
        const answer = await call('/api/nyx/test-search', {})
        result.textContent = t(answer.works ? `It works, with ${answer.with}.` : `It didn't work. ${answer.problems.join(' ')}`)
      } catch (error) {
        result.textContent = t(error instanceof Error ? error.message : String(error))
      }
      button.disabled = false
    }
    const isSet = data.search.some((/** @type {any} */ key) => key.configured)
    const apps = [...data.connections].sort((a, b) => Object.keys(APPS).indexOf(a.channel) - Object.keys(APPS).indexOf(b.channel))
    body.replaceChildren(
      accountsGroup(data, refresh),
      herMailboxGroup(data, refresh),
      group('Chat apps', apps.map(app => row({
        title: APPS[app.channel] ?? app.channel,
        sub: app.connected && app.allowedCount === 0 ? h('small.bad', {}, 'She answers nobody there yet. Add your account.') : '',
        value: app.connected ? app.allowedCount === 0 ? 'Finish' : [dot('.good'), `${app.allowedCount} ${app.allowedCount === 1 ? 'account' : 'accounts'}`] : STEPS[app.channel] === undefined ? 'On the server' : 'Connect', onclick: () => openApp(app),
      })), { note: 'There she answers only the accounts that you allow.' }),
      data.turnedAway.length === 0 ? '' : group('Got no answer', data.turnedAway.slice(0, 5).map((/** @type {any} */ item) => row({ title: item.senderName || item.senderId, sub: `Wrote on ${APPS[item.channel] ?? item.channel}. Account ${item.senderId}` })), { note: 'If one of these is you, allow the account above.' }),
      group('Web search', [
        ...data.search.map((/** @type {any} */ key) => row({ title: key.label, sub: key.configured ? '' : key.about, value: key.configured ? [dot('.good'), 'On'] : 'Set up', onclick: () => openSearch(key) })),
        row({ title: 'Try a search', sub: result, onclick: trySearch }),
      ], { note: isSet ? 'She uses the first of these that is set up, and the next one when it fails.' : 'Without one of these she asks DuckDuckGo, which often turns away servers.' }),
      h('section.group', {}, h('div.label', {}, h('h2', {}, 'Your computers')), computers, h('p.note', {}, 'For an AI model that runs at home.')),
    )
  }

  async function showComputers() {
    const { computers: all } = await call('/api/computers').catch(() => ({ computers: [] }))
    if (closed) return
    computers.replaceChildren(...all.map((/** @type {any} */ pc) => row({
      title: pc.name, lead: 'devices', value: pc.isOnline ? [dot('.good'), 'On'] : '',
      sub: [pc.isOnline ? '' : t(`Last seen ${when(pc.lastSeenAt)}`), pc.models.length > 0 ? t(`runs ${pc.models.slice(0, 2).join(', ')}`) : ''].filter(Boolean).join(' · '),
      label: `More about ${pc.name}`,
      onclick: () => chooseFrom({ title: pc.name, options: [['trash', 'Remove', async () => {
        if (await ask({ title: `Remove ${pc.name}?`, about: 'Nyx forgets its key at once. To use it again, connect it again.', action: 'Remove', danger: true, submit: () => call('/api/computers/remove', { id: pc.id }) })) await showComputers()
      }, { danger: true }]] }),
    })), row({ title: 'Connect a computer', onclick: connectComputer }))
  }
  async function connectComputer() {
    try {
      const { code } = await call('/api/computers/pair', {})
      await ask({
        title: 'Connect a computer',
        about: 'Then she can use an AI model that runs there. Run this on that computer within 10 minutes, in the folder with her code. It then says how to go on.',
        fields: [h('div.code', {}, h('pre', {}, h('code', {}, `pnpm nyx pair ${location.origin} ${code}`)))],
        action: 'Done', cancel: null, submit: () => undefined,
      })
      await showComputers()
    } catch (error) { say(error) }
  }

  async function refresh() {
    let shown = false
    try {
      await load('/api/nyx', (data, fresh) => { if (!closed && (fresh || !shown)) { shown = true; show(data) } })
    } catch (error) {
      if (!closed && body.childElementCount === 0) body.append(nothing('Her connections need a connection the first time.'))
      else say(error)
    }
  }
  void refresh()
  void showComputers()
  return { el: body, close() { closed = true } }
}
