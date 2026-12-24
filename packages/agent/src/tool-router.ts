/**
 * Role-aware dynamic tool selector & keyword `tool_search` ranker
 * preventing prompt bloat as native + MCP tool catalogs grow.
 * @module @nyx-os/agent/tool-router
 */

import type { NyxToolSchema } from '@nyx-os/kernel'
import type { ModelRoleId } from '@nyx-os/router'

/** What nearly every conversation may need. A short list costs less and leads to better choices. */
const EVERYDAY_TOOLS = new Set<string>([
  'tool_search',
  'web_search',
  'web_fetch',
  'browser_cdp',
  'bash_exec',
  'process_manage',
  'fs_read',
  'fs_write',
  'fs_edit',
  'fs_list',
  'fs_search',
  'data_query',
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
  architect: ['mission_', 'git_', 'skill_', 'council_', 'mesh_'],
  coder: ['git_', 'forge_', 'mcp_', 'ssh_', 'skill_'],
  researcher: ['email_', 'memory_'],
  'vision-gui': ['skydive_'],
  'heartbeat-daemon': ['pulse_', 'cortex_', 'mission_', 'email_', 'mesh_', 'router_status', 'memory_commitment_'],
  'private-local': ['git_', 'skill_'],
}

/** Tools that the owner added: plugins, and tools that she made with them. */
const isAdded = (name: string): boolean => name.startsWith('custom_') || name.startsWith('mcp_') && !BUILT_IN_MCP_TOOLS.has(name)
const BUILT_IN_MCP_TOOLS = new Set(['mcp_connect_server', 'mcp_list_servers', 'mcp_remove_server', 'mcp_sync_tools'])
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
): NyxToolSchema[] {
  const words = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word.length > 2 && !FILLER.has(word))
  if (words.length === 0) return []
  return allSchemas
    .map((schema) => {
      const name = schema.name.toLowerCase()
      const about = schema.description.toLowerCase()
      let score = 0
      for (const word of words) {
        // "lights" finds "light", and "commit" finds "commits".
        const stem = word.length > 4 ? word.replace(/(?:ing|es|s)$/, '') : word
        if (name.includes(stem)) score += 3
        if (about.includes(stem)) score += 1
      }
      return { schema, score }
    })
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Math.min(25, limit)))
    .map(item => item.schema)
}

const FILLER = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'tool', 'tools', 'use', 'how', 'can', 'you', 'your', 'one', 'all', 'any', 'owner'])
