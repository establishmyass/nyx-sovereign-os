/** One set of controls in the originating conversation and Activity. */
import { call } from './api.js'
import { ask, h, icon, say, toast, when } from './dom.js'
import { isZh, t } from './i18n.js'
import * as live from './live.js'
import { markdown } from './markdown.js'

const label = (en, zh) => isZh() ? zh : en
const link = (href, words) => h('a', { href, data: { nav: '1' } }, words)
const dollars = usd => `$${Number(usd).toFixed(usd > 0 && usd < 0.1 ? 6 : 2)}`
const decide = (goal, decision, more = {}) => call('/api/activity/goal', { id: goal.id, revision: goal.revision, decision, ...more })
const button = (words, onclick, primary = false) => h(`button.small${primary ? '.primary' : ''}`, { type: 'button', onclick }, words)
const held = goal => goal.question === 'limit' || goal.question === 'budget'

/** An addition never grants money. Recheck the response in case the goal stopped while the owner typed. */
export function tellGoal(goal, decision = 'amend') {
  const revise = decision === 'revise'
  const resume = decision === 'go-on'
  const checked = decision === 'checked'
  return ask({
    title: goal.title, about: goal.why || goal.wish, action: checked ? label('Save decision', '保存决定') : revise ? label('Request revision', '要求修订') : resume ? 'Go on' : 'Save',
    fields: [
      ...(checked ? [h('div', {}, h('label', { for: 'goal-resolution' }, label('What did you verify?', '核对结果')),
        h('select', { id: 'goal-resolution', name: 'resolution' },
          h('option', { value: 'hold' }, label('Still uncertain · Keep paused', '尚不确定，保持暂停')),
          h('option', { value: 'applied' }, label('All took effect · Continue without repeating', '已核实全部生效，继续且不重做')),
          goal.canRetry ? h('option', { value: 'retry' }, label('Did not take effect · Allow one identical retry', '已确认未执行，允许按原参数重试一次')) : ''),
        h('p.note', {}, label('Check the destination and pending drafts first. No confirmation may still mean it went through. If unsure, leave this paused to avoid duplicates. Existing permissions still apply.', '请先检查目标端和待审批的草稿。即使没有收到回执，操作也可能已经生效。无法确认时请保持暂停，以免重复执行。仍需通过现有权限检查。')))] : []),
      h('textarea', { name: 'answer', rows: 3, maxlength: 4000, required: !resume && !checked, 'aria-label': 'Your answer', placeholder: checked ? label('Optional note', '备注（可选）') : resume ? 'Your answer, or leave it empty to let Nyx try again' : 'Anything to add?' }),
    ],
    submit: async form => {
      // Older servers treated arbitrary text in "checked" as permission to resume.
      const saved = await decide(goal, checked ? 'resolve-receipt' : decision, { answer: form.get('answer'), ...(checked ? { resolution: form.get('resolution') } : {}) })
      if (saved.question === 'delivery') toast(label('Still paused. No retry authorized.', '仍在暂停，未授权重试。'))
      else if (held(saved)) toast(label('Saved. Work stays paused at the limit.', '已保存。额度受限，任务仍暂停。'))
      else if (resume && saved.status === 'asking') toast(label('Instructions saved. The task changed. Review it before resuming.', '已保存补充要求。任务有变动，请核对后再继续。'))
      else if (checked) toast(label('Decision saved', '决定已保存'))
      else if (!resume) toast(label('Instructions saved', '已保存补充要求'))
    },
  })
}

function status(goal) {
  if (goal.archivedAt) return label('Archived', '已归档')
  if (goal.acceptedAt) return label('Accepted by you', '你已接受')
  if (goal.question === 'unverified') return goal.receipt?.files.length ? label('Partly done', '部分完成') : label('Not verified', '待核实')
  if (goal.status === 'done') return goal.receipt?.files.length ? label('Done · files checked', '已完成 · 文件已检查') : t('Done')
  if (goal.status === 'dropped') return t('Stopped')
  if (goal.status === 'asking') return goal.why
  if (goal.status === 'waiting') return [t(`Looks again ${when(goal.waitUntil)}.`), goal.why].filter(Boolean).join(' ')
  return t(goal.status === 'paused' ? 'Put aside' : goal.isWorking ? 'In progress' : 'Goes on soon')
}

