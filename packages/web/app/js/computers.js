/** Pair a desktop with this server, check its permissions, or start a task from another device. */

import { call } from './api.js'
import { startChat } from './home.js'
import { ask, chooseFrom, go, h, icon, leaveDialog, say, toast, when } from './dom.js'
import { isZh, t } from './i18n.js'
import * as live from './live.js'
import { row } from './parts.js'

const dot = (/** @type {string} */ kind) => h(`span.dotted${kind}`)
const DESKTOP_PAGE = '/settings?page=desktop'
/** @returns {Promise<{ computers: any[], desktop: any, isAllowed: boolean, denied: boolean }>} */
const list = () => call('/api/computers')
const stop = (/** @type {any} */ pc) => call('/api/computers/stop', { id: pc.id }).then(() => toast('Computer session ended.'), say)
const give = (/** @type {any} */ pc, /** @type {'her' | 'owner'} */ to) => call('/api/computers/hands', { id: pc.id, to }).catch(say)
const local = window.nyxDesktop?.computer
const APPROVAL = 'Approve the apps and time limit for each session. Move the mouse to take over or press Escape twice to stop.'
/** @type {Record<string, string>} */
const LINES = {
  connecting: 'Connecting…',
  connected: 'Connected. App access requires approval.',
  away: 'Reconnecting to the server…',
  blocked: 'The server accepted this computer, but the WebSocket connection failed. Check your reverse proxy.',
}

/** @param {any} pc */
const doing = pc => pc.use.isWithOwner ? `Mouse and keyboard on ${pc.name} are yours.` : `Nyx is using ${pc.use.apps.join(', ')} on ${pc.name}, until ${when(pc.use.until)}.`

/** Keep a pairing code out of URLs, history and browser storage. Closing the dialog revokes unused digits. */
async function connectComputer() {
  const { code, receipt } = await call('/api/computers/pair', {})
  const digits = h('p.big-code', { 'aria-label': 'Six digits' }, `${code.slice(0, 3)} ${code.slice(3)}`)
  const instructions = h('ol.steps', {},
    h('li', {}, h('a', { href: '/download', target: '_blank', rel: 'noopener noreferrer' }, 'Install the Nyx app on that computer'), t(', and sign in.')),
    h('li', {}, 'Open Settings → Computers → Enter pairing code on that computer.'),
    h('li', {}, 'Type these six digits. They work once, for 10 minutes.'))
  const status = h('p', { role: 'status' }, 'Waiting for the computer…')
  let checking = false
  let closed = false
  async function check() {
    if (checking || closed || document.hidden || !receipt) return
    checking = true
    try {
      const state = await call('/api/computers/pairing', { receipt })
      if (state.status === 'waiting') { status.textContent = t('Waiting for the computer…'); return }
      digits.hidden = instructions.hidden = true
      digits.textContent = ''
      if (state.status === 'expired') { status.textContent = t('Pairing expired. Close this window and get a new code.'); return }
      const pc = (await list()).computers.find(item => item.id === state.id)
      status.textContent = pc === undefined ? t('Computer removed.') : `${pc.name} · ${t(pc.isOnline ? pc.missing || 'Connected' : 'Paired. Waiting for the desktop app…')}`
    } catch { status.textContent = t('Checking the connection…') } finally { checking = false }
  }
  const off = live.on('computer:changed', () => { void check() })
  const timer = setInterval(check, 2500)
  try {
    await ask({ title: 'Connect a computer', about: APPROVAL, fields: [digits, instructions, status], action: 'Done', cancel: null, submit: () => undefined })
  } finally {
    closed = true
    off()
    clearInterval(timer)
    if (receipt) await call('/api/computers/pairing', { receipt, cancel: true }).catch(say)
  }
}

