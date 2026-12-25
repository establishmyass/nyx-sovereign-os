/**
 * SQLite persistence layer for Sovereign Mesh device nodes and heartbeat telemetry.
 * @module @nyx-os/mesh/store
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { detectEmbeddedSecret } from '@nyx-os/memory'
import { MeshError, parseSshEndpoint } from './dispatch.ts'
import type {
  MeshNodeKind,
  MeshNodeRecord,
  MeshNodeStatus,
  MeshPlatform,
  MeshRegisterNodeInput,
} from './types.ts'

/** Valid device node identifier grammar. */
export const MESH_NODE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,47}$/

/** A computer that only tells that it is on, and which AI model runs there. Nothing listens for commands. */
export const ONLY_TELLS = 'https://device.local/heartbeat'
const VALID_KINDS = new Set<MeshNodeKind>(['ssh', 'webhook-device', 'tailscale-peer', 'iot-hub'])
const VALID_PLATFORMS = new Set<MeshPlatform>(['linux', 'macos', 'windows', 'ios', 'android', 'iot'])
const VALID_STATUSES = new Set<MeshNodeStatus>(['online', 'idle', 'offline'])

function assertCleanText(label: string, text: string): void {
  const matched = detectEmbeddedSecret(text)
  if (matched !== undefined) {
    throw new MeshError(
      `Refused plaintext ${matched} in mesh node ${label}. Reference credentials via secretRef instead.`,
      'MESH_SECRET_REJECTED',
    )
  }
}

function readNodeRow(raw: object): MeshNodeRecord {
  const row = raw as Record<string, unknown>
  const rawKind = typeof row.kind === 'string' ? row.kind : 'webhook-device'
  const rawPlatform = typeof row.platform === 'string' ? row.platform : 'linux'
  const rawStatus = typeof row.status === 'string' ? row.status : 'offline'
  let capabilities: string[] = []
  if (typeof row.capabilities_json === 'string') {
    try {
      const parsed: unknown = JSON.parse(row.capabilities_json)
      if (Array.isArray(parsed)) {
        capabilities = parsed.filter((item): item is string => typeof item === 'string')
      }
    } catch (error) {
      void error
    }
  }
  return {
    id: typeof row.id === 'string' ? row.id : '',
    name: typeof row.name === 'string' ? row.name : '',
    kind: VALID_KINDS.has(rawKind as MeshNodeKind) ? rawKind as MeshNodeKind : 'webhook-device',
    platform: VALID_PLATFORMS.has(rawPlatform as MeshPlatform) ? rawPlatform as MeshPlatform : 'linux',
    endpoint: typeof row.endpoint === 'string' ? row.endpoint : '',
    secretRef: typeof row.secret_ref === 'string' ? row.secret_ref : '',
    capabilities,
    status: VALID_STATUSES.has(rawStatus as MeshNodeStatus) ? rawStatus as MeshNodeStatus : 'offline',
    lastSeenAt: typeof row.last_seen_at === 'number' ? row.last_seen_at : 0,
    telemetryJson: typeof row.telemetry_json === 'string' ? row.telemetry_json : '{}',
    createdAt: typeof row.created_at === 'number' ? row.created_at : 0,
    updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
  }
}

