/** Coding agents, such as Claude Code: connecting them with a plan or a key, and what they did. */

import { call } from './api.js'
import { ask, chooseFrom, go, h, say, toast, when } from './dom.js'
import { isZh, t } from './i18n.js'
import * as live from './live.js'
import { group, nothing, row } from './parts.js'

/** @type {Record<string, string>} */
const STATES = { working: 'Works on it', done: 'Done', stopped: 'Stopped', failed: 'Didn\'t work' }
const APART = 'This works where workspace programs are kept apart: in a container, as on a server that was set up with the install script, or behind walls on a Linux computer. There such a program gets nothing of yours but the project.'

/** @param {() => boolean} isClosed */
export function codingPage(isClosed) {
  const top = h('div.stack', {}, nothing('Looking…'))
  const signIn = h('div')
  const below = h('div.stack')
  const receipt = h('div')
  const wanted = new URLSearchParams(location.search).get('job')
  const label = (en, zh) => isZh() ? zh : en
  const openJob = id => `/settings?page=coding&job=${encodeURIComponent(id)}`
  let currentReceipt = ''

  async function showReceipt(id) {
    try {
      const { job } = await call(`/api/coding/receipt?id=${encodeURIComponent(id)}`)
      if (isClosed() || currentReceipt === JSON.stringify(job)) return
      currentReceipt = JSON.stringify(job)
      const preview = h('div')
      const previewButton = h('button.small', { type: 'button', onclick: async () => {
        previewButton.disabled = true
        try {
          const diff = await call('/api/coding/changes', { id: job.id, commit: job.commit })
          preview.replaceChildren(h('pre.as-written', { dir: 'ltr' }, document.createTextNode(diff.text)),
            diff.truncated ? h('p.note', {}, label('Partial preview. See the branch for the full changes.', '这里只显示部分改动，完整内容请查看分支。')) : '')
          previewButton.hidden = true
        } catch (error) { say(error); previewButton.disabled = false }
      } }, label('Preview changes', '预览改动'))
      const origin = job.origin.split(':sub:')[0]
      const goal = /^goal:([^:]+):/.exec(origin)?.[1]
      const back = goal ? `/activity?goal=${encodeURIComponent(goal)}` : `/?chat=${encodeURIComponent(origin)}`
      receipt.replaceChildren(h('section.group', {}, h('div.label', {}, h('h2', {}, label('Coding result', '编程成果'))),
        h('div.card', {}, h('div.fold-body', {},
          h('h3', {}, job.agent, ' · ', STATES[job.state] ?? job.state, ' · ', when(job.endedAt || job.startedAt)),
          h('b', { dir: 'auto' }, job.project), h('p.as-written', { dir: 'auto' }, job.task),
          job.note ? h('p.as-written', { dir: 'auto' }, job.note) : '',
          job.branch ? [h('h3', {}, label('Branch', '分支')), h('code', { dir: 'auto' }, job.branch), job.commit ? h('small', {}, job.commit.slice(0, 12)) : ''] : h('p.note', {}, label('No branch returned', '尚未返回分支')),
          job.changed ? [h('h3', {}, label('Changed files', '文件改动')), h('pre.as-written', { dir: 'ltr' }, document.createTextNode(job.changed))] : '',
          h('p.note', {}, label('Tests have not been independently verified.', '尚未独立核实测试结果。')),
          job.usd ? h('p.note', {}, label('Reported cost ', '报告费用 '), `$${job.usd.toFixed(4)}`) : '',
          h('div.buttons', {}, job.preview ? previewButton : '', h('a', { href: back, data: { nav: '1' } }, goal ? label('Original goal', '原任务') : label('Return to conversation', '回到原对话'))), preview))))
    } catch (error) {
      if (!isClosed()) receipt.replaceChildren(nothing(error instanceof Error ? error.message : String(error)))
    }
  }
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

  /** @type {Record<string, string>} */
  const PLAN_ROUTES = {
    claude: 'claude-plan/sonnet',
    codex: 'codex-plan/default',
    antigravity: 'antigravity-plan/default',
  }

  /** @param {any} agent @param {boolean} isOn */
  const open = (agent, isOn) => {
    /** @type {any[]} */
    const options = [['edit', agent.hasKey ? 'Change the key or remove it' : 'Use a key and pay by use', () => useKey(agent, isOn)]]
    if (agent.plan !== '') options.unshift(['out', agent.isSignedIn ? 'Sign in again' : `Sign in with your ${agent.plan}`, () => begin(agent, isOn)])
    const planRoute = PLAN_ROUTES[agent.id]
    if (agent.isSignedIn && planRoute) {
      options.unshift(['spark', 'Use this plan for Nyx chat ($0 API cost)', async () => {
        toast('Asking…')
        try {
          toast((await call('/api/models/work', { id: 'all', route: planRoute })).words)
        } catch (error) { say(error) }
      }])
    }
    options.push(['globe', 'Network and proxies', () => go(`/settings?page=way-out&coding=${encodeURIComponent(agent.id)}`)])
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
      ...(job.state === 'working' ? { onclick: stop } : { href: openJob(job.id) }),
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
      })), { note: data.isPossible ? 'Each agent works on an isolated copy and can send project content to its provider. Nyx asks before sharing a project with an agent for the first time. Review changes before merging.' : APART }),
    )
    showSignIn(data.signIn, data.agents)
    if (wanted) void showReceipt(wanted)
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
  const projects = h('div')
  void call('/api/developer').then(data => {
    if (isClosed()) return
    projects.replaceChildren(group(label('Nyx Developer','Nyx 开发助手'),[
      row({title:label('Computer and project','电脑和项目'),
        sub:label('Pair Linux here. Allow the repository from the desktop tray, then select Project tasks in the main Bot.',
          '先配对 Linux 电脑，再从电脑托盘选择“授权 Nyx 项目”。回到主对话打开“项目任务”。'),
        onclick:()=>go('/settings?page=computers')}),
      row({title:label('Capabilities','能力开关'),value:data.enabled ? label('On','已开启') : label('Check','检查'),
        sub:label('Computer control and coding agents must both be on. Turning either off stops project tasks. Device permissions also apply.',
          '需开启电脑操作和编程助手。关闭任一项会停止项目任务。设备权限仍然生效。'),
        onclick:()=>go('/settings?page=can')}),
    ], { note:label('Server build ','服务端构建 ')+(data.build === 'local' ? label('local','本地') : data.build)+' · GPT-6.3 Astra · '+label('Medium','中等') }))
  }).catch(()=>undefined)
  return wanted ? [receipt, top, signIn, projects, below] : [top, signIn, projects, below]
}