/** Desktop app only. It always asks again in a native window. @param {boolean} withCode */
async function connectHere(withCode) {
  if (!local) return
  await ask({
    title: withCode ? 'Enter pairing code' : 'Connect this computer',
    about: withCode ? 'On your phone, open Settings → Computers → Connect a computer.' : APPROVAL,
    fields: withCode ? [h('input', { type: 'text', name: 'code', inputmode: 'numeric', autocomplete: 'off', required: true, maxlength: 7, placeholder: '000 000', 'aria-label': 'Six digits' })] : [],
    action: 'Connect',
    submit: async form => {
      if (withCode) await local.connect(String(form.get('code')))
      else {
        const { code, receipt } = await call('/api/computers/pair', {})
        try { await local.connect(code) } finally {
          if (receipt) await call('/api/computers/pairing', { receipt, cancel: true }).catch(say)
        }
      }
      toast('Pairing saved. Checking the connection…')
    },
  })
}

/** Only a draft or a voice target. No command is sent here. @param {{ id: string, pairedAt: number }} pc @param {boolean} [voice] @param {string} [app] */
function startTask({ id, pairedAt }, voice = false, app = '') {
  if (!/^[a-z0-9_-]{1,64}$/.test(id)) return toast('Computer unavailable.')
  if (voice) startChat('', { action: 'call', computerId: id })
  else if (Number.isSafeInteger(pairedAt)) startChat(isZh() ? `请使用我的电脑（${id}）${app ? `上的「${app}」` : ''}，` : `On my computer (${id}), ${app ? `in ${app}, ` : ''}`, { computerId: id, pairedAt, app })
  else toast('Computer unavailable.')
}

/** Fetch names only after an explicit request. Selecting an app only narrows the next draft.
 * @param {{ id: string, pairedAt: number, name: string }} pc */
async function chooseApp(pc) {
  const status = h('p.note', { role: 'status' }, 'Loading apps…')
  const options = h('div.card.options')
  const search = h('input', { type: 'search', placeholder: 'Search apps', 'aria-label': 'Search apps', oninput: render,
    onkeydown: (/** @type {KeyboardEvent} */ event) => {
      if (event.key !== 'Enter' || event.isComposing) return
      event.preventDefault()
      options.querySelector('button')?.focus()
    } })
  /** @type {string[]} */
  let apps = []
  let selected = ''
  function render() {
    const term = search.value.trim().toLocaleLowerCase()
    const found = apps.filter(name => name.toLocaleLowerCase().includes(term))
    status.hidden = found.length > 0
    status.textContent = t(apps.length ? 'No matching apps.' : 'No apps available. Check the desktop and try again.')
    options.replaceChildren(...found.map(name => row({
      title: h('span', { dir: 'auto' }, name), lead: 'devices',
      onclick: (event) => { selected = name; leaveDialog(event) },
    })))
  }
  const request = new AbortController()
  const dialog = ask({ title: 'Choose an app', about: h('div', {}, h('p', { dir: 'auto' }, pc.name),
    h('p.note', {}, 'Only the selected app can be used for this request. You can edit the message before sending.')), fields: [search, status, options], action: 'Close', cancel: null, dismissible: true, submit: () => undefined })
  void call('/api/computers/apps', { id: pc.id, pairedAt: pc.pairedAt }, request.signal).then(data => {
    apps = [...new Set(/** @type {string[]} */ (data.apps))].sort((a, b) => a.localeCompare(b))
    render()
  }).catch(error => { status.hidden = false; status.textContent = t(error.message) })
  await dialog
  request.abort()
  if (selected) startTask(pc, false, selected)
}

