/**
 * What she can do: the areas of her tools, what each works with now, and what is missing. `tool_search` tells her.
 * @module @nyx-os/agent/abilities
 */

import type { NyxTool } from '@nyx-os/kernel'

/** The areas, by how the names of their tools begin. A tool that belongs to none of them fails a test. */
export const AREAS: readonly (readonly [area: string, names: RegExp])[] = [
  ['Web and websites', /^(?:web_|browser$)/],
  ['Files, programs, data and Git', /^(?:fs_|bash_|process_|data_|git_|attached_|file_)/],
  ['Mail and calendar', /^(?:mail_|calendar_|email_)/],
  ['Messages, alerts, drafts and other services', /^(?:channel_|pulse_notify$|draft_|connector_)/],
  ['Memory', /^(?:memory_|session_|persona_)/],
  ['Pages and trackers', /^(?:artifact_|tracker_|library_)/],
  ['Plans and long jobs', /^(?:schedule_|mission_)/],
  ['Helpers', /^(?:subagent_|teammate_)/],
  ['Skills', /^skill_/],
  ['New tools and plugins', /^(?:tool_|forge_|custom_|mcp_)/],
  ['Other computers and the smart home', /^(?:mesh_|ssh_)/],
  ['The server', /^(?:server_|pulse_status$)/],
  ['AI models and what they cost', /^router_/],
  ['Safety and saved keys', /^(?:sentinel_|vault_)/],
]

export const areaOf = (toolName: string): string | undefined => AREAS.find(([, names]) => names.test(toolName))?.[0]

/** A tool that this setup doesn't give her. She hears of it only from here. */
export interface AbsentTool {
  readonly tool: NyxTool<never, unknown>
  readonly needs: string
}

type AnyTool = Pick<NyxTool, 'name' | 'missing' | 'worksWith'>
/** So many names of one area are shown. With many tools of her own the rest would push out everything else. */
const MOST_NAMES = 30
const LONGEST_NOTE = 400

/** What a tool works with now, or why it can't work. */
export async function stateOf(tool: AnyTool): Promise<{ readonly missing?: string, readonly worksWith?: string }> {
  const missing = await tool.missing?.()
  if (missing !== undefined) return { missing }
  const worksWith = tool.worksWith?.()
  return worksWith === undefined || worksWith === '' ? {} : { worksWith: worksWith.length > LONGEST_NOTE ? `${worksWith.slice(0, LONGEST_NOTE)}…` : worksWith }
}

/** Everything that she can do, in one short text. */
export async function showAbilities(tools: readonly AnyTool[], absent: readonly AbsentTool[]): Promise<string> {
  const states = await Promise.all(tools.map(async tool => ({ name: tool.name, ...await stateOf(tool) })))
  const parts = AREAS.map(([area, names]) => {
    const here = states.filter(({ name }) => names.test(name))
    const gone = absent.filter(({ tool }) => names.test(tool.name))
    // The tools of a plugin stand behind its name, under mcp_list_servers.
    const shown = here.map(({ name }) => name).filter(name => !isFromPlugin(name))
    if (shown.length + gone.length === 0) return ''
    const lines = [shown.slice(0, MOST_NAMES).join(', ') + (shown.length > MOST_NAMES ? ` and ${shown.length - MOST_NAMES} more` : '')]
    for (const [note, whose] of together(here.map(({ name, worksWith }) => [worksWith, name]))) lines.push(`- ${whose.join(', ')} now: ${note}`)
    for (const [note, whose] of together([...here.map(({ name, missing }): [string | undefined, string] => [missing, name]), ...gone.map(({ tool, needs }): [string, string] => [needs, tool.name])])) lines.push(`- Missing for ${whose.join(', ')}: ${note}`)
    return `## ${area}\n${lines.filter(line => line !== '').join('\n')}`
  })
  return `All that you can do, with the names of the tools. To use one that you don't see among your tools, search for its name first.\n\n${parts.filter(part => part !== '').join('\n\n')}`
}

const BUILT_IN_MCP_TOOLS = new Set(['mcp_connect_server', 'mcp_list_servers', 'mcp_remove_server', 'mcp_sync_tools'])
export const isFromPlugin = (toolName: string): boolean => toolName.startsWith('mcp_') && !BUILT_IN_MCP_TOOLS.has(toolName)

/** The same note for several tools stands there once. */
function together(notes: readonly (readonly [note: string | undefined, toolName: string])[]): Map<string, string[]> {
  const found = new Map<string, string[]>()
  for (const [note, name] of notes) if (note !== undefined) found.set(note, [...found.get(note) ?? [], name])
  return found
}
