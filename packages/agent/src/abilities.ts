/**
 * What she can do, in one text: every ability with its tools, what each works with now, what is missing, and what is
 * switched off. `tool_search` tells her.
 * @module @nyx-os/agent/abilities
 */

import { HOW_TO_SWITCH, type AbilityRegistry, type NyxTool, type NyxToolCallContext } from '@nyx-os/kernel'

/** A tool that this setup doesn't give her. She hears of it only from here. */
export interface AbsentTool {
  readonly tool: NyxTool<never, unknown>
  readonly needs: string
}

type AnyTool = Pick<NyxTool, 'name' | 'missing' | 'worksWith'>
/** So many names of one ability are shown. With many plugins the rest would push out everything else. */
const MOST_NAMES = 30
const LONGEST_NOTE = 400

/** What a tool works with now, or why it can't work. */
export async function stateOf(tool: AnyTool, ctx?: NyxToolCallContext): Promise<{ readonly missing?: string, readonly worksWith?: string }> {
  const identity = ctx && { sessionId: ctx.sessionId, ...(ctx.helperId === undefined ? {} : { helperId: ctx.helperId }) }
  const missing = await tool.missing?.(undefined, ctx && {
    ...identity, sessionId: ctx.sessionId, actor: ctx.actor, ...(ctx.toolTarget === undefined ? {} : { toolTarget: ctx.toolTarget }),
  })
  if (missing !== undefined) return { missing }
  const worksWith = tool.worksWith?.(identity)
  return worksWith === undefined || worksWith === '' ? {} : { worksWith: worksWith.length > LONGEST_NOTE ? `${worksWith.slice(0, LONGEST_NOTE)}…` : worksWith }
}

/** Everything that she can do, in one short text. */
export async function showAbilities(abilities: AbilityRegistry, tools: readonly AnyTool[], absent: readonly AbsentTool[], ctx?: NyxToolCallContext): Promise<string> {
  const states = await Promise.all(tools.map(async tool => ({ name: tool.name, ...await stateOf(tool, ctx) })))
  const all = abilities.list()
  const parts = all.filter(({ id }) => abilities.isOn(id)).map(({ name: ability, about, tools: names }) => {
    const here = states.filter(({ name }) => names?.test(name) === true)
    const gone = absent.filter(({ tool }) => names?.test(tool.name) === true)
    // The tools of a plugin stand behind its name, under mcp_list_servers.
    const shown = here.map(({ name }) => name).filter(name => !isFromPlugin(name))
    if (shown.length + gone.length === 0) return ''
    const lines = [about, shown.slice(0, MOST_NAMES).join(', ') + (shown.length > MOST_NAMES ? ` and ${shown.length - MOST_NAMES} more` : '')]
    for (const [note, whose] of together(here.map(({ name, worksWith }) => [worksWith, name]))) lines.push(`- ${whose.join(', ')} now: ${note}`)
    for (const [note, whose] of together([...here.map(({ name, missing }): [string | undefined, string] => [missing, name]), ...gone.map(({ tool, needs }): [string, string] => [needs, tool.name])])) lines.push(`- Missing for ${whose.join(', ')}: ${note}`)
    return `## ${ability}\n${lines.filter(line => line !== '').join('\n')}`
  })
  const off = all.filter(({ id }) => !abilities.isOn(id)).map(({ name, about }) => `- ${name}: ${about}`)
  if (off.length > 0) parts.push(`## Switched off\n${off.join('\n')}\nSay so when one of them would help. ${HOW_TO_SWITCH}`)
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
