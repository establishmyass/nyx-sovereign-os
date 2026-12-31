/** One answer from Nyx: her text, and the steps she took on the way. Built from a stream or from saved messages. */

import { botUrl, helperOf } from './chats.js'
import { h, hasOwn, icon, iconButton, siteOf, toast } from './dom.js'
import { face } from './face.js'
import { isZh, locale, t } from './i18n.js'
import { copy, markdown } from './markdown.js'
import { draftSlot } from './drafts.js'
import { learnedLine } from './learned.js'
import { fileCard, libraryCard } from './library.js'
import { questionCard } from './questions.js'
import { readAloud } from './speaker.js'
import { savedFailure, stepOutcome } from './step-outcome.js'
import { stepBehind } from './steps.js'

/** What a planned job is called, or what it is about when it has no name. Undefined for the owner's own words. @param {string} content */
export function planOf(content) {
  const [, name, about] = /^\[Scheduled Task[^\]]*\] (?:You planned (?:this|"(.*?)") with the owner (?:for|whenever|and) .*?: )?([\s\S]*?)(?:\s*Do it now\.[\s\S]*)?$/.exec(content) ?? []
  return name ?? about
}

/** What a step is called, its icon, and which argument says the most about it. */
/** @type {Record<string, [string, any, string?]>} */
const STEPS = {
  bash_exec: ['Run a command', 'terminal', 'command'],
  process_manage: ['Manage a program', 'terminal', 'command'],
  ssh_exec: ['Run a command on another computer', 'terminal', 'command'],
  mesh_dispatch: ['Run a command on your device', 'terminal', 'command'],
  mesh_list_nodes: ['Look at your devices', 'devices'],
  fs_read: ['Read a file', 'file', 'path'],
  fs_write: ['Write a file', 'file', 'path'],
  fs_edit: ['Change a file', 'file', 'path'],
  fs_list: ['Look in a folder', 'file', 'path'],
  fs_search: ['Search in files', 'file', 'query'],
  data_query: ['Look something up in data', 'file', 'sql'],
  server_look: ['Look at the server', 'devices', 'what'],
  server_change: ['Change something on the server', 'devices', 'action'],
  git_ops: ['Work with Git', 'terminal', 'op'],
  web_search: ['Search the web', 'globe', 'query'],
  web_fetch: ['Read a page', 'globe', 'url'],
  browser: ['Use the browser', 'globe'],
  browser_cdp: ['Use the browser', 'globe', 'url'],
  memory_learn: ['Learn how you want it', 'memory', 'rule'],
  memory_remember: ['Remember something', 'spark', 'content'],
  memory_supersede: ['Correct a memory', 'spark', 'content'],
  memory_recall: ['Search memory', 'spark', 'query'],
  memory_forget: ['Forget something', 'spark', 'idOrKey'],
  memory_commitment_add: ['Note a promise', 'check', 'title'],
  memory_commitment_done: ['Keep a promise', 'check'],
  session_recall: ['Look in earlier chats', 'chat', 'query'],
  context_fold: ['Put a finished part aside, with a note', 'list'],
  schedule_manage: ['Plan something', 'activity', 'prompt'],
  tool_search: ['Look for the right tool', 'spark', 'query'],
  attached_file: ['Import file', 'file'],
  ask_nyx: ['Consult Nyx', 'spark', 'question'],
  subagent_delegate: ['Delegate to a bot', 'spark', 'task'],
  teammate_handoff: ['Delegate to a bot', 'spark', 'task'],
  goal_start: ['Start a goal', 'activity', 'title'],
  goal_update: ['Note how a goal stands', 'activity', 'text'],
  goal_answer: ['Go on with a goal', 'activity', 'answer'],
  coding_agent: ['Work with a coding agent', 'terminal', 'task'],
  coding_agent_step: ['A step of a coding agent', 'terminal', 'command'],
  payment: ['Pay for something', 'check', 'purpose'],
  computer: ['Use the apps on a computer', 'devices', 'reason'],
  // From here to `mission_answer` and the others with these beginnings stand only in chats from before.
  mesh_iot_control: ['Smart home', 'spark', 'entityId'],
  email_inbox_triage: ['Read your mail', 'file'],
  mission_create: ['Start a project', 'activity', 'title'],
  mission_step_update: ['Update a project', 'activity', 'evidence'],
  mission_answer: ['Go on with a project', 'activity', 'answer'],
  channel_send: ['Send a message', 'send', 'text'],
  pulse_notify: ['Send you an alert', 'activity', 'title'],
  connector_execute: ['Use one of your accounts', 'globe', 'connector'],
  mail_search: ['Look for mail', 'mail', 'words'],
  mail_read: ['Read a mail', 'mail'],
  mail_draft: ['Write a mail', 'mail', 'subject'],
  mail_organize: ['Sort your mail', 'mail', 'action'],
  calendar_look: ['Look in your calendar', 'calendar', 'from'],
  calendar_draft: ['Prepare an event', 'calendar', 'title'],
  calendar_remove: ['Prepare to remove an event', 'calendar'],
  draft_stage: ['Prepare a draft', 'edit', 'title'],
  artifact_publish: ['Make a page', 'page', 'title'],
  file_show: ['Give you a file', 'file', 'path'],
  tracker_make: ['Start a tracker', 'list', 'title'],
  tracker_change: ['Change a tracker', 'list'],
  library_look: ['Look in the library', 'library'],
  library_share: ['Make a link for others', 'send'],
  persona_tune: ['Update profile', 'moon'],
  skill_read: ['Read a skill', 'file', 'name'],
  skill_history: ['Look at what a skill said before', 'clock', 'name'],
  memory_profile: ['Read profile', 'moon'],
  memory_history: ['Look at what a memory said before', 'clock', 'id'],
  memory_commitment_list: ['Review commitments', 'list'],
  memory_entity_link: ['Note how things belong together', 'moon'],
  memory_entity_graph: ['Look at how things belong together', 'moon'],
  memory_entity_invalidate: ['Note that something has changed', 'moon'],
  channel_inbox: ['Look at news from other services', 'activity'],
  channel_list: ['Look at your chat apps', 'list'],
  draft_list: ['Look at the drafts', 'list'],
  draft_decide: ['Finish a draft', 'edit'],
  // These five stand only in chats from before, too.
  forge_create_tool: ['Create tool', 'edit'],
  forge_delete_tool: ['Remove tool', 'edit'],
  forge_toggle_tool: ['Toggle tool', 'edit'],
  forge_list_tools: ['List tools', 'list'],
  forge_health_audit: ['Check tools', 'activity'],
  mcp_connect_server: ['Add a plugin', 'globe'],
  mcp_remove_server: ['Remove a plugin', 'globe'],
  mcp_list_servers: ['Look at the plugins', 'list'],
  mcp_sync_tools: ['Look what a plugin can do', 'globe'],
  mesh_register_node: ['Add a computer or device', 'devices'],
  mesh_remove_node: ['Remove a computer or device', 'devices'],
  goal_list: ['Look at the goals', 'list'],
  mission_list: ['Look at the projects', 'list'],
  mission_complete: ['Finish a project', 'list'],
  mission_autopilot_step: ['Work on a project', 'list'],
  mission_escalate_blocker: ['Say what holds a project up', 'list'],
  pulse_status: ['Check server status', 'activity'],
  router_status: ['Look at what the AI costs', 'activity'],
  router_catalog: ['Look at the AI models', 'list'],
  router_fleet_status: ['Look which AI models work now', 'activity'],
  router_role_matrix: ['Look which AI model does what', 'list'],
  sentinel_status: ['Review permissions', 'list'],
  vault_status: ['Look which keys are saved', 'list'],
  skill_list: ['Look at the skills', 'list'],
  skill_crystallize: ['Write down how you want something done', 'file'],
  skill_decide_diff: ['Change a skill', 'file'],
  teammate_manage: ['Edit bot', 'edit'],
  // Two steps of the same tool, as `stepBehind` calls them.
  teammate_make: ['Create a bot', 'helpers'],
  teammate_look: ['List bots', 'list'],
  step_change: ['Look after a step that goes on', 'activity', 'words'],
}

