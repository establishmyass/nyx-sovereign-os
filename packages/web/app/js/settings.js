/** Settings: one short list, and one level below it. */

import { abilitiesPage } from './abilities.js'
import { call, callPatiently, load } from './api.js'
import { browserScreen, desktopScreen } from './browser.js'
import { codingPage } from './coding.js'
import { computersGroup } from './computers.js'
import { desktopRows } from './desktop.js'
import { alertRows, installRow } from './device.js'
import { ask, buzz, h, hasOwn, icon, say, toast } from './dom.js'
import { face, herName, setLook } from './face.js'
import { firstModelScreen } from './first-model.js'
import { getLangMode, locale, setLangMode, t } from './i18n.js'
import { keysPage } from './keys.js'
import { logPage } from './log.js'
import { loginsPage } from './logins.js'
import { lookPicker } from './look.js'
import { modelPage } from './models.js'
import { group, nothing, page, row, selectRow, switchRow } from './parts.js'
import { permissionsPage } from './permissions.js'
import { keepChats, keepsChats } from './privacy.js'
import { providersPage } from './providers.js'
import { LIVE_PAGE } from './questions.js'
import { backupPage, devicesPage, signInPage, signOut } from './security.js'
import { serverPage } from './server-care.js'
import { vaultPage } from './vault.js'
import { voicePage } from './voice-settings.js'
import { wayOutPage } from './way-out.js'
import { whoPage } from './who.js'

const HOME = 'https://github.com/establishmyass/nyx-sovereign-os'

/** @type {[string, string][]} */
const THEMES = [['', 'Same as device'], ['dark', 'Dark'], ['light', 'Light']]
/** @type {[string, string][]} */
const SIZES = [['small', 'Small'], ['', 'Normal'], ['large', 'Large'], ['huge', 'Very large']]
/** @type {[string, string][]} */
const LANGUAGES = [['auto', 'Same as device'], ['en', 'English'], ['zh', '中文']]

const showHour = (/** @type {number} */ hour) => new Date(2000, 0, 1, hour).toLocaleTimeString(locale(), { hour: 'numeric' })

/** Keep a choice of this device. @param {string} name @param {string} value */
const keep = (name, value) => { if (value === '') localStorage.removeItem(name); else localStorage.setItem(name, value) }
/** @param {'theme' | 'size'} what @param {string} value */
function dress(what, value) {
  keep(`nyx.${what}`, value)
  if (value === '') delete document.documentElement.dataset[what]
  else document.documentElement.dataset[what] = value
}

export function settingsScreen() {
  const wanted = new URLSearchParams(location.search).get('page') ?? ''
  if (wanted === 'custom') return firstModelScreen(true)
  if (wanted === 'browser') return browserScreen()
  if (wanted === 'desktop') return desktopScreen()
  if (wanted === 'computers') {
    const panel = computersGroup()
    const view = page({ title: 'Computers', back: '/settings' }, panel.el)
    return { el: view.el, close: panel.close }
  }
  const known = hasOwn(PAGES, wanted) ? PAGES[wanted] : undefined
  return known === undefined ? index() : below(known)
}

// Remember the last visited row only while this page lives. Never put the
// search text in the URL, history state or persistent device storage.
/** @type {{ id: number, top: number, query: string } | undefined} */
let lastIndex

