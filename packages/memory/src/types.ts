/**
 * Pure type definitions for `@nyx-os/memory`.
 * @module @nyx-os/memory/types
 */

import type { Branded, ChangedBy } from '@nyx-os/kernel'
import type { MemoryScope } from './scopes.ts'

export type { MemoryScope }

/** A link into the append-only version log. Conversation data contains no copy of the source words. */
export interface MemoryReference {
  readonly kind: 'memory' | 'rule' | 'promise' | 'relation' | 'audience'
  readonly id: string
  readonly version: number
  readonly scope: MemoryScope
}

/** Branded identifier of one stored memory entry. */
export type MemoryId = Branded<'MemoryId'>

/** Branded identifier of one stored entity node in the personal knowledge graph. */
export type EntityId = Branded<'EntityId'>

/** Branded identifier of one tracked personal commitment. */
export type CommitmentId = Branded<'CommitmentId'>

/** Category describing the durability and role of a personal memory entry. */
export type MemoryCategory =
  | 'identity'
  | 'preference'
  | 'goal'
  | 'relationship'
  | 'project'
  | 'routine'
  | 'episodic'
  | 'knowledge'

/** MemGate trust tier (`arXiv:2606.06054`) distinguishing owner-verified facts from untrusted external claims. */
export type MemoryTrustTier = 'owner-verified' | 'agent-inferred' | 'external-untrusted'

/** Lifecycle status of a tracked personal commitment. */
export type CommitmentStatus = 'open' | 'done'

/** One thing that she knows. */
export interface MemoryRecord {
  readonly id: MemoryId
  /** Optional stable key used for idempotent upsert and direct lookup. */
  readonly key?: string
  readonly category: MemoryCategory
  readonly content: string
  /** Who of the family knows it. */
  readonly scope: MemoryScope
  readonly tags: readonly string[]
  /** Priority weight from 1 (low) to 10 (critical). */
  readonly importance: number
  /** Pinned memories appear in the bounded profile snapshot injected into agent runs. */
  readonly pinned: boolean
  /** Free-form origin label (for example `telegram`, `web`, or `agent`). */
  readonly source: string
  /** MemGate trust tier governing retrieval priority and filtering. */
  readonly trustTier: MemoryTrustTier
  /** Set when a newer memory supersedes this entry (EverOS / continual learning). */
  readonly supersededBy?: MemoryId
  readonly createdAt: number
  readonly updatedAt: number
  readonly accessCount: number
}

/** Input accepted when storing or updating a memory entry. */
export interface MemoryUpsertInput {
  /** Another text for the memory with this id. It keeps its key. */
  readonly id?: string
  readonly key?: string
  readonly category: MemoryCategory
  readonly content: string
  readonly tags?: readonly string[]
  readonly importance?: number
  readonly pinned?: boolean
  readonly source?: string
  readonly trustTier?: MemoryTrustTier
  /** Without it everybody in the family knows it, or whoever knew what it changes. */
  readonly scope?: MemoryScope
}

/** Query parameters for hybrid full-text and semantic vector memory retrieval. */
export interface MemorySearchQuery {
  readonly query: string
  readonly category?: MemoryCategory
  readonly limit?: number
  readonly pinnedOnly?: boolean
  /** Include historical entries that have been superseded by newer memories. */
  readonly includeSuperseded?: boolean
  /** Exclude memories below this MemGate trust tier. */
  readonly minTrustTier?: MemoryTrustTier
  /** Who looks: `primary`, or the id of a helper. Without it the owner does, and sees all. */
  readonly bot?: string
  /** A look of the program itself. It says nothing about what matters to somebody. */
  readonly isQuiet?: boolean
}

/** One ranked search match returned from hybrid BM25 + semantic vector + graph spreading + recency scoring. */
export interface MemorySearchHit {
  readonly record: MemoryRecord
  /** Higher score indicates a stronger match combining BM25, semantic similarity, recency, graph boost, importance, and pin status. */
  readonly score: number
  /** Cosine similarity in `[-1, 1]` against the query's local embedding. */
  readonly semanticScore?: number
  /** Associative 1-hop active knowledge-graph spreading boost. */
  readonly graphBoost?: number
  /** Ebbinghaus spaced-repetition recency multiplier in `(0, 1]`. */
  readonly recencyScore?: number
}