/** Her browser has many steps in one tool: what each is called, how it reads when it's done, and which argument says the most about it. */
/** @type {Record<string, [string, string, string?]>} */
const IN_BROWSER = {
  open: ['Open', 'Opened', 'url'],
  look: ['Look at the page', 'Looked at the page'],
  read: ['Read the page', 'Read the page'],
  click: ['Press something', 'Pressed something'],
  type: ['Type', 'Typed', 'text'],
  key: ['Press a key', 'Pressed a key', 'text'],
  scroll: ['Scroll', 'Scrolled'],
  choose: ['Choose from a list', 'Chose from a list', 'text'],
  hover: ['Point at something', 'Pointed at something'],
  drag: ['Drag something', 'Dragged something'],
  upload: ['Hand over a file', 'Handed over a file', 'paths'],
  tabs: ['Look at the open pages', 'Looked at the open pages'],
  back: ['Go back', 'Went back'],
  forward: ['Go forward', 'Went forward'],
  reload: ['Load the page again', 'Loaded the page again'],
  wait: ['Wait for the page', 'Waited for the page', 'text'],
  answer: ['Answer the page', 'Answered the page', 'text'],
  sign_in: ['Sign in', 'Signed in'],
  new_login: ['Make a password for a new account', 'Made a password for a new account', 'login'],
  hand_over: ['Ask you to take over', 'Asked you to take over', 'reason'],
}
/** @param {string} name @param {any} args @returns {[string, string, string?] | undefined} */
const browserStep = (name, args) => name === 'browser' && hasOwn(IN_BROWSER, args.op) ? IN_BROWSER[args.op] : undefined