function index() {
  let closed = false
  const body = h('div.stack')
  const filter = h('input', { type: 'search', placeholder: 'Search settings', 'aria-label': 'Search settings', oninput: narrow })
  let restore = lastIndex?.id === history.state?.settingsIndex ? lastIndex : undefined
  if (restore) filter.value = restore.query
  const empty = h('p.none', { hidden: true, role: 'status' }, 'Nothing found.')
  const shortcuts = h('nav.settings-nav', { 'aria-label': 'Settings' })
  const jump = h('select.settings-jump', { 'aria-label': 'Jump to section', onchange: () => {
    const button = shortcuts.children[jump.selectedIndex - 1]
    jump.selectedIndex = 0
    button?.click()
  } })
  const view = page({ title: 'Settings', back: '/' }, h('div.settings-layout', {}, h('div.settings-index', {}, filter, jump, shortcuts), h('div', {}, body, empty)))
  view.el.addEventListener('click', event => {
    if (!(event.target instanceof Element) || !event.target.closest('a[data-nav]')) return
    lastIndex = { id: (lastIndex?.id ?? 0) + 1, top: view.el.scrollTop, query: filter.value }
    history.replaceState({ ...history.state, settingsIndex: lastIndex.id }, '')
  })
  function markSection() {
    if (!shortcuts.offsetWidth) return
    const groups = [...body.querySelectorAll('section.group')].filter(group => group.querySelector('h2'))
    const top = view.el.getBoundingClientRect().top + view.el.querySelector('.bar').offsetHeight + 12
    const last = view.el.scrollTop > 0 && view.el.scrollHeight - view.el.clientHeight - view.el.scrollTop < 2
    let active = 0
    if (last) {
      active = Math.max(0, groups.length - 1)
    } else {
      for (let i = groups.length - 1; i >= 0; i -= 1) {
        if (groups[i].getBoundingClientRect().top <= top) { active = i; break }
      }
    }
    for (const [i, button] of [...shortcuts.children].entries()) {
      if (i === active) button.setAttribute('aria-current', 'location')
      else button.removeAttribute('aria-current')
    }
  }
  view.el.addEventListener('scroll', markSection, { passive: true })
  function narrow() {
    const term = filter.value.trim().toLowerCase()
    let count = 0
    for (const child of body.children) {
      if (!child.matches('section.group')) {
        child.hidden = term !== ''
        continue
      }
      const all = child.querySelector('h2')?.textContent?.toLowerCase().includes(term)
      let any = false
      for (const item of child.querySelectorAll(':scope > .card > *')) {
        const match = all || item.textContent.toLowerCase().includes(term) || (item.dataset.search ?? '').includes(term)
        item.classList.toggle('filtered-out', !match)
        if (match) any = true
      }
      child.hidden = !any
      if (any) count++
    }
    empty.hidden = count > 0
    jump.hidden = shortcuts.hidden = term !== ''
    markSection()
  }
  view.el.classList.add('settings')
  const install = installRow()
  const alerts = alertRows(() => closed)

  /** @param {any} data */
  function show(data) {
    const { persona, models, policy, quietHours, accounts, connections } = data
    setLook(data.avatar, persona.agentName)
    const custom = policy.some((/** @type {any} */ item) => item.isOwn)
    const mode = [data.approvalMode, custom ? 'Custom rules' : ''].filter(Boolean).map(label => t(label)).join(' · ')
    const count = accounts.length + connections.filter((/** @type {any} */ item) => item.connected).length
    body.replaceChildren(
      h('div.card', {}, h('a.row.person', { href: '/settings?page=her', data: { nav: '1' } }, face(56), h('span.main', {}, h('b', { dir: 'auto' }, persona.agentName), h('small', {}, 'Name, avatar and instructions')), h('span.value', {}, 'Edit'))),
      group('General', [
        alerts.el,
        selectRow({ title: 'Appearance', options: THEMES, value: localStorage.getItem('nyx.theme') ?? '', quiet: true, change: value => dress('theme', value) }),
        selectRow({ title: 'Language', options: LANGUAGES, value: getLangMode(), quiet: true, change: value => setLangMode(/** @type {any} */ (value)) }),
        selectRow({ title: 'Text size', options: SIZES, value: localStorage.getItem('nyx.size') ?? '', quiet: true, change: value => dress('size', value) }),
        switchRow({ title: 'Show suggestions', on: localStorage.getItem('nyx.starters') !== 'off', change: on => keep('nyx.starters', on ? '' : 'off') }),
        'vibrate' in navigator && matchMedia('(pointer: coarse)').matches ? switchRow({ title: 'Haptics', on: localStorage.getItem('nyx.haptics') !== 'off', change: on => keep('nyx.haptics', on ? '' : 'off') }) : '',
        install.el,
        ...desktopRows(),
        row({ title: 'Voice', href: '/settings?page=voice' }),
        row({ title: 'Quiet hours', value: `${showHour(quietHours.startHour)} – ${showHour(quietHours.endHour)}`, href: '/settings?page=quiet' }),
      ]),
      group('Models and usage', [
        row({ title: 'AI model', value: models.thinksWith ? h('span', { dir: 'auto' }, models.thinksWith) : 'No key yet', href: '/settings?page=model' }),
        row({ title: 'Custom API provider', lead: 'plus', sub: 'OpenAI, Anthropic or Gemini APIs on your server or a gateway', href: '/settings?page=custom' }),
        row({ title: 'All providers and models', sub: 'Choose a model by task', href: '/settings?page=providers' }),
        row({ title: 'What works', sub: 'Check your model and connected services', href: '/what-works' }),
      ]),
      group('Apps and tools', [
        row({ title: 'Connections', sub: 'Mail, calendar, chat apps and web search', value: count === 0 ? '' : String(count), href: '/connections' }),
        row({ title: 'Email and calendar', lead: 'mail', href: '/connections?part=email' }),
        row({ title: 'Plugins', lead: 'plugin', href: '/connections?part=plugins' }),
        row({ title: 'Skills', lead: 'book', href: '/connections?part=skills' }),
        row({ title: 'Browser', lead: 'globe', href: LIVE_PAGE }),
        row({ title: 'Website sign-ins', href: '/settings?page=logins' }),
        row({ title: 'Coding agents', sub: 'Claude Code and others, for work on your projects', href: '/settings?page=coding' }),
      ]),
      group('Computers and devices', [
        row({ title: 'Computers', lead: 'devices', sub: 'Pair a computer or start a task', href: '/settings?page=computers' }),
        row({ title: 'Signed-in devices', href: '/settings?page=devices' }),
      ]),
      group('Bots and memory', [
        row({ title: 'Bots', href: '/bots' }),
        row({ title: 'Memory', href: '/memory' }),
        row({ title: 'Import memories', href: '/memory?import=1' }),
        row({ title: 'Capabilities', href: '/settings?page=can' }),
      ]),
      group('Permissions and security', [
        row({ title: 'Privacy center', sub: 'Model privacy', href: '/settings?page=privacy' }),
        switchRow({ title: 'Keep chats offline on this device', sub: 'Turn off to remove local reading copies. Unsent messages stay queued until sent or removed.', on: keepsChats(), change: keepChats }),
        row({ title: 'Permissions', value: mode || 'Review rules', href: '/settings?page=permissions' }),
        row({ title: 'Password and codes', href: '/settings?page=sign-in' }),
        row({ title: 'Cards and profiles', sub: 'Payment cards, shipping addresses and contact info', href: '/settings?page=vault' }),
        row({ title: 'Saved keys', href: '/settings?page=keys' }),
        row({ title: 'Log', sub: 'Actions and approvals', href: '/settings?page=log' }),
      ]),
      group('Server and network', [
        row({ title: 'Server', sub: 'Maintenance and approval devices', href: '/settings?page=server' }),
        row({ title: 'Server address', sub: 'Domain and HTTPS', href: '/settings?page=address' }),
        row({ title: 'Network and proxies', sub: 'Outbound IP and routing rules', href: '/settings?page=way-out' }),
        row({ title: 'Backups', href: '/settings?page=backups' }),
      ]),
      group('Help and about', [
        row({ title: 'Guide', href: `${HOME}/blob/main/docs/guide.md`, out: true }),
        row({ title: 'Report a problem', href: `${HOME}/issues`, out: true }),
        row({ title: 'License', value: 'MIT', href: `${HOME}/blob/main/LICENSE`, out: true }),
      ]),
      group('', [row({ title: 'Sign out', danger: true, onclick: signOut })]),
      h('footer.sign', {}, face(64), h('b', {}, herName()), version),
    )
    const aliases = { '/settings?page=voice': 'tts stt speech voice audio 语音 朗读 听写', '/settings?page=way-out': 'egress ip proxy socks5 出口 代理', '/settings?page=computers': 'pair desktop pc local 电脑 本地 配对', '/connections': 'telegram whatsapp discord slack qq feishu chat apps 飞书', '/settings?page=model': 'deepseek google gemini anthropic openai api key api密钥 模型 供应商', '/settings?page=custom': 'custom api base url endpoint compatible gateway local ollama openai anthropic gemini 自定义 自建 接口 服务商 供应商 网关 本地 地址', '/settings?page=providers': 'deepseek google gemini anthropic openai ollama api routing 模型路由', '/settings?page=vault': 'vault cards credit billing shipping address contact 银行卡 信用卡 地址 联系人 保险箱', '/settings?page=keys': 'vault 保险库 密钥', '/connections?part=skills': 'skills 技能' }
    for (const [path, words] of Object.entries(aliases)) {
      const item = body.querySelector(`a[href="${path}"]`)
      if (item) item.dataset.search = words
    }
    const sections = [...body.querySelectorAll('section.group')]
    const images = /** @type {const} */ (['gear', 'spark', 'plug', 'devices', 'memory', 'shield', 'globe', 'book'])
    shortcuts.replaceChildren(...sections.flatMap((section, index) => {
      const label = section.querySelector('h2')?.textContent
      if (!label) return []
      section.tabIndex = -1
      return [h('button', { type: 'button', onclick: () => { section.focus({ preventScroll: true }); section.scrollIntoView({ block: 'start' }) } }, icon(images[index] ?? 'list'), label)]
    }))
    jump.replaceChildren(h('option', { value: '' }, 'Jump to section'),
      ...[...shortcuts.children].map(button => h('option', {}, button.textContent)))
    narrow()
    if (restore) { view.el.scrollTop = restore.top; restore = undefined }
  }
  const version = h('small')
  void call('/api/health').then((health) => { version.textContent = health.channel === 'developer' ? health.version + ' · Developer ' + health.build : health.version }).catch(() => undefined)
  void load('/api/nyx', (data) => { if (!closed) show(data) }).catch(say)
  return { el: view.el, close() { closed = true; install.close() } }
}

