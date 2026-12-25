/** Settings: one short list, and one level below it. */

import { OfflineError, act, call, load } from './api.js'
import { desktopRows } from './desktop.js'
import { ask, buzz, h, say, toast } from './dom.js'
import { face, herName, setLook } from './face.js'
import { getLangMode, isZh, locale, setLangMode, t } from './i18n.js'
import { lookPicker } from './look.js'
import { browserSpeechCtor } from './mic.js'
import { modelPage } from './models.js'
import { group, nothing, page, row, selectRow, switchRow, textRow } from './parts.js'
import { backupPage, devicesPage, signInPage, signOut } from './security.js'
import { serverPage } from './server-care.js'
import { SERVER_VOICE, readAloud } from './speaker.js'


const HOME = 'https://github.com/establishmyass/nyx-sovereign-os'

/** @type {[string, string, string][]} */
const CHARACTERS = [
  ['warm-companion', 'Warm companion', 'Close, caring and easy to talk with'],
  ['chief-of-staff', 'Chief of staff', 'Organized, direct and one step ahead'],
  ['hacker-girlfriend', 'Clever partner', 'Playful, technical and on your side'],
  ['shadow-operator', 'Quiet operator', 'Few words, gets things done'],
]
/** @type {[string, string][]} */
const MOODS = [['balanced', 'Balanced'], ['playful', 'Playful'], ['tender', 'Gentle'], ['passionate', 'Lively'], ['focused', 'Focused']]
/** @type {[string, string][]} */
const CLOSENESS = [['1', 'Polite'], ['2', 'Friendly'], ['3', 'Familiar'], ['4', 'Quite close'], ['5', 'Very close']]
/** @type {[string, string][]} */
const THEMES = [['', 'Same as device'], ['dark', 'Dark'], ['light', 'Light']]
/** @type {[string, string][]} */
const SIZES = [['small', 'Small'], ['', 'Normal'], ['large', 'Large'], ['huge', 'Very large']]
/** @type {[string, string][]} */
const LANGUAGES = [['auto', 'Same as device'], ['en', 'English'], ['zh', '中文']]

/** The browser offers the installation once, maybe before this screen is open. @type {any} */
let offer
addEventListener('beforeinstallprompt', (event) => { event.preventDefault(); offer = event; dispatchEvent(new Event('nyx:install')) })
addEventListener('appinstalled', () => { offer = undefined; dispatchEvent(new Event('nyx:install')) })
const isDesktopApp = navigator.userAgent.includes('NyxDesktop')
/** The Android app has settings of its own, for what belongs to the phone. */
const phoneApp = window.nyxAndroid
const isInstalled = () => matchMedia('(display-mode: standalone)').matches || isDesktopApp || phoneApp !== undefined
const canPush = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && !isDesktopApp

const showHour = (/** @type {number} */ hour) => new Date(2000, 0, 1, hour).toLocaleTimeString(locale(), { hour: 'numeric' })

/** Keep a choice of this device. @param {string} name @param {string} value */
const keep = (name, value) => { if (value === '') localStorage.removeItem(name); else localStorage.setItem(name, value) }
/** @param {'theme' | 'size'} what @param {string} value */
function dress(what, value) {
  keep(`nyx.${what}`, value)
  if (value === '') delete document.documentElement.dataset[what]
  else document.documentElement.dataset[what] = value
}

/** Alerts on this device. */
async function pushState() {
  if (!canPush()) return { isOn: false, why: isDesktopApp ? 'The desktop app shows them while it runs.' : 'This browser has none. On an iPhone, add Nyx to the Home Screen first.' }
  const registration = await navigator.serviceWorker.getRegistration()
  const current = await registration?.pushManager.getSubscription()
  if (Notification.permission === 'denied') return { isOn: false, why: 'Blocked in the browser\'s site settings. Allow notifications there first.' }
  return { isOn: Boolean(current), current }
}

/** @param {boolean} on */
async function setPush(on) {
  const { current, why } = await pushState()
  if (why !== undefined) throw new Error(why)
  if (!on) {
    if (current) {
      await fetch(`/api/push/subscribe?endpoint=${encodeURIComponent(current.endpoint)}`, { method: 'DELETE' })
      await current.unsubscribe()
    }
    return
  }
  if (await Notification.requestPermission() !== 'granted') throw new Error('Your browser didn\'t allow alerts.')
  const { publicKey } = await call('/api/push/vapid-public-key')
  const ready = await navigator.serviceWorker.ready
  const subscription = await ready.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey })
  await call('/api/push/subscribe', subscription.toJSON())
  toast('She asks you here when something needs your yes.')
}