/** Durable SQLite registry storing cross-platform devices and heartbeat telemetry. */
export class MeshStore {
  private readonly db: DatabaseSync

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mesh_nodes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        platform TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        secret_ref TEXT NOT NULL DEFAULT '',
        capabilities_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'offline',
        last_seen_at INTEGER NOT NULL DEFAULT 0,
        telemetry_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `)
  }

  /**
   * Insert or update a device node after validating id, endpoint, and secret hygiene.
   * @param input - node registration payload.
   * @returns persisted device node record.
   */
  upsertNode(input: MeshRegisterNodeInput): MeshNodeRecord {
    const id = input.id.trim().toLowerCase()
    const name = input.name.trim()
    const endpoint = input.endpoint.trim()
    const secretRef = (input.secretRef ?? '').trim()
    if (!MESH_NODE_ID_PATTERN.test(id)) {
      throw new MeshError(`Invalid mesh node id "${id}". Must match ${String(MESH_NODE_ID_PATTERN)}.`, 'MESH_INVALID_INPUT')
    }
    if (name.length === 0) throw new MeshError('Mesh node name cannot be empty.', 'MESH_INVALID_INPUT')
    if (endpoint.length === 0) throw new MeshError('Mesh node endpoint cannot be empty.', 'MESH_INVALID_INPUT')
    if (!VALID_KINDS.has(input.kind)) throw new MeshError(`Unsupported mesh node kind "${String(input.kind)}".`, 'MESH_INVALID_INPUT')
    if (!VALID_PLATFORMS.has(input.platform)) throw new MeshError(`Unsupported mesh platform "${String(input.platform)}".`, 'MESH_INVALID_INPUT')

    assertCleanText('name', name)
    assertCleanText('endpoint', endpoint)
    if (input.kind === 'ssh' || input.kind === 'tailscale-peer') {
      parseSshEndpoint(endpoint)
    } else {
      let parsed: URL
      try {
        parsed = new URL(endpoint)
      } catch (error) {
        throw new MeshError(`Invalid URL endpoint "${endpoint}": ${error instanceof Error ? error.message : String(error)}`, 'MESH_INVALID_ENDPOINT')
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new MeshError(`Disallowed URL protocol "${parsed.protocol}". Only http: and https: are allowed.`, 'MESH_INVALID_ENDPOINT')
      }
    }

    const capabilities = [...new Set((input.capabilities ?? []).map(c => c.trim()).filter(Boolean))]
    for (const cap of capabilities) assertCleanText('capability', cap)

    const existing = this.getNode(id)
    const now = Date.now()
    const createdAt = existing?.createdAt ?? now
    const status = existing?.status ?? 'idle'
    const lastSeenAt = existing?.lastSeenAt ?? 0
    const telemetryJson = existing?.telemetryJson ?? '{}'

    this.db.prepare(`
      INSERT INTO mesh_nodes (id, name, kind, platform, endpoint, secret_ref, capabilities_json, status, last_seen_at, telemetry_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        kind = excluded.kind,
        platform = excluded.platform,
        endpoint = excluded.endpoint,
        secret_ref = excluded.secret_ref,
        capabilities_json = excluded.capabilities_json,
        updated_at = excluded.updated_at
    `).run(id, name, input.kind, input.platform, endpoint, secretRef, JSON.stringify(capabilities), status, lastSeenAt, telemetryJson, createdAt, now)

    const saved = this.getNode(id)
    if (saved === undefined) throw new MeshError(`Failed to persist mesh node "${id}".`)
    return saved
  }

  /**
   * Read one device node by id.
   * @param id - node identifier.
   * @returns node record or `undefined`.
   */
  getNode(id: string): MeshNodeRecord | undefined {
    const row = this.db.prepare('SELECT * FROM mesh_nodes WHERE id = ?').get(id.trim().toLowerCase())
    return row === undefined ? undefined : readNodeRow(row)
  }

  /**
   * List all registered device nodes ordered by id.
   * @returns array of stored nodes.
   */
  listNodes(): MeshNodeRecord[] {
    const rows = this.db.prepare('SELECT * FROM mesh_nodes ORDER BY id ASC').all()
    return rows.map(readNodeRow)
  }

  /**
   * Remove a device node by id.
   * @param id - node identifier.
   * @returns `true` if a row was deleted.
   */
  removeNode(id: string): boolean {
    const info = this.db.prepare('DELETE FROM mesh_nodes WHERE id = ?').run(id.trim().toLowerCase())
    return Number(info.changes) > 0
  }

  /**
   * Record a verified heartbeat update for an existing or auto-registered device.
   * @param input - heartbeat metadata and telemetry JSON.
   * @returns updated node record.
   */
  recordHeartbeat(input: {
    readonly id: string
    readonly name?: string
    readonly platform?: MeshPlatform
    readonly status?: MeshNodeStatus
    readonly telemetry?: Readonly<Record<string, unknown>>
  }): MeshNodeRecord {
    const id = input.id.trim().toLowerCase()
    if (!MESH_NODE_ID_PATTERN.test(id)) {
      throw new MeshError(`Invalid mesh heartbeat node id "${id}".`, 'MESH_INVALID_INPUT')
    }
    const existing = this.getNode(id)
    const now = Date.now()
    const status: MeshNodeStatus = input.status !== undefined && VALID_STATUSES.has(input.status) ? input.status : 'online'
    const telemetryJson = JSON.stringify(input.telemetry ?? {}).slice(0, 4096)

    if (existing !== undefined) {
      this.db.prepare(`
        UPDATE mesh_nodes
        SET status = ?, last_seen_at = ?, telemetry_json = ?, updated_at = ?
        WHERE id = ?
      `).run(status, now, telemetryJson, now, id)
      const updated = this.getNode(id)
      if (updated === undefined) throw new MeshError(`Failed to update heartbeat for node "${id}".`)
      return updated
    }

    const name = (input.name ?? id).trim().slice(0, 80) || id
    assertCleanText('heartbeat.name', name)
    const platform: MeshPlatform = input.platform !== undefined && VALID_PLATFORMS.has(input.platform) ? input.platform : 'ios'
    this.db.prepare(`
      INSERT INTO mesh_nodes (id, name, kind, platform, endpoint, secret_ref, capabilities_json, status, last_seen_at, telemetry_json, created_at, updated_at)
      VALUES (?, ?, 'webhook-device', ?, ?, '', '["heartbeat"]', ?, ?, ?, ?, ?)
    `).run(id, name, platform, ONLY_TELLS, status, now, telemetryJson, now, now)
    const created = this.getNode(id)
    if (created === undefined) throw new MeshError(`Failed to create heartbeat node "${id}".`)
    return created
  }

  /** Close the underlying SQLite connection. */
  close(): void {
    this.db.close()
  }
}
