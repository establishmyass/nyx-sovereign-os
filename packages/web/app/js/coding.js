/** Coding agents, such as Claude Code: connecting them with a plan or a key, and what they did. */

import { call } from './api.js'
import { ask, chooseFrom, h, say, toast, when } from './dom.js'
import { t } from './i18n.js'
import * as live from './live.js'
import { group, nothing, row } from './parts.js'

/** @type {Record<string, string>} */
const STATES = { working: 'Works on it', done: 'Done', stopped: 'Stopped', failed: 'Didn\'t work' }
const APART = 'This works where her programs are kept apart: in a container, as on a server that was set up with the install script, or behind walls on a Linux computer. There such a program gets nothing of yours but the project.'

/** @param {() => boolean} isClosed */
export function codingPage(isClosed) {
  const top = h('div.stack', {}, nothing('Looking…'))
  const signIn = h('div')
  const below = h('div.stack')
  let timer = 0

  /** @param {any} agent @param {boolean} isOn */
  const useKey = async (agent, isOn) => {
    const done = await ask({
      title: agent.name,
      about: h('p', {}, h('span', {}, `You pay ${agent.company} for what it uses. The key is for this agent alone, so make a new one for it.`), ' ', h('a', { href: agent.key.page, target: '_blank', rel: 'noopener noreferrer' }, 'Get a key')),
      fields: [h('div', {}, h('label', { for: 'agent-key' }, agent.hasKey ? 'New key, or empty to remove the one from before' : 'Key'), h('input', { id: 'agent-key', type: 'password', name: 'value', autocomplete: 'off', required: !agent.hasKey }))],
      action: 'Save',
      submit: async (form) => {
        const value = String(form.get('value')).trim()
        await call(value === '' ? '/api/keys/remove' : '/api/keys/save', { name: agent.key.name, value })
        if (value !== '' && !isOn) await call('/api/abilities', { id: 'coding-agents', isOn: true })
      },
    })
    if (done) { toast('Saved'); await refresh() }
  }

  /** @param {any} agent @param {boolean} isOn */
  const begin = async (agent, isOn) => {
    try {
      if (!isOn) await call('/api/abilities', { id: 'coding-agents', isOn: true })
      show(await call('/api/coding/sign-in', { agent: agent.id }))
      signIn.scrollIntoView({ block: 'center' })
    } catch (error) { say(error) }
  }

  /** @param {any} agent */
  const signOut = async (agent) => {
    const isSure = await ask({ title: `Sign out of ${agent.name}?`, about: 'Its sign-in and its copies of your projects go. What it made for you stays.', action: 'Sign out', danger: true, submit: () => call('/api/coding/sign-out', { agent: agent.id }) })
    if (isSure) await refresh()
  }

  /** @param {any} agent @param {boolean} isOn */
  const open = (agent, isOn) => {
    /** @type {any[]} */
    const options = [['edit', agent.hasKey ? 'Change the key or remove it' : 'Use a key and pay by use', () => useKey(agent, isOn)]]
    if (agent.plan !== '') options.unshift(['out', agent.isSignedIn ? 'Sign in again' : `Sign in with your ${agent.plan}`, () => begin(agent, isOn)])
    if (agent.isSignedIn) options.push(['trash', 'Sign out', () => signOut(agent), { danger: true }])
    chooseFrom({ title: agent.name, options })
  }

  /** What the agent's own program says while the owner signs in. */
  const words = h('pre', { dir: 'ltr', role: 'status' })
  const links = h('div.stack')
  const input = h('input', { type: 'text', name: 'words', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', 'aria-label': 'Code or answer', placeholder: 'Code or answer' })
  const answer = h('form.inline', { onsubmit: async (/** @type {Event} */ event) => {
    event.preventDefault()
    const said = input.value
    input.value = ''
    try { show(await call('/api/coding/sign-in/say', { words: said })) } catch (error) { say(error) }
  } }, input, h('button', { type: 'submit' }, 'Send'))
  const how = h('p')
  const heading = h('h2')
  const end = h('button.small', { type: 'button', onclick: async () => { try { show(await call('/api/coding/sign-in/stop', {})) } catch (error) { say(error) } } })
  const card = h('section.group', {}, h('div.label', {}, heading), h('div.card.agent-sign-in', {}, links, words, answer, how, end))

  /** @param {any} view @param {any[]} agents */
  function showSignIn(view, agents) {
    clearTimeout(timer)
    if (view === null) { signIn.replaceChildren(); return }
    const agent = agents.find(({ id }) => id === view.agent)
    const isRunning = view.state === 'running'
    if (!signIn.contains(card)) signIn.replaceChildren(card)
    heading.textContent = t(`Sign in to ${agent?.name ?? view.agent}`)
    // The links stay while somebody reaches for them.
    if (links.dataset.of !== view.links.join(' ')) {
      links.dataset.of = view.links.join(' ')
      links.replaceChildren(...view.links.map((/** @type {string} */ link) => h('a.button', { href: link, target: '_blank', rel: 'noopener noreferrer' }, `Open the page of ${agent?.company ?? ''}`)))
    }
    words.textContent = view.words.trim() || t('It starts. The first time, that takes a minute or two.')
    answer.hidden = !isRunning
    how.textContent = t(isRunning ? 'What you see here comes from the program itself. Your password belongs only on its own page.' : view.state === 'done' ? 'You are signed in.' : 'It ended without a sign-in. Try it again.')
    end.textContent = t(isRunning ? 'Stop' : 'Close')
    if (isRunning) timer = window.setTimeout(() => { if (!isClosed()) void refresh() }, 1500)
  }

  /** @param {any} agent */
  const stateOf = agent => agent.isWorking ? 'It works on something right now.'
    : agent.hasKey ? `With a key. You pay ${agent.company} by use.`
      : agent.isSignedIn ? `With your ${agent.plan}.` : agent.plan === '' ? 'With a key' : `With your ${agent.plan} or a key`

  /** @param {any} job */
  const jobRow = (job) => {
    const about = [h('span', {}, job.agent), h('span', { dir: 'auto' }, job.project), h('span', {}, when(job.startedAt)), ...(job.usd > 0 ? [h('span', {}, `$${job.usd.toFixed(2)}`)] : [])]
    const stop = () => chooseFrom({ title: job.agent, options: [['trash', 'Stop it', async () => { show(await call('/api/coding/stop', { id: job.id })) }, { danger: true }]] })
    return row({
      title: h('span', { dir: 'auto' }, job.task),
      sub: h('small', {}, about.flatMap((part, i) => i === 0 ? [part] : [' · ', part])),
      value: STATES[job.state] ?? job.state,
      ...(job.state === 'working' ? { onclick: stop } : {}),
    })
  }

  /** @param {any} data */
  function show(data) {
    if (isClosed()) return
    top.replaceChildren(
      group('', data.agents.map((/** @type {any} */ agent) => row({
        title: agent.name, sub: stateOf(agent),
        value: agent.isReady ? [h('span.dotted.good'), 'On'] : data.isPossible ? 'Set up' : '',
        ...(data.isPossible ? { onclick: () => open(agent, data.isOn) } : {}),
      })), { note: data.isPossible ? 'Each of them is a program of its maker. It works on a copy of one project, apart from her memory and your keys, and she looks its work over before it counts. Before one gets to see a project for the first time, she asks you.' : APART }),
    )
    showSignIn(data.signIn, data.agents)
    below.replaceChildren(data.jobs.length === 0 ? '' : group('What they did', data.jobs.map(jobRow)))
  }

  async function refresh() {
    try { show(await call('/api/coding')) } catch (error) {
      if (isClosed()) return
      top.replaceChildren(nothing('This needs a connection.'))
      say(error)
    }
  }
  const off = live.on('coding:changed', () => { if (isClosed()) off(); else void refresh() })
  void refresh()
  return [top, signIn, below]
}
