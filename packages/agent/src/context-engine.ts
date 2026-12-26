/**
 * Q4 2026 Context Engineering Engine:
 * - Model-Aware Context Profile (effective window, prompt-cache prefix pinning, thinking-block retention)
 * - Scroll-style Immutable Event Log with address-anchored recoverable views
 * - Memento-style Note-Anchored Context Folding
 * - CTXAgent-style model self-controlled context operations (`keep`, `fold`, `evict`, `recall`)
 * @module @nyx-os/agent/context-engine
 */

export interface ModelContextProfile {
  readonly modelId: string
  /** Effective token window before degradation kicks in (often 60-80% of raw advertised context). */
  readonly effectiveWindowTokens: number
  /** Preserve leading system + tool definitions byte-for-byte for provider prompt-cache hits. */
  readonly pinCachePrefix: boolean
  /** Whether to retain model thinking/reasoning blocks across turns or strip after N turns. */
  readonly retainThinkingTurns: number
  /** Target utilization ratio (e.g. 0.72) at which automatic/self-controlled folding triggers. */
  readonly foldTriggerRatio: number
}

export interface ContextEvent {
  readonly id: string
  readonly seq: number
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string
  readonly tokensEstimate: number
  readonly pinned: boolean
  readonly timestamp: number
}

export interface AnchoredFoldNote {
  readonly noteId: string
  readonly summary: string
  /** Immutable event IDs folded into this note so the model can recover verbatim lines on demand. */
  readonly coveredEventIds: readonly string[]
  readonly createdAt: number
}

const DEFAULT_PROFILES: Readonly<Record<string, Partial<ModelContextProfile>>> = {
  'claude': { effectiveWindowTokens: 160_000, pinCachePrefix: true, retainThinkingTurns: 2, foldTriggerRatio: 0.72 },
  'gpt': { effectiveWindowTokens: 128_000, pinCachePrefix: true, retainThinkingTurns: 1, foldTriggerRatio: 0.70 },
  'gemini': { effectiveWindowTokens: 400_000, pinCachePrefix: true, retainThinkingTurns: 3, foldTriggerRatio: 0.75 },
  'deepseek': { effectiveWindowTokens: 96_000, pinCachePrefix: true, retainThinkingTurns: 0, foldTriggerRatio: 0.68 },
  'grok': { effectiveWindowTokens: 128_000, pinCachePrefix: true, retainThinkingTurns: 1, foldTriggerRatio: 0.70 },
}

export function resolveModelContextProfile(modelId: string, rawContextWindow?: number): ModelContextProfile {
  const lower = modelId.toLowerCase()
  const matched = Object.entries(DEFAULT_PROFILES).find(([prefix]) => lower.includes(prefix))?.[1]
  const effectiveWindowTokens = matched?.effectiveWindowTokens
    ?? (rawContextWindow !== undefined ? Math.floor(rawContextWindow * 0.72) : 96_000)
  return {
    modelId,
    effectiveWindowTokens,
    pinCachePrefix: matched?.pinCachePrefix ?? true,
    retainThinkingTurns: matched?.retainThinkingTurns ?? 1,
    foldTriggerRatio: matched?.foldTriggerRatio ?? 0.70,
  }
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 3.5))
}

/**
 * Immutable Event Log + Active Working View supporting Scroll address-anchored recovery,
 * Memento note-anchored folding, and CTXAgent model-controlled operations.
 */
export class AdaptiveContextEngine {
  private readonly profile: ModelContextProfile
  private readonly eventLog: ContextEvent[] = []
  private readonly activeEventIds = new Set<string>()
  private readonly notes: AnchoredFoldNote[] = []
  private seq = 0

  constructor(modelId: string, rawContextWindow?: number) {
    this.profile = resolveModelContextProfile(modelId, rawContextWindow)
  }

  getProfile(): ModelContextProfile {
    return this.profile
  }

  append(role: ContextEvent['role'], content: string, pinned = false, now = Date.now()): ContextEvent {
    const seq = ++this.seq
    const event: ContextEvent = {
      id: `evt_${seq}`,
      seq,
      role,
      content,
      tokensEstimate: estimateTokens(content),
      pinned: pinned || role === 'system',
      timestamp: now,
    }
    this.eventLog.push(event)
    this.activeEventIds.add(event.id)
    return event
  }

  /** Fold a set of non-pinned event IDs into a Memento anchored note while preserving them in the immutable log. */
  foldEvents(eventIds: readonly string[], summary: string, now = Date.now()): AnchoredFoldNote {
    const covered: string[] = []
    for (const id of eventIds) {
      const evt = this.eventLog.find(e => e.id === id)
      if (evt !== undefined && !evt.pinned && this.activeEventIds.has(id)) {
        this.activeEventIds.delete(id)
        covered.push(id)
      }
    }
    const note: AnchoredFoldNote = {
      noteId: `note_${this.notes.length + 1}`,
      summary,
      coveredEventIds: covered,
      createdAt: now,
    }
    this.notes.push(note)
    return note
  }

  /** Evict specific non-pinned events from the active working window (still recoverable from immutable log). */
  evictEvents(eventIds: readonly string[]): number {
    let evicted = 0
    for (const id of eventIds) {
      const evt = this.eventLog.find(e => e.id === id)
      if (evt !== undefined && !evt.pinned && this.activeEventIds.delete(id)) {
        evicted++
      }
    }
    return evicted
  }

  /** Scroll-style address-anchored verbatim recovery from the immutable event log. */
  recoverEvents(eventIds: readonly string[]): ContextEvent[] {
    const wanted = new Set(eventIds)
    const recovered: ContextEvent[] = []
    for (const evt of this.eventLog) {
      if (wanted.has(evt.id)) {
        this.activeEventIds.add(evt.id)
        recovered.push(evt)
      }
    }
    return recovered
  }

  /** Current active token utilization against the model's effective window. */
  activeTokens(): number {
    let total = 0
    for (const evt of this.eventLog) {
      if (this.activeEventIds.has(evt.id)) total += evt.tokensEstimate
    }
    for (const note of this.notes) {
      total += estimateTokens(note.summary)
    }
    return total
  }

  needsFolding(): boolean {
    return this.activeTokens() >= Math.floor(this.profile.effectiveWindowTokens * this.profile.foldTriggerRatio)
  }

  /** Build the prompt-cache-friendly ordered view: pinned prefix → anchored notes → active events. */
  renderActiveView(): {
    readonly pinnedPrefix: readonly ContextEvent[]
    readonly foldNotes: readonly AnchoredFoldNote[]
    readonly activeEvents: readonly ContextEvent[]
    readonly totalTokens: number
  } {
    const pinnedPrefix: ContextEvent[] = []
    const activeEvents: ContextEvent[] = []
    for (const evt of this.eventLog) {
      if (!this.activeEventIds.has(evt.id)) continue
      if (evt.pinned) pinnedPrefix.push(evt)
      else activeEvents.push(evt)
    }
    return {
      pinnedPrefix,
      foldNotes: [...this.notes],
      activeEvents,
      totalTokens: this.activeTokens(),
    }
  }
}
