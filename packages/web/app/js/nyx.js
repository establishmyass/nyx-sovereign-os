/** The Nyx screen: who she is, what she may do, what she remembers and how she thinks. */

import { accountsSection } from './accounts.js'
import { OfflineError, act, call, load } from './api.js'
import { crewSections } from './crew.js'
import { ask, h, icon, iconButton, toast } from './dom.js'
import { face, setLook } from './face.js'
import { AV_ACCS, AV_EXPRS, AV_PALETTES, AV_SHAPES } from './face-drawing.js'
import { t } from './i18n.js'
import { browserSpeechCtor } from './mic.js'
import { SERVER_VOICE, readAloud } from './speaker.js'

const CHARACTERS = [
  ['warm-companion', 'Warm companion', 'Close, caring and easy to talk with'],
  ['chief-of-staff', 'Chief of staff', 'Organized, direct and one step ahead'],
  ['hacker-girlfriend', 'Clever partner', 'Playful, technical and on your side'],
  ['shadow-operator', 'Quiet operator', 'Few words, gets things done'],
]
const MOODS = [['balanced', 'Balanced'], ['playful', 'Playful'], ['tender', 'Gentle'], ['passionate', 'Lively'], ['focused', 'Focused']]
const CLOSENESS = [[1, 'Polite'], [2, 'Friendly'], [3, 'Familiar'], [4, 'Close'], [5, 'Very close']]
const SHAPES = /** @type {Record<string, string>} */ ({ neko: 'Cat ears', pebble: 'Pebble', squircle: 'Rounded square', circle: 'Round', cloud: 'Cloud', crystal: 'Crystal', droplet: 'Drop', capsule: 'Capsule', shield: 'Shield', starblob: 'Star', arch: 'Arch', hexagon: 'Hexagon' })
const EXPRESSIONS = /** @type {Record<string, string>} */ ({ curious: 'Curious', happy: 'Happy', attentive: 'Attentive', wink: 'Wink', excited: 'Excited', proud: 'Proud', focused: 'Focused', shy: 'Shy', surprised: 'Surprised', mischievous: 'Mischievous', sleepy: 'Sleepy', cool: 'Cool' })
const COLORS = /** @type {Record<string, string>} */ ({ 'obsidian-gold': 'Night and gold', sakura: 'Pink', arctic: 'Ice blue', jade: 'Jade', amber: 'Amber', crimson: 'Red', porcelain: 'White', mint: 'Mint', titanium: 'Gray', mocha: 'Brown', starlight: 'Gold', ink: 'Black' })
const EXTRAS = /** @type {Record<string, string>} */ ({ crescent: 'Moon clip', none: 'Nothing', headphones: 'Headphones', halo: 'Halo', visor: 'Visor', crown: 'Crown', sprout: 'Sprout', antenna: 'Antenna' })
const KINDS = /** @type {Record<string, string>} */ ({ identity: 'About you', preference: 'What you like', goal: 'Goal', relationship: 'People', project: 'Project', routine: 'Routine', episodic: 'What happened', knowledge: 'Good to know' })
const PLACES = /** @type {Record<string, string>} */ ({ telegram: 'Telegram', discord: 'Discord', slack: 'Slack', whatsapp: 'WhatsApp', feishu: 'Feishu' })

const say = (/** @type {unknown} */ error) => toast(error instanceof Error ? error.message : String(error))

/**
 * Buttons of which one is chosen.
 * @param {string} label @param {[any, string][]} options @param {any} current @param {(value: any) => Promise<unknown> | unknown} choose
 */
function choice(label, options, current, choose) {
  const buttons = options.map(([value, name]) => h('button', {
    type: 'button',
    'aria-pressed': String(value === current),
    onclick: async (/** @type {any} */ event) => {
      if (event.currentTarget.getAttribute('aria-pressed') === 'true') return
      const before = buttons.map(button => button.getAttribute('aria-pressed'))
      for (const button of buttons) button.setAttribute('aria-pressed', String(button === event.currentTarget))
      try {
        await choose(value)
      } catch (error) {
        buttons.forEach((button, index) => button.setAttribute('aria-pressed', before[index]))
        say(error)
      }
    },
  }, name))
  return h('div.choice', { role: 'group', 'aria-label': label }, buttons)
}