export function settingsScreen() {
  const wanted = new URLSearchParams(location.search).get('page') ?? ''
  const known = PAGES[wanted]
  return known === undefined ? index() : below(known)
}

function index() {
  let closed = false
  const body = h('div.stack')
  const view = page({ title: 'Settings', back: '/' }, body)
  view.el.classList.add('settings')
  const install = h('div')
  const alerts = h('div')
  const showInstall = () => {
    install.replaceChildren(isInstalled() ? '' : row({ title: 'Install the app', sub: offer === undefined ? 'Open your browser\'s menu and choose "Install app" or "Add to Home screen".' : 'It gets its own icon and window, and opens without a connection.', ...offer === undefined ? {} : { onclick: () => offer?.prompt() } }))
  }
  const showAlerts = async () => {
    if (phoneApp !== undefined) {
      alerts.replaceChildren(row({ title: 'This app', sub: 'Alerts on this phone, and which server it uses', onclick: () => phoneApp.postMessage('{"do":"settings"}') }))
      return
    }
    const { isOn, why } = await pushState()
    if (closed) return
    alerts.replaceChildren(why === undefined
      ? switchRow({ title: 'Alerts on this device', on: isOn, change: async (on) => { try { await setPush(on) } finally { await showAlerts() } } })
      : row({ title: 'Alerts on this device', sub: why }), isOn ? row({ title: 'Send a test alert', onclick: () => call('/api/push/test', {}).then(({ sent }) => toast(sent === 0 ? 'The alert could not be sent.' : 'An alert is on its way.'), say) }) : '')
  }
  showInstall()
  void showAlerts()

  /** @param {any} data */
  function show(data) {
    const { persona, models, policy, quietHours, accounts, connections } = data
    setLook(data.avatar, persona.agentName)
    const asks = policy.filter((/** @type {any} */ item) => item.choice === 'ask').length
    const provider = models.providers?.find((/** @type {any} */ item) => item.id === models.activeProvider)?.label
    const count = accounts.length + connections.filter((/** @type {any} */ item) => item.connected).length
    body.replaceChildren(
      h('div.card', {}, h('a.row.person', { href: '/settings?page=her', data: { nav: '1' } }, face(56), h('span.main', {}, h('b', { dir: 'auto' }, persona.agentName), h('small', {}, CHARACTERS.find(([id]) => id === persona.archetype)?.[1] ?? '')), h('span.value', {}, 'Edit'))),
      group('General', [
        alerts,
        selectRow({ title: 'Appearance', options: THEMES, value: localStorage.getItem('nyx.theme') ?? '', quiet: true, change: value => dress('theme', value) }),
        selectRow({ title: 'Language', options: LANGUAGES, value: getLangMode(), quiet: true, change: value => setLangMode(/** @type {any} */ (value)) }),
        selectRow({ title: 'Text size', options: SIZES, value: localStorage.getItem('nyx.size') ?? '', quiet: true, change: value => dress('size', value) }),
        'vibrate' in navigator && matchMedia('(pointer: coarse)').matches ? switchRow({ title: 'Haptics', on: localStorage.getItem('nyx.haptics') !== 'off', change: on => keep('nyx.haptics', on ? '' : 'off') }) : '',
        install,
        ...desktopRows(),
      ]),
      group(persona.agentName, [
        row({ title: 'AI model', value: provider ?? 'No key yet', href: '/settings?page=model' }),
        row({ title: 'Permissions', value: asks === 0 ? 'Never asks' : asks === policy.length ? 'Always asks' : 'Asks for some', href: '/settings?page=permissions' }),
        row({ title: 'Voice', href: '/settings?page=voice' }),
        row({ title: 'Quiet hours', value: `${showHour(quietHours.startHour)} – ${showHour(quietHours.endHour)}`, href: '/settings?page=quiet' }),
        row({ title: 'Import memories', href: '/memory?import=1' }),
      ]),
      group('Apps', [
        row({ title: 'Connections', sub: 'Mail, calendar, chat apps and web search', value: count === 0 ? '' : String(count), href: '/connections' }),
        row({ title: 'Her browser', sub: 'See what she sees, and help her there', href: '/settings?page=browser' }),
      ]),
      group('Security', [
        row({ title: 'Signed-in devices', href: '/settings?page=devices' }),
        row({ title: 'Password and codes', href: '/settings?page=sign-in' }),
        row({ title: 'Backups', href: '/settings?page=backups' }),
        row({ title: 'Her address', sub: 'For reaching her from everywhere', href: '/settings?page=address' }),
        row({ title: 'Her server', sub: 'Let her look after it, with your yes', href: '/settings?page=server' }),
      ]),
      group('More', [
        row({ title: 'Advanced', sub: 'Every setting, plugin and log', href: '/cockpit' }),
        row({ title: 'Guide', href: `${HOME}/blob/main/docs/guide.md`, out: true }),
        row({ title: 'Report a problem', href: `${HOME}/issues`, out: true }),
        row({ title: 'License', value: 'MIT', href: `${HOME}/blob/main/LICENSE`, out: true }),
      ]),
      group('', [row({ title: 'Sign out', danger: true, onclick: signOut })]),
      h('footer.sign', {}, face(64), h('b', {}, herName()), version),
    )
    // A real page load, because the advanced view is a page of its own.
    for (const link of body.querySelectorAll('a[href^="/cockpit"]')) delete link.dataset.nav
  }
  const version = h('small')
  void call('/api/health').then((health) => { version.textContent = health.version }).catch(() => undefined)
  void load('/api/nyx', (data) => { if (!closed) show(data) }).catch(say)
  addEventListener('nyx:install', showInstall)
  return { el: view.el, close() { closed = true; removeEventListener('nyx:install', showInstall) } }
}

