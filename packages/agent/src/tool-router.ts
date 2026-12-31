/**
 * Which tools she sees. A few that nearly every job needs are always there. The others stand behind one line for each
 * ability, and come when she asks for them, when the message is about them, or when a text in front of her names them.
 * Discoveries stay for a turn. Only recent actual calls carry over to follow-ups.
 * @module @nyx-os/agent/tool-router
 */

import type { AbilityRegistry, NyxTool, NyxToolSchema } from '@nyx-os/kernel'
import { isFromPlugin } from './abilities.ts'

/** In this order, so that a provider can keep the start of every request. */
export const ALWAYS_THERE: readonly string[] = [
  'tool_search',
  'web_search',
  'web_fetch',
  'bash_exec',
  'fs_read',
  'fs_write',
  'fs_edit',
  'file_show',
  'memory_recall',
  'memory_remember',
  'memory_learn',
  'context_fold',
  'schedule_manage',
  'goal_start',
  'goal_answer',
  'goal_list',
  'project_task',
]
/** A helper or a plan with so few tools of its own sees all of them. */
const FEW = 18
/** More than this at once, and the ones that came first go again. */
const MOST_FOUND = 40
/** An ability with more tools than this, such as many plugins, brings only what fits. */
const MOST_OF_ONE = 12
/** So many conversations are kept in mind. An older one gets back what it used. */
const MOST_CONVERSATIONS = 300

/** The tools that she got in each conversation, beside the ones that are always there. */
export class FoundTools {
  private readonly all = new Map<string, Set<string>>()
  /** @param usedBefore the names of the tools that a conversation used, for one from before a restart */
  constructor(private readonly usedBefore: (sessionId: string) => readonly string[]) {}

  /** A topic match is a hint for this turn, not permanent demand. */
  beginTurn(sessionId: string, used: readonly string[]): void {
    this.all.delete(sessionId)
    this.in(sessionId, used)
  }

  in(sessionId: string, recent?: readonly string[]): ReadonlySet<string> {
    const known = this.all.get(sessionId)
    if (known !== undefined) return known
    const oldest = this.all.size >= MOST_CONVERSATIONS ? this.all.keys().next().value : undefined
    if (oldest !== undefined) this.all.delete(oldest)
    const found = new Set<string>()
    this.all.set(sessionId, found)
    this.add(sessionId, recent ?? this.usedBefore(sessionId))
    return found
  }

  add(sessionId: string, names: Iterable<string>): void {
    const found = this.in(sessionId) as Set<string>
    for (const name of names) if (!ALWAYS_THERE.includes(name)) found.add(name)
    for (const name of found) { if (found.size <= MOST_FOUND) break; found.delete(name) }
  }
}

type Known = Pick<NyxTool, 'name' | 'behind'>

/** Without the steps that stand behind a tool which she has too. */
export function inFront<T extends Known>(tools: readonly T[]): T[] {
  const names = new Set(tools.map(({ name }) => name))
  return tools.filter(({ behind }) => behind === undefined || !names.has(behind))
}

/**
 * What she sees for the next step. `isLimited`: only some tools are allowed here. `hasPlace`: whether a tool belongs to
 * an ability. She would never hear of one that doesn't, so it is there.
 */
export function selectTools<T extends Known>(usable: readonly T[], found: ReadonlySet<string>, isLimited: boolean, hasPlace: (name: string) => boolean): T[] {
  const tools = inFront(usable)
  if (isLimited && tools.length <= FEW) return tools
  const byName = new Map(tools.map(tool => [tool.name, tool]))
  const homeless = tools.map(({ name }) => name).filter(name => !hasPlace(name) && !ALWAYS_THERE.includes(name) && !found.has(name))
  return [...ALWAYS_THERE, ...homeless, ...found].flatMap(name => byName.get(name) ?? [])
}

/** Tools whose names stand in a text that she reads, such as a skill or a rule of the owner. */
export function toolsNamedIn(text: string, tools: readonly Known[]): string[] {
  const words = new Set(text.match(/\b[a-z][a-z\d]*(?:_[a-z\d]+)+\b/gi) ?? [])
  return tools.filter(({ name }) => words.has(name)).map(({ name, behind }) => behind ?? name)
}

/** Tools of the abilities that a message is about. */
export function toolsForMessage(message: string, abilities: AbilityRegistry, tools: readonly NyxTool<never, unknown>[]): string[] {
  const words = ` ${message.slice(0, 4000).toLowerCase()} `
  const there = inFront(tools)
  return abilities.list().filter(({ id }) => abilities.isOn(id)).flatMap(({ tools: names, words: about }) => {
    const its = there.filter(({ name }) => names?.test(name) === true)
    if (its.length <= MOST_OF_ONE && about?.test(words) === true) return its.map(({ name }) => name)
    // With many plugins, only the ones that the message names.
    return its.filter(({ name }) => { const [, plugin = ''] = isFromPlugin(name) ? /^mcp_([a-z\d]{3,})_/.exec(name) ?? [] : []; return plugin !== '' && words.includes(plugin) }).slice(0, MOST_OF_ONE).map(({ name }) => name)
  })
}

