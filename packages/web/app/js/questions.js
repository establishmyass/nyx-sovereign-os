/** The card on which Nyx asks before she does something. */

import { call } from './api.js'
import { h, icon, toast, when } from './dom.js'
import { t } from './i18n.js'
import { signYes } from './server-care.js'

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
      // Your server checks this yes itself, so this device signs the words that stand here.
      const proof = question.needsDevice && decision !== 'deny' ? await signYes(question.detail) : undefined
      const { decided, status } = await call('/api/approvals/decide', { code: question.code, decision, ...(proof === undefined ? {} : { proof }) })
      close(status)
      if (!decided) toast('It was answered already.')
    } catch (error) {
      for (const button of card.querySelectorAll('button')) button.disabled = false
      toast(error instanceof Error ? error.message : String(error))
    }
  }
  const close = (/** @type {string} */ status) => {
    card.className = 'question answered'
    card.replaceChildren(h('small', {}, question.reason, ' ', h('b', {}, question.needsDevice && status === 'finished' ? 'You said yes.' : ENDINGS[status] ?? 'Answered.')))
  }
  card.append(
    h('h3', {}, icon('shield'), h('span', {}, title)),
    question.detail ? h('pre', { tabindex: 0, dir: 'auto' }, /^command: [^\n]*$/.test(question.detail) ? question.detail.slice(9) : question.detail) : '',
    question.toolName === 'browser_cdp:takeover' ? h('p', {}, question.reason) : '',
    h('div.buttons', {},
      h('button.primary', { type: 'button', onclick: () => answer('approve') }, 'Approve'),
      h('button', { type: 'button', onclick: () => answer('deny') }, 'Deny'),
      question.canTrust === false ? '' : h('button.wide', { type: 'button', onclick: () => answer('trust') }, 'Allow for 30 minutes')),
    h('small', {}, question.canTrust === false ? '' : t('The 30 minutes count for steps like this one, only in this chat.') + ' ', `She waits until ${when(question.expiresAt).replace('Tomorrow', 'tomorrow')}. Without an answer, nothing happens.`),
  )
  return Object.assign(card, { close, answer, shownAt })
}