/** @param {{ title: string, about?: string, build: (tools: { isClosed: () => boolean, refresh: () => Promise<void> }) => any[] | ((data: any) => any[]) }} options */
function below({ title, about, build }) {
  let closed = false
  const body = h('div.stack')
  const view = page({ title, back: '/settings', ...(about === undefined ? {} : { about }) }, body)
  view.el.classList.add('settings')
  const refresh = async () => {
    // The copy from last time would overwrite a field that is being filled in, so only the first one counts.
    let shown = false
    await load('/api/nyx', (data, fresh) => { if (!closed && typeof made === 'function' && (fresh || !shown)) {
      shown = true
      const at = view.el.scrollTop
      body.replaceChildren(...made(data))
      view.el.scrollTop = at
      for (const link of body.querySelectorAll('a[href^="/cockpit"]')) delete link.dataset.nav
    } }).catch(say)
  }
  const made = build({ isClosed: () => closed, refresh })
  if (Array.isArray(made)) body.append(...made)
  else void refresh()
  return { el: view.el, close() { closed = true; dispatchEvent(new Event('nyx:settings-closed')) } }
}

/** @type {Record<string, Parameters<typeof below>[0]>} */
const PAGES = {
  her: { title: 'Who she is', build: () => ({ persona, avatar }) => {
    const save = async (/** @type {object} */ patch) => {
      const { result } = await act('persona.update', patch)
      Object.assign(persona, result)
      setLook(avatar, persona.agentName)
      about.textContent = t(CHARACTERS.find(([id]) => id === persona.archetype)?.[2] ?? '')
    }
    const about = h('p.note', {}, CHARACTERS.find(([id]) => id === persona.archetype)?.[2] ?? '')
    const charter = h('textarea', { id: 'charter', rows: 5, maxlength: 4000, placeholder: 'For example: Keep answers short. Ask before you change my calendar.', 'aria-label': 'What she should always keep in mind', value: persona.customCharter,
      onchange: () => save({ customCharter: charter.value.trim() }).then(() => toast('Saved'), say) })
    return [
      h('div.center', {}, h('a.look', { href: '/settings?page=look', data: { nav: '1' }, 'aria-label': 'Change her look', title: 'Change her look' }, face(104)), h('a.button.small', { href: '/settings?page=look', data: { nav: '1' } }, 'Change her look')),
      group('', [
        textRow({ title: 'Her name', id: 'her-name', value: persona.agentName, change: value => save({ agentName: value }) }),
        textRow({ title: 'She calls you', id: 'your-name', value: persona.ownerTitle, change: value => save({ ownerTitle: value }) }),
      ]),
      h('section.group', {}, h('div.card', {},
        selectRow({ title: 'Character', options: CHARACTERS.map(([id, label]) => [id, label]), value: persona.archetype, change: value => save({ archetype: value }) }),
        selectRow({ title: 'Mood', options: MOODS, value: persona.mood, change: value => save({ mood: value }) }),
        selectRow({ title: 'How close she is with you', options: CLOSENESS, value: String(persona.intimacyLevel), change: value => save({ intimacyLevel: Number(value) }) })), about),
      h('section.group', {}, h('div.label', {}, h('h2', {}, 'What she should always keep in mind')), h('div.card.write-card', {}, charter), h('p.note', {}, 'She reads this before every answer.')),
    ]
  } },
  look: { title: 'Her look', build: () => (data) => {
    const draft = { ...data.avatar }
    const button = h('button.primary.wide', { type: 'button', disabled: true, onclick: async () => {
      button.disabled = true
      try {
        await act('avatar.update', { botId: 'primary', shape: draft.shape, color: draft.color, expression: draft.expression, accessory: draft.accessory, label: draft.label, customImage: draft.customImage })
        setLook(draft)
        buzz()
        toast('Saved')
      } catch (error) { button.disabled = false; say(error) }
    } }, 'Save')
    const picker = lookPicker(draft, () => { button.disabled = false })
    return [picker.preview, picker.animals, picker.moons, picker.more, h('div.foot', {}, button)]
  } },
  model: { title: 'AI model', about: 'She thinks with a model from a provider, using your own key.', build: ({ refresh }) => data => modelPage(data, refresh) },
  permissions: { title: 'Permissions', build: () => ({ policy, outsideSteps }) => {
    const choices = /** @type {[string, string][]} */ ([['allow', 'Always'], ['ask', 'Ask'], ['deny', 'Never']])
    const line = (/** @type {any} */ item) => selectRow({ title: item.label, options: item.isOutside ? [['', 'As above'], ...choices] : choices, value: item.isOutside && !item.isOwn ? '' : item.choice, change: value => call('/api/nyx/policy', { id: item.id, choice: value }) })
    return [
      group('Steps that reach other people', [
        selectRow({ title: 'Mail, messages, posts and links', options: [['ask', 'Ask me first'], ['go', 'Go ahead']], value: outsideSteps, change: value => call('/api/nyx/outside-steps', { choice: value }) }),
        ...policy.filter((/** @type {any} */ item) => item.isOutside).map(line),
      ], { note: 'With "Go ahead" she writes by herself to people whom you named or wrote to before. She still asks before she writes to somebody new after she read a mail or a page, because that text may have named them.' }),
      group('Everything else', policy.filter((/** @type {any} */ item) => !item.isOutside).map(line),
        { note: 'Always: she does it without asking. Ask: she shows you the exact step first. Never: she can\'t do it. A few dangerous commands stay blocked either way.' }),
    ]
  } },
  voice: { title: 'Voice', about: 'For calls, dictation and reading aloud.', build: ({ refresh }) => data => voicePage(data, refresh) },
  quiet: { title: 'Quiet hours', build: ({ refresh }) => ({ quietHours }) => {
    const hours = /** @type {[string, string][]} */ (Array.from({ length: 24 }, (_hour, hour) => [String(hour), showHour(hour)]))
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const save = (/** @type {object} */ patch) => {
      Object.assign(quietHours, patch, { timeZone: zone })
      return call('/api/nyx/quiet-hours', quietHours)
    }
    return [group('', [
      selectRow({ title: 'From', label: 'Quiet from', options: hours, value: String(quietHours.startHour), change: value => save({ startHour: Number(value) }) }),
      selectRow({ title: 'Until', label: 'Quiet until', options: hours, value: String(quietHours.endHour), change: value => save({ endHour: Number(value) }) }),
      row({ title: 'Time zone', value: quietHours.timeZone }),
      quietHours.timeZone === zone ? '' : row({ title: `Use the time zone of this device, ${zone}`, onclick: () => save({}).then(refresh, say) }),
    ], { note: 'She keeps alerts for later, unless something is urgent or waits for your answer.' })]
  } },
  browser: { title: 'Her browser', build: ({ isClosed }) => browserPage(isClosed) },
  devices: { title: 'Signed-in devices', build: ({ isClosed }) => devicesPage(isClosed) },
  'sign-in': { title: 'Password and codes', build: ({ isClosed }) => signInPage(isClosed) },
  address: { title: 'Her address', about: 'With a domain of your own you reach her from everywhere, and can install the app on Android.', build: ({ isClosed }) => addressPage(isClosed) },
  server: { title: 'Her server', about: 'She runs locked in, away from the rest of your server. If you want, she can look after it too.', build: ({ isClosed }) => serverPage(isClosed) },
  backups: { title: 'Backups', build: ({ isClosed }) => backupPage(isClosed) },
}