export function computersGroup() {
  let closed = false
  let generation = 0
  const card = h('div.card')
  const localCard = h('div.card', { hidden: !local })
  const refresh = () => { void show(); void showLocal() }
  const allow = async () => { await call('/api/computers/allow', {}).catch(say); await show() }
  let checking = false
  let status = ''
  async function showLocal() {
    if (!local || closed || checking || document.hidden) return
    checking = true
    try {
      const state = await local.state()
      if (closed || status === JSON.stringify(state)) return
      status = JSON.stringify(state)
      const missing = state.missing || (!state.canBe ? 'Computer control is unavailable in this app. Update the app or try a supported desktop.' : '')
      const sub = missing || (state.isOn ? LINES[state.line] : 'Pair directly or enter the code shown on your phone.')
      const action = (/** @type {boolean} */ withCode) => connectHere(withCode).then(refresh, say)
      localCard.replaceChildren(
        row({ title: 'This computer', lead: 'devices', sub, value: missing ? 'Needs you' : state.isOn ? 'On' : 'Off' }),
        ...(state.isOn ? [row({ title: 'Disconnect this computer', danger: true, onclick: async () => {
          await ask({ title: 'Disconnect this computer?', about: 'This ends active sessions and removes the saved key.', action: 'Disconnect', danger: true, submit: async () => {
            const id = await local.disconnect()
            if (id) await call('/api/computers/remove', { id })
          } })
          refresh()
        } })] : missing ? [row({ title: 'Check again', lead: 'again', onclick: refresh })] : [
          row({ title: 'Connect this computer', lead: 'plug', onclick: () => action(false) }),
          row({ title: 'Enter pairing code', lead: 'phone', onclick: () => action(true) }),
        ]))
    } catch (error) {
      status = ''
      localCard.replaceChildren(row({ title: 'Check again', sub: error instanceof Error ? error.message : String(error), onclick: refresh }))
    } finally { checking = false }
  }

  const permission = () => go('/settings?page=permissions')
  /** @param {any} pc @param {boolean} isAllowed @param {boolean} denied */
  const open = (pc, isAllowed, denied) => chooseFrom({ title: pc.name, about: pc.use !== null ? doing(pc) : denied ? 'Computer control is blocked' : pc.isOnline ? pc.missing || APPROVAL : 'Open Nyx on this computer to reconnect.', options: [
    denied ? ['shield', 'Review permissions', permission] : !isAllowed ? ['check', 'Enable computer use', allow] : undefined,
    pc.use === null && pc.isOnline && !pc.missing && isAllowed ? ['compose', 'Start a task', () => startTask(pc)] : undefined,
    pc.use === null && pc.isOnline && !pc.missing && isAllowed ? ['list', 'Choose an app', () => chooseApp(pc)] : undefined,
    pc.use === null && pc.isOnline && !pc.missing && isAllowed ? ['mic', 'Start voice task', () => startTask(pc, true)] : undefined,
    pc.use === null ? undefined : pc.use.isWithOwner ? ['devices', 'Resume control', () => give(pc, 'her')] : ['devices', 'Take over', () => give(pc, 'owner')],
    pc.use === null ? undefined : ['stop', 'Stop session', () => stop(pc)],
    ['trash', 'Remove', async () => {
      if (await ask({ title: `Remove ${pc.name}?`, about: 'Nyx forgets its key at once. To use it again, connect it again.', action: 'Remove', danger: true, submit: () => call('/api/computers/remove', { id: pc.id }) })) refresh()
    }, { danger: true }],
  ] })
  /** @param {any} desktop @param {boolean} denied */
  const openDesktop = (desktop, denied) => chooseFrom({ title: 'Server desktop', about: desktop.use === null ? 'An isolated desktop with your workspace files. It has no internet.' : doing(desktop), options: [
    ['devices', 'Open desktop', () => go(DESKTOP_PAGE)],
    denied ? ['shield', 'Review permissions', permission] : desktop.isAllowed ? undefined : ['check', 'Enable computer use', allow],
    desktop.use === null ? undefined : ['stop', 'Stop session', () => stop(desktop)],
  ] })
  async function show() {
    const mine = ++generation
    try {
      const { computers, desktop, isAllowed = true, denied } = await list()
      if (closed || mine !== generation) return
      card.replaceChildren(denied ? row({ title: 'Computer control is blocked', sub: 'Review permissions', lead: 'shield', href: '/settings?page=permissions' }) : '', desktop === null ? '' : row({
        title: 'Server desktop', lead: 'devices',
        value: desktop.use !== null ? [dot('.busy'), desktop.use.isWithOwner ? 'Yours' : 'In use'] : desktop.missing !== '' ? [dot('.bad'), 'Needs you'] : desktop.isAllowed ? [dot('.good'), 'Ready'] : 'Off',
        sub: desktop.use !== null ? doing(desktop) : desktop.missing !== '' ? desktop.missing : 'On your server, without internet',
        onclick: () => openDesktop(desktop, denied),
      }), ...computers.map(pc => row({
        title: h('span', { dir: 'auto' }, pc.name), lead: 'devices', label: `More about ${pc.name}`,
        value: pc.use !== null ? [dot('.busy'), pc.use.isWithOwner ? 'Yours' : 'In use'] : !pc.isOnline ? 'Offline' : pc.missing ? [dot('.bad'), 'Needs you'] : isAllowed ? [dot('.good'), 'Connected'] : 'Off',
        sub: pc.use !== null ? doing(pc) : !pc.isOnline ? t(`Last seen ${when(pc.lastSeenAt)}`) : pc.missing || (isAllowed ? 'Start a task' : denied ? 'Review permissions' : 'Enable computer use'),
        onclick: () => open(pc, isAllowed, denied),
      })), row({ title: 'Connect a computer', lead: 'plus', sub: 'Get a six-digit code for the desktop app.', onclick: () => connectComputer().then(refresh, say) }))
    } catch (error) {
      if (!closed && mine === generation) card.replaceChildren(row({ title: 'Check again', sub: error instanceof Error ? error.message : String(error), onclick: refresh }))
    }
  }
  refresh()
  const timer = local ? setInterval(showLocal, 3000) : undefined
  const offs = [live.on('computer:changed', refresh), live.on('online', refresh)]
  document.addEventListener('visibilitychange', refresh)
  return {
    el: h('section.group', {}, h('div.label', {}, h('h2', {}, 'Your computers')), localCard, card, h('p.note', {}, APPROVAL)),
    close() { closed = true; clearInterval(timer); document.removeEventListener('visibilitychange', refresh); for (const off of offs) off() },
  }
}