/** A memory as a version keeps it: everything that the owner or she can change. */
export type MemoryState = Pick<MemoryRecord, 'category' | 'content' | 'tags' | 'importance' | 'pinned' | 'source' | 'trustTier'> & { readonly key: string, readonly supersededBy: string, readonly scope?: MemoryScope }

/** What a memory was before. `id` is another one when this one took its place. */
export interface EarlierMemory {
  readonly id: string
  /** 0 for one that was replaced before there were versions. */
  readonly n: number
  readonly at: number
  readonly by: ChangedBy
  readonly state: MemoryState
}

/** One entity node stored in the local personal knowledge graph. */
export interface EntityRecord {
  readonly id: EntityId
  readonly name: string
  readonly kind: string
  readonly summary: string
  readonly updatedAt: number
}

/** Directed bi-temporal relationship between two entity nodes (Zep/Graphiti style). */
export interface EntityRelationRecord {
  readonly scope?: MemoryScope
  readonly id: string
  readonly fromEntityId: EntityId
  readonly fromName: string
  readonly relation: string
  readonly toEntityId: EntityId
  readonly toName: string
  readonly note: string
  readonly validFrom: number
  readonly validUntil?: number
  readonly updatedAt: number
}

/** Tracked personal commitment, promise, or follow-up check-in. */
export interface CommitmentRecord {
  readonly scope?: MemoryScope
  readonly id: CommitmentId
  readonly title: string
  readonly dueAt?: number
  readonly status: CommitmentStatus
  readonly note: string
  readonly createdAt: number
  readonly updatedAt: number
}

/** Input accepted when recording a personal commitment. */
export interface CommitmentInput {
  readonly scope?: MemoryScope
  readonly title: string
  readonly dueAt?: number
  readonly note?: string
}

/** Bounded snapshot of pinned personal profile memories formatted for model context. */
export interface MemoryProfileSnapshot {
  readonly text: string
  readonly bytes: number
  readonly includedCount: number
  readonly omittedCount: number
}

/** Who she is, as far as the owner decided it. */
export interface PersonaProfile {
  readonly agentName: string
  /** What she calls the owner. Empty until she knows. */
  readonly ownerTitle: string
  /** How the owner wants her to be, in their own words. */
  readonly customCharter: string
  readonly updatedAt: number
}

export interface PersonaProfilePatch {
  readonly agentName?: string
  readonly ownerTitle?: string
  readonly customCharter?: string
}

/** Sculpted silhouette IDs for the living bot face system. */
export type AvatarShapeId =
  | 'neko'
  | 'pebble'
  | 'squircle'
  | 'circle'
  | 'cloud'
  | 'crystal'
  | 'droplet'
  | 'capsule'
  | 'shield'
  | 'starblob'
  | 'arch'
  | 'hexagon'

/** Couture color palette IDs for the living bot face system. */
export type AvatarColorId =
  | 'obsidian-gold'
  | 'sakura'
  | 'arctic'
  | 'jade'
  | 'amber'
  | 'crimson'
  | 'porcelain'
  | 'mint'
  | 'titanium'
  | 'mocha'
  | 'starlight'
  | 'ink'

/** Expressive eye style IDs for the living bot face system. */
export type AvatarExpressionId =
  | 'curious'
  | 'happy'
  | 'attentive'
  | 'wink'
  | 'excited'
  | 'proud'
  | 'focused'
  | 'shy'
  | 'surprised'
  | 'mischievous'
  | 'sleepy'
  | 'cool'

/** Signature accessory IDs worn by a bot character. */
export type AvatarAccessoryId =
  | 'crescent'
  | 'none'
  | 'headphones'
  | 'halo'
  | 'visor'
  | 'crown'
  | 'sprout'
  | 'antenna'

/** Persistent visual identity & living face profile stored in SQLite (`bot_avatars`). */
export interface BotAvatarProfile {
  readonly botId: string
  readonly shape: AvatarShapeId
  readonly color: AvatarColorId
  readonly expression: AvatarExpressionId
  readonly accessory: AvatarAccessoryId
  readonly label: string
  /** Optional sanitized base64 data URI (`<= 350_000` chars) overriding the procedural face. */
  readonly customImage: string
  readonly updatedAt: number
}

/** Partial update accepted when saving or updating a bot's living face profile. */
export interface BotAvatarPatch {
  readonly botId?: string
  readonly shape?: AvatarShapeId
  readonly color?: AvatarColorId
  readonly expression?: AvatarExpressionId
  readonly accessory?: AvatarAccessoryId
  readonly label?: string
  readonly customImage?: string
}
