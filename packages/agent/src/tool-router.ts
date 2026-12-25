/**
 * Role-aware dynamic tool selector & keyword `tool_search` ranker
 * preventing prompt bloat as native + MCP tool catalogs grow.
 * @module @nyx-os/agent/tool-router
 */

import type { NyxToolSchema } from '@nyx-os/kernel'
import type { ModelRoleId } from '@nyx-os/router'
import { isFromPlugin } from './abilities.ts'

/** What nearly every conversation may need. A short list costs less and leads to better choices. */
const EVERYDAY_TOOLS = new Set<string>([
  'tool_search',
  'web_search',
  'web_fetch',
  'browser',
  'bash_exec',
  'process_manage',
  'fs_read',
  'fs_write',
  'fs_edit',
  'fs_list',
  'fs_search',
  'data_query',
  'attached_file',
  'memory_learn',
  'memory_remember',
  'memory_recall',
  'memory_supersede',
  'memory_forget',
  'session_recall',
  'schedule_manage',
  'memory_commitment_add',
  'memory_commitment_done',
  'channel_send',
  'mail_search',
  'mail_read',
  'mail_draft',
  'mail_organize',
  'calendar_look',
  'calendar_draft',
  'artifact_publish',
  'file_show',
  'tracker_make',
  'tracker_change',
  'library_look',
  'persona_tune',
  'subagent_delegate',
  'mission_create',
  'mission_step_update',
  'mission_answer',
  'skill_read',
  'server_look',
  'server_change',
])

/** More tools for the roles that work on one kind of thing. */
const ROLE_PREFIXES: Partial<Record<ModelRoleId, readonly string[]>> = {
  architect: ['mission_', 'git_', 'skill_', 'mesh_'],
  coder: ['git_', 'forge_', 'mcp_', 'ssh_', 'skill_'],
  researcher: ['email_', 'memory_'],
  'heartbeat-daemon': ['pulse_', 'mission_', 'email_', 'mesh_', 'router_status', 'memory_commitment_'],
  'private-local': ['git_', 'skill_'],
}

/** Tools that the owner added: plugins, and tools that she made with them. */
const isAdded = (name: string): boolean => name.startsWith('custom_') || isFromPlugin(name)
/** With more plugins than this, she finds their tools with `tool_search`. */
const MAX_ADDED_TOOLS = 40

export function selectToolsForTurn(
  allSchemas: readonly NyxToolSchema[],
  options: {
    readonly role: ModelRoleId
    readonly mode: 'all' | 'role-smart'
    readonly sessionUnlocked: ReadonlySet<string>
    readonly allowedTools?: readonly string[]
  },
): NyxToolSchema[] {
  let pool = [...allSchemas]
  if (options.allowedTools !== undefined && options.allowedTools.length > 0) {
    const allow = new Set([...options.allowedTools, 'tool_search'])
    pool = pool.filter(s => allow.has(s.name))
  }
  const smartActive = options.mode === 'role-smart' || (options.allowedTools === undefined && pool.length > 96)
  if (!smartActive) return pool.slice(0, 128)

  const prefixes = ROLE_PREFIXES[options.role] ?? []
  const showAdded = pool.filter(schema => isAdded(schema.name)).length <= MAX_ADDED_TOOLS
  return pool.filter((schema) => {
    if (EVERYDAY_TOOLS.has(schema.name) || (showAdded && isAdded(schema.name))) return true
    if (options.sessionUnlocked.has(schema.name)) return true
    return prefixes.some(prefix => schema.name.startsWith(prefix))
  }).slice(0, 128)
}

export function searchToolSchemas(
  allSchemas: readonly NyxToolSchema[],
  query: string,
  limit: number = 10,
  /** More words about a tool, such as the name of its ability. */
  aboutTool: (name: string) => string = () => '',
): NyxToolSchema[] {
  const words = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}]+/u))].filter(word => word.length > 1 && !FILLER.has(word))
  const scores = new Map<string, number>()
  const texts = allSchemas.map(({ name, description, inputSchema }) => ({ name, inName: spaced(name), about: spaced(`${description} ${aboutTool(name)}`), details: spaced(JSON.stringify(inputSchema)) }))
  for (const word of words) {
    // "lights" finds "light", and "commit" finds "commits". "off" doesn't find "handoff".
    const stem = ` ${word.length > 4 ? word.replace(/(?:ing|es|s)$/, '') : word}`
    const fits = (text: string): number => text.includes(` ${word} `) ? 1.5 : text.includes(stem) ? 1 : 0
    const found = texts.map(({ name, inName, about, details }) => ({ name, score: 3 * fits(inName) || fits(about) || 0.5 * fits(details) })).filter(({ score }) => score > 0)
    // A word that stands nearly everywhere says little.
    for (const { name, score } of found) scores.set(name, (scores.get(name) ?? 0) + score * Math.log2(1 + texts.length / found.length))
  }
  return allSchemas
    .filter(schema => scores.has(schema.name))
    .sort((a, b) => (scores.get(b.name) ?? 0) - (scores.get(a.name) ?? 0))
    .slice(0, Math.max(1, Math.min(25, limit)))
}

const spaced = (text: string): string => ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `
const FILLER = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'by', 'as', 'is', 'it', 'me', 'my', 'we', 'do', 'if', 'for', 'with', 'from', 'that', 'this', 'use', 'how', 'can', 'you', 'your', 'one', 'all', 'any', 'owner'])