const MAKES_ITEMS = new Set(['artifact_publish', 'tracker_make', 'tracker_change'])
const MAKES_DRAFTS = new Set(['mail_draft', 'calendar_draft', 'calendar_remove', 'draft_stage', 'connector_execute'])

/** @param {string} name */
export const stepName = name => STEPS[name]?.[0] ?? (name.charAt(0).toUpperCase() + name.slice(1)).replaceAll('_', ' ')

/** @param {string} output Show JSON in a readable way. */
function readable(output) {
  if (!/^\s*[[{]/.test(output)) return output
  try {
    const data = JSON.parse(output)
    // A command's result reads best as what it printed.
    if (typeof data?.stdout === 'string' && 'exitCode' in data) {
      return [data.stdout, data.stderr, data.exitCode === 0 ? '' : `Exit code ${data.exitCode}`].filter(Boolean).join('\n').trim() || 'No output'
    }
    return JSON.stringify(data, null, 2)
  } catch {
    return output
  }
}

/** Many steps in a row become one line, so that her words stand out. Each can still be opened. @param {HTMLElement} el */
function foldSteps(el) {
  /** @type {HTMLElement[]} */
  let row = []
  const fold = () => {
    const steps = row
    row = []
    if (steps.length < 3) return
    const failed = steps.filter(step => step.dataset.state === 'failed').length
    const uncertain = steps.some(step => step.dataset.state === 'unconfirmed')
    const status = [failed ? (isZh() ? `${failed} 步未成功` : `${failed} didn't work`) : '', uncertain ? t('Unconfirmed') : ''].filter(Boolean).join(' · ')
    const all = h('details.step.steps', {}, h('summary', {}, icon('list'), h('span.what', {}, `${steps.length} steps`), h('span.end', {}, status, icon('arrow'))))
    steps[0]?.before(all)
    all.append(h('div.inner', {}, steps))
  }
  for (const child of /** @type {HTMLElement[]} */ (Array.from(el.children))) {
    if (child.matches('details.step:not(.steps)')) row.push(child)
    else fold()
  }
  fold()
}

/** @param {{ onRetry?: () => void }} [options] */
export function createTurn(options = {}) {
  const el = h('article.hers', { 'aria-label': 'Nyx' })
  /** @type {{ el: HTMLElement, source: string, live: boolean } | undefined} */
  let words
  /** @type {any} */
  let thoughts
  let allText = ''
  let painting = 0
  /** @type {{ id: string, name: string, args: any, el: any, done: boolean }[]} */
  const steps = []
  /** Keep server exceptions visible even when a row of steps is folded. @type {Set<string>} */
  const serverNotes = new Set()
  /** @type {Set<string>} Search results are leads. A page download never proves a trial. */
  const leads = new Set()
  /** Pages with actual text, with their titles. */
  const pages = new Map()
  /** Where the ids lead that she puts behind her claims. A saved answer holds the addresses already. @type {Map<string, string>} */
  const sources = new Map()
  /** Pages and trackers that she made or changed. @type {Map<string, [string, string]>} */
  const made = new Map()
  /** Only a successful creation result can add a shortcut to a bot. @type {Set<string>} */
  const created = new Set()
  /** Files by version or live path. @type {Map<string, [string, string, number, string]>} */
  const files = new Map()
  /** Things that she prepared and that wait for the owner's yes. */
  const drafts = new Map()
  /** @type {Map<string, any>} */
  const questions = new Map()

  const paint = () => {
    painting = 0
    if (words === undefined) return
    const next = markdown(words.source, sources)
    if (words.live) next.classList.add('live')
    words.el.replaceWith(next)
    words.el = next
  }
  const endWords = () => {
    if (words !== undefined) {
      words.live = false
      if (painting !== 0) { cancelAnimationFrame(painting); paint() }
    }
    words = undefined
  }

  const turn = {
    el,
    get isEmpty() { return el.querySelector(':scope > :not(.by)') === null },
    get text() { return allText.trim() },

    /** One of her helpers says this, with its own face. @param {string | undefined} helperId */
    by(helperId) {
      const helper = helperId === undefined ? undefined : helperOf(helperId)
      if (helper === undefined || el.querySelector(':scope > .by') !== null) return
      el.setAttribute('aria-label', helper.name)
      el.prepend(h('a.by', { href: botUrl(helper.id), data: { nav: '1' } }, face(28, helper.look), h('b', { dir: 'auto' }, helper.name)))
    },

    /** @param {string} delta */
    addText(delta) {
      if (words === undefined) {
        if (delta.trim() === '') return
        words = { el: h('div.md'), source: '', live: true }
        el.append(words.el)
        if (allText !== '') allText += '\n\n'
      }
      words.source += delta
      allText += delta
      if (painting === 0) painting = requestAnimationFrame(paint)
    },

    /** @param {string} delta */
    addThought(delta) {
      if (thoughts === undefined || !thoughts.el.isConnected || el.lastElementChild !== thoughts.el) {
        endWords()
        const pre = h('pre')
        thoughts = { pre, el: h('details.step', {}, h('summary', {}, icon('moon'), h('span.what', {}, 'Reasoning')), pre) }
        el.append(thoughts.el)
      }
      thoughts.pre.append(delta)
    },

    /** @param {any} call */
    startStep(call) {
      endWords()
      const args = call.arguments ?? {}
      const [behind, words] = stepBehind(call.name, args)
      const [, image = 'spark', usual] = STEPS[behind] ?? []
      const [title = stepName(behind), , key = usual] = browserStep(call.name, args) ?? []
      const said = words ?? (key === undefined ? '' : String(args[key] ?? ''))
      const about = call.name === 'browser' && key === 'url' ? siteOf(said) || said : said
      const input = Object.entries(args).map(([name, value]) => `${name}: ${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}`).join('\n')
      const step = h('details.step', { data: { state: 'running', call: call.id } },
        h('summary', {}, icon(image), h('span.what', {}, h('b', {}, title), about === '' ? '' : ` ${about}`), h('span.end', {}, '…')),
        input === '' ? '' : h('pre', {}, input))
      el.append(step)
      steps.push({ id: call.id, name: call.name, args, el: step, done: false })
    },

    /** @param {string} id @param {string} output @param {boolean} ok @param {boolean} [blocked] */
    endStep(id, output, ok, blocked = false) {
      const step = steps.find(item => item.id === id && !item.done)
      if (step === undefined) return
      step.done = true
      const result = stepOutcome(step.name, output, ok, blocked)
      if (result === 'later') {
        // It goes on beside the chat. What becomes of it comes as a step further down.
        step.el.dataset.state = 'later'
        step.el.querySelector('.end').replaceChildren(t('Goes on below'))
        return
      }
      ok = result === 'done'
      step.el.dataset.state = result === 'blocked' ? 'failed' : result
      step.el.querySelector('.end').replaceChildren(ok ? icon('check') : t(result === 'blocked' ? 'Not done' : result === 'unconfirmed' ? 'Unconfirmed' : "Didn't work"))
      if (!ok && step.name === 'server_change') {
        serverNotes.add(result === 'blocked' ? 'A server change was blocked.'
          : result === 'unconfirmed' ? 'A server change is unconfirmed. Check the server before retrying.'
            : 'A server step failed. Check the details before retrying.')
      }
      const done = browserStep(step.name, step.args)?.[1]
      if (ok && done !== undefined) step.el.querySelector('.what b').textContent = t(done)
      step.el.append(h('pre', {}, readable(output).slice(0, 20_000)))
      if (ok && MAKES_DRAFTS.has(step.name)) for (const [, draft] of output.matchAll(/"(?:draftId|id)":\s*"(drf_[0-9a-f]{8})"/g)) drafts.set(draft, steps.indexOf(step))
      if (ok && step.name === 'teammate_manage' && step.args.op === 'create') {
        try {
          const id = JSON.parse(output)?.teammate?.id
          if (typeof id === 'string' && id) created.add(id)
        } catch { /* A truncated tool result cannot identify a bot. */ }
      }
      if (ok && MAKES_ITEMS.has(step.name)) {
        const item = /"id":\s*"((?:art|trk)_[\w-]+)"/.exec(output)?.[1]
        const title = /"title":\s*("(?:[^"\\]|\\.)*")/.exec(output)?.[1]
        if (item !== undefined) made.set(item, [title === undefined ? String(step.args.title ?? made.get(item)?.[0] ?? '') : JSON.parse(title), item.startsWith('trk_') ? 'tracker' : String(step.args.kind ?? made.get(item)?.[1] ?? '')])
      }
      if (ok && step.name === 'file_show') {
        const { file, name, size, delivery = '' } = JSON.parse(/\{.*\}/s.exec(output)?.[0] ?? '{}')
        if (typeof file === 'string') files.set(delivery || file, [file, String(name), Number(size), String(delivery)])
      }
      if (ok) for (const [, id = '', url = ''] of output.matchAll(/"source":\s*"(s\d+)",\s*"(?:url|finalUrl)":\s*"(https?:[^"\\]+)"/g)) sources.set(id, url)
      if (ok && step.name === 'web_search') {
        for (const [, url] of output.matchAll(/"source":\s*"s\d+",\s*"url":\s*"(https?:[^"\\]+)"/g)) {
          if (url && URL.canParse(url)) leads.add(url)
        }
      }
      if (ok && step.name === 'web_fetch') {
        const url = /"finalUrl":\s*"(https?:[^"\\]+)"/.exec(output)?.[1]
        const title = /"title":\s*"((?:[^"\\]|\\.)*)"/.exec(output)?.[1]
        if (url !== undefined && URL.canParse(url) && /"ok":\s*true/.test(output) && /"evidence":\s*"(?:page_text|reader_text)"/.test(output)) pages.set(url, title === undefined ? '' : JSON.parse(`"${title}"`))
      }
    },

    /** @param {any} question */
    ask(question) {
      if (questions.has(question.code)) return
      endWords()
      const card = questionCard(question)
      questions.set(question.code, card)
      el.append(card)
    },

    /** @param {string} code @param {string} status */
    answered(code, status) {
      questions.get(code)?.close(status)
    },

    /** @param {string} message */
    fail(message) {
      endWords()
      el.append(h('div.problem', { role: 'alert' }, h('span', {}, message),
        message.includes('under AI model') ? h('a.button.small', { href: '/settings?page=model', data: { nav: '1' } }, 'AI model') : '',
        options.onRetry === undefined ? '' : h('button.small', { type: 'button', onclick: options.onRetry }, 'Try again')))
    },

    /** The answer is complete. */
    finish() {
      endWords()
      thoughts = undefined
      foldSteps(el)
      for (const note of serverNotes) el.append(h('div.problem.server-receipt', { role: 'status' }, h('span', {}, note)))
      for (const id of created) el.append(h('a.made', { href: botUrl(id), data: { nav: '1', createdBot: id }, hidden: true }))
      showCreatedBots(el)
      for (const [id, [title, kind]] of made) el.append(libraryCard(id, title, kind))
      for (const [path, name, size, delivery] of files.values()) el.append(fileCard(path, name, size, delivery))
      for (const [id] of [...drafts].sort((a, b) => a[1] - b[1])) el.append(draftSlot(id))
      if (turn.text === '') return
      const cited = Array.from(leads).filter(url => !pages.has(url) && (turn.text.includes(url) ||
        [...sources].some(([id, href]) => href === url && turn.text.includes('[' + id + ']'))))
      if (cited.length) el.append(h('div.pages', {}, h('span', {}, t('Search extracts only')), cited.slice(0,8).map(url =>
        h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', title: url }, new URL(url).hostname))))
      if (pages.size > 0) {
        el.append(h('div.pages', {}, h('span', {}, t('Page text retrieved')), [...pages].slice(0, 8).map(([url, title]) =>
          h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', title: title || url }, new URL(url).hostname.replace(/^www\./, '')))))
      }
      const tools = h('div.tools', {}, iconButton('copy', 'Copy the answer', () => copy(turn.text)))
      tools.append(iconButton('speaker', 'Read it aloud', () => readAloud(turn.text, toast)))
      el.append(tools)
    },
  }
  return turn
}

/** A tool result can arrive before the bot list. Keep old links in sync with renames and removals.
 * @param {HTMLElement} root */
export function showCreatedBots(root) {
  for (const link of root.querySelectorAll('a[data-created-bot]')) {
    const bot = helperOf(link.getAttribute('data-created-bot') ?? '')
    link.toggleAttribute('hidden', !bot)
    if (bot && link.querySelector('b')?.textContent !== bot.name) {
      link.replaceChildren(h('div', {}, face(38, bot.look)), h('span', {}, h('b', { dir: 'auto' }, bot.name), h('small', {}, 'Open bot')), icon('arrow'))
    }
  }
}

/** @param {number} at */
const dayOf = at => new Date(at).toDateString()

/**
 * Build the thread from saved messages. With `onEdit` and `onAgain` the last message and its answer can be changed, and
 * with `onCorrect` the owner says what an answer should have been like. `learned` is what she learned in this chat, and
 * `helper` the one that the whole chat is with.
 * @param {any[]} messages
 * @param {{ helper?: string, onEdit?: (message: any, words: string) => void, onAgain?: (message: any, words: string) => void, onCorrect?: (messageId: number) => void, learned?: any[] }} [options]
 * @returns {HTMLElement[]}
 */
export function renderMessages(messages, { helper = '', onEdit, onAgain, onCorrect, learned = [] } = {}) {
  const out = []
  let last
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') { last = messages[i]; break }
  }
  let day = messages[0]?.createdAt ? '' : dayOf(Date.now())
  // A conversation of one day needs no dates.
  if (messages.every(message => dayOf(message.createdAt ?? Date.now()) === dayOf(Date.now()))) day = dayOf(Date.now())
  let turn = createTurn()
  /** The message of hers that the turn ends with. */
  let answerId = 0
  /** The answer to the last message of the owner. What came of other work since then is none. */
  let lastAnswer = turn
  // Older ones belong to messages that aren't loaded.
  const lessons = learned.filter(item => item.at >= (messages[0]?.createdAt ?? 0)).sort((a, b) => a.at - b.at)
  const close = (until = Infinity) => {
    turn.finish()
    if (!turn.isEmpty && turn.text !== 'NOTHING_TO_TELL') {
      const id = answerId
      if (onCorrect !== undefined && turn.text !== '') turn.el.querySelector(':scope > .tools')?.append(iconButton('differently', 'Do this differently next time', () => onCorrect(id)))
      out.push(turn.el)
    }
    while (lessons.length > 0 && lessons[0].at < until) out.push(learnedLine(lessons.shift()))
    turn = createTurn()
  }
  for (const message of messages) {
    if (message.role === 'user') {
      close(message.createdAt)
      lastAnswer = turn
      if (message.createdAt && dayOf(message.createdAt) !== day) {
        day = dayOf(message.createdAt)
        out.push(h('p.day', {}, dayName(message.createdAt)))
      }
      const plan = planOf(message.content)
      if (plan !== undefined) {
        out.push(h('p.planned', {}, icon('activity'), `Planned: ${plan}`))
        continue
      }
      out.push(ownerBubble(message.content, (message.attachments ?? []).map((/** @type {any} */ file) => file.filename ?? (file.kind === 'image' ? 'Picture' : 'File')),
      message === last && onEdit !== undefined ? h('div.tools', {}, iconButton('edit', 'Change this message', () => onEdit(message, wordsOf(message.content)))) : undefined))
      // How she gets at a file is nothing that she remembered, and neither are the steps of a skill.
      const inMind = (message.context ?? '').split('## Skills that may fit this message')[0].split('\n').filter((/** @type {string} */ line) => line !== '' && !/^- (?:They attached "|\[At work\] )/.test(line))
      if (inMind.length > 0) {
        out.push(h('details.step', {}, h('summary', {}, icon('spark'), h('span.what', {}, 'Related memories')),
          h('ul.in-mind', {}, inMind.map((/** @type {string} */ line) => h('li', {}, line.replace(/^- /, ''))))))
      }
    } else if (message.role === 'assistant' && message.fromWork) {
      // It came by itself, so it is a message of its own.
      close(message.createdAt)
      answerId = message.id
      if (message.helperId !== helper) turn.by(message.helperId)
      turn.addText(message.content)
      close(message.createdAt)
      if (/^job_[a-f0-9]{8}$/.test(message.fromWork)) {
        out.push(h('a.made', { href: `/settings?page=coding&job=${encodeURIComponent(message.fromWork)}`, data: { nav: '1' } }, icon('terminal'), isZh() ? '查看代码改动与测试状态' : 'Review changes and test status', icon('arrow')))
      }
    } else if (message.role === 'assistant') {
      answerId = message.id
      lastAnswer = turn
      if (message.helperId !== helper) turn.by(message.helperId)
      if (message.thinking) turn.addThought(message.thinking)
      if (message.content) turn.addText(message.content)
      for (const call of message.toolCalls ?? []) turn.startStep(call)
    } else if (message.role === 'tool') {
      const failure = savedFailure(message)
      turn.endStep(message.toolCallId, message.content, failure === undefined, failure === 'blocked')
    }
  }
  close()
  if (onAgain !== undefined && last !== undefined && lastAnswer.text !== '' && !last.content.startsWith('[Scheduled Task')) {
    lastAnswer.el.querySelector(':scope > .tools')?.append(iconButton('again', 'Answer again', () => onAgain(last, wordsOf(last.content))))
  }
  return out
}

/** The owner's own words, without the text of attached documents. @param {string} content */
const wordsOf = content => (content.split('\n\n[Attached Document: ')[0] ?? '').trim()

/** @param {number} at */
function dayName(at) {
  const yesterday = new Date()
  yesterday.setDate(yesterday.getDate() - 1)
  if (dayOf(at) === dayOf(Date.now())) return 'Today'
  if (dayOf(at) === dayOf(yesterday.getTime())) return 'Yesterday'
  return new Date(at).toLocaleDateString(locale(), { weekday: 'long', month: 'long', day: 'numeric', ...(new Date(at).getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) })
}

/** @param {string} text @param {string[]} [files] @param {any} [state] */
export function ownerBubble(text, files = [], state) {
  // Documents are saved as text behind the message. Show only their names.
  const [words, ...documents] = text.split('\n\n[Attached Document: ')
  const names = [...files, ...documents.map(item => item.slice(0, item.indexOf(' (')))]
  return h('div.mine', {},
    names.length === 0 ? '' : h('div.files', {}, names.map(name => h('span.file', {}, icon('file'), h('span', {}, name)))),
    words?.trim() ? h('div.bubble', { dir: 'auto' }, words.trim()) : '',
    state)
}
