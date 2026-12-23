/**
 * Pure type definitions for Sovereign Forge dynamic tool persistence and execution.
 * @module @nyx-os/forge/types
 */

/** Execution backend supported by a forged dynamic tool. */
export type ForgedToolKind = 'http-json' | 'shell-template'

/** Scalar parameter schema type exposed to the LLM tool registry. */
export type ForgedParamType = 'string' | 'number' | 'boolean'

/** One typed parameter accepted by a forged tool. */
export interface ForgedToolParameter {
  readonly type: ForgedParamType
  readonly description?: string
  readonly required?: boolean
}

/** HTTP JSON request specification for an `http-json` forged tool. */
export interface HttpJsonToolSpec {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  readonly url: string
  readonly headers?: Readonly<Record<string, string>>
  readonly bodyTemplate?: string
}

/** Shell command template specification for a `shell-template` forged tool. */
export interface ShellTemplateToolSpec {
  readonly command: string
  readonly cwd?: string
}

/** Discriminated execution specification persisted in SQLite. */
export type ForgedToolSpec = HttpJsonToolSpec | ShellTemplateToolSpec

/** Persisted dynamic tool definition returned by `ForgeStore` and `SovereignForgeService`. */
export interface ForgedToolRecord {
  readonly name: string
  readonly description: string
  readonly kind: ForgedToolKind
  readonly parameters: Readonly<Record<string, ForgedToolParameter>>
  readonly spec: ForgedToolSpec
  readonly enabled: boolean
  readonly version: number
  readonly totalCalls: number
  readonly successCalls: number
  readonly failedCalls: number
  readonly avgLatencyMs: number
  readonly lastError: string
  readonly quarantinedReason: string
  readonly createdAt: number
  readonly updatedAt: number
}

/** Input payload for creating or replacing a forged dynamic tool. */
export interface ForgedToolInput {
  readonly name: string
  readonly description: string
  readonly kind: ForgedToolKind
  readonly parameters: Readonly<Record<string, ForgedToolParameter>>
  readonly spec: ForgedToolSpec
  readonly enabled?: boolean
}

/** Aggregate empirical reliability audit over forged dynamic tools (Library Drift defense). */
export interface ForgeHealthAudit {
  readonly totalTools: number
  readonly mountedTools: number
  readonly quarantinedTools: readonly string[]
  readonly driftingTools: readonly string[]
  readonly avgSuccessRate: number
}

/** Plugin configuration for `@nyx-os/forge`. */
export interface SovereignForgeConfig {
  readonly dbPath: string
  readonly allowShellTemplates: boolean
  readonly timeoutMs: number
  readonly maxResponseBytes: number
  readonly registerTools: boolean
  /** Automatically disable and unmount forged tools exhibiting severe runtime failure drift (default true). */
  readonly autoQuarantineDrift?: boolean | undefined
}

/** Normalized execution result returned to callers and LLM tools. */
export interface ForgedExecutionResult {
  readonly ok: boolean
  readonly status: number
  readonly output: string
  readonly truncated: boolean
}