/** @param {any} data @param {() => unknown} refresh */
function voicePage({ voice, persona }, refresh) {
  const hasOwn = browserSpeechCtor() !== undefined
  const slot = h('div')
  const fill = () => {
    const language = isZh() ? 'zh' : navigator.language.slice(0, 2)
    const found = 'speechSynthesis' in window ? [...speechSynthesis.getVoices()].sort((a, b) => Number(b.lang.startsWith(language)) - Number(a.lang.startsWith(language)) || a.name.localeCompare(b.name)) : []
    slot.replaceChildren(selectRow({ title: 'Voice', options: [['', 'This device\'s own voice'], ...voice.canSpeak ? [/** @type {[string, string]} */ ([SERVER_VOICE, 'The voice from your server'])] : [], ...found.map(item => /** @type {[string, string]} */ ([item.voiceURI, `${item.name} (${item.lang})`]))], value: localStorage.getItem('nyx.voice') ?? '', change: value => keep('nyx.voice', value) }))
  }
  fill()
  if ('speechSynthesis' in window) speechSynthesis.addEventListener('voiceschanged', fill)
  addEventListener('nyx:settings-closed', () => { if ('speechSynthesis' in window) speechSynthesis.removeEventListener('voiceschanged', fill) }, { once: true })
  const edit = async () => {
    const done = await ask({
      title: 'Your own speech server',
      about: 'With programs such as whisper.cpp and Kokoro on a computer of yours that Nyx can reach, no recording goes to a provider. Any server with OpenAI\'s speech addresses works. Leave a field empty to use the key you saved.',
      fields: [
        h('div', {}, h('label', { for: 'listen-url' }, 'Turns speech into text'), h('input', { id: 'listen-url', type: 'text', name: 'listenUrl', inputmode: 'url', placeholder: 'http://192.168.1.20:8080/v1', value: voice.listenUrl })),
        h('div', {}, h('label', { for: 'speak-url' }, 'Makes her voice'), h('input', { id: 'speak-url', type: 'text', name: 'speakUrl', inputmode: 'url', placeholder: 'http://192.168.1.20:8880/v1', value: voice.speakUrl })),
      ],
      action: 'Save',
      submit: form => call('/api/nyx/voice', { listenUrl: form.get('listenUrl'), speakUrl: form.get('speakUrl') }),
    })
    if (done) await refresh()
  }
  return [
    group('How she sounds', [slot,
      selectRow({ title: 'Speed', options: [['0.85', 'Slow'], ['1', 'Normal'], ['1.2', 'Fast'], ['1.45', 'Very fast']], value: localStorage.getItem('nyx.rate') ?? '1', change: value => keep('nyx.rate', value) }),
      row({ title: 'Hear it', onclick: () => readAloud(t(`Hi, I'm ${persona.agentName}. This is how I sound.`), toast) }),
    ], { note: 'The voice and its speed count for this device only.' }),
    group('How she understands you', [row({ title: voice.listenUrl ? 'Your own speech server' : voice.canListen ? 'Your AI provider' : hasOwn ? 'This browser' : 'Not set up', value: voice.canListen || hasOwn ? h('span.dotted.good') : '' }), row({ title: 'Use a speech server of your own', onclick: edit })],
      { note: voice.listenUrl ? 'Your recordings stay on your own computers.' : voice.canListen ? 'The provider whose key you saved. Your recordings go there.' : hasOwn ? 'Your browser turns speech into text, and its maker may hear it. An OpenAI or Gemini key, or a speech server of your own, changes that.' : 'Needs an OpenAI or Gemini key, or your own speech server. DeepSeek can\'t do it.' }),
  ]
}