/** One line for each ability that has more tools than she sees now. */
export function listAbilities(abilities: AbilityRegistry, tools: readonly Known[]): string {
  const more = inFront(tools).filter(({ name }) => !ALWAYS_THERE.includes(name))
  const lines = abilities.list().filter(({ id, tools: names }) => abilities.isOn(id) && more.some(({ name }) => names?.test(name) === true)).map(({ id, about, now }) => {
    const what = now?.() ?? ''
    return `- ${id}: ${about}${what === '' ? '' : ` Now: ${what}.`}`
  })
  const off = abilities.list().filter(({ id }) => !abilities.isOn(id)).map(({ name }) => name)
  return [
    '## What else you can do',
    'Before saying you can\'t, use `tool_search` with an ability below. Its tools appear next step. “You” below means the owner.',
    ...lines,
    ...(off.length === 0 ? [] : [`The owner has these switched off: ${off.join(', ')}. If one would help, say so.`]),
  ].join('\n')
}

/** Whether a call can run although she has never seen how its tool works. Otherwise what she has to know. */
export function howItWorks({ name, description, inputSchema }: NyxToolSchema, args: Readonly<Record<string, unknown>>): string | undefined {
  const { properties = {}, required = [] } = inputSchema as { readonly properties?: Readonly<Record<string, unknown>>, readonly required?: readonly string[] }
  if (required.every(key => args[key] !== undefined) && Object.keys(args).every(key => Object.hasOwn(properties, key))) return undefined
  return `This didn't run, because you had not seen yet how "${name}" works. You have it now, so call it again. ${description}\nIts arguments: ${JSON.stringify(inputSchema)}`
}

/** An ability that is meant with a word such as "mail" or "Mail and calendar". */
export const abilityNamed = (abilities: AbilityRegistry, word: string): string | undefined => {
  const wanted = word.trim().toLowerCase()
  return abilities.list().find(({ id, name }) => id === wanted || name.toLowerCase() === wanted)?.id
}

export function searchToolSchemas(
  allSchemas: readonly NyxToolSchema[],
  query: string,
  limit: number = 10,
  /** More words about a tool, such as the name of its ability. */
  aboutTool: (name: string) => string = () => '',
): NyxToolSchema[] {
  const words = [...new Set(queryWords(query.slice(0, 4000)))].filter(word => word.length > 1 && !FILLER.has(word))
  const scores = new Map<string, number>()
  const texts = allSchemas.map(({ name, description, inputSchema }) => ({ name, inName: spaced(name), about: spaced(`${description} ${aboutTool(name)}`), details: spaced(JSON.stringify(inputSchema)) }))
  for (const word of words) {
    // "lights" finds "light", and "commit" finds "commits". "off" doesn't find "handoff".
    const stem = ` ${word.length > 4 ? word.replace(/(?:ing|es|s)$/, '') : word}`
    const cjk = CJK.test(word)
    const fits = (text: string): number => text.includes(` ${word} `) ? 1.5 : text.includes(cjk ? word : stem) ? 1 : 0
    const found = texts.map(({ name, inName, about, details }) => ({ name, score: 3 * fits(inName) || fits(about) || 0.5 * fits(details) })).filter(({ score }) => score > 0)
    // A word that stands nearly everywhere says little.
    for (const { name, score } of found) scores.set(name, (scores.get(name) ?? 0) + score * Math.log2(1 + texts.length / found.length))
  }
  return allSchemas
    .filter(schema => scores.has(schema.name))
    .sort((a, b) => (scores.get(b.name) ?? 0) - (scores.get(a.name) ?? 0))
    .slice(0, Math.max(1, Math.min(25, limit)))
}

// ICU is already part of Node. Split only the query, not every tool's JSON schema.
const CJK = /[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}]/u
let segmenter: Intl.Segmenter | undefined
function queryWords(query: string): string[] {
  const words = spaced(query).trim().split(' ')
  if (!CJK.test(query)) return words
  segmenter ??= new Intl.Segmenter('zh', { granularity: 'word' })
  return words.flatMap(word => CJK.test(word) ? [word, ...Array.from(segmenter!.segment(word), part => part.segment)] : [word])
}

const spaced = (text: string): string => ` ${text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `
const FILLER = new Set(['帮我', '一下', '请问', '看看', '一个', '什么', '可以', '如何', 'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'by', 'as', 'is', 'it', 'me', 'my', 'we', 'do', 'if', 'for', 'with', 'from', 'that', 'this', 'use', 'how', 'can', 'you', 'your', 'one', 'all', 'any', 'owner', 'something', 'anything', 'everything', 'someone', 'somebody', 'please'])
