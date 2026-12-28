/**
 * What the owner accepted of a plugin: every tool with its name, its words and what it takes. She reads these words in
 * each chat, so a plugin could give Nyx orders by changing them later. Whatever is new or different waits for the owner.
 * @module @nyx-os/forge/mcp-pinning
 */

import { createHash } from 'node:crypto'
import type { McpToolDescriptor } from './mcp.ts'

export interface ToolChange {
  readonly name: string
  /** As the owner accepted it. Missing for a new tool. */
  readonly before?: McpToolDescriptor
  /** As the plugin offers it now. Missing for one that is gone. */
  readonly now?: McpToolDescriptor
}

/** The same text for the same content, whatever the order of its names. */
function plain(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(plain).join(',')}]`
  if (typeof value !== 'object' || value === null) return JSON.stringify(value) ?? 'null'
  return `{${Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a < b ? -1 : 1).map(([key, item]) => `${JSON.stringify(key)}:${plain(item)}`).join(',')}}`
}

/** The SHA-256 of some tools. The owner says yes to exactly these words, and to none that came a moment later. */
export function pinOf(tools: readonly McpToolDescriptor[]): string {
  const all = tools.map(({ name, description, inputSchema }) => plain({ name, description, inputSchema })).sort()
  return createHash('sha256').update(JSON.stringify(all)).digest('hex')
}

/** What is different from what the owner accepted. */
export function changedTools(accepted: readonly McpToolDescriptor[], offered: readonly McpToolDescriptor[]): ToolChange[] {
  const before = new Map(accepted.map(tool => [tool.name, tool]))
  const now = new Map(offered.map(tool => [tool.name, tool]))
  return [...new Set([...before.keys(), ...now.keys()])].flatMap((name) => {
    const [old, own] = [before.get(name), now.get(name)]
    if (old !== undefined && own !== undefined && pinOf([old]) === pinOf([own])) return []
    return [{ name, ...(old === undefined ? {} : { before: old }), ...(own === undefined ? {} : { now: own }) }]
  })
}
