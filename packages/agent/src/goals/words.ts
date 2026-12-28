/**
 * What she reads at the start of a turn for a goal, and what the second look reads.
 * @module @nyx-os/agent/goals/words
 */

import type { Goal, GoalEvent, GoalStep } from './types.ts'

// Automatic resumption must never ask a model to reconstruct a truncated argument.
export const STEP_INPUT_LIMIT = 300
const cut = (text: string, most: number): string => text.length <= most ? text : `${text.slice(0, most)}…`
const money = (usd: number): string => `$${usd.toFixed(2)}`

/** The lines that a page or a mail may have written stand between marks, and can't close them. */
const quote = (text: string): string => `<<<\n${text.replaceAll('<<<', '').replaceAll('>>>', '')}\n>>>`

export const showSteps = (steps: readonly GoalStep[], most: number): string => steps
  .map(({ tool, input, output, ok, unknownDelivery, uncertainChange }) => `- ${tool} ${cut(input, STEP_INPUT_LIMIT)}\n  ${ok ? '' : unknownDelivery || uncertainChange ? 'UNCONFIRMED. Do not assume failure or retry: ' : 'DID NOT WORK: '}${cut(output.replace(/\s+/g, ' ').trim(), most)}`).join('\n')

/** What happened since the last turn that came to its end began. One that was cut off may have done nothing about what it heard. */
export function sinceLastTurn(events: readonly GoalEvent[]): readonly GoalEvent[] {
  const ended = events.findLastIndex(event => event.kind === 'ended')
  return events.slice(events.slice(0, Math.max(0, ended)).findLastIndex(event => event.kind === 'began') + 1)
}

/** What happened since her last turn that she can't know from her notes. */
function news(events: readonly GoalEvent[]): string[] {
  const since = sinceLastTurn(events)
  return since.flatMap(({ kind, text }) => {
    if (kind === 'claimed' && !since.some(event => event.kind === 'refused')) return ['You said that it is done, and nobody has looked it over yet. If nothing is missing, say so again.']
    if (kind === 'refused') return [`You said that it is done, and a second look said no: ${text}`]
    if (kind === 'answer') return [text === '' ? 'The owner says: go on.' : `The owner answered: ${text}`]
    return []
  })
}

export interface TurnWords {
  readonly goal: Goal
  readonly events: readonly GoalEvent[]
  /** What the last whole turn did that isn't in her notes. */
  readonly unsaid: readonly GoalStep[]
  /** What the turns after it did, when a restart, a break in the line or the owner cut them off. */
  readonly cutOff: readonly GoalStep[] | undefined
}

export function turnMessage({ goal, events, unsaid, cutOff }: TurnWords): string {
  const happened = [
    ...unsaid.length === 0 ? [] : [`This isn't in your notes, but you did it in your last turn:\n${showSteps(unsaid, 300)}`],
    ...news(events),
    ...goal.status === 'waiting' ? [`You waited for this: ${goal.why}. The time is over now.`] : [],
    ...cutOff === undefined ? [] : [cutOff.length === 0 ? 'Your last turn was cut off before it did anything.' : `Your last turn was cut off, so your notes may miss something. It did this already:\n${showSteps(cutOff, 300)}\nLook whether it worked before you do any of it again.`],
  ]
  return [
    `[Goal] "${goal.title}", turn ${goal.turns + 1}. The owner isn't here, so work on your own.`,
    `What they want, in their words:\n${goal.wish}`,
    goal.doneWhen === '' ? '' : `It is done when: ${goal.doneWhen}`,
    goal.files.length === 0 ? '' : `Required workspace files: ${goal.files.join(', ')}. Use workspace-relative paths in all tool calls, notes and results. Read named files directly. Do not expose absolute host paths.`,
    `Your notes: ${goal.notes === '' ? 'none yet, because this is the first turn.' : `\n${goal.notes}`}`,
    happened.length === 0 ? '' : `Since then:\n${happened.map(line => `- ${line}`).join('\n')}`,
    'Get on with it as far as you can in this turn, in whatever order makes sense. The next turn begins with these lines and nothing else, so what isn\'t in your notes is lost: what is done and where it is, what you found out, what comes next. Before a step that somebody else will see, make sure that you didn\'t do it already.',
    'End with goal_update, once: "done" with what came out, "waiting" when only time helps, "stuck" when only the owner can say how it goes on, or "working" for another turn. The owner is told by itself when it ends or needs them, so send them no message about it.',
    `So far it took ${money(goal.usedUsd)} of ${money(goal.limitUsd)}.`,
  ].filter(Boolean).join('\n\n')
}

