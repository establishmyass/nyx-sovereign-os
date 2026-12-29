/** Plugins: tools that she gets from other services and programs. See them, add one, switch it off, remove it. */

import { call, callPatiently, load } from './api.js'
import { ask, go, h, say, toast } from './dom.js'
import { t } from './i18n.js'
import { group, nothing, page, row, switchRow } from './parts.js'

/** @typedef {{ id: string, name: string, state: 'works' | 'off' | 'broken' | 'signed-out' | 'changed', words: string, where: string, isProgram: boolean, place: 'workspace' | 'beside-her' | '', isSignedIn: boolean, way: 'sign-in' | 'token' | '', pick: string, tools: { name: string, about: string }[], changes?: { pin: string, tools: { name: string, before: string, now: string }[] } }} Plugin */
/** @typedef {{ id: string, name: string, about: string, how: 'sign-in' | 'token', page?: string, steps?: string[], isAdded: boolean }} Pick */

const LIST = '/connections?part=plugins'
const outside = (/** @type {string} */ href, /** @type {string} */ words, classes = '') => h(`a${classes}`, { href, target: '_blank', rel: 'noopener noreferrer' }, words)
const secret = (/** @type {string} */ id, /** @type {string} */ name, label = name, required = true) => h('div', {}, h('label', { for: id }, label), h('input', { id, name, type: 'password', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', required }))
/** @param {Plugin} plugin */
const stateOf = ({ state }) => ({ works: [h('span.dotted.good'), 'On'], off: 'Off', broken: [h('span.dotted.bad'), 'Doesn\'t work'], 'signed-out': [h('span.dotted.busy'), 'Sign in'], changed: [h('span.dotted.busy'), 'Its tools changed'] })[state]
const plainName = (/** @type {string} */ name) => name.replace(/[-_]+/g, ' ')
const countOf = (/** @type {Plugin} */ { tools }) => tools.length === 1 ? '1 tool' : `${tools.length} tools`

/** The owner signs in at the service, in a page of its own. This waits until they are back. @param {{ url: string, state: string, host: string }} open @param {string} name */
async function signInAt(open, name) {
  const words = h('p.trying', { role: 'status' }, 'Waiting for you to come back…')
  let isOver = false
  /** @type {Plugin | undefined} */
  let plugin
  const wait = async () => {
    try {
      while (!isOver) {
        const end = await callPatiently('/api/plugins/wait', { state: open.state })
        if (isOver || end.plugin === null) continue
        if (end.problem !== undefined) throw new Error(end.problem)
        plugin = end.plugin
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
    title: `Sign in at ${name}`, about: h('p', {}, 'You sign in at ', h('b', {}, open.host), ' and choose what Nyx may see. Nyx never gets your password.'),
    fields: [outside(open.url, 'Open the sign-in', '.button.primary'), words], action: 'Close', cancel: null, submit: () => undefined,
  })
  isOver = true
  return plugin
}

/**
 * Add a plugin, or give it new keys. It asks for what is missing, one thing after the other.
 * @param {Record<string, unknown>} wanted @param {AbortSignal} [signal] @returns {Promise<Plugin | undefined>}
 */
async function addPlugin(wanted, signal) {
  const said = await call('/api/plugins/add', wanted, signal)
  if (said.plugin !== undefined) return said.plugin
  if (said.signIn !== undefined) return signInAt(said.signIn, said.name)
  /** @type {Record<string, unknown> | undefined} */
  let more
  if (said.asks !== undefined) {
    await ask({
      title: said.name, about: 'This plugin needs these from you. Its guide says where they come from.',
      fields: said.asks.map((/** @type {{ name: string, example: string, isKey: boolean, mayBeEmpty: boolean }} */ { name, example, isKey, mayBeEmpty }, /** @type {number} */ at) => h('div', {}, h('label', { for: `plugin-value-${at}` }, name),
        h('input', { id: `plugin-value-${at}`, name, type: isKey ? 'password' : 'text', placeholder: example, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', required: !mayBeEmpty }),
        mayBeEmpty ? h('small', {}, 'Leave it empty if you don\'t need it.') : '')),
      action: 'Go on', submit: form => { more = { ...wanted, values: Object.fromEntries(form) } },
    })
  } else {
    await ask({
      title: `Start ${said.name}?`, about: 'This runs a program from somebody else on the server. Add it only if you trust who made it.',
      fields: [
        h('div.code', {}, h('pre', {}, h('code', {}, said.sure))),
        said.getsKeys === undefined ? '' : h('p.note', {}, t('This program gets the key itself:'), ' ', said.getsKeys.join(', '), '. ', t('Nobody can tell what it does with it, so give it one that can do no more than it needs.')),
        said.runsBeside !== true ? '' : h('p.note', {}, 'Nothing keeps it away from your files here, or from memory and keys.'),
        said.showsKey !== true ? '' : h('p.note', {}, 'Other programs in the workspace may see the key in this command.'),
        said.needsHome !== true ? '' : h('label.check', {}, h('input', { type: 'checkbox', name: 'home' }), h('span', {}, 'It needs your home network. Let it reach that, and with it also memory and keys.')),
      ],
      action: 'Start it', submit: form => { more = { ...wanted, isSure: true, ...(said.needsHome === true ? { isBesideHer: form.has('home') } : {}) } },
    })
  }
  return more === undefined ? undefined : whileTrying(nextSignal => addPlugin(/** @type {Record<string, unknown>} */ (more), nextSignal))
}

/** A program is fetched at its first start, which takes a while. @template T @param {(signal: AbortSignal) => Promise<T>} work */
async function whileTrying(work) {
  const controller = new AbortController()
  const box = h('dialog', {
    oncancel: () => { controller.abort() },
  }, h('form', { method: 'dialog' },
    h('p.trying', { role: 'status' }, 'Trying it…'),
    h('div.buttons', {}, h('button', { type: 'button', onclick: () => { controller.abort(); box.close() } }, 'Cancel'))))
  document.body.append(box)
  box.showModal()
  // The next question opens on top. Then this one has said enough.
  const watch = new MutationObserver(() => { if (document.querySelectorAll('dialog[open]').length > 1) box.close() })
  watch.observe(document.body, { childList: true })
  try {
    return await work(controller.signal)
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return undefined
    throw error
  } finally {
    watch.disconnect()
    if (box.open) box.close()
    box.remove()
  }
}

/** @param {Pick} pick */
async function addPick(pick) {
  if (pick.how === 'sign-in') return whileTrying(signal => addPlugin({ pick: pick.id }, signal))
  /** @type {Plugin | undefined} */
  let plugin
  await ask({
    title: pick.name,
    about: h('ol.steps', {}, h('li', {}, 'Open ', outside(pick.page ?? '', new URL(pick.page ?? '').host), ' and sign in.'), (pick.steps ?? []).map(step => h('li', {}, step))),
    fields: [secret('plugin-token', 'token', 'Token')],
    action: 'Connect', submit: async form => { plugin = await addPlugin({ pick: pick.id, token: String(form.get('token')).trim() }) },
  })
  return plugin
}

/** The owner signs in again, or gives another token. @param {Plugin} plugin */
async function letInAgain(plugin) {
  if (plugin.way === 'sign-in') return whileTrying(signal => addPlugin({ id: plugin.id }, signal))
  const { picks } = await call('/api/plugins')
  const pick = picks.find((/** @type {Pick} */ item) => item.id === plugin.pick)
  if (pick !== undefined) return addPick(pick)
  /** @type {Plugin | undefined} */
  let now
  await ask({ title: plugin.name, fields: [secret('plugin-token', 'token', 'Token')], action: 'Connect', submit: async (form) => { now = await addPlugin({ id: plugin.id, token: String(form.get('token')).trim() }) } })
  return now
}

/** @param {string} pasted what the owner had there before */
async function addOther(pasted = '') {
  /** @type {Record<string, unknown> | undefined} */
  let wanted
  await ask({
    title: 'Another plugin', about: 'Many services and programs offer a plugin, often called "MCP server". Paste what its guide shows: an address, a command, or the block with "mcpServers".',
    fields: [
      h('div', {}, h('label', { for: 'plugin-pasted' }, 'From the guide'), h('textarea', { id: 'plugin-pasted', name: 'pasted', rows: 4, required: true, autocapitalize: 'none', spellcheck: 'false', placeholder: 'https://… or npx …', value: pasted })),
      h('div', {}, h('label', { for: 'plugin-name' }, 'Name, if you like'), h('input', { id: 'plugin-name', name: 'name', type: 'text', maxlength: 40, autocomplete: 'off' })),
      secret('plugin-token', 'token', 'Token, if it needs one', false),
    ],
    action: 'Go on', submit: form => { wanted = Object.fromEntries(form) },
  })
  return wanted === undefined ? undefined : whileTrying(signal => addPlugin(/** @type {Record<string, unknown>} */ (wanted), signal))
}

/** @param {() => Promise<Plugin | undefined>} work @param {() => Promise<void>} refresh */
const adding = (work, refresh) => async () => {
  try {
    const plugin = await work()
    if (plugin !== undefined) toast(`${plugin.name} is connected.`)
  } catch (error) { say(error) }
  await refresh()
}

/** All of them, and what is ready to be added. */
export function pluginsPart() {
  let closed = false
  const el = h('div.stack')
  async function refresh() {
    try {
      await load('/api/plugins', (/** @type {{ plugins: Plugin[], picks: Pick[] }} */ { plugins, picks }) => {
        if (closed) return
        const open = picks.filter(pick => !pick.isAdded)
        el.replaceChildren(
          group('Built-in', plugins.length === 0 ? nothing('None yet. With a plugin Nyx can work in a service that you use.') : plugins.map(plugin => row({
            title: plugin.name, sub: ['works', 'off', 'changed'].includes(plugin.state) ? countOf(plugin) : plugin.words, value: stateOf(plugin), href: `${LIST}&id=${encodeURIComponent(plugin.id)}`,
          }))),
          group('Add one', [
            ...open.map(pick => row({ title: pick.name, sub: pick.about, value: pick.how === 'sign-in' ? 'Sign in' : 'Token', onclick: adding(() => addPick(pick), refresh) })),
            row({ title: 'Another plugin', sub: 'From its address or its command', lead: 'plus', onclick: adding(addOther, refresh) }),
          ], { note: 'A plugin sees what Nyx gives its tools to work with. Add only those that you trust.' }),
        )
      })
    } catch (error) {
      if (!closed && el.childElementCount === 0) el.append(nothing('Connect to the server to load plugins.'))
      else say(error)
    }
  }
  void refresh()
  return { el, close() { closed = true } }
}

/** One plugin: whether it works, what it can do, and the ways to change it. @param {string} id */
export function pluginScreen(id) {
  let closed = false
  const body = h('div.stack')
  const view = page({ title: 'Plugin', back: LIST }, body)
  /** @param {Plugin} plugin */
  function show(plugin) {
    view.heading.textContent = plugin.name
    const trouble = h('small', { role: 'status' }, plugin.words || (plugin.isProgram ? 'Restart and refresh the tool list.' : 'Refresh the tool list.'))
    const again = async (/** @type {any} */ event) => {
      const button = event.currentTarget
      button.disabled = true
      trouble.textContent = t('Trying it…')
      try {
        const { plugin: now } = await call('/api/plugins/try', { id })
        if (closed) return
        show(now)
        if (now.state === 'works') toast('It works.')
      } catch (error) { say(error); button.disabled = false }
    }
    /** @param {Plugin} plugin @param {boolean} isOn */
    const place = async (plugin, isOn) => {
      const isSure = !isOn || await ask({ title: `Let ${plugin.name} out of the workspace?`, about: 'It can then reach your home network, and also memory and keys. Only let it if you trust who made it.', action: 'Let it', danger: true, submit: () => undefined })
      const now = isSure ? (await call('/api/plugins/place', { id, isBesideHer: isOn })).plugin : plugin
      if (!closed) show(now)
    }
    const accept = async () => {
      try {
        const { plugin: now } = await call('/api/plugins/accept', { id, pin: plugin.changes?.pin })
        if (closed) return
        show(now)
        toast('Tools updated.')
      } catch (error) { say(error); await refresh() }
    }
    const side = (/** @type {string} */ title, /** @type {string} */ words, /** @type {string} */ none) => h('div', {}, h('small', {}, title), words === '' ? h('p.none', {}, none) : h('p.as-written', { dir: 'auto' }, words))
    body.replaceChildren(
      plugin.changes === undefined ? '' : group('Its tools changed', [
        ...plugin.changes.tools.map(({ name, before, now }) => h('div.row.wrap', {}, h('span.main', {}, h('b', {}, plainName(name)), h('div.then-and-now', {}, side('Until now', before, 'It is new.'), side('Now', now, 'It is gone.'))))),
        row({ title: 'Accept the new tools', onclick: accept }),
      ], { note: 'Nyx goes on with the ones from before until you accept these. Nyx reads such words in every chat, and a plugin could hide orders for Nyx in them. So read them first, and remove the plugin if something is odd.' }),
      group('', [
        switchRow({ title: 'On', sub: plugin.place === 'workspace' ? 'Isolated from memory and credentials' : plugin.isProgram ? 'Runs on the server' : plugin.where, on: plugin.state !== 'off', change: async (isOn) => { const { plugin: now } = await call('/api/plugins/switch', { id, isOn }); if (!closed) show(now) } }),
        plugin.state === 'off' ? '' : row({ title: 'Try it again', sub: trouble, onclick: again }),
        plugin.place === '' ? '' : switchRow({ title: 'Let it reach your home network', sub: 'It can then also reach memory and keys.', on: plugin.place === 'beside-her', change: isOn => place(plugin, isOn) }),
        plugin.way === '' ? '' : row({ title: plugin.way === 'token' ? 'Change the token' : plugin.isSignedIn ? 'Sign in again' : 'Sign in', onclick: adding(() => letInAgain(plugin), refresh) }),
      ], { note: plugin.isProgram ? h('span', {}, h('code', {}, plugin.where), plugin.place === 'workspace' && plugin.where.includes('…') ? [' ', t('Other programs in the workspace may see the key in this command.')] : '') : '' }),
      group('What it can do', plugin.tools.map(tool => row({ title: plainName(tool.name), sub: tool.about }))),
      group('', [row({ title: 'Remove', danger: true, onclick: async () => {
        if (await ask({ title: `Remove ${plugin.name}?`, about: 'Nyx loses its tools and forgets its keys. What is in the service itself stays.', action: 'Remove', danger: true, submit: () => call('/api/plugins/remove', { id }) })) go(LIST)
      } })]),
    )
  }
  async function refresh() {
    try {
      const { plugins } = await call('/api/plugins')
      const plugin = plugins.find((/** @type {Plugin} */ item) => item.id === id)
      if (closed) return
      if (plugin === undefined) go(LIST)
      else show(plugin)
    } catch (error) { if (!closed) say(error) }
  }
  void refresh()
  return { el: view.el, close() { closed = true } }
}
