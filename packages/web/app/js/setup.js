/** Setting her up, one step at a time. Afterwards the same screen shows what works and what is missing. */

import { accountWays } from './accounts.js'
import { call, callPatiently, timeZone } from './api.js'
import { go, h, icon, say, toast, when } from './dom.js'
import { alertRows, installRow, isInstalled } from './device.js'
import { herName } from './face.js'
import { startChat } from './home.js'
import { t } from './i18n.js'
import { bar, group, page, row, selectRow, switchRow } from './parts.js'
import { IDEAS } from './plans.js'
import { pluginsPart } from './plugins.js'
import { skillsPart } from './skills.js'
import { telegramForm } from './telegram.js'

/** @typedef {{ id: string, state: 'works' | 'weak' | 'broken' | 'untried' | 'missing', words: string, at?: number, said?: string }} Step */
/** @typedef {{ data: any, step: Step, show: (step?: Step) => void, mark: (step: Step) => void, reload: () => Promise<void>, isClosed: () => boolean, onClose: (work: () => void) => void }} Tools */

const MARKS = { works: 'good', weak: 'busy', broken: 'bad', untried: '', missing: '' }
/** The steps with something to call. */
const TRIABLE = ['model', 'search', 'accounts', 'telegram', 'phone']
const STATE_WORDS = { works: 'Works', weak: 'Not reliable', broken: 'Doesn\'t work', untried: 'Not tried yet', missing: 'Not set up' }

const link = (/** @type {string} */ href, /** @type {string} */ words) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, words)
const mark = (/** @type {Step} */ step) => h(`span.dotted${MARKS[step.state] === '' ? '' : `.${MARKS[step.state]}`}`)

/** What came out of the last try. @param {Step | undefined} step */
function resultOf(step) {
  if (step === undefined || step.state === 'missing' || step.state === 'untried') return ''
  return h(`div.result.${step.state}`, { role: 'status' }, icon(step.state === 'works' ? 'check' : 'alert'),
    h('div', {}, step.said ? h('p.said', { dir: 'auto' }, `“${step.said}”`) : '', h('p', {}, step.words)))
}

/** A list where one line is chosen. @param {string} label @param {{ id: string, title: string, about: unknown, value?: unknown }[]} options @param {string} chosen @param {(id: string) => void} choose */
function choices(label, options, chosen, choose) {
  const buttons = options.map(option => h('button.row', { type: 'button', role: 'radio', 'aria-checked': String(option.id === chosen), onclick: () => {
    for (const [at, button] of buttons.entries()) button.setAttribute('aria-checked', String(options[at]?.id === option.id))
    choose(option.id)
  } }, h('span.main', {}, h('b', {}, option.title), h('small', {}, option.about)), h('span.value', {}, option.value ?? ''), h('span.pickmark')))
  return h('div.card', { role: 'radiogroup', 'aria-label': label }, buttons)
}

/**
 * The way to a key: where it comes from, the field for it, and the real try.
 * @param {{ name: string, label: string, steps: unknown[], isAddress?: boolean, action: string, busy: string, done: (step: Step) => void }} options
 */
