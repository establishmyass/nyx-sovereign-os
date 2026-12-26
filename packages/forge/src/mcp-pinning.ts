/**
 * MCP Tool Definition Pinning (SHA-256) to detect silent schema/description
 * mutations ("Rug Pull" attacks) across MCP server syncs.
 * @module @nyx-os/forge/mcp-pinning
 */

import { createHash } from 'node:crypto'
import type { McpToolDescriptor } from './mcp.ts'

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
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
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
    return `${serverName}::${toolName}`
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

  getPin(serverName: string, toolName: string): McpToolPinRecord | undefined {
    return this.pins.get(this.key(serverName, toolName))
  }

  /** Verify a synced tool list against pinned hashes and return any silent mutations (Rug Pulls). */
  detectRugPulls(serverName: string, tools: readonly McpToolDescriptor[]): McpRugPullFinding[] {
    const findings: McpRugPullFinding[] = []
    for (const tool of tools) {
      const existing = this.pins.get(this.key(serverName, tool.name))
      if (existing === undefined) continue
      const actual = computeToolDefinitionHash(tool)
      if (actual !== existing.sha256) {
        findings.push({
          serverName,
          toolName: tool.name,
          expectedSha256: existing.sha256,
          actualSha256: actual,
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
