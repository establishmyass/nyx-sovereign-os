/**
 * Role-aware dynamic tool selector & keyword `tool_search` ranker
 * preventing prompt bloat as native + MCP tool catalogs grow.
 * @module @nyx-os/agent/tool-router
 */

import type { NyxToolSchema } from '@nyx-os/kernel'
import type { ModelRoleId } from '@nyx-os/router'

const CORE_ALWAYS_ON = new Set<string>([
  'bash_exec',
  'fs_read',
  'fs_write',
  'fs_edit',
  'fs_list',
  'fs_search',
  'web_fetch',
  'web_search',
  'tool_search',
  'memory_remember',
  'memory_recall',
  'mission_create',
  'mission_step_update',
  'skill_read',
  'session_recall',
  'subagent_delegate',
])

const ROLE_PREFIXES: Record<ModelRoleId, readonly string[]> = {
  coordinator: ['memory_', 'mission_', 'cortex_', 'channel_', 'draft_', 'teammate_', 'skill_', 'artifact_', 'council_', 'vault_', 'mesh_', 'data_'],
  architect: ['memory_', 'mission_', 'fs_', 'git_', 'data_', 'artifact_', 'skill_', 'council_', 'vault_', 'mesh_'],
  coder: ['fs_', 'git_', 'data_', 'bash_', 'process_', 'forge_', 'mcp_', 'ssh_'],
  researcher: ['web_', 'browser_', 'data_', 'memory_', 'connector_', 'email_', 'artifact_'],
  'vision-gui': ['browser_', 'skydive_', 'fs_', 'artifact_'],
  companion: ['memory_', 'persona_', 'cortex_', 'channel_', 'schedule_'],
  'heartbeat-daemon': ['pulse_', 'cortex_', 'mission_', 'schedule_', 'email_', 'sentinel_'],
  'private-local': ['fs_', 'git_', 'data_', 'bash_', 'memory_', 'process_', 'skill_'],
}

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
  return pool.filter((schema) => {
    if (CORE_ALWAYS_ON.has(schema.name)) return true
    if (options.sessionUnlocked.has(schema.name)) return true
    return prefixes.some(prefix => schema.name.startsWith(prefix))
  }).slice(0, 128)
}

export function searchToolSchemas(
  allSchemas: readonly NyxToolSchema[],
  query: string,
  limit: number = 10,
): NyxToolSchema[] {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return allSchemas.slice(0, limit)
  return allSchemas
    .map((schema) => {
      const hay = `${schema.name} ${schema.description}`.toLowerCase()
      let score = 0
      for (const t of tokens) {
        if (schema.name.toLowerCase().includes(t)) score += 3
        if (hay.includes(t)) score += 1
      }
      return { schema, score }
    })
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Math.min(25, limit)))
    .map(item => item.schema)
}
