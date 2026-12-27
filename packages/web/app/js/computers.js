/** The owner's computers that she may use: connecting one, what she does on it now, and the owner's hand on it. */

import { call } from './api.js'
import { ask, chooseFrom, go, h, icon, say, toast, when } from './dom.js'
import { t } from './i18n.js'
import * as live from './live.js'
import { row } from './parts.js'

const dot = (/** @type {string} */ kind) => h(`span.dotted${kind}`)
const APP_PAGE = 'https://github.com/establishmyass/nyx-sovereign-os/blob/main/apps/desktop/README.md'

/** Where the owner sees the desktop on the server, and uses it. */
const DESKTOP_PAGE = '/settings?page=desktop'
/** @returns {Promise<{ computers: any[], desktop: any }>} */
const list = () => call('/api/computers')
const stop = (/** @type {any} */ pc) => call('/api/computers/stop', { id: pc.id }).then(() => toast('She stopped.'), say)
const give = (/** @type {any} */ pc, /** @type {'her' | 'owner'} */ to) => call('/api/computers/hands', { id: pc.id, to }).catch(say)

/** What she does there, in a line. @param {any} pc */
const doing = pc => pc.use.isWithOwner ? `Mouse and keyboard on ${pc.name} are yours.` : `She is using ${pc.use.apps.join(', ')} on ${pc.name}, until ${when(pc.use.until)}.`

/** The six digits. In the app on that very computer, one press is enough. */
async function connectComputer() {
  const here = window.nyxDesktop?.computer
  const { code } = await call('/api/computers/pair', {})
  const state = await here?.state().catch(() => undefined)
  const isHere = state !== undefined && state.canBe && !state.isOn
  await ask({
    title: 'Connect a computer',
    about: 'Then she can see and use the apps on it. Each time she asks you which ones and for how long, and you can take over at any moment.',
    fields: [
      h('p.big-code', { 'aria-label': 'Six digits' }, `${code.slice(0, 3)} ${code.slice(3)}`),
      h('ol.steps', {},
        h('li', {}, h('a', { href: APP_PAGE, target: '_blank', rel: 'noopener noreferrer' }, 'Install the Nyx app on that computer'), t(', and sign in.')),
        h('li', {}, 'In the app there, open Settings and turn on "Let her use this computer".'),
        h('li', {}, 'Type these six digits. They work once, for 10 minutes.')),
      isHere ? h('button.wide', { type: 'button', onclick: async (/** @type {any} */ event) => {
        const { currentTarget: button } = event
        button.disabled = true
        try { await here?.connect(code); toast('This computer is connected.'); button.closest('dialog').close() } catch (error) { button.disabled = false; say(error) }
      } }, 'Connect this computer') : '',
    ],
    action: 'Done', cancel: null, submit: () => undefined,
  })
}

/** For the page with everything that she can reach. */
export function computersGroup() {
  let closed = false
  const card = h('div.card')
  /** @param {any} pc */
  const open = pc => chooseFrom({ title: pc.name, ...(pc.use === null ? {} : { about: doing(pc) }), options: [
    pc.use === null ? undefined : pc.use.isWithOwner ? ['devices', 'Give it back to her', () => give(pc, 'her')] : ['devices', 'Take over', () => give(pc, 'owner')],
    pc.use === null ? undefined : ['stop', 'Stop her', () => stop(pc)],
    ['trash', 'Remove', async () => {
      if (await ask({ title: `Remove ${pc.name}?`, about: 'Nyx forgets its key at once. To use it again, connect it again.', action: 'Remove', danger: true, submit: () => call('/api/computers/remove', { id: pc.id }) })) await show()
    }, { danger: true }],
  ] })
  /** The one on her server, that nobody connects or removes here. @param {any} desktop */
  const openDesktop = desktop => chooseFrom({ title: 'Her desktop', about: desktop.use === null ? 'A screen on your server with an editor, an office and her files. It has no internet. She asks you each time before she uses an app there.' : doing(desktop), options: [
    ['devices', 'Look at it', () => go(DESKTOP_PAGE)],
    desktop.isAllowed ? undefined : ['check', 'Let her use it', async () => { await call('/api/computers/allow', {}).catch(say); await show() }],
    desktop.use === null ? undefined : ['stop', 'Stop her', () => stop(desktop)],
  ] })
  async function show() {
    const { computers, desktop } = await list().catch(() => ({ computers: [], desktop: null }))
    if (closed) return
    card.replaceChildren(desktop === null ? '' : row({
      title: 'Her desktop', lead: 'devices',
      value: desktop.use !== null ? [dot('.busy'), desktop.use.isWithOwner ? 'Yours' : 'In use'] : desktop.missing !== '' ? [dot('.bad'), 'Needs you'] : desktop.isAllowed ? [dot('.good'), 'Ready'] : 'Off',
      sub: desktop.use !== null ? doing(desktop) : desktop.missing !== '' ? desktop.missing : 'On your server, without internet',
      onclick: () => openDesktop(desktop),
    }), ...computers.map(pc => row({
      title: h('span', { dir: 'auto' }, pc.name), lead: 'devices', label: `More about ${pc.name}`,
      value: pc.use !== null ? [dot('.busy'), pc.use.isWithOwner ? 'Yours' : 'In use'] : pc.isOnline ? [dot(pc.missing === '' ? '.good' : '.bad'), pc.missing === '' ? 'Connected' : 'Needs you'] : '',
      sub: pc.use !== null ? doing(pc) : pc.isOnline ? pc.missing : t(`Last seen ${when(pc.lastSeenAt)}`),
      onclick: () => open(pc),
    })), row({ title: 'Connect a computer', onclick: () => connectComputer().then(show, say) }))
  }
  void show()
  const offs = [live.on('computer:changed', () => { void show() })]
  return {
    el: h('section.group', {}, h('div.label', {}, h('h2', {}, 'Your computers')), card, h('p.note', {}, 'With the Nyx app on one of them, she can use its apps while you watch.')),
    close() { closed = true; for (const off of offs) off() },
  }
}

/** What she does on a computer, and how the owner stops it: above the field in the chat in which she uses one, or without a chat above the picture of the desktop on her server. @param {string} [sessionId] */
export function computerStrip(sessionId) {
  let closed = false
  const el = h('div.need', { role: 'region', 'aria-label': 'The computer that she uses', hidden: true })
  async function show() {
    const { computers, desktop } = await list().catch(() => ({ computers: [], desktop: null }))
    if (closed) return
    const pc = sessionId === undefined ? desktop?.use ? desktop : undefined : [...computers, ...(desktop === null ? [] : [desktop])].find(item => item.use?.sessionId === sessionId)
    el.hidden = pc === undefined
    if (pc === undefined) return
    const { isWithOwner } = pc.use
    el.replaceChildren(
      h('p', { role: 'status' }, icon('devices'), h('span', {}, doing(pc))),
      h('div.buttons', {},
        pc === desktop && sessionId !== undefined ? h('a.button', { href: DESKTOP_PAGE, data: { nav: '1' } }, 'Watch') : '',
        h('button', { type: 'button', onclick: () => give(pc, isWithOwner ? 'her' : 'owner') }, isWithOwner ? 'Give it back to her' : 'Take over'),
        h('button.danger', { type: 'button', onclick: () => stop(pc) }, 'Stop her')))
  }
  void show()
  const offs = [live.on('computer:changed', () => { void show() }), live.on('online', () => { void show() })]
  return { el, close() { closed = true; for (const off of offs) off() } }
}
