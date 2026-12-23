/**
 * Pure type definitions for Sovereign Mesh cross-platform device control and Home Assistant IoT.
 * @module @nyx-os/mesh/types
 */

/** Transport kind used to reach a registered device node. */
export type MeshNodeKind = 'ssh' | 'webhook-device' | 'tailscale-peer' | 'iot-hub'

/** Device operating system / form factor. */
export type MeshPlatform = 'linux' | 'macos' | 'windows' | 'ios' | 'android' | 'iot'

/** Heartbeat-derived reachability status. */
export type MeshNodeStatus = 'online' | 'idle' | 'offline'

/** Persistent cross-platform device entry stored in SQLite (`mesh_nodes`). */
export interface MeshNodeRecord {
  readonly id: string
  readonly name: string
  readonly kind: MeshNodeKind
  readonly platform: MeshPlatform
  readonly endpoint: string
  readonly secretRef: string
  readonly capabilities: readonly string[]
  readonly status: MeshNodeStatus
  readonly lastSeenAt: number
  readonly telemetryJson: string
  readonly createdAt: number
  readonly updatedAt: number
}

/** Input accepted when registering or updating a device node. */
export interface MeshRegisterNodeInput {
  readonly id: string
  readonly name: string
  readonly kind: MeshNodeKind
  readonly platform: MeshPlatform
  readonly endpoint: string
  readonly secretRef?: string
  readonly capabilities?: readonly string[]
}

/** Input accepted when dispatching a remote action to a registered device. */
export interface MeshDispatchInput {
  readonly nodeId: string
  readonly command?: string
  readonly action?: string
  readonly payload?: Readonly<Record<string, unknown>>
}

/** Result returned by remote SSH or webhook dispatch. */
export interface MeshDispatchResult {
  readonly ok: boolean
  readonly nodeId: string
  readonly kind: MeshNodeKind
  readonly status: number
  readonly output: string
  readonly truncated: boolean
}

/** Home Assistant IoT action request. */
export interface IotControlInput {
  readonly mode: 'list_states' | 'get_state' | 'call_service'
  readonly domain?: string
  readonly service?: string
  readonly entityId?: string
  readonly data?: Readonly<Record<string, unknown>>
}

/** Home Assistant IoT action result. */
export interface IotControlResult {
  readonly ok: boolean
  readonly status: number
  readonly output: string
  readonly truncated: boolean
}

export type { A2AAgentCard, A2ADelegateInput, A2ADelegateResult, A2AInterface, A2ASkill } from './a2a.ts'

/** Live local-PC GPU LLM bridge discovered from verified mesh heartbeats. */
export interface PcGpuNodeEndpoint {
  readonly nodeId: string
  readonly nodeName: string
  readonly platform: MeshPlatform
  readonly llmEndpoint: string
  readonly models: readonly string[]
  readonly vramFreeMb?: number
  readonly skydiveReady: boolean
  readonly lastSeenAt: number
}

/** Plugin configuration for `@nyx-os/mesh`. */
export interface SovereignMeshConfig {
  readonly dbPath: string
  readonly heartbeatRoutePath: string
  readonly meshSecretRef: string
  readonly fallbackSecretRef: string
  readonly homeAssistantUrlRef: string
  readonly homeAssistantTokenRef: string
  readonly timeoutMs: number
  readonly maxResponseBytes: number
  readonly maxBodyBytes: number
  readonly registerTools: boolean
  readonly injectContext: boolean
  readonly a2aCardPath?: string | undefined
  readonly a2aPublicCard?: boolean | undefined
  readonly agentName?: string | undefined
}