/** @param {string} label @param {[any, string][]} options @param {any} current @param {(value: string) => Promise<unknown>} choose */
function select(label, options, current, choose) {
  const el = h('select', { 'aria-label': label, onchange: () => choose(el.value).then(() => toast('Saved'), say) },
    options.map(([value, name]) => h('option', { value, selected: value === current }, name)))
  return el
}

export function nyxScreen() {
  let closed = false
  const crew = crewSections((path) => { const link = h('a', { href: path, data: { nav: '1' }, hidden: true }); el.append(link); link.click() })
  const body = h('div.page', {}, h('header', {}, h('h1', {}, 'Nyx')))
  const el = h('div.scroll', {}, body)

  /** @param {any} data */
  function show(data) {
    const { persona } = data
    setLook(data.avatar, persona.agentName)
    const name = h('h1', {}, persona.agentName)
    const about = h('p')
    const describe = () => { about.textContent = t(CHARACTERS.find(([id]) => id === persona.archetype)?.[2] ?? '') }
    describe()
    const save = async (/** @type {object} */ patch) => {
      const { result } = await act('persona.update', patch)
      Object.assign(persona, result)
      setLook(data.avatar, persona.agentName)
      name.textContent = persona.agentName
      describe()
    }
    /** Saves when the owner leaves the field. @param {string} key @param {any} input */
    const field = (key, input) => {
      input.addEventListener('change', () => save({ [key]: input.value.trim() }).then(() => toast('Saved'), say))
      return input
    }

    body.replaceChildren(
      h('header.hero', {}, face(96), h('div', {}, name, about, h('button.small', { type: 'button', onclick: () => faceStudio(data) }, 'Change her face'))),

      h('section', {}, h('h2', {}, 'Who she is'), h('div.card', {},
        h('div.field.two', {},
          h('div', {}, h('label', { for: 'her-name' }, 'Her name'), field('agentName', h('input', { id: 'her-name', type: 'text', maxlength: 40, value: persona.agentName }))),
          h('div', {}, h('label', { for: 'your-name' }, 'She calls you'), field('ownerTitle', h('input', { id: 'your-name', type: 'text', maxlength: 40, value: persona.ownerTitle })))),
        h('div.field.two', {},
          h('div', {}, h('label', {}, 'Character'), select('Character', CHARACTERS.map(([id, label]) => [id, label ?? '']), persona.archetype, value => save({ archetype: value }))),
          h('div', {}, h('label', {}, 'Mood'), select('Mood', /** @type {any} */ (MOODS), persona.mood, value => save({ mood: value })))),
        h('div.field', {}, h('label', {}, 'How close she is with you'), select('How close she is with you', /** @type {any} */ (CLOSENESS), persona.intimacyLevel, value => save({ intimacyLevel: Number(value) }))),
        h('div.field', {}, h('label', { for: 'charter' }, 'What she should always keep in mind'),
          field('customCharter', h('textarea', { id: 'charter', rows: 4, maxlength: 4000, placeholder: 'For example: Keep answers short. Ask before you change my calendar.', value: persona.customCharter })),
          h('small', {}, 'She reads this before every answer.')))),

      ...crew.sections,

      h('section', {}, h('h2', {}, 'What she may do'), h('p.about', {}, 'Always: she does it without asking. Ask: she shows you the exact step first. Never: she can\'t do it. A few dangerous commands stay blocked either way.'),
        h('div.card', {}, data.policy.map((/** @type {any} */ group) => h('div.item.stack', {}, h('div.main', {}, group.label),
          choice(group.label, [['allow', 'Always'], ['ask', 'Ask'], ['deny', 'Never']], group.choice, value => call('/api/nyx/policy', { id: group.id, choice: value })))))),

      accountsSection(data, refresh),
      memorySection(data),
      modelSection(data),
      searchSection(data),
      voiceSection(data),
      quietSection(data),

      h('section', {}, h('h2', {}, 'Other apps'), h('p.about', {}, 'In these apps she answers only the accounts that you allow.'),
        h('div.card', {}, data.connections.map((/** @type {any} */ item) => h('div.item', {}, h(`span.dotted${item.connected ? item.allowedCount > 0 ? '.good' : '.bad' : ''}`),
          h('div.main', {}, h('b', {}, PLACES[item.channel] ?? item.channel), h('small', {}, !item.connected ? 'Not connected' : item.allowedCount === 0 ? 'Connected, but she answers nobody yet. Add your account.' : `Connected. ${item.allowedCount} ${item.allowedCount === 1 ? 'account' : 'accounts'} allowed.`))))),
        data.turnedAway.length === 0 ? '' : h('div.card', {}, data.turnedAway.slice(0, 5).map((/** @type {any} */ item) => h('div.item', {}, h('div.main', {}, h('b', {}, item.senderName || item.senderId), h('small', {}, `Wrote on ${PLACES[item.channel] ?? item.channel} and got no answer. Account ${item.senderId}`)))))),

      h('section', {}, h('h2', {}, 'More'), h('div.card', {},
        h('a.item', { href: '/cockpit' }, h('div.main', {}, h('b', {}, 'Advanced view'), h('small', {}, 'Every setting, plugin, connection and log')), icon('arrow')))),
    )
  }

  /** @param {any} data */
  function memorySection(data) {
    const list = h('div.card')
    const search = h('input', { type: 'search', placeholder: 'Search her memory', 'aria-label': 'Search her memory' })
    let count = 0
    let shown = 8
    /** @type {any[]} */
    let memories = []
    const draw = () => {
      list.replaceChildren(...memories.slice(0, shown).map(memory => h('div.item', {}, h('div.main', {}, memory.content, h('small', {}, [KINDS[memory.category] ?? memory.category, memory.pinned ? 'Always in mind' : ''].filter(Boolean).join(' · '))),
        iconButton('edit', 'Change this memory', () => { void edit(memory) }),
        iconButton('trash', 'Forget this', async () => {
          const done = await ask({ title: 'Forget this?', about: memory.content, action: 'Forget', danger: true, submit: () => call('/api/memories/forget', { id: memory.id }) })
          if (done) await read()
        }))))
      if (memories.length === 0) list.append(h('p.none', {}, search.value === '' ? 'She hasn\'t learned anything yet.' : 'Nothing found.'))
      if (memories.length > shown) list.append(h('div.item', {}, h('button.plain', { type: 'button', onclick: () => { shown += 30; draw() } }, 'Show more')))
    }
    const read = async () => {
      const mine = count += 1
      try {
        await load(`/api/memories?q=${encodeURIComponent(search.value.trim())}`, (next) => {
          if (closed || mine !== count) return
          memories = next.memories
          draw()
        })
      } catch (error) {
        if (!(error instanceof OfflineError)) say(error)
      }
    }
    const edit = async (/** @type {any} */ memory) => {
      const done = await ask({
        title: memory === undefined ? 'Teach her something' : 'Change this memory',
        fields: [
          h('textarea', { name: 'content', rows: 4, maxlength: 2000, required: true, 'aria-label': 'What she should remember', value: memory?.content ?? '' }),
          h('select', { name: 'category', 'aria-label': 'Kind' }, Object.entries(KINDS).map(([id, label]) => h('option', { value: id, selected: id === (memory?.category ?? 'preference') }, label))),
          h('label.check', {}, h('input', { type: 'checkbox', name: 'pinned', checked: memory?.pinned === true }), ' Always keep it in mind'),
        ],
        action: 'Save',
        submit: form => call('/api/memories/save', { id: memory?.id, key: memory?.key, content: form.get('content'), category: form.get('category'), pinned: form.get('pinned') === 'on' }),
      })
      if (done) await read()
    }
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer
    search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(read, 200) })
    void read()
    return h('section', {}, h('h2', {}, 'What she remembers'), data.memoryCount > 8 ? search : '', list, h('div', {}, h('button', { type: 'button', onclick: () => edit(undefined) }, 'Teach her something')))
  }

  /** @param {any} data */
  function modelSection({ models }) {
    const result = h('small', { role: 'status' })
    const providers = /** @type {{ id: string, label: string }[]} */ (models.providers ?? [])
    const activeProvider = models.activeProvider ?? 'deepseek'
    const activeLabel = providers.find(item => item.id === activeProvider)?.label ?? (activeProvider === 'deepseek' ? 'DeepSeek' : activeProvider)
    const planSignIn = models.planSignIn ?? { enabled: false, keys: [] }

    async function copilotLogin() {
      let isOpen = true
      const state = h('p', { role: 'status' }, t('Waiting for GitHub…'))
      /** @type {any} */
      let start
      try {
        const res = await call('/api/models/manage', { action: 'oauth.copilotStart' })
        start = res.result
      } catch (error) {
        say(error)
        return
      }
      const done = ask({
        title: 'Sign in with GitHub Copilot',
        about: h('div', {},
          h('p', {}, 'Open ', h('a', { href: start.verificationUri, target: '_blank', rel: 'noopener noreferrer' }, start.verificationUri), ' and enter:'),
          h('p.big-code', {}, start.userCode),
          state),
        action: 'Close',
        cancel: null,
        submit: () => undefined,
      }).then(() => { isOpen = false })
      const poll = async () => {
        const waitMs = Math.max(2000, Number(start.intervalSec ?? 5) * 1000)
        while (isOpen) {
          await new Promise((resolve) => { setTimeout(resolve, waitMs) })
          if (!isOpen) return
          const res = await call('/api/models/manage', { action: 'oauth.copilotPoll', deviceCode: start.deviceCode })
          if (res.result?.status === 'ok') {
            state.textContent = t('Signed in.')
            await refresh()
            return
          }
          if (res.result?.status === 'error') {
            state.textContent = t(res.result.error ?? 'Failed')
            return
          }
        }
      }
      poll().catch((error) => { state.textContent = t(error instanceof Error ? error.message : String(error)) })
      await done
    }

    return h('section', { id: 'ai-model' }, h('h2', {}, 'AI model'), h('p.about', {}, 'She thinks with a model from a provider, using your own key. What you write goes to that provider.'), h('div.card', {},
      providers.length > 1 ? h('div.item.stack', {}, h('div.main', {}, h('b', {}, 'Provider')),
        select('Provider', providers.map(item => [item.id, item.label]), activeProvider, async (value) => { await call('/api/nyx/model', { provider: value }); await refresh() })) : '',
      h('div.item.stack', {}, h('div.main', {}, h('b', {}, 'How she thinks'), h('small', {}, models.choice === 'custom' ? 'Set in the advanced view' : 'Fast is the cheapest. Mixed uses the stronger model for research and design. Best uses it for everything and costs more.')),
        choice('How she thinks', [['fast', 'Fast'], ['mixed', 'Mixed'], ['best', 'Best']], models.choice, value => call('/api/nyx/model', { choice: value, provider: activeProvider }))),
      models.keys.map((/** @type {any} */ key) => h('div.item', {}, h(`span.dotted${key.configured ? '.good' : ''}`), h('div.main', {}, h('b', {}, key.label), h('small', {}, key.configured ? 'Key saved' : 'No key')),
        h('button.small', { type: 'button', onclick: () => editKey(key) }, key.configured ? 'Change' : 'Add key'))),
      h('div.item.stack', {}, h('div.main', {}, h('b', {}, 'Plan sign-in (OAuth)'), h('small', {}, 'Use personal subscriptions like Claude Max, ChatGPT Pro, Gemini Ultra or GitHub Copilot. Some providers restrict third-party apps; check their terms first.')),
        choice('Plan sign-in (OAuth)', [[false, 'Off'], [true, 'On']], Boolean(planSignIn.enabled), async (value) => { await call('/api/nyx/plan-sign-in', { enabled: value }); await refresh() })),
      planSignIn.enabled ? planSignIn.keys.map((/** @type {any} */ key) => h('div.item', {}, h(`span.dotted${key.configured ? '.good' : ''}`), h('div.main', {}, h('b', {}, key.label), h('small', {}, key.configured ? 'Token saved' : 'No token')),
        key.name === 'COPILOT_GITHUB_TOKEN' ? h('button.small', { type: 'button', onclick: () => { void copilotLogin() } }, 'Sign in') : '',
        h('button.small', { type: 'button', onclick: () => editKey(key) }, key.configured ? 'Change' : 'Add token'))) : '',
      h('div.item', {}, h('div.main', {}, h('b', {}, 'Daily limit'), h('small', {}, models.dailyLimitUsd > 0 ? `She stops using paid models at $${models.dailyLimitUsd.toFixed(2)} a day.` : 'None. She can spend as much as the work takes.')),
        h('button.small', { type: 'button', onclick: () => editLimit(models.dailyLimitUsd) }, 'Change')),
      h('div.item', {}, h('div.main', {}, h('b', {}, 'Test the connection'), result),
        h('button.small', {
          type: 'button',
          onclick: async (/** @type {any} */ event) => {
            const button = event.currentTarget
            button.disabled = true
            result.textContent = t(`Asking ${activeLabel}…`)
            try {
              const answer = await call('/api/nyx/test-model', { provider: activeProvider })
              result.textContent = t(answer.works ? `${activeLabel} answers, and your key works.` : `It didn't work: ${answer.reason}`)
            } catch (error) {
              result.textContent = t(error instanceof Error ? error.message : String(error))
            }
            button.disabled = false
          },
        }, 'Test')),
      h('a.item', { href: '/cockpit' }, h('div.main', {}, h('b', {}, 'Advanced cockpit'), h('small', {}, 'Full 29-provider routing, OAuth PKCE & studio tools')), icon('arrow'))))
  }

  /** @param {any} data */
  function searchSection({ search }) {
    const result = h('small', { role: 'status' })
    const isSet = search.some((/** @type {any} */ key) => key.configured)
    const abouts = /** @type {Record<string, string>} */ ({ SEARXNG_URL: 'The most private way: a search program on a computer of yours.', BRAVE_API_KEY: 'Has its own index. Needs a key from Brave.', TAVILY_API_KEY: 'Made for AI. Needs a key from Tavily.' })
    return h('section', {}, h('h2', {}, 'Web search'), h('p.about', {}, isSet ? 'She uses the first of these that is set up, and the next one when it fails.' : 'Without a key she asks DuckDuckGo, which often turns away servers. One of these makes it reliable.'), h('div.card', {},
      search.map((/** @type {any} */ key) => h('div.item', {}, h(`span.dotted${key.configured ? '.good' : ''}`), h('div.main', {}, h('b', {}, key.label), h('small', {}, key.configured ? 'Set up' : abouts[key.name])),
        h('button.small', { type: 'button', 'aria-label': `${key.configured ? 'Change' : 'Set up'} ${key.label}`, onclick: () => editKey(key) }, key.configured ? 'Change' : 'Set up'))),
      h('div.item', {}, h('div.main', {}, h('b', {}, 'Try a search'), result), h('button.small', {
        type: 'button',
        onclick: async (/** @type {any} */ event) => {
          const button = event.currentTarget
          button.disabled = true
          result.textContent = t('Searching…')
          try {
            const answer = await call('/api/nyx/test-search', {})
            result.textContent = t(answer.works ? `It works, with ${answer.with}.` : `It didn't work. ${answer.problems.join(' ')}`)
          } catch (error) {
            result.textContent = t(error instanceof Error ? error.message : String(error))
          }
          button.disabled = false
        },
      }, 'Try'))))
  }

  /** @param {any} key */
  async function editKey(key) {
    const isAddress = key.name.endsWith('_URL')
    const done = await ask({
      title: isAddress ? key.label : `${key.label} key`,
      about: isAddress ? 'Its address, for example http://192.168.1.20:8888. Its settings must allow the format "json". Leave it empty to stop using it.' : 'It is stored encrypted on your server and never shown again. Leave it empty to remove the key.',
      fields: [h('input', { type: isAddress ? 'text' : 'password', name: 'value', autocomplete: 'off', 'aria-label': isAddress ? 'Address' : 'Key' })],
      action: 'Save',
      submit: form => call('/api/nyx/key', { name: key.name, value: form.get('value') }),
    })
    if (done) await refresh()
  }

  /** @param {number} current */
  async function editLimit(current) {
    const done = await ask({
      title: 'Daily limit',
      about: 'In US dollars, by the prices of the providers. When it is used up, she waits until the next day (UTC). 0 means no limit.',
      fields: [h('input', { type: 'text', name: 'usd', inputmode: 'decimal', required: true, value: String(current), 'aria-label': 'Dollars per day' })],
      action: 'Save',
      submit: form => call('/api/nyx/daily-limit', { usd: String(form.get('usd')).trim().replace(',', '.') }),
    })
    if (done) await refresh()
  }

  /** @param {any} data */
  function voiceSection({ voice, persona }) {
    const hasBrowserStt = browserSpeechCtor() !== undefined
    const voices = h('select', { 'aria-label': 'Voice', onchange: () => { localStorage.setItem('nyx.voice', voices.value); toast('Saved') } })
    const fill = () => {
      const chosen = localStorage.getItem('nyx.voice')
      const language = navigator.language.slice(0, 2)
      const sorted = 'speechSynthesis' in window ? [...speechSynthesis.getVoices()].sort((a, b) => Number(b.lang.startsWith(language)) - Number(a.lang.startsWith(language)) || a.name.localeCompare(b.name)) : []
      voices.replaceChildren(
        h('option', { value: '' }, 'This device\'s own voice'),
        voice.canSpeak ? h('option', { value: SERVER_VOICE, selected: chosen === SERVER_VOICE }, 'The voice from your server') : '',
        ...sorted.map(item => h('option', { value: item.voiceURI, selected: item.voiceURI === chosen }, `${item.name} (${item.lang})`)),
      )
    }
    fill()
    if ('speechSynthesis' in window) speechSynthesis.addEventListener('voiceschanged', fill)
    return h('section', {}, h('h2', {}, 'Voice'), h('p.about', {}, 'For calls, dictation and reading aloud. The voice and its speed count for this device only.'), h('div.card', {},
      h('div.field.two', {}, h('div', {}, h('label', {}, 'Voice'), voices),
        h('div', {}, h('label', {}, 'Speed'), select('Speed', [['0.85', 'Slow'], ['1', 'Normal'], ['1.2', 'Fast'], ['1.45', 'Very fast']], localStorage.getItem('nyx.rate') ?? '1', async (value) => { localStorage.setItem('nyx.rate', value) }))),
      h('div.item', {}, h('div.main', {}, h('b', {}, 'Hear it')), h('button.small', { type: 'button', onclick: () => readAloud(`Hi, I'm ${persona.agentName}. This is how I sound.`, toast) }, 'Listen')),
      h('div.item', {}, h(`span.dotted${voice.canListen || hasBrowserStt ? '.good' : ''}`), h('div.main', {}, h('b', {}, 'Understanding you'), h('small', {}, voice.listenUrl ? 'Your own speech server' : voice.canListen ? 'The provider whose key you saved. Your recordings go there.' : hasBrowserStt ? 'This browser\'s built-in speech recognition (add an OpenAI or Gemini key, or your own speech server, for private audio)' : 'Needs an OpenAI or Gemini key, or your own speech server. DeepSeek can\'t do it.')),
        h('button.small', { type: 'button', onclick: () => editSpeech(voice) }, 'Set up'))))
  }

  /** @param {any} voice */
  async function editSpeech(voice) {
    const done = await ask({
      title: 'Your own speech server',
      about: 'With programs such as whisper.cpp and Kokoro on a computer of yours that Nyx can reach, no recording goes to a provider. Any server with OpenAI\'s speech addresses works. Leave a field empty to use the key you saved.',
      fields: [
        h('label', { for: 'listen-url' }, 'Turns speech into text'),
        h('input', { id: 'listen-url', type: 'text', name: 'listenUrl', inputmode: 'url', placeholder: 'http://192.168.1.20:8080/v1', value: voice.listenUrl }),
        h('label', { for: 'speak-url' }, 'Makes her voice'),
        h('input', { id: 'speak-url', type: 'text', name: 'speakUrl', inputmode: 'url', placeholder: 'http://192.168.1.20:8880/v1', value: voice.speakUrl }),
      ],
      action: 'Save',
      submit: form => call('/api/nyx/voice', { listenUrl: form.get('listenUrl'), speakUrl: form.get('speakUrl') }),
    })
    if (done) await refresh()
  }

  /** @param {any} data */
  function quietSection({ quietHours }) {
    const hours = /** @type {[any, string][]} */ (Array.from({ length: 24 }, (_, hour) => [String(hour), new Date(2000, 0, 1, hour).toLocaleTimeString([], { hour: 'numeric' })]))
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const save = (/** @type {object} */ patch) => {
      Object.assign(quietHours, patch, { timeZone: zone })
      return call('/api/nyx/quiet-hours', quietHours)
    }
    return h('section', {}, h('h2', {}, 'Quiet hours'), h('p.about', {}, 'She keeps alerts for later, unless something is urgent or waits for your answer.'), h('div.card', {},
      h('div.field.two', {}, h('div', {}, h('label', {}, 'From'), select('Quiet from', hours, String(quietHours.startHour), value => save({ startHour: Number(value) }))),
        h('div', {}, h('label', {}, 'Until'), select('Quiet until', hours, String(quietHours.endHour), value => save({ endHour: Number(value) })))),
      quietHours.timeZone === zone ? '' : h('div.item', {}, h('div.main', {}, h('small', {}, `These hours are in the time zone ${quietHours.timeZone}. This device is in ${zone}.`)),
        h('button.small', { type: 'button', onclick: () => save({}).then(refresh, say) }, 'Use this one'))))
  }

  /** @param {any} data */
  async function faceStudio(data) {
    const draft = { ...data.avatar }
    const preview = h('div.preview', {})
    const draw = () => preview.replaceChildren(face(120, draft))
    draw()
    /** @param {string} label @param {string} key @param {[string, string][]} options */
    const row = (label, key, options) => {
      const swatches = h('div.swatches', { role: 'group', 'aria-label': label })
      const fill = () => swatches.replaceChildren(...options.map(([id, name]) => h('button', {
        type: 'button',
        title: name,
        'aria-label': name,
        'aria-pressed': String(draft[key] === id),
        onclick: () => { draft[key] = id; draft.customImage = ''; draw(); for (const refill of refills) refill() },
      }, face(46, { ...draft, customImage: '', [key]: id }))))
      refills.push(fill)
      return [h('label', {}, label), swatches]
    }
    /** @type {(() => void)[]} */
    const refills = []
    const picker = h('input', {
      type: 'file',
      accept: 'image/*',
      hidden: true,
      onchange: async () => {
        const picture = await createImageBitmap(picker.files[0]).catch(() => undefined)
        if (picture === undefined) { toast('That picture can\'t be read.'); return }
        const side = Math.min(picture.width, picture.height)
        const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 320 })
        canvas.getContext('2d')?.drawImage(picture, (picture.width - side) / 2, (picture.height - side) / 2, side, side, 0, 0, 320, 320)
        draft.customImage = canvas.toDataURL('image/jpeg', 0.85)
        draw()
      },
    })
    const named = (/** @type {readonly any[]} */ list, /** @type {Record<string, string>} */ names) => /** @type {[string, string][]} */ (list.map(item => [item.id, names[item.id] ?? item.id]))
    const fields = [preview,
      row('Shape', 'shape', named(AV_SHAPES, SHAPES)),
      row('Color', 'color', Object.keys(AV_PALETTES).map(id => [id, COLORS[id] ?? id])),
      row('Look', 'expression', named(AV_EXPRS, EXPRESSIONS)),
      row('Extra', 'accessory', named(AV_ACCS, EXTRAS)),
      h('button', { type: 'button', onclick: () => picker.click() }, 'Use a picture instead'), picker]
    for (const refill of refills) refill()
    const done = await ask({
      title: 'Her face',
      fields,
      action: 'Save',
      submit: () => act('avatar.update', { botId: 'primary', shape: draft.shape, color: draft.color, expression: draft.expression, accessory: draft.accessory, label: draft.label, customImage: draft.customImage }),
    })
    if (done) { data.avatar = draft; setLook(draft) }
  }

  /** Another screen can point at one part of this one. */
  let goTo = new URLSearchParams(location.search).get('go')
  async function refresh() {
    try {
      // The copy from last time would overwrite a field that is being filled in, so only the first one counts.
      let shown = false
      await load('/api/nyx', (data, fresh) => { if (!closed && (fresh || !shown)) {
        shown = true
        show(data)
        if (goTo !== null) document.getElementById(goTo)?.scrollIntoView()
        if (fresh) goTo = null
      } })
    } catch (error) {
      if (closed) return
      if (body.childElementCount === 1) body.append(h('p.none', {}, error instanceof OfflineError ? 'Her settings need a connection the first time.' : String(error)))
      else say(error)
    }
  }
  void refresh()
  return { el, close() { closed = true; crew.close() } }
}