/** @param {{ title: string, about?: string, back?: string, build: (tools: { isClosed: () => boolean, refresh: () => Promise<void> }) => any[] | ((data: any) => any[]) }} options */
function below({ title, about, back = '/settings', build }) {
  let closed = false
  const body = h('div.stack')
  const view = page({ title, back, ...(about === undefined ? {} : { about }) }, body)
  view.el.classList.add('settings')
  const refresh = async () => {
    // The copy from last time would overwrite a field that is being filled in, so only the first one counts.
    let shown = false
    await load('/api/nyx', (data, fresh) => { if (!closed && typeof made === 'function' && (fresh || !shown)) {
      if (shown && document.activeElement instanceof HTMLElement && body.contains(document.activeElement)
        && document.activeElement.matches('input, textarea, select')) {
        return
      }
      shown = true
      const at = view.el.scrollTop
      body.replaceChildren(...made(data))
      view.el.scrollTop = at
    } }).catch(say)
  }
  const made = build({ isClosed: () => closed, refresh })
  if (Array.isArray(made)) body.append(...made)
  else void refresh()
  return { el: view.el, close() { closed = true; dispatchEvent(new Event('nyx:settings-closed')) } }
}

/** @type {Record<string, Parameters<typeof below>[0]>} */
const PAGES = {
  her: { title: 'Profile', build: () => data => whoPage(data) },
  look: { title: 'Avatar', build: () => (data) => {
    const draft = { ...data.avatar }
    const button = h('button.primary.wide', { type: 'button', disabled: true, onclick: async () => {
      button.disabled = true
      try {
        await call('/api/nyx/look', { shape: draft.shape, color: draft.color, accessory: draft.accessory, customImage: draft.customImage })
        setLook(draft)
        buzz()
        toast('Saved')
      } catch (error) { button.disabled = false; say(error) }
    } }, 'Save')
    const picker = lookPicker(draft, () => { button.disabled = false })
    return [picker.preview, picker.shapes, picker.colors, picker.more, h('div.foot', {}, button)]
  } },
  model: { title: 'AI model', about: 'Choose a provider and connect an API key.', build: ({ refresh }) => data => modelPage(data, refresh) },
  permissions: { title: 'Permissions', about: 'Choose which actions require your approval.', build: ({ isClosed }) => permissionsPage(isClosed) },
  can: { title: 'Capabilities', build: ({ isClosed }) => abilitiesPage(isClosed) },
  voice: { title: 'Voice', about: 'For calls, dictation and reading aloud.', build: ({ refresh }) => data => voicePage(data, refresh) },
  quiet: { title: 'Quiet hours', build: ({ refresh }) => ({ quietHours }) => {
    const hours = /** @type {[string, string][]} */ (Array.from({ length: 24 }, (_hour, hour) => [String(hour), showHour(hour)]))
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    let pending = Promise.resolve()
    const save = (/** @type {object} */ patch) => {
      const write = async () => {
        const next = { ...quietHours, ...patch }
        await call('/api/nyx/quiet-hours', next)
        Object.assign(quietHours, next)
      }
      pending = pending.then(write, write)
      return pending
    }
    return [group('', [
      selectRow({ title: 'Start', label: 'Quiet from', options: hours, value: String(quietHours.startHour), change: value => save({ startHour: Number(value) }) }),
      selectRow({ title: 'End', label: 'Quiet until', options: hours, value: String(quietHours.endHour), change: value => save({ endHour: Number(value) }) }),
      row({ title: 'Time zone', value: quietHours.timeZone }),
      quietHours.timeZone === zone ? '' : row({ title: `Use the time zone of this device, ${zone}`, onclick: () => save({ timeZone: zone }).then(refresh, say) }),
    ], { note: 'Defer non-urgent notifications during these hours.' })]
  } },
  coding: { title: 'Coding agents', about: 'Connect external coding tools for project work.', build: ({ isClosed }) => codingPage(isClosed) },
  logins: { title: 'Website sign-ins', build: ({ isClosed }) => loginsPage(isClosed) },
  vault: { title: 'Cards and profiles', about: 'Encrypted payment cards, shipping addresses and contact profiles for autofill.', build: ({ isClosed }) => vaultPage(isClosed) },
  devices: { title: 'Signed-in devices', build: ({ isClosed }) => devicesPage(isClosed) },
  'sign-in': { title: 'Password and codes', build: ({ isClosed }) => signInPage(isClosed) },
  address: { title: 'Server address', about: 'Connect to this server from your phone or computer.', build: ({ isClosed }) => addressPage(isClosed) },
  server: { title: 'Server', about: 'Check server access and authorize changes from this device.', build: ({ isClosed }) => serverPage(isClosed) },
  'way-out': { title: 'Network and proxies', about: 'Route model, workspace and browser traffic independently.', build: ({ isClosed }) => wayOutPage(isClosed) },
  backups: { title: 'Backups', build: ({ isClosed }) => backupPage(isClosed) },
  privacy: { title: 'Privacy center', about: 'Choose where model requests can go and review recent attempts.', build: ({ isClosed }) => providersPage(isClosed, true) },
  providers: { title: 'All providers and models', about: 'Connect a provider and choose a model for each task.', back: '/settings?page=model', build: ({ isClosed }) => providersPage(isClosed) },
  keys: { title: 'Saved keys', about: 'API keys for models, chat apps, plugins and tools.', build: ({ isClosed }) => keysPage(isClosed) },
  log: { title: 'Log', about: 'Review actions, permissions and results.', build: ({ isClosed }) => logPage(isClosed) },
}