function evidence(receipt) {
  if (!receipt) return []
  return [
    ...receipt.files.map(file => {
      const href = `/api/library/file?path=${encodeURIComponent(file.path)}&sha256=${file.sha256}`
      return h('a.made', { href, target: '_blank', rel: 'noopener' }, icon('file'),
        h('span', {}, h('b', { dir: 'auto' }, file.path), h('small', {}, `${file.size} B · SHA-256 ${file.sha256.slice(0, 12)} · ${when(receipt.at)}`)), icon('out'))
    }),
    receipt.missing.length ? h('p.error', { dir: 'auto' }, label('Could not verify ', '未能核实 '), receipt.missing.join(', ')) : '',
    h('details', {}, h('summary', {}, label('Model review', '模型复核意见')), h('p.as-written', { dir: 'auto' }, receipt.review)),
  ]
}

/** @type {Record<string, string>} */
const HAPPENED = { refused: 'Looked it over, and it isn\'t done:', answer: 'You:', limits: 'Your new limit:' }

export function goalFold(goal, opened, refresh, inChat = false) {
  const ended = goal.status === 'done' || goal.status === 'dropped'
  const asking = goal.status === 'asking'
  const paused = goal.status === 'paused'
  const delivery = goal.question === 'delivery'
  const canAnswer = asking && !held(goal) && goal.question !== 'unverified' && !delivery
  const direct = decision => async () => {
    try {
      const next = await decide(goal, decision)
      if (decision === 'go-on' && next.status !== 'active') toast(label('Still paused. Review the limits first.', '仍在暂停。请先检查上限。'))
    } catch (error) { say(error) }
    await refresh()
  }
  const then = action => async () => { if (await action()) await refresh() }
  const setLimit = () => ask({
    title: goal.title,
    about: label(`Set new totals for this goal (v${goal.revision}). Leave the AI cost blank to remove the spending limit. Saving does not resume the task.`, `单独调整此任务的总上限（第 ${goal.revision} 版）。金额留空即取消费用上限。保存后仍需手动继续。`),
    action: 'Save', submit: async form => {
      const usd = String(form.get('limitUsd') ?? '').trim()
      const turns = String(form.get('limitTurns') ?? '').trim()
      await decide(goal, 'limit', { ...(usd ? { limitUsd: usd } : goal.limitUsd > 0 ? { removeLimit: true } : {}), ...(turns ? {limitTurns:turns} : goal.limitTurns ? {removeTurnLimit:true} : {}) })
      // A subsequent Answer must use the saved revision, even on a fast double interaction.
      await refresh()
    },
    fields: [
      h('div', {}, h('label', { for: 'goal-limit' }, 'Dollars for this goal'), h('input', { id: 'goal-limit', type: 'text', name: 'limitUsd', inputmode: 'decimal', value: goal.limitUsd > 0 ? String(goal.limitUsd) : '' })),
      h('div', {}, h('label', { for: 'goal-turns' }, label('Turn limit (optional, clear for unlimited)', '轮数上限（选填，留空不限）')), h('input', { id: 'goal-turns', type: 'number', min: 1, name: 'limitTurns', value: goal.limitTurns || '' })),
    ],
  })
  const drop = then(() => ask({ title: 'Give this goal up?', about: `"${goal.title}" stops. What is done already stays.`, action: 'Give up', danger: true, submit: () => decide(goal, 'drop') }))
  const again = then(() => tellGoal(goal, 'revise'))
  const budget = goal.limitUsd > 0 ? label(`${dollars(goal.usedUsd)} of ${dollars(goal.limitUsd)} used.`, `已用 ${dollars(goal.usedUsd)}，上限 ${dollars(goal.limitUsd)}。`) : ''
  const pending = goal.heldUsd > 0 ? label(` · ${dollars(goal.heldUsd)} pending`, ` · ${dollars(goal.heldUsd)} 待结算`) : ''
  return h(`details.fold${inChat ? '.card' : ''}`, { data: { goal: goal.id }, open: opened.get(goal.id) ?? asking, ontoggle: event => { if (event.target.isConnected) opened.set(goal.id, event.target.open) } },
    h('summary.row', {}, h(`span.mark${asking ? '.bad' : goal.status === 'active' ? '.busy' : ''}`, {}, icon(asking ? 'alert' : goal.status === 'done' ? 'check' : goal.status === 'waiting' ? 'clock' : paused || ended ? 'stop' : 'spark')),
      h('span.main', {}, h('b', { dir: 'auto' }, goal.title), h('small', { dir: 'auto' }, status(goal))), icon('arrow')),
    h('div.fold-body', {},
      goal.result ? markdown(goal.result) : '',
      evidence(goal.receipt),
      goal.previousReceipts?.length ? h('details', {}, h('summary', {}, label('Earlier checks', '以前的核验记录')),
        ...goal.previousReceipts.map(previous => h('div', {}, h('b', {}, `v${previous.revision} · ${when(previous.at)}`), evidence(previous)))) : '',
      h('p.note', {}, budget, pending, budget || pending ? ' · ' : '', goal.limitTurns ? label(`${goal.turns}/${goal.limitTurns} turns`, `已用 ${goal.turns}/${goal.limitTurns} 轮`) : label(`${goal.turns} turns`, `已执行 ${goal.turns} 轮`)),
      h('div.buttons', {},
        ended ? '' : [
          delivery ? button(label('Review interrupted steps', '核对中断的操作'), then(() => tellGoal(goal, 'checked')), true) : '',
          canAnswer ? button('Answer', then(() => tellGoal(goal, 'go-on')), true) : '',
          paused || held(goal) ? button('Go on', direct('go-on')) : '',
          button('Add something', then(() => tellGoal(goal))),
          asking && !delivery && goal.question !== 'unverified' ? button('It\'s done', direct('done')) : '',
          paused || asking ? '' : button('Put aside', direct('pause')),
          button('Limit', setLimit), button('Give up', drop),
        ],
        (goal.status === 'done' || goal.question === 'unverified') && !goal.acceptedAt ? button(label('Accept', '接受'), direct('accept'), goal.status === 'done') : '',
        ended || goal.question === 'unverified' ? button(label('Request revision', '要求修订'), again) : '',
        ended && !goal.archivedAt ? button(label('Archive', '归档'), direct('archive')) : ''),
      h('div.buttons', {},
        inChat ? link(`/activity?goal=${encodeURIComponent(goal.id)}`, label('View in Activity', '在动态中查看')) : goal.chat ? link(`/?chat=${encodeURIComponent(goal.chat)}`, label('Original conversation', '原对话')) : '',
        held(goal) ? link('/settings?page=model', label('Model settings', '模型设置')) : ''),
      h('h3', {}, 'What you want'), h('p.as-written', { dir: 'auto' }, goal.wish),
      goal.doneWhen ? h('p', { dir: 'auto' }, label('Done when · ', '完成条件 · '), goal.doneWhen) : '',
      goal.files?.length ? h('p', { dir: 'auto' }, label('Files · ', '文件 · '), goal.files.join(', ')) : '',
      goal.tools ? h('p.note', { dir: 'auto' }, label('Allowed tools · ', '可用工具 · '), goal.tools) : '',
      goal.notes ? [h('h3', {}, 'Notes'), markdown(goal.notes)] : [],
      goal.happened.length ? [h('h3', {}, 'What happened'), ...goal.happened.map(item => h('p', { dir: 'auto' }, h('small', {}, `${when(item.at)} `), [t(HAPPENED[item.kind] ?? ''), item.kind === 'answer' && item.text === '' ? t('Go on') : item.text].filter(Boolean).join(' ')))] : []))
}

/** A stable card survives navigation. The actual goal, receipts and decisions always come from the server. */
export function goalCards(sessionId, onChange = () => {}) {
  const el = h('div.thread')
  const opened = new Map()
  let generation = 0
  let closed = false
  let last = ''
  let hasCards = false
  async function refresh() {
    const current = ++generation
    try {
      const data = await call(`/api/goals?chat=${encodeURIComponent(sessionId)}`)
      if (closed || current !== generation) return
      const serialized = JSON.stringify(data)
      if (serialized === last) return
      last = serialized
      const shown = [...data.goals, ...data.results.slice(0, 3)]
      hasCards = shown.length > 0
      el.replaceChildren(...shown.map(goal => goalFold(goal, opened, refresh, true)))
      if (data.otherResults || data.results.length > 3) el.append(link('/activity?results=1', label('Find earlier results', '找回以前的成果')))
      onChange()
    } catch { /* Offline, keep what the owner was reading. The online event asks again. */ }
  }
  const offs = ['goals:changed', 'online', 'sentinel:approval-requested', 'sentinel:approval-resolved'].map(name => live.on(name, refresh))
  void refresh()
  return { el, refresh, hasCards: () => hasCards, close() { closed = true; for (const off of offs) off() } }
}
