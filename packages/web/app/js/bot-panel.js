/** In a wide conversation keep the active bot, its history and useful controls together. */
import { belongsToHistory, helperOf, historyUrl, home, onHome } from './chats.js'
import { h, icon, iconButton } from './dom.js'
import { face, herName } from './face.js'
import { jobLine } from './jobs.js'

/** @param {string} botId */
export function botPanel(botId) {
  const body = h('div.bot-info')
  const toggle = (/** @type {boolean} */ visible) => {
    panel.hidden = !visible
    open.hidden = visible
    localStorage.setItem('nyx.bot-panel', visible ? 'on' : 'off')
  }
  const open = iconButton('page', 'Show bot panel', () => { toggle(true); hide.focus() }, '.bot-toggle')
  const hide = iconButton('close', 'Hide bot panel', () => { toggle(false); open.focus() })
  const panel = h('aside.bot-panel', { 'aria-label': 'Bot panel' }, h('div.panel-controls', {}, hide), body)
  const visible = localStorage.getItem('nyx.bot-panel') !== 'off'
  panel.hidden = !visible
  open.hidden = visible
  /** @param {string} href @param {Parameters<typeof icon>[0]} image @param {string} label */
  const link = (href, image, label) => h('a.place', { href, data: { nav: '1' } }, icon(image), h('span', {}, label))
  let revision = ''
  const render = () => {
    const bot = helperOf(botId)
    const title = bot?.name ?? herName()
    const hasHistory = home.hasOlder || home.chats.some(item => belongsToHistory(item, botId))
    const key = JSON.stringify([title, bot, hasHistory])
    if (key === revision) return
    revision = key
    const edit = bot ? `/bots?id=${encodeURIComponent(bot.id)}` : '/settings?page=her'
    body.replaceChildren(
      h('a.profile-link', { href: edit, data: { nav: '1' }, title: 'Bot settings' }, face(78, bot?.look), h('b', { dir: 'auto' }, title), icon('edit')),
      bot ? h('p.bot-job', { dir: 'auto' }, jobLine(bot.job)) : '',
      h('nav.bot-links', {}, link('/activity', 'activity', 'Activity'), link('/library', 'library', 'Library')),
      h('nav.panel-group', {}, link('/settings?page=computers', 'devices', 'Computers'), link(`/settings?page=browser&bot=${encodeURIComponent(botId)}`, 'globe', 'Browser'), link('/settings?page=voice', 'mic', 'Voice')),
      hasHistory ? link(historyUrl(botId), 'clock', 'History') : '',
      bot ? link(edit, 'gear', 'Bot settings') : link('/plans', 'clock', 'Plans'))
  }
  render()
  return { el: panel, open, close: onHome(render) }
}
