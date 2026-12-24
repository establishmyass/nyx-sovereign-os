/** The card on which Nyx asks before she does something. */

import { call } from './api.js'
import { h, icon, toast, when } from './dom.js'

/** @type {Record<string, string>} */
const ENDINGS = {
  approved: 'You said yes.',
  started: 'You said yes.',
  finished: 'You said yes, and it is done.',
  denied: 'You said no.',
  expired: 'The time ran out, so she didn\'t do it.',
  cancelled: 'Withdrawn, because the turn was stopped.',
}

/** @param {any} question */
export function questionCard(question) {
  const title = question.toolName === 'browser_cdp:takeover' ? 'She needs you in her browser' : question.reason
  const shownAt = Date.now()
  const card = h('div.question', { role: 'group', 'aria-label': 'Nyx asks', id: `question-${question.code}` })
  /** @param {'approve' | 'trust' | 'deny'} decision */
  const answer = async (decision) => {
    for (const button of card.querySelectorAll('button')) button.disabled = true
    try {
      const { decided, status } = await call('/api/approvals/decide', { code: question.code, decision })
      close(status)
      if (!decided) toast('It was answered already.')
    } catch (error) {
      for (const button of card.querySelectorAll('button')) button.disabled = false
      toast(error instanceof Error ? error.message : String(error))
    }
  }
  const close = (/** @type {string} */ status) => {
    card.className = 'question answered'
    card.replaceChildren(h('small', {}, question.reason, ' ', h('b', {}, ENDINGS[status] ?? 'Answered.')))
  }
  card.append(
    h('h3', {}, icon('shield'), h('span', {}, title)),
    question.detail ? h('pre', { tabindex: 0 }, question.detail) : '',
    question.toolName === 'browser_cdp:takeover' ? h('p', {}, question.reason) : '',
    h('div.buttons', {},
      h('button.primary', { type: 'button', onclick: () => answer('approve') }, 'Approve'),
      h('button', { type: 'button', onclick: () => answer('deny') }, 'Deny'),
      question.canTrust === false ? '' : h('button.plain.small.wide', { type: 'button', onclick: () => answer('trust') }, 'Yes to steps like this in this chat for 30 minutes')),
    h('small', {}, `She waits until ${when(question.expiresAt).replace('Tomorrow', 'tomorrow')}. Without an answer, nothing happens.`),
  )
  return Object.assign(card, { close, answer, shownAt })
}
