/**
 * MCP Tool Definition Pinning (SHA-256) to detect silent schema/description
 * mutations ("Rug Pull" attacks) across MCP server syncs.
 * @module @nyx-os/forge/mcp-pinning
 */

import { createHash } from 'node:crypto'
import { sanitizeMcpSlug, type McpToolDescriptor } from './mcp.ts'

export interface McpToolPinRecord {
  readonly serverName: string
  readonly toolName: string
  readonly sha256: string
  readonly pinnedAt: number
}

export interface McpRugPullFinding {
  readonly serverName: string
  readonly toolName: string
  readonly expectedSha256: string
  readonly actualSha256: string
  readonly reason?: 'modified' | 'unpinned' | 'removed' | 'slug-collision'
}

function canonicalJson(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') {
    const encoded = JSON.stringify(value)
    return encoded === undefined ? 'null' : encoded
  }
  if (seen.has(value)) {
    throw new Error('Cannot hash circular MCP tool schema.')
  }
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return `[${value.map(item => (item === undefined || typeof item === 'function' || typeof item === 'symbol' ? 'null' : canonicalJson(item, seen))).join(',')}]`
    }
    const rec = value as Record<string, unknown>
    const keys = Object.keys(rec).sort()
    const entries: string[] = []
    for (const k of keys) {
      const v = rec[k]
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue
      entries.push(`${JSON.stringify(k)}:${canonicalJson(v, seen)}`)
    }
    return `{${entries.join(',')}}`
  } finally {
    seen.delete(value)
  }
}

/** Compute deterministic SHA-256 fingerprint over an MCP tool's name, description, and inputSchema. */
export function computeToolDefinitionHash(tool: McpToolDescriptor): string {
  const canonical = canonicalJson({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  })
  return createHash('sha256').update(canonical).digest('hex')
}

/** In-memory / serializable pin registry for detecting MCP tool definition tampering. */
export class McpToolPinStore {
  private readonly pins = new Map<string, McpToolPinRecord>()

  private key(serverName: string, toolName: string): string {
    return JSON.stringify([serverName, toolName])
  }

  pin(serverName: string, tool: McpToolDescriptor, now: number = Date.now()): McpToolPinRecord {
    const record: McpToolPinRecord = {
      serverName,
      toolName: tool.name,
      sha256: computeToolDefinitionHash(tool),
      pinnedAt: now,
    }
    this.pins.set(this.key(serverName, tool.name), record)
    return record
  }

  pinAll(serverName: string, tools: readonly McpToolDescriptor[], now: number = Date.now()): McpToolPinRecord[] {
    return tools.map(t => this.pin(serverName, t, now))
  }

  unpinServer(serverName: string): void {
    for (const [key, rec] of this.pins) {
      if (rec.serverName === serverName) this.pins.delete(key)
    }
  }

  getPin(serverName: string, toolName: string): McpToolPinRecord | undefined {
    return this.pins.get(this.key(serverName, toolName))
  }

  /**
   * Verify a synced tool list against pinned hashes and return any silent mutations (Rug Pulls),
   * unexpected unpinned tools added to an already-pinned server, or sanitized slug collisions.
   */
  detectRugPulls(serverName: string, tools: readonly McpToolDescriptor[]): McpRugPullFinding[] {
    const findings: McpRugPullFinding[] = []
    const existingForServer = [...this.pins.values()].filter(r => r.serverName === serverName)
    const hasServerPins = existingForServer.length > 0
    const seenSlugs = new Map<string, string>()

    for (const tool of tools) {
      const slug = sanitizeMcpSlug(tool.name)
      const prevName = seenSlugs.get(slug)
      const actual = computeToolDefinitionHash(tool)
      if (prevName !== undefined && prevName !== tool.name) {
        findings.push({
          serverName,
          toolName: tool.name,
          expectedSha256: prevName,
          actualSha256: actual,
          reason: 'slug-collision',
        })
      } else {
        seenSlugs.set(slug, tool.name)
      }

      const existing = this.pins.get(this.key(serverName, tool.name))
      if (existing === undefined) {
        if (hasServerPins) {
          findings.push({
            serverName,
            toolName: tool.name,
            expectedSha256: '',
            actualSha256: actual,
            reason: 'unpinned',
          })
        }
        continue
      }
      if (actual !== existing.sha256) {
        findings.push({
          serverName,
          toolName: tool.name,
          expectedSha256: existing.sha256,
          actualSha256: actual,
          reason: 'modified',
        })
      }
    }
    return findings
  }

  exportPins(): McpToolPinRecord[] {
    return [...this.pins.values()]
  }

  loadPins(records: readonly McpToolPinRecord[]): void {
    for (const rec of records) {
      this.pins.set(this.key(rec.serverName, rec.toolName), rec)
    }
  }
}
