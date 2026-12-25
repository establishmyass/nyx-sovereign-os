/**
 * Her tools for finding things again: more tools, what was said in earlier chats, and which keys are saved.
 * @module @nyx-os/agent/weapons/find-tools
 */

import { defineTool, toolToJsonSchema, type AbilityRegistry, type NyxTool, type ToolRegistry } from '@nyx-os/kernel'
import { showAbilities, stateOf, type AbsentTool } from '../abilities.ts'
import type { AgentParts } from '../parts.ts'
import { abilityNamed, inFront, searchToolSchemas } from '../tool-router.ts'
import { DOCUMENT_START } from '../turn/files.ts'
import { PLAN_START } from '../turn/marks.ts'
import { MACHINE_CHATS } from '../types.ts'

/** The owner typed this message, and it brings no file along. */
function isOwnersMessage({ store }: AgentParts, { sessionId, messageId }: { readonly sessionId: string, readonly messageId: number }): boolean {
  if (store.getSession(sessionId)?.audience !== 'private' || MACHINE_CHATS.test(sessionId)) return false
  const message = store.getMessage(messageId)
  return message?.role === 'user' && !message.content.startsWith(PLAN_START) && !message.content.includes(DOCUMENT_START)
}

const abilityWords = (abilities: AbilityRegistry, name: string): string => { const ability = abilities.ofTool(name); return ability === undefined ? '' : `${ability.name} ${ability.about}` }

export function createFindTools(parts: AgentParts, registry: ToolRegistry, absent: readonly AbsentTool[]): NyxTool[] {
  const { abilities } = parts
  return [
    defineTool({
      name: 'tool_search',
      description: `Get more tools: with the name of an ability, such as "mail", all of its tools, and with a few words about what you want to do, the ones that fit best. You can use them from your next step on, unless \`missing\` says what one still needs. Without a query you get everything that you can do, with what is connected and what is missing.`,
      parameters: {
        query: { type: 'string', description: 'The name of an ability or a tool, or a few English words, such as "turn off a light".' },
        limit: { type: 'integer', description: '10 without it, 25 at most.' },
      },
      execute: async (args, callCtx) => {
        const usable = inFront(registry.list().filter(tool => callCtx.allowedTools?.has(tool.name) !== false))
        // A helper with a few tools of its own needn't hear what the others are.
        const others = callCtx.allowedTools === undefined ? absent : []
        const query = String(args.query ?? '').trim()
        if (query === '') return showAbilities(abilities, usable, others)
        const off = callCtx.allowedTools === undefined ? registry.listAll().filter(({ name }) => abilities.offReason(name) !== undefined) : []
        const known = [...usable.filter(tool => tool.name !== 'tool_search'), ...others.map(({ tool, needs }) => ({ ...tool, missing: () => needs })), ...off.map(tool => ({ ...tool, missing: () => abilities.offReason(tool.name) }))]
        const limit = typeof args.limit === 'number' ? args.limit : 10
        const schemas = known.map(tool => toolToJsonSchema(tool as NyxTool<never, unknown>))
        const ability = abilityNamed(abilities, query)
        const its = ability === undefined ? [] : schemas.filter(({ name }) => abilities.ofTool(name)?.id === ability)
        // One with more tools than fit at once, such as many plugins, needs better words.
        const found = its.length > 0 ? its.slice(0, Math.max(limit, 16)) : searchToolSchemas(schemas, query, limit, name => abilityWords(abilities, name))
        parts.foundTools.add(callCtx.sessionId, found.map(({ name }) => name))
        const hits = await Promise.all(found.map(async ({ name, description }) => ({ name, description, ...await stateOf(known.find(tool => tool.name === name) ?? { name }) })))
        return { found: hits, ...(its.length > found.length ? { more: `${its.length - found.length} more: ${its.slice(found.length).map(({ name }) => name).join(', ')}. Search for one by its name.` } : {}), note: hits.length === 0 ? 'Nothing fits. Try other words, or no query to see everything.' : `You can call these now${hits.some(hit => 'missing' in hit) ? ', except where something is missing' : ''}.` }
      },
    }),
    defineTool({
      name: 'session_recall',
      behind: 'memory_recall',
      description: 'Search the text of earlier conversations, in every app. What you noted about the owner is in memory_recall.',
      parameters: {
        query: { type: 'string', required: true, description: 'A few words that were said.' },
        limit: { type: 'integer', description: '15 without it.' },
      },
      execute: args => ({
        hits: parts.store.searchMessages(
          String(args.query ?? ''),
          typeof args.limit === 'number' ? args.limit : 15,
        ).map(hit => ({ ...hit, ...(isOwnersMessage(parts, hit) ? { from: 'owner' } : {}) })),
      }),
    }),
    defineTool({
      name: 'vault_status',
      description: 'See which keys for AI models, search, chat apps and services are saved, without their values. The owner adds one in the app under Settings, Saved keys. Mailboxes and logins for websites aren\'t among them.',
      parameters: {
        keys: { type: 'array', items: { type: 'string' }, description: 'Ask for these names, such as the key of a tool that you made. Without it, all that Nyx knows by name.' },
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