/** Where her server answers, for the phone. @param {() => boolean} isClosed */
function addressPage(isClosed) {
  const card = h('div.card')
  async function show() {
    const data = await call('/api/address').catch(() => undefined)
    if (isClosed()) return
    if (data === undefined) { card.replaceChildren(nothing('This needs a connection.')); return }
    const result = h('small', { role: 'status' }, 'Tries the way that your phone takes.')
    const change = async () => {
      const done = await ask({
        title: 'Her address',
        about: 'The domain needs an A record with your server\'s IP address, and the server needs ports 80 and 443 open. Nyx then gets the certificate by herself. Leave it empty to remove the address.',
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
        // Right after the domain changed, the server opens her ports, and then the connection breaks off for a moment.
        const again = (/** @type {unknown} */ error) => {
          if (!(error instanceof OfflineError)) throw error
          return new Promise((done) => { setTimeout(done, 4000) }).then(() => call('/api/address/test', {}))
        }
        const answer = await call('/api/address/test', {}).catch(again).catch(again)
        result.textContent = t(answer.works ? 'It works. Open it on your phone and sign in there.' : answer.reason)
      } catch (error) {
        result.textContent = t(error instanceof Error ? error.message : String(error))
      }
      button.disabled = false
    }
    const about = data.domain !== '' ? 'Your domain' : data.url === '' ? 'Set on the server' : data.canChange ? `You reach her at ${data.url}` : 'Set on the server'
    card.replaceChildren(
      row({ title: data.domain === '' && (data.canChange || data.url === '') ? 'No domain yet' : data.url, sub: about, ...data.canChange ? { value: data.domain === '' ? 'Set' : 'Change', onclick: change } : {} }),
      data.domain === '' ? '' : row({ title: 'Test the address', sub: result, onclick: test }))
  }
  void show()
  return [h('section.group', {}, card)]
}

/** What her own browser shows, for looking and for helping. @param {() => boolean} isClosed */
function browserPage(isClosed) {
  const picture = h('img', { alt: 'What her browser shows', hidden: true })
  const words = h('p.none', {}, 'Looking…')
  const frame = h('div.card.live', { tabindex: 0, 'aria-label': 'Her browser' }, picture, words)
  const address = h('input', { type: 'text', inputmode: 'url', placeholder: 'Go to an address', 'aria-label': 'Go to an address', autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false' })
  let size = { width: 1280, height: 800 }
  let isBusy = false
  /** @param {object} input */
  const send = async (input) => { try { await call('/api/browser/input', input); await look() } catch (error) { say(error) } }
  async function look() {
    if (isBusy) return
    isBusy = true
    try {
      const shot = await call('/api/browser/frame?format=jpeg')
      size = { width: shot.width ?? size.width, height: shot.height ?? size.height }
      picture.src = `data:${shot.mimeType ?? 'image/jpeg'};base64,${shot.dataBase64}`
      picture.hidden = false
      controls.hidden = false
      words.hidden = true
    } catch {
      picture.hidden = true
      controls.hidden = true
      words.hidden = false
      words.textContent = t('Her browser isn\'t running. It needs a server with at least 4 GB of memory.')
    }
    isBusy = false
  }
  picture.addEventListener('click', (/** @type {MouseEvent} */ event) => {
    const box = picture.getBoundingClientRect()
    void send({ kind: 'click', x: Math.round((event.clientX - box.left) / box.width * size.width), y: Math.round((event.clientY - box.top) / box.height * size.height) })
    frame.focus()
  })
  frame.addEventListener('wheel', (/** @type {WheelEvent} */ event) => { if (!picture.hidden) { event.preventDefault(); void send({ kind: 'wheel', x: size.width / 2, y: size.height / 2, deltaY: event.deltaY }) } }, { passive: false })
  const type = h('input', { type: 'text', placeholder: 'Write something there', 'aria-label': 'Write something there', autocomplete: 'off' })
  const each = async () => { while (!isClosed()) { if (document.visibilityState === 'visible') await look(); await new Promise(resolve => { setTimeout(resolve, 1500) }) } }
  void each()
  const key = (/** @type {string} */ name, /** @type {object} */ input) => h('button.small', { type: 'button', onclick: () => send(input) }, name)
  const controls = h('div.stack', { hidden: true },
    h('form.inline', { onsubmit: (/** @type {Event} */ event) => { event.preventDefault(); const url = address.value.trim(); if (url !== '') void send({ kind: 'navigate', url: /^https?:/.test(url) ? url : `https://${url}` }) } }, address, h('button', { type: 'submit' }, 'Go')),
    h('form.inline', { onsubmit: async (/** @type {Event} */ event) => { event.preventDefault(); if (type.value !== '') { const text = type.value; type.value = ''; await send({ kind: 'text', text }) } } }, type, h('button', { type: 'submit' }, 'Write')),
    h('div.buttons', {}, key('Back', { kind: 'navigate', navAction: 'back' }), key('Reload', { kind: 'navigate', navAction: 'reload' }), key('Enter', { kind: 'key', key: 'Enter' }), key('Delete', { kind: 'key', key: 'Backspace' }), key('Tab', { kind: 'key', key: 'Tab' }), key('Up', { kind: 'wheel', x: 640, y: 400, deltaY: -500 }), key('Down', { kind: 'wheel', x: 640, y: 400, deltaY: 500 })))
  return [h('section.group', {}, frame, h('p.note', {}, 'When a page needs you, like for a sign-in, do it here and tell her to go on.')), controls]
}

