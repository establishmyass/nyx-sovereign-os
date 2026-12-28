/** The card on which Nyx asks before she does something. */

import { call } from './api.js'
import { h, icon, siteOf, toast, when } from './dom.js'
import { t } from './i18n.js'
import { signYes } from './server-care.js'
import { stepName } from './turn.js'

/** @type {Record<string, string>} */
const ENDINGS = {
  approved: 'You said yes.',
  started: 'You said yes.',
  finished: 'You said yes, and it is done.',
  denied: 'You said no.',
  expired: 'Request expired. No action taken.',
  cancelled: 'Withdrawn, because the turn was stopped.',
}
/** The same for a page that she handed over, where the owner does something and not she. @type {Record<string, string>} */
const HAND_OVER_ENDINGS = {
  approved: 'Browser control returned to Nyx.',
  denied: 'Declined. Nyx will continue without this step.',
  expired: 'Timed out. Nyx will continue without this step.',
}

/** Whether she wants the owner to do something in her browser. @param {any} question */
export const isHandOver = question => question.toolName === 'browser:hand_over'
/** Where the owner does it. */
export const LIVE_PAGE = '/settings?page=browser'
/** @param {any} question */
export const handoffPage = question => question.sessionId ? `${LIVE_PAGE}&handoff=${encodeURIComponent(question.sessionId)}` : LIVE_PAGE

/** @param {any} question @param {string} status */
export const endingOf = (question, status) => (isHandOver(question) ? HAND_OVER_ENDINGS[status] : undefined) ?? (question.needsDevice && status === 'finished' ? 'You said yes.' : ENDINGS[status] ?? 'Answered.')

/** Send the owner's answer. @param {any} question @param {'approve' | 'trust' | 'deny'} decision @returns {Promise<string>} how the question ended */
export async function decide(question, decision) {
  // Your server checks this yes itself, so this device signs the words that stand here.
  const proof = question.needsDevice && decision !== 'deny' ? await signYes(question.detail) : undefined
  const { decided, status } = await call('/api/approvals/decide', { code: question.code, decision, ...(proof === undefined ? {} : { proof }) })
  if (!decided) toast('It was answered already.')
  return status
}

/** What a helper may use, in the words that its steps have in a chat, and not in the names of tools. @param {string} detail */
const inPlainWords = detail => detail.replace(/^May use: ([a-z]\w*(?:, [a-z]\w*)*)$/m, (_line, tools) => `May use: ${[...new Set(tools.split(', ').map((/** @type {string} */ name) => t(stepName(name))))].join(', ')}`)

/** @param {any} question */
export function questionCard(question) {
  const shownAt = Date.now()
  const card = h('div.question', { role: 'group', tabindex: -1, 'aria-label': 'Nyx asks', id: `question-${question.code}` })
  /** @param {'approve' | 'trust' | 'deny'} decision */
  const answer = async (decision) => {
    // The pressed button goes away. Whoever uses the keyboard goes on in the field below, and not at the top of the page.
    const goesOn = card.querySelector(':focus-visible') !== null
    for (const button of card.querySelectorAll('button')) button.disabled = true
    // From here on no fresh page takes the card away before the owner has read how it ended.
    card.dataset.at = String(Date.now())
    try {
      close(await decide(question, decision))
      if (goesOn) (card.closest('.talk')?.querySelector('.composer textarea') ?? card).focus()
    } catch (error) {
      delete card.dataset.at
      for (const button of card.querySelectorAll('button')) button.disabled = false
      toast(error instanceof Error ? error.message : String(error))
    }
  }
  const close = (/** @type {string} */ status) => {
    card.className = 'question answered'
    card.dataset.at = String(Date.now())
    card.replaceChildren(h('small', {}, question.reason, ' ', h('b', {}, endingOf(question, status))))
  }
  const until = when(question.expiresAt).replace('Tomorrow', 'tomorrow')
  if (isHandOver(question)) {
    const site = siteOf(question.detail ?? '')
    card.append(
      h('h3', {}, icon('alert'), h('span', {}, 'Browser needs your attention')),
      h('p', { dir: 'auto' }, t(question.reason)),
      site === '' ? '' : h('p.site', {}, icon('globe'), h('b', { dir: 'auto' }, site)),
      h('div.buttons', {},
        // During a call the card lies over the whole app, so the call ends here.
        h('a.button.primary.wide', { href: handoffPage(question), data: { nav: '1' }, onclick: () => card.closest('dialog')?.close() }, 'Open the page'),
        h('button', { type: 'button', onclick: () => answer('approve') }, 'Done, go on'),
        h('button', { type: 'button', onclick: () => answer('deny') }, 'I won\'t do this')),
      h('small', {}, `Approval expires at ${until}. The action will be skipped.`),
    )
  } else {
    // What she wants to do in her browser or on a computer is told in words of the app, with the names and the text as they are.
    const step = question.toolName === 'teammate_manage' ? t(inPlainWords(question.detail)) : /^(?:browser|computer|payment)/.test(question.toolName) ? t(question.detail) : /^command: [^\n]*$/.test(question.detail) ? question.detail.slice(9) : question.detail
    card.append(
      h('h3', {}, icon('shield'), h('span', {}, question.reason)),
      question.detail ? h('pre', { tabindex: 0, dir: 'auto' }, step) : '',
      h('div.buttons', {},
        h('button.primary', { type: 'button', onclick: () => answer('approve') }, 'Approve'),
        h('button', { type: 'button', onclick: () => answer('deny') }, 'Deny'),
        question.canTrust === false ? '' : h('button.wide', { type: 'button', onclick: () => answer('trust') }, 'Allow for 30 minutes')),
      h('small', {}, question.canTrust === false ? '' : t('The 30 minutes count for steps like this one, only in this chat.') + ' ', `Approval expires at ${until}. Without an answer, nothing happens.`),
    )
  }
  return Object.assign(card, { close, answer, shownAt })
}
