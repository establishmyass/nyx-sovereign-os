/**
 * Her tools for finding things again: more tools, what was said in earlier chats, and which keys are saved.
 * @module @nyx-os/agent/weapons/find-tools
 */

import { MACHINE_CHATS, defineTool, helperOfChat, toolToJsonSchema, type AbilityRegistry, type NyxTool, type NyxToolCallContext, type ToolRegistry } from '@nyx-os/kernel'
import { MAIN_BOT } from '@nyx-os/memory'
import { MemoryView } from '../turn/remembered.ts'
import { showAbilities, stateOf, type AbsentTool } from '../abilities.ts'
import { ONLY_OWN_WORK } from '../audience.ts'
import { reaches } from '../chat-search.ts'
import { ownerTime } from '../owner-time.ts'
import type { AgentParts } from '../parts.ts'
import type { StoredMessageRecord } from '../session-store.ts'
import { abilityNamed, inFront, searchToolSchemas } from '../tool-router.ts'
import { DOCUMENT_START } from '../turn/files.ts'
import { PLAN_START } from '../turn/marks.ts'
import { readNumber } from './context-tool.ts'

/** So many characters of a message at once. */
const PIECE = 12_000
/** So many messages at once, when she looks through a part. */
const MOST_BEGINNINGS = 40

/** A search snippet or the next page of a file may omit the inline heading. Keep its source with the excerpt. */
const excerptSource = ({ content, sourceKinds }: StoredMessageRecord): object =>
  content.includes('[Attached Document: ') || sourceKinds?.some(kind => kind !== 'tool') ? { source: '[Attached Document: conversation excerpt]' } : {}

/** The owner typed this message, and it brings no file along. */
function isOwnersMessage({ store }: AgentParts, { sessionId, role, content }: StoredMessageRecord): boolean {
  if (store.getSession(sessionId)?.audience !== 'private' || MACHINE_CHATS.test(sessionId)) return false
  return role === 'user' && !content.startsWith(PLAN_START) && !content.includes(DOCUMENT_START)
}

/**
 * Who a message is from, as the shield reads it. `here`: it stands in the same work, and nothing says that a stranger
 * wrote it. The shield looks for itself whether that conversation holds text from outside.
 */
function whoseIs(parts: AgentParts, message: StoredMessageRecord, work: readonly string[]): { from?: 'owner' | 'here' } {
  const { sessionId, content } = message
  if (isOwnersMessage(parts, message)) return { from: 'owner' }
  return reaches({ chats: false, work: work.slice(0, 1) }, sessionId) && !/SPOTLIGHT|<<<\n/.test(content) && !content.includes(DOCUMENT_START) ? { from: 'here' } : {}
}

/** A message as it was, with the calls that she made in it. */
const wholeOf = ({ content, toolCalls }: StoredMessageRecord): string =>
  [content, ...toolCalls.map(call => `You called ${call.name}: ${JSON.stringify(call.arguments)}`)].filter(Boolean).join('\n\n')

/** One message by its number, or the beginnings of several. It has the shape of a search, because the shield reads that. */
function openMessages(parts: AgentParts, { sessionId, allowedTools, helperId }: NyxToolCallContext, number: number, to: number | undefined, piece: number): object {
  const { store } = parts
  const bot = helperId ?? helperOfChat(sessionId)
  const reach = store.reachOf(sessionId, allowedTools?.has(ONLY_OWN_WORK) === true, bot)
  const view = new MemoryView(parts.memory, bot ?? MAIN_BOT)
  const message = store.getMessage(number)
  if (message === undefined || !reaches(reach, message.sessionId) || !view.mayRead(message)) return { hits: [], note: `There is no message #${number} that you can open from here.` }
  const show = (item: StoredMessageRecord): object => ({
    ...excerptSource(item),
    sessionId: item.sessionId, messageId: item.id, role: item.role, at: ownerTime(item.createdAt, parts.ownerTimeZone()),
    ...(item.toolName === undefined ? {} : { tool: item.toolName }), ...whoseIs(parts, item, reach.work),
  })
  if (to !== undefined && to > number) {
    const all = store.listMessagesAfter(message.sessionId, number - 1).filter(item => item.id <= to && view.mayRead(item))
    const shown = all.slice(0, MOST_BEGINNINGS)
    return { hits: shown.map(item => ({ ...show(item), begins: wholeOf(item).slice(0, 200).toWellFormed() })), ...(all.length > shown.length ? { more: `Go on from #${all[shown.length]?.id}.` } : {}) }
  }
  const text = wholeOf(message)
  const pieces = Math.max(1, Math.ceil(text.length / PIECE))
  const at = Math.min(pieces, Math.max(1, piece))
  const pictures = at === 1 ? message.attachments?.filter(({ kind }) => kind === 'image') ?? [] : []
  return {
    hits: [{ ...show(message), ...store.neighboursOf(message), ...(pieces === 1 ? {} : { part: at, parts: pieces }), text: text.slice((at - 1) * PIECE, at * PIECE).toWellFormed() }],
    ...(pictures.length === 0 ? {} : { __nyxAttachments: pictures }),
  }
}

function abilityWords(abilities: AbilityRegistry, name: string, query: string): string {
  const ability = abilities.ofTool(name)
  if (!ability) return ''
  // Reuse the same localized hints used to select tools at the start of a turn.
  const hint = ability.words?.exec(query)?.[0] ?? ''
  return `${ability.name} ${ability.about} ${/\p{Script=Han}/u.test(hint) ? hint : ''}`
}

