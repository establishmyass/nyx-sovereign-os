/**
 * Business Draft-and-Approve staging types for sensitive outbound actions
 * (emails, calendar invites, posts, purchases).
 * @module @nyx-os/forge/drafts
 */

export type ActionDraftStatus = 'pending' | 'approved' | 'rejected' | 'executed' | 'failed'

export interface ActionDraftRecord {
  /** Empty for the primary bot. Unattributed drafts from older homes are owner-only. */
  readonly bot: string | null
  readonly requiresReview: boolean
  readonly id: string
  readonly kind: string
  readonly title: string
  readonly target: string
  readonly payloadJson: string
  readonly status: ActionDraftStatus
  readonly editedPayloadJson: string
  readonly resultOutput: string
  readonly createdAt: number
  readonly decidedAt?: number
  readonly decidedBy: string
}

export interface StageDraftInput {
  readonly kind: string
  readonly title: string
  readonly target: string
  readonly payload: Readonly<Record<string, unknown>>
}
