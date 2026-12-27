/**
 * The kinds of work that the agent tells apart, and how hard she thinks for each unless the owner says otherwise.
 * @module @nyx-os/router/work
 */

import type { ReasoningEffort } from '@nyx-os/llm'
import type { ModelRoleId } from './types.ts'

/**
 * `check` is the second look at a goal, and `repair` the turn after it said "not yet" or after one that brought nothing
 * new. `notes` are all the small questions that she asks a model for herself.
 */
export type WorkKind = 'chat' | 'helper' | 'goal' | 'check' | 'repair' | 'plan' | 'notes' | 'picture'

export const EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high']

export const USUAL_EFFORT: Readonly<Record<WorkKind, ReasoningEffort>> = {
  chat: 'medium', helper: 'medium', goal: 'medium', check: 'medium', repair: 'high', plan: 'low', notes: 'low', picture: 'medium',
}

/** Work that was handed to the strong model on purpose. */
export const isHard = (role: ModelRoleId): boolean => role === 'architect' || role === 'researcher'

/** Money, messages to others or a deadline. With these nothing is tried out. Rather one too many than one too few. */
const NO_TRIES = /\b(?:pay|paid|payments?|buy|purchase|order|invoice|bank|transfer|refund|tax|money|dollars?|euros?|price|cost|send|e-?mails?|mail|messages?|reply|answer (?:him|her|them)|post|publish|tweet|book|cancel|sign|deadline|due|until|urgent|asap|today|tonight|tomorrow|by (?:mon|tues|wednes|thurs|fri|satur|sun)day)\b|[$€£¥]|\b\d{1,2}(?::\d{2}|\s?(?:am|pm))\b|付款|支付|购买|订单|发票|转账|退款|税|钱|价格|发送|发给|邮件|消息|短信|回复|发布|预订|取消|签|截止|之前|紧急|今天|今晚|明天/i
export const mayTryOut = (words: string): boolean => !NO_TRIES.test(words)