export function createFindTools(parts: AgentParts, registry: ToolRegistry, absent: readonly AbsentTool[]): NyxTool[] {
  const { abilities } = parts
  return [
    defineTool({
      name: 'tool_search',
      description: 'Find tools by name, ability or purpose. Matches become callable next step unless a prerequisite is missing. Omit the query for an overview.',
      parameters: {
        query: { type: 'string', description: 'Tool name, category or task (中文 / English).' },
        limit: { type: 'integer', description: 'Up to 25 matches, default 4.' },
        offset: { type: 'integer', description: 'Use nextOffset to continue.' },
      },
      execute: async (args, callCtx) => {
        // The consultation channel is offered directly to a live worker.
        // It is never a discoverable user capability, even on a restricted tool list.
        const usable = inFront(registry.list().filter(tool => tool.name !== 'ask_nyx' && callCtx.allowedTools?.has(tool.name) !== false))
        // A helper with a few tools of its own needn't hear what the others are.
        const others = callCtx.allowedTools === undefined ? absent : []
        const query = String(args.query ?? '').normalize('NFKC').trim().slice(0, 4000)
        if (query === '') return showAbilities(abilities, usable, others, callCtx)
        const off = callCtx.allowedTools === undefined ? registry.listAll().filter(({ name }) => name !== 'ask_nyx' && abilities.offReason(name) !== undefined) : []
        const known = [...usable.filter(tool => tool.name !== 'tool_search'), ...others.map(({ tool, needs }) => ({ ...tool, missing: () => needs })), ...off.map(tool => ({ ...tool, missing: () => abilities.offReason(tool.name) }))]
        const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(25, Math.floor(args.limit))) : 4
        const offset = typeof args.offset === 'number' ? Math.max(0, Math.floor(args.offset)) : 0
        const ability = abilityNamed(abilities, query)
        const exact = known.find(tool => tool.name === query)
        // An exact name or category lookup never needs to materialize every parameter schema.
        const matches = exact ? [exact] : ability
          ? known.filter(({ name }) => abilities.ofTool(name)?.id === ability)
          : searchToolSchemas(known.map(tool => toolToJsonSchema(tool as NyxTool<never, unknown>)), query, limit, name => abilityWords(abilities, name, query), offset, true)
        const page = exact || ability ? matches.slice(offset, offset + limit + 1) : matches
        const found = page.slice(0, limit)
        parts.foundTools.add(callCtx.sessionId, found.map(({ name }) => name))
        const hits = await Promise.all(found.map(async ({ name, description }) => ({ name, description: description.slice(0, 240), ...await stateOf(known.find(tool => tool.name === name) ?? { name }, callCtx) })))
        return { found: hits, ...(page.length > limit ? { nextOffset: offset + limit } : {}), note: hits.length === 0 ? 'Nothing fits. Try other words, or no query to see everything.' : `You can call these now${hits.some(hit => 'missing' in hit) ? ', except where something is missing' : ''}.` }
      },
    }),
    defineTool({
      name: 'session_recall',
      behind: 'memory_recall',
      description: 'Search what was said, also in what was left out here, and in every app where you may look there. Or open one message by its number.',
      parameters: {
        query: { type: 'string', description: 'A few words that were said. The best match comes first.' },
        limit: { type: 'integer', description: '15 without it.' },
        number: { type: 'integer', description: 'Open this message, such as 12 for #12.' },
        to: { type: 'integer', description: 'With number: how each message from there to this one begins.' },
        part: { type: 'integer', description: 'Of a long message, the part that you want. 1 without it.' },
      },
      execute: (args, callCtx) => {
        const number = readNumber(args.number)
        if (number !== undefined) return openMessages(parts, callCtx, number, readNumber(args.to), readNumber(args.part) ?? 1)
        const bot = callCtx.helperId ?? helperOfChat(callCtx.sessionId)
        const reach = parts.store.reachOf(callCtx.sessionId, callCtx.allowedTools?.has(ONLY_OWN_WORK) === true, bot)
        const view = new MemoryView(parts.memory, bot ?? MAIN_BOT)
        const hits = parts.store.searchMessages(String(args.query ?? ''), typeof args.limit === 'number' ? args.limit : 15, reach)
        return {
          hits: hits.flatMap((hit) => {
            const message = parts.store.getMessage(hit.messageId)
            if (message === undefined || !view.mayRead(message)) return []
            return [{ ...excerptSource(message), ...hit, ...whoseIs(parts, message, reach.work) }]
          }),
        }
      },
    }),
    defineTool({
      name: 'vault_status',
      description: 'See which keys for AI models, search, chat apps and services are saved, without their values. The owner adds one in the app under Settings, Saved keys. Mailboxes and logins for websites aren\'t among them.',
      parameters: {
        keys: { type: 'array', items: { type: 'string' }, description: 'Ask for these names, such as the key of a plugin. Without it, all that Nyx knows by name.' },
      },
      execute: (args) => {
        const targetKeys = Array.isArray(args.keys) && args.keys.length > 0
          ? args.keys.map(String)
          : [...new Set(abilities.keys().map(({ name }) => name))]
        const { vault } = parts
        if (vault !== undefined) {
          return { entries: vault.listSecretStatus(targetKeys) }
        }
        return {
          entries: targetKeys.map(key => ({
            key,
            configured: Boolean(process.env[key]),
            source: process.env[key] ? 'process-env' : 'missing',
          })),
        }
      },
    }),
  ]
}