/** What she does on a computer, and how the owner stops it: above the field in the chat in which she uses one, or without a chat above the picture of the desktop on her server. @param {string} [sessionId] */
export function computerStrip(sessionId) {
  let closed = false
  const el = h('div.need', { role: 'region', 'aria-label': 'Active computer', hidden: true })
  let generation = 0
  async function show() {
    const mine = ++generation
    const view = await list().catch(() => undefined)
    // Keep a visible stop button during transient network problems.
    if (closed || mine !== generation || !view) return
    const { computers, desktop } = view
    const pc = sessionId === undefined ? desktop?.use ? desktop : undefined : [...computers, ...(desktop === null ? [] : [desktop])].find(item => item.use?.sessionId === sessionId)
    el.hidden = pc === undefined
    if (pc === undefined) return
    const { isWithOwner } = pc.use
    el.replaceChildren(
      h('p', { role: 'status' }, icon('devices'), h('span', {}, doing(pc))),
      h('div.buttons', {},
        pc === desktop && sessionId !== undefined ? h('a.button', { href: DESKTOP_PAGE, data: { nav: '1' } }, 'Watch') : '',
        h('button', { type: 'button', onclick: () => give(pc, isWithOwner ? 'her' : 'owner') }, isWithOwner ? 'Resume control' : 'Take over'),
        h('button.danger', { type: 'button', onclick: () => stop(pc) }, 'Stop session')))
  }
  void show()
  const offs = [live.on('computer:changed', () => { void show() }), live.on('online', () => { void show() })]
  return { el, close() { closed = true; for (const off of offs) off() } }
}