/** Where her server answers, for the phone. @param {() => boolean} isClosed */
function addressPage(isClosed) {
  const card = h('div.card')
  const phone = h('div')
  async function show() {
    const data = await call('/api/address').catch(() => undefined)
    if (isClosed()) return
    if (data === undefined) { card.replaceChildren(nothing('This needs a connection.')); return }
    const result = h('small', { role: 'status' }, 'Tries the way that your phone takes.')
    const change = async () => {
      const done = await ask({
        title: 'Server address',
        about: 'The domain needs an A record with your server\'s IP address, and the server needs ports 80 and 443 open. HTTPS certificates are issued automatically. Leave it empty to remove the address.',
        fields: [h('input', { type: 'text', name: 'domain', inputmode: 'url', autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false', placeholder: 'nyx.example.com', value: data.domain, 'aria-label': 'Domain' })],
        action: 'Save',
        submit: form => call('/api/address', { domain: form.get('domain') }),
      })
      if (done) await show()
    }
    const test = async (/** @type {any} */ event) => {
      const button = event.currentTarget
      button.disabled = true
      result.textContent = t('Trying it. The first time takes up to half a minute…')
      try {
        const answer = await callPatiently('/api/address/test', {})
        result.textContent = t(answer.works ? 'It works. Open it on your phone and sign in there.' : answer.reason)
      } catch (error) {
        result.textContent = t(error instanceof Error ? error.message : String(error))
      }
      button.disabled = false
    }
    const about = data.domain !== '' ? 'Your domain' : data.url === '' ? data.canChange ? 'Local access only' : 'Run "nyx setup domain" on the server.' : data.canChange ? `Server URL: ${data.url}` : 'Set on the server'
    card.replaceChildren(
      row({ title: data.domain === '' && (data.canChange || data.url === '') ? 'No domain yet' : data.url, sub: about, ...data.canChange ? { value: data.domain === '' ? 'Set' : 'Change', onclick: change } : {} }),
      data.domain === '' ? '' : row({ title: 'Test the address', sub: result, onclick: test }))
    phone.replaceChildren(data.qr === '' ? '' : group('On your phone', h('div.scan', {}, h('img', { alt: 'Server QR code', src: `data:image/svg+xml,${encodeURIComponent(data.qr)}` }), h('ol.steps', {},
      h('li', {}, 'Scan this with the camera of your phone.'), h('li', {}, 'Sign in with your password and a code from your authenticator app.'), h('li', {}, 'There, open Settings and choose "Install the app". Then turn on the alerts.')))))
  }
  void show()
  return [h('section.group', {}, card), phone]
}