/** What the turn is about, for whoever chooses the model. The limit in dollars and the rules in the message are the same for every goal. */
export const aboutTurn = ({ goal, events, unsaid, cutOff }: TurnWords): string =>
  [goal.title, goal.wish, goal.doneWhen, goal.notes, ...news(events), ...[...unsaid, ...(cutOff ?? [])].map(step => step.input)].filter(Boolean).join('\n')

/** What stands in the chat where a goal began. The first line is the program's, in the language that the owner used for it. */
export function newsInChat({ title, wish, result, why }: Goal, is: 'done' | 'asks'): string {
  const isChinese = /\p{Script=Han}/u.test(`${title}${wish}`)
  const head = is === 'done' ? isChinese ? `完成了：${title}` : `Done: ${title}` : isChinese ? `需要你：${title}` : `I need you for this: ${title}`
  return `**${head}**\n\n${is === 'done' ? result : why}`
}

export const NO_REPORT = 'You stopped without goal_update, so nobody knows how it stands. If something small is missing, do it now. Then call goal_update once.'

export const checkMessage = (goal: Goal, claim: string, steps: readonly GoalStep[]): string => [
  `[Goal check] "${goal.title}". Somebody worked on this and says that it is done. Find out whether that is true. You only look, and change nothing.`,
  `What the owner wants, in their words:\n${goal.wish}`,
  goal.doneWhen === '' ? '' : `It is done when: ${goal.doneWhen}`,
  goal.files.length === 0 ? '' : `Required workspace files: ${goal.files.join(', ')}. Use workspace-relative paths in all tool calls, notes and results. Read named files directly. Do not expose absolute host paths.`,
  `What they say came out:\n${quote(claim)}`,
  goal.notes === '' ? '' : `Their notes:\n${quote(cut(goal.notes, 6000))}`,
  steps.length === 0 ? 'They did no step in their last turn.' : `What their last steps really answered:\n${quote(showSteps(steps, 1500))}`,
  'Go by what the steps answered and by what you see yourself, and not by what they say. Where a file, a page or a table should be there, open it. All of what the owner wants has to be there, not a part. Something that nobody can check any more, such as a message that went out, counts when its step says that it worked.',
  'End with one line, and nothing after it: "MET: " and what shows it, "NOT YET: " and what is missing, or "IMPOSSIBLE: " and why nobody could do it.',
].filter(Boolean).join('\n\n')

export type Verdict = { readonly is: 'met' | 'not-yet' | 'impossible', readonly why: string }

export const NO_VERDICT = 'Now write only that one last line: "MET: ", "NOT YET: " or "IMPOSSIBLE: ", and why.'

/** Only the very last line counts. One further up may stand in a page that the answer quotes. */
export function readVerdict(text: string): Verdict | undefined {
  const found = /(?:^|\n)[ \t*_`#]*(MET|NOT YET|IMPOSSIBLE)[ \t*_`]*[:\uFF1A][ \t*_`]*([^\n]*)$/i.exec(text.trim())
  if (found === null) return undefined
  const is = ({ 'MET': 'met', 'NOT YET': 'not-yet', 'IMPOSSIBLE': 'impossible' } as const)[(found[1] ?? '').toUpperCase() as 'MET']
  return { is, why: (found[2] ?? '').trim().slice(0, 600) }
}
