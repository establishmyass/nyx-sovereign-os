/** The log: each step that she took, and whether she was allowed to. */

import { call } from './api.js'
import { ask, go, h, say, toast, when } from './dom.js'
import { t } from './i18n.js'
import { group, nothing, row } from './parts.js'
import { stepName } from './turn.js'

/** What came of a step, and how it looks. @type {Record<string, [string, string]>} */
const OUTCOMES = {
  done: ['Allowed', ''],
  trusted: ['Allowed for a while', ''],
  yes: ['You said yes', ''],
  no: ['You said no', '.bad'],
  waiting: ['Waits for you', '.busy'],
  unanswered: ['No answer', '.bad'],
  blocked: ['Blocked', '.bad'],
  warning: ['Suspicious', '.bad'],
}
const outcome = (/** @type {string} */ id) => {
  const [words, mark] = OUTCOMES[id] ?? [id, '']
  return mark === '' ? words : [h(`span.dotted${mark}`), t(words)]
}
/** The name of a goal, whose chat begins with her own words about it. @param {string} title */
const goalIn = title => /^\[Goal(?: check)?\] "([^"]+)/.exec(title)?.[1]

/** Where something took place. Work of helpers and projects has no chat that the owner can open. @param {{ chat: string, chatId: string }} item */
const place = item => item.chat !== '' ? h('span', { dir: 'auto' }, goalIn(item.chat) ?? item.chat) : t(/^(?:tm|grp):|:sub:/.test(item.chatId) ? 'A helper' : /^(?:goal|mission):/.test(item.chatId) ? 'A goal' : item.chatId.startsWith('event:') ? 'A call from outside' : 'A chat that is gone')

/** @param {() => boolean} isClosed */
export function logPage(isClosed) {
  const body = h('div.stack', {}, nothing('Looking…'))
  let shown = 15
  /** @type {any} */
  let data

  /** @param {any} step */
  const open = async (step) => {
    const isGone = step.chat === ''
    const done = await ask({
      title: stepName(step.tool),
      about: h('p', {}, t(OUTCOMES[step.outcome]?.[0] ?? ''), ' · ', when(step.at)),
      fields: [step.why === '' ? '' : h('p', { dir: 'auto' }, step.why), step.step === '' ? '' : h('div.code', {}, h('pre', {}, h('code', {}, step.step)))],
      action: isGone ? 'Close' : 'Open the chat', cancel: isGone ? null : 'Close', submit: () => undefined,
    })
    if (done && !isGone) go(`/?chat=${encodeURIComponent(step.chatId)}`)
  }
  /** @param {any} item */
  const askAgain = async (item) => {
    try { await call('/api/log/ask-again', { chatId: item.chatId, tool: item.tool }); toast('She asks you again from now on.'); await refresh() } catch (error) { say(error) }
  }
  /** @param {any} item */
  const clear = async (item) => {
    if (await ask({ title: 'Is this text fine?', about: 'She read something from outside in this chat, so she asks before private things leave it. If you know that all of it is fine, she can stop being careful there, until she reads something from outside again.', action: 'It is fine', submit: () => call('/api/log/clear', { chatId: item.chatId }) })) await refresh()
  }

  function show() {
    const { steps, chain, allowed, outside } = data
    const strange = outside.filter((/** @type {any} */ item) => item.suspicious)
    const marked = [...strange, ...outside.filter((/** @type {any} */ item) => !item.suspicious)].slice(0, Math.max(5, strange.length))
    body.replaceChildren(
      allowed.length === 0 ? '' : group('Allowed for a while', allowed.map((/** @type {any} */ item) => row({ title: h('span', { dir: 'auto' }, t(stepName(item.tool))), sub: h('small', {}, place(item), ' · ', t(`Until ${when(item.until)}`)), value: 'Ask again', onclick: () => askAgain(item) })), { note: 'You told her not to ask about these for now.' }),
      group('What she did', [
        steps.length === 0 ? nothing('Nothing yet.') : steps.slice(0, shown).map((/** @type {any} */ step) => row({ title: h('span', { dir: 'auto' }, t(stepName(step.tool))), sub: h('small', {}, place(step), ' · ', when(step.at)), value: outcome(step.outcome), onclick: () => open(step) })),
        steps.length > shown ? h('button.row.more', { type: 'button', onclick: () => { shown += 40; show() } }, 'Show more') : '',
      ], { note: chain.ok ? `Nothing in this log was changed later. It holds ${chain.count} entries, and the newest are here.` : h('span.bad', {}, 'Something in this log was changed after it was written. If that wasn\'t you, look at who can reach your server.') }),
      marked.length === 0 ? '' : group('Chats with text from outside', marked.map((/** @type {any} */ item) => row({ title: place(item), sub: h('small', {}, t(stepName(item.tool)), ' · ', when(item.at)), value: item.suspicious ? outcome('warning') : 'It is fine', onclick: () => clear(item) })), { note: 'She read pages, mails or files there. A text can try to give her orders, so she asks you before private things leave such a chat.' }),
    )
  }
  async function refresh() {
    try {
      data = await call('/api/log')
      if (!isClosed()) show()
    } catch (error) {
      if (!isClosed()) body.replaceChildren(nothing('This needs a connection.'))
      say(error)
    }
  }
  void refresh()
  return [body]
}