function keyForm({ name, label, steps, isAddress = false, action, busy, done }) {
  const input = h('input', { type: isAddress ? 'text' : 'password', name: 'value', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', placeholder: isAddress ? 'http://192.168.1.20:8888' : 'Paste the key here', 'aria-label': label })
  const button = h('button.primary', { type: 'submit' }, action)
  const words = h('p.trying', { role: 'status' })
  return h('form.key-form', { onsubmit: async (/** @type {Event} */ event) => {
    event.preventDefault()
    button.disabled = true
    words.className = 'trying'
    words.textContent = t(busy)
    try {
      const { step } = await call('/api/setup/key', { name, value: input.value.trim() })
      input.value = ''
      done(step)
    } catch (error) {
      words.className = 'trying bad'
      words.textContent = t(error instanceof Error ? error.message : String(error))
    }
    button.disabled = false
  } }, h('ol.steps', {}, steps.filter(step => step !== '').map(step => h('li', {}, step))), h('div.inline', {}, input, button), words)
}

/** "$0.10", "$1.50", "$12". @param {number} usd */
const money = usd => usd < 0.095 ? `$${Math.max(0.01, usd).toFixed(2)}` : usd < 10 ? `$${(Math.round(usd * 10) / 10).toFixed(2)}` : `$${Math.round(usd)}`

/** @type {{ id: string, title: string, short: string, about: string, build: (tools: Tools) => unknown[], next?: () => Promise<unknown> }[]} */
const STEPS = [
  {
    id: 'you', title: 'First, about you', short: 'You', about: 'What should she call you? You can change it at any time.',
    build({ data: { you } }) {
      const name = h('input', { type: 'text', maxlength: 40, autocomplete: 'given-name', placeholder: 'Your name', 'aria-label': 'What she calls you', value: you.isChosen ? you.ownerTitle : '' })
      this.next = () => call('/api/setup/you', { ownerTitle: name.value })
      return [h('section.group', {}, name)]
    },
  },
  {
    id: 'model', title: 'Give her an AI model', short: 'AI model', about: 'It does the thinking. She uses it with a key from your own account, and you pay the provider only for what she uses.',
    build({ data: { model }, step, show, reload }) {
      const slot = h('div')
      const choose = (/** @type {string} */ id) => {
        const provider = model.providers.find((/** @type {any} */ item) => item.id === id)
        slot.replaceChildren(keyForm({
          name: provider.key, label: `${provider.label} key`, action: 'Try it', busy: `Asking ${provider.label} for a first sentence…`,
          steps: [h('span', {}, 'Open ', link(provider.page, `the page for keys at ${provider.label}`), ' and sign in, or make an account.'), provider.pay, 'Make a new key there, copy it, and paste it here.'],
          done: (made) => { show(made); void reload() },
        }))
      }
      const list = group('', [choices('Providers', model.providers.map((/** @type {any} */ item) => ({ id: item.id, title: item.label, about: item.about, value: `about ${money(item.dayUsd)}` })), '', choose)],
        { note: 'The amount is what a busy day costs with this model, by its price. What you write goes to the provider that you choose.' })
      const isSet = step.state === 'works' || step.state === 'broken' || step.state === 'untried'
      const limit = group('', [selectRow({
        title: 'She stops for the day at', options: [['1', '$1'], ['2', '$2'], ['5', '$5'], ['10', '$10'], ['20', '$20'], ['50', '$50'], ['0', 'No limit']], value: String(model.dailyLimitUsd), change: value => call('/api/nyx/daily-limit', { usd: value }),
      })], { note: 'So that a mistake never gets expensive.' })
      if (!isSet) return [list, slot, limit]
      const label = model.providers.find((/** @type {any} */ item) => item.id === model.provider)?.label ?? model.provider
      const other = h('div.stack', { hidden: true }, list, slot)
      return [
        group('', [row({ title: label, sub: 'The provider that she uses now', value: 'Change', onclick: () => { other.hidden = !other.hidden } })]),
        other, limit,
      ]
    },
  },
  {
    id: 'search', title: 'Let her search the web', short: 'Web search', about: 'For news, prices, opening hours and everything else that changes. It works right away, and with a key of one of these services she can search more.',
    build({ data: { search }, show, reload }) {
      const slot = h('div')
      const choose = (/** @type {string} */ key) => {
        const service = search.find((/** @type {any} */ item) => item.key === key)
        const isAddress = key.endsWith('_URL')
        slot.replaceChildren(keyForm({
          name: key, label: isAddress ? 'Address' : `${service.label} key`, isAddress, action: 'Try it', busy: 'Searching for the weather…',
          steps: isAddress
            ? ['Its settings must allow the format "json".', 'Write its address here, the way that your server reaches it.']
            : [h('span', {}, 'Open ', link(service.page, service.label), ' and make an account.'), 'Copy the key from there, and paste it here.'],
          done: (made) => { show(made); void reload() },
        }))
      }
      return [group('', [choices('Services', search.map((/** @type {any} */ item) => ({ id: item.key, title: item.label, about: item.about, value: item.configured ? 'Saved' : '' })), '', choose)], { note: 'You need none of them to begin with, and only one if you want more.' }), slot]
    },
  },
  {
    id: 'accounts', title: 'Connect your mail and calendar', short: 'Mail and calendar', about: 'Then she can tell you what needs you today, find things, and prepare answers. She sends nothing without your yes, unless you allow it.',
    build({ data: { accounts }, reload }) {
      return [
        accounts.length === 0 ? '' : group('Connected', accounts.map((/** @type {any} */ account) => row({ title: account.address || account.label, lead: account.hasMail ? 'mail' : 'calendar', sub: account.hasMail ? account.hasCalendar ? 'Mail and calendar' : 'Mail' : 'Calendar' }))),
        group(accounts.length === 0 ? 'Where is your mail?' : 'Another account', accountWays(async () => { await reload(); await tryStep('accounts', { patient: false }) }),
          { note: 'She signs in once to see whether it works. The password for apps is stored encrypted on your server.' }),
      ]
    },
  },
  {
    id: 'telegram', title: 'Write to her on Telegram', short: 'Telegram', about: 'She answers there like anyone else you write to, and tells you there when something needs your yes. She answers only you.',
    build({ data: { telegram }, step, show, reload, isClosed }) {
      const form = () => telegramForm({ hasToken: telegram.hasToken, isClosed, done: (made) => { show(made); void reload() } })
      const slot = h('div')
      return step.state !== 'works' ? [form()] : [group('', [row({ title: 'Another bot or account', value: 'Change', onclick: () => { slot.replaceChildren(form()) } })]), slot]
    },
  },
  {
    id: 'more', title: 'Give her more to work with', short: 'Plugins and skills', about: 'Plugins are tools of services that you use. Skills say how a kind of job is done. Take what fits, now or any time later.',
    build({ step, onClose, mark }) {
      const have = [0, 0]
      const parts = [pluginsPart, skillsPart].map((part, index) => part((count) => { have[index] = count; mark({ ...step, state: have.some(Boolean) ? 'works' : 'missing' }) }))
      return parts.map((part) => { onClose(part.close); return part.el })
    },
  },
  {
    id: 'asks', title: 'Before she writes to others', short: 'Writing to others', about: 'This counts for mail, messages, posts and links. You can change it at any time under Settings, Permissions.',
    build({ data: { asks } }) {
      wantsFirst = asks.choice
      return [group('', [choices('Before she writes to others', asks.choices.map((/** @type {any} */ item) => ({ id: item.id, title: item.label, about: item.about })), asks.choice, (id) => { wantsFirst = id })])]
    },
    next: async () => { await call('/api/nyx/outside-steps', { choice: wantsFirst }); await call('/api/setup/pass', { id: 'asks' }) },
  },
  {
    id: 'phone', title: 'Bring her to your phone', short: 'Your phone', about: 'The app opens like any other, and tells you when something needs you.',
    build(tools) {
      const { data: { phone }, isClosed, onClose } = tools
      const isReachable = phone.url.startsWith('https:')
      const isHere = isReachable && location.origin === phone.url
      const isPhone = matchMedia('(pointer: coarse)').matches
      const parts = []
      if (!isReachable || (phone.canChange && phone.domain !== '' && tools.step.state !== 'works')) parts.push(phone.canChange ? domainForm(tools) : group('', [row({ title: 'Her address is set on the server', sub: 'The guide says how.', href: 'https://github.com/establishmyass/nyx-sovereign-os/blob/main/deploy/vps/README.md', out: true })]))
      if (isReachable && !(isHere && isPhone)) {
        parts.push(h('section.group', {}, h('div.card.scan', {}, h('img', { alt: 'QR code with her address', src: `data:image/svg+xml,${encodeURIComponent(phone.qr)}` }), h('div', {},
          h('ol.steps', {}, h('li', {}, 'Scan this with the camera of your phone, or open ', link(phone.url, phone.url.replace('https://', '')), ' there.'), h('li', {}, 'Sign in with your password and a code from your authenticator app.'), h('li', {}, 'There, open Settings and choose "Install the app". Then turn on the alerts.'))))))
      }
      if (isHere && !isInstalled() || isInstalled() || !isReachable) {
        const install = installRow()
        onClose(install.close)
        parts.push(group('This device', [isHere || isInstalled() ? install.el : '', alertRows(isClosed).el], { note: 'An alert comes when something waits for your yes, or when she has finished something.' }))
      }
      return parts
    },
  },
  {
    id: 'first', title: 'Give her something to do', short: 'Her first work', about: 'She works best when some things come by themselves.',
    build({ data, step, reload }) {
      const [, , , prompt = '', time] = IDEAS[0] ?? []
      const has = (/** @type {string} */ id) => data.steps.some((/** @type {Step} */ item) => item.id === id && (item.state === 'works' || item.state === 'weak'))
      const asks = [
        has('accounts') ? 'What needs me today? Look at my calendar and at new mail, and start with what matters most.' : 'I want to get organized. Ask me three short questions about my week, then suggest what you can take off my hands.',
        has('search') ? 'What is on this weekend near me? Ask me where I am if you don\'t know.' : 'Remind me tomorrow at 9 to call the dentist.',
        'What can you do for me with what is connected now?',
      ]
      return [
        group('', [step.state === 'works' ? row({ title: 'She does something by herself already', sub: 'You can change it under Plans.', href: '/plans' }) : switchRow({ title: 'A brief every morning at 7:30', sub: 'Your day, what needs an answer, and what is due', on: false, change: async () => {
          await call('/api/plans/save', { title: t('Morning brief'), prompt, when: time, timeZone: timeZone() })
          toast('She writes the first one tomorrow morning.')
          await reload()
        } })], { note: 'You find it in your chats, and as an alert on your phone.' }),
        h('section.group', {}, h('div.label', {}, h('h2', {}, 'Try her now')), h('div.starters', {}, asks.map(words => h('button', { type: 'button', onclick: async () => { await finish(); startChat(t(words), { send: true }) } }, words)))),
      ]
    },
  },
]

/** What the owner chose, until they go on. */
let wantsFirst = 'ask'
const finish = () => call('/api/setup/finish', {}).catch(() => undefined)
/** Try one step for real. @type {(id: string, options?: { patient?: boolean }) => Promise<Step>} */
let tryStep = async () => { throw new Error('Nothing is open.') }

/** The domain, with everything that has to happen elsewhere. @param {Tools} tools */
function domainForm({ data: { phone }, show, reload }) {
  const input = h('input', { type: 'text', inputmode: 'url', autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false', placeholder: 'nyx.example.com', value: phone.domain, 'aria-label': 'Your domain' })
  const button = h('button.primary', { type: 'submit' }, 'Try it')
  const words = h('p.trying', { role: 'status' })
  const isAt = phone.serverAddress === '' ? h('span', {}, 'There, add an A record. Its name is the first part, like "nyx". Its value is the IP address of your server, which your server\'s provider shows you.')
    : h('span', {}, 'There, add an A record. Its name is the first part, like "nyx". Its value is ', h('b.copy-me', {}, phone.serverAddress), ', the address of your server.')
  return h('section.group', {}, h('div.label', {}, h('h2', {}, 'She needs an address of her own')), h('form.key-form', { onsubmit: async (/** @type {Event} */ event) => {
    event.preventDefault()
    button.disabled = true
    words.className = 'trying'
    words.textContent = t('Trying the way that your phone takes. The first time takes up to half a minute…')
    try {
      await call('/api/address', { domain: input.value })
      const { step } = await callPatiently('/api/setup/check', { id: 'phone' })
      show(step)
      if (step.state === 'works') await reload()
      words.textContent = ''
    } catch (error) {
      words.className = 'trying bad'
      words.textContent = t(error instanceof Error ? error.message : String(error))
    }
    button.disabled = false
  } }, h('ol.steps', {},
    h('li', {}, 'Your phone needs a domain that leads to your server. If you have none, any domain shop sells one for about $10 a year.'),
    h('li', {}, 'Where you got the domain, open its DNS settings.'),
    h('li', {}, isAt),
    h('li', {}, 'Write the whole name here. She gets the certificate by herself.')), h('div.inline', {}, input, button), words))
}

export function setupScreen() {
  const wanted = new URLSearchParams(location.search).get('step')
  return STEPS.some(step => step.id === wanted) ? oneStep(/** @type {string} */ (wanted)) : overview()
}

/** @param {string} id */
function oneStep(id) {
  const at = STEPS.findIndex(step => step.id === id)
  const plan = /** @type {typeof STEPS[number]} */ (STEPS[at])
  const following = STEPS[at + 1]
  let closed = false
  /** @type {(() => void)[]} */
  const closers = []
  const result = h('div')
  const content = h('div.stack')
  const next = h('button.primary.wide', { type: 'button' })
  const later = h('button.small', { type: 'button', onclick: () => leave(false) }, following === undefined ? 'Skip' : 'Later')
  const progress = h('div.progress', { role: 'img', 'aria-label': `Step ${at + 1} of ${STEPS.length}` }, STEPS.map((_step, index) => h(`i${index < at ? '.done' : index === at ? '.now' : ''}`)))
  const el = h('div.scroll.setup', {}, bar({ title: progress, back: '/what-works', right: later }),
    h('div.page', {}, h('div.head', {}, h('h1', {}, plan.title), h('p', {}, plan.about)), result, content, h('div.foot', {}, next)))
  /** @type {any} */
  let data

  /** @param {Step} step */
  const button = (step) => {
    next.textContent = t(following === undefined ? 'Finish' : step.state === 'missing' && plan.next === undefined ? 'Go on without it' : 'Continue')
    later.hidden = plan.next === undefined && following !== undefined
  }
  /** @param {boolean} isDone */
  async function leave(isDone) {
    next.disabled = true
    try {
      if (isDone && plan.next !== undefined) await plan.next()
      else await call('/api/setup/pass', { id })
      if (following === undefined) { await finish(); go('/') } else go(`/what-works?step=${following.id}`)
    } catch (error) {
      say(error)
    }
    next.disabled = false
  }
  next.onclick = () => leave(true)

  /** @param {Step} [step] */
  const show = (step) => { if (closed || step === undefined) return; if (TRIABLE.includes(id)) result.replaceChildren(resultOf(step)); button(step) }
  const reload = async () => {
    const fresh = await call('/api/setup')
    if (closed) return
    const first = data === undefined
    data = fresh
    const step = data.steps.find((/** @type {Step} */ item) => item.id === id)
    // The words of the model or the first page that it found stay until the next try.
    if (first || result.childElementCount === 0) show(step)
    else button(step)
    for (const close of closers.splice(0)) close()
    content.replaceChildren(.../** @type {any[]} */ (plan.build({ data, step, show, mark: button, reload, isClosed: () => closed, onClose: work => closers.push(work) })))
  }
  tryStep = async (which) => {
    result.replaceChildren(h('p.trying', { role: 'status' }, 'Trying it…'))
    const { step } = await call('/api/setup/check', { id: which })
    show(step)
    return step
  }
  void reload().then(async () => {
    const step = data.steps.find((/** @type {Step} */ item) => item.id === id)
    // What is set but untried gets its first real call now, so that the owner doesn't have to ask for it.
    if (step.state === 'untried' && TRIABLE.includes(id)) await tryStep(id)
  }).catch(say)
  return { el, close() { closed = true; for (const close of closers) close() } }
}

/** What works and what is missing, all on one page. */
function overview() {
  let closed = false
  const body = h('div.stack')
  const view = page({ title: 'What works', back: '/' }, body)
  view.el.classList.add('setup')
  /** @type {any} */
  let data
  /** @type {any} */
  let nyx
  let trying = ''

  function show() {
    if (closed || data === undefined) return
    const steps = /** @type {Step[]} */ (data.steps)
    const open = steps.find(step => !data.passed.includes(step.id) && step.state !== 'works' && step.state !== 'weak')
    const isTriable = (/** @type {Step} */ step) => TRIABLE.includes(step.id) && step.state !== 'missing'
    view.heading.textContent = t(data.isFinished ? 'What works' : 'Set her up')
    const apps = (nyx?.connections ?? []).filter((/** @type {any} */ app) => app.connected && app.channel !== 'telegram')
    body.replaceChildren(
      data.isFinished ? '' : h('p.lead', {}, 'Nine short steps, about ten minutes. Leave out what you don\'t need now. It stays here for later.'),
      h('section.group', {}, h('div.card', {}, STEPS.map((plan) => {
        const step = /** @type {Step} */ (steps.find(item => item.id === plan.id))
        const isTrying = trying === step.id
        return row({
          title: plan.short, href: `/what-works?step=${plan.id}`, lead: isTrying ? h('span.dotted.busy') : mark(step),
          sub: isTrying ? 'Trying it…' : h(step.state === 'broken' ? 'small.bad' : 'small', {}, step.words, step.at === undefined || !isTriable(step) ? '' : h('span.tried', {}, ` ${t(`Tried ${when(step.at)}.`)}`)),
          value: ['you', 'more', 'asks', 'first'].includes(plan.id) || step.state === 'untried' ? '' : STATE_WORDS[step.state],
        })
      })), h('p.note', {}, 'Each of them is tried with a real call, not only looked at.')),
      h('div.buttons', {}, data.isFinished ? '' : h('button.primary', { type: 'button', onclick: () => go(`/what-works?step=${(open ?? STEPS[0])?.id}`) }, open?.id === 'you' ? 'Start' : 'Go on'),
        steps.some(isTriable) ? h('button', { type: 'button', disabled: trying !== '', onclick: () => tryAll() }, 'Try everything now') : ''),
      group('More that she can do', [
        row({ title: 'Other chat apps', sub: 'Discord, Slack, WhatsApp, Feishu, QQ and SMS', value: apps.length === 0 ? '' : STATE_WORDS.works, href: '/connections' }),
        row({ title: 'Voice', sub: nyx === undefined || nyx.voice.canListen ? 'Calls, dictation and reading aloud' : 'Your browser turns speech into text. An OpenAI or Gemini key does it better.', href: '/settings?page=voice' }),
        row({ title: 'Her browser', sub: 'For pages that need a click or a sign-in', href: '/settings?page=browser' }),
        row({ title: 'What she may do alone', sub: 'For each kind of step', href: '/settings?page=permissions' }),
      ]),
      data.isFinished ? '' : h('div.center', {}, h('button.small', { type: 'button', onclick: async () => { await finish(); go('/') } }, `Everything is fine, show me ${herName()}`)),
    )
  }
  async function tryAll() {
    for (const { id, state } of data.steps) {
      if (closed || state === 'missing' || !TRIABLE.includes(id)) continue
      trying = id
      show()
      try {
        const { step } = await call('/api/setup/check', { id })
        data.steps = data.steps.map((/** @type {Step} */ item) => item.id === id ? step : item)
      } catch (error) {
        say(error)
      }
    }
    trying = ''
    show()
  }
  void Promise.all([call('/api/setup'), call('/api/nyx')]).then(([setup, all]) => { data = setup; nyx = all; show() }).catch(say)
  return { el: view.el, close() { closed = true } }
}
