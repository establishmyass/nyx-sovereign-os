/** The tools that she made for herself, for something that she needs again and again. */

import { call } from './api.js'
import { ask, chooseFrom, h, say } from './dom.js'
import { startChat } from './home.js'
import { t } from './i18n.js'
import { nothing, row } from './parts.js'

/** They are called `custom_morning_train`, and shown as "Morning train". @param {string} name */
const plainName = name => name.replace(/^custom_(.)/, (_all, first) => first.toUpperCase()).replaceAll('_', ' ')

/** All of them, with a way to switch each off or delete it. It loads itself, so it can stand on any page. @param {string} [title] */
export function toolsGroup(title = 'Tools she made') {
  const card = h('div.card', {}, nothing('Looking…'))
  const refresh = async () => {
    try {
      const { tools } = await call('/api/own-tools')
      card.replaceChildren(
        ...(tools.length === 0 ? [nothing('She hasn\'t made any yet.')] : tools.map((/** @type {any} */ tool) => row({ title: h('span', { dir: 'auto' }, plainName(tool.name)), sub: h('small', { dir: 'auto' }, tool.about), value: tool.isOn ? 'On' : tool.problem === '' ? 'Off' : [h('span.dotted.bad'), t('Off')], onclick: () => open(tool) }))),
        row({ title: 'Ask for a new one', sub: 'Say what it should do, and she builds it', onclick: () => startChat(`${t('Make yourself a tool that')} `) }))
    } catch (error) {
      card.replaceChildren(nothing('This needs a connection.'))
      say(error)
    }
  }
  /** @param {any} tool */
  const open = tool => chooseFrom({
    title: plainName(tool.name),
    about: h('div.stack', {},
      h('p', { dir: 'auto' }, tool.about),
      h('p', {}, tool.runsCommand ? 'It runs this command:' : 'It calls this address:'),
      h('div.code', {}, h('pre', {}, h('code', {}, tool.does))),
      h('p', {}, tool.used === 0 ? 'Not used yet.' : tool.used === 1 ? tool.failed === 0 ? 'Used once.' : 'Used once, and it didn\'t work.' : tool.failed === 0 ? `Used ${tool.used} times.` : `Used ${tool.used} times. ${tool.failed} of them didn't work.`),
      tool.problem === '' ? '' : h('p.warn', { dir: 'auto' }, tool.problem)),
    options: [
      [tool.isOn ? 'stop' : 'check', tool.isOn ? 'Turn it off' : 'Turn it on', async () => { try { await call('/api/own-tools/switch', { name: tool.name, on: !tool.isOn }); await refresh() } catch (error) { say(error) } }],
      ['edit', 'Ask for a change', () => startChat(`${t('Change your tool')} "${plainName(tool.name)}": `)],
      ['trash', 'Delete', async () => {
        if (await ask({ title: `Delete "${plainName(tool.name)}"?`, about: 'She can make it again when you ask her.', action: 'Delete', danger: true, submit: () => call('/api/own-tools/delete', { name: tool.name }) })) await refresh()
      }, { danger: true }],
    ],
  })
  void refresh()
  return h('section.group', {}, title === '' ? '' : h('div.label', {}, h('h2', {}, title)), card, h('p.note', {}, 'A tool of her own is a command or a call to a web service, with a name. Your rules under Permissions hold for these too.'))
}
