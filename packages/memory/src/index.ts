/**
 * @nyx-os/memory — What she remembers about the owner, what she learned about working with them, and who she is.
 * @module @nyx-os/memory
 */

import {
  BaseNyxService,
  offerAbility,
  defineTool,
  type AbilityRegistry,
  type Disposer,
  type NyxKernel,
  type NyxService,
  type SystemPromptRegistry,
  type ToolRegistry,
} from '@nyx-os/kernel'
import {
  AVATAR_ACCESSORIES,
  AVATAR_COLORS,
  AVATAR_EXPRESSIONS,
  AVATAR_SHAPES,
  RETIRED_SEED_KEYS,
  renderPersonaCharter,
} from './persona.ts'
import type { LearnedRecord, LearnedStore } from './learned.ts'
import { PersonalMemoryStore } from './store.ts'
import { pickWhatMatters } from './what-matters.ts'
import type {
  AvatarAccessoryId,
  AvatarColorId,
  AvatarExpressionId,
  AvatarShapeId,
  BotAvatarPatch,
  BotAvatarProfile,
  CommitmentInput,
  CommitmentRecord,
  CommitmentStatus,
  EntityRecord,
  EntityRelationRecord,
  MemoryCategory,
  MemoryConsolidationOptions,
  MemoryConsolidationReport,
  MemoryProfileSnapshot,
  MemoryRecord,
  MemorySearchHit,
  MemorySearchQuery,
  MemoryTrustTier,
  MemoryUpsertInput,
  PersonaProfile,
  PersonaProfilePatch,
} from './types.ts'

export type * from './types.ts'
export {
  EMBEDDING_DIM,
  cosineSimilarity,
  deserializeAnyEmbedding,
  deserializeEmbedding,
  embedText,
  serializeAnyEmbedding,
  serializeEmbedding,
  type DenseEmbedder,
} from './embeddings.ts'
export {
  AVATAR_ACCESSORIES,
  AVATAR_COLORS,
  AVATAR_EXPRESSIONS,
  AVATAR_SHAPES,
  DEFAULT_PERSONA_PROFILE,
  DEFAULT_PRIMARY_AVATAR,
  EARLIER_CHARACTERS,
  RETIRED_SEED_KEYS,
  renderPersonaCharter,
} from './persona.ts'
export {
  MemoryPoisoningError,
  MemorySecretError,
  detectEmbeddedSecret,
  detectMemoryPoisoning,
} from './secret-guard.ts'
export { LEARNED_FROM, LearnedStore, type LearnInput, type LearnResult, type LearnedFrom, type LearnedRecord } from './learned.ts'
export { keywords, pickWhatMatters } from './what-matters.ts'
export { MemoryValidationError, PersonalMemoryStore, computeRecencyWeight } from './store.ts'

export interface NyxMemoryOptions {
  readonly path?: string
  readonly maxPinnedBytes?: number
  readonly maxContentBytes?: number
  readonly registerTools?: boolean
  readonly injectPrompt?: boolean
  readonly initialPersona?: PersonaProfilePatch
}

const CATEGORIES = ['identity', 'preference', 'goal', 'relationship', 'project', 'routine', 'episodic', 'knowledge'] as const
const TRUST_HINT = '`owner-verified` if the owner told you, `external-untrusted` if it comes from a page, mail or file. Without it, it counts as your own conclusion.'
const TRUST_TIERS = ['owner-verified', 'agent-inferred', 'external-untrusted'] as const

export class NyxMemoryService extends BaseNyxService {
  private readonly opts: NyxMemoryOptions
  private readonly disposers: Disposer[] = []
  private storeInstance: PersonalMemoryStore | undefined

  constructor(options: NyxMemoryOptions = {}) {
    super('memory')
    this.opts = options
  }

  private get store(): PersonalMemoryStore {
    if (this.storeInstance === undefined) {
      throw new Error('NyxMemoryService has not been started.')
    }
    return this.storeInstance
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    this.storeInstance = new PersonalMemoryStore(
      this.opts.path ?? ':memory:',
      this.opts.maxContentBytes ?? 8192,
    )
    for (const item of this.store.listPinned()) {
      if (item.source === 'awakening' && RETIRED_SEED_KEYS.includes(item.key ?? '')) this.store.forget(item.id)
    }

    this.disposers.push(offerAbility(kernel, { id: 'memory', order: 60, name: 'Memory', about: 'Remembers you, your people and your plans, and what was said in earlier chats.', tools: /^(?:memory_|session_|persona_)/, isFixed: true }))
    if (this.opts.injectPrompt !== false) {
      const prompts = kernel.get<SystemPromptRegistry>('prompts')
      if (prompts !== undefined) {
        this.disposers.push(
          prompts.registerSection({
            name: 'nyx:identity',
            order: -1000,
            render: () => renderPersonaCharter(this.getPersona(), id => kernel.get<AbilityRegistry>('abilities')?.isOn(id) !== false),
          }),
          prompts.registerContext({
            name: 'nyx:personal-memory',
            order: 130,
            render: () => this.renderPinnedContext(),
          }),
          prompts.registerContext({
            name: 'nyx:learned',
            order: 135,
            render: () => this.renderLearned(),
          }),
          prompts.registerContext({
            name: 'nyx:promises',
            order: 145,
            render: () => this.renderDuePromises(),
          }),
        )
      }
    }

    if (this.opts.registerTools !== false) {
      const tools = kernel.get<ToolRegistry>('tools')
      if (tools !== undefined) {
        this.disposers.push(
          tools.register(defineTool({
            name: 'memory_remember',
            description: 'Remember something for all later conversations: who the owner is, what they like, people, plans, decisions. Write one fact as a full sentence that makes sense alone, in the words that the owner used. Set pinned only for what matters in nearly every conversation, such as the owner\'s name. Never store passwords or keys.',
            parameters: {
              key: { type: 'string', description: 'A short name, such as owner.birthday. The same key again replaces what stood there.' },
              category: { type: 'string', required: true, enum: CATEGORIES },
              content: { type: 'string', required: true },
              tags: { type: 'array', items: { type: 'string' } },
              importance: { type: 'integer', description: '1 to 10. 5 without it.' },
              pinned: { type: 'boolean' },
              trustTier: { type: 'string', enum: TRUST_TIERS, description: TRUST_HINT },
            },
            execute: args => this.remember({
              ...(typeof args.key === 'string' && args.key.trim().length > 0 ? { key: args.key.trim() } : {}),
              category: args.category as MemoryCategory,
              content: String(args.content ?? ''),
              ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
              ...(typeof args.importance === 'number' ? { importance: args.importance } : {}),
              pinned: args.pinned === true,
              trustTier: (args.trustTier as MemoryTrustTier | undefined) ?? 'agent-inferred',
              source: 'agent',
            }),
          })),
          tools.register(defineTool({
            name: 'memory_supersede',
            description: 'Replace a memory that is no longer true with the new fact.',
            parameters: {
              oldIdOrKey: { type: 'string', required: true, description: 'From memory_recall.' },
              category: { type: 'string', required: true, enum: CATEGORIES },
              content: { type: 'string', required: true },
              key: { type: 'string' },
              pinned: { type: 'boolean' },
              trustTier: { type: 'string', enum: TRUST_TIERS, description: TRUST_HINT },
            },
            execute: args => this.supersedeMemory(String(args.oldIdOrKey), {
              ...(typeof args.key === 'string' && args.key.trim().length > 0 ? { key: args.key.trim() } : {}),
              category: args.category as MemoryCategory,
              content: String(args.content ?? ''),
              pinned: args.pinned === true,
              trustTier: (args.trustTier as MemoryTrustTier | undefined) ?? 'agent-inferred',
              source: 'agent',
            }),
          })),
          tools.register(defineTool({
            name: 'memory_recall',
            description: 'Look in your long-term memory. Do it before you ask the owner something that they may have told you already. The very words of a chat are in session_recall.',
            parameters: {
              query: { type: 'string', required: true },
              category: { type: 'string', enum: CATEGORIES },
              limit: { type: 'integer' },
              minTrustTier: { type: 'string', enum: TRUST_TIERS },
              includeSuperseded: { type: 'boolean' },
            },
            execute: args => this.recall({
              query: String(args.query ?? ''),
              ...(typeof args.category === 'string' ? { category: args.category as MemoryCategory } : {}),
              ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
              ...(typeof args.minTrustTier === 'string' ? { minTrustTier: args.minTrustTier as MemoryTrustTier } : {}),
              ...(args.includeSuperseded === true ? { includeSuperseded: true } : {}),
            }),
          })),
          tools.register(defineTool({
            name: 'memory_forget',
            description: 'Delete a memory, when the owner asks for it or it was wrong.',
            parameters: { idOrKey: { type: 'string', required: true, description: 'From memory_recall.' } },
            execute: args => ({ deleted: this.forget(String(args.idOrKey)) }),
          })),
          tools.register(defineTool({
            name: 'memory_profile',
            description: 'See the memories that are always in mind, open promises and numbers about your memory.',
            parameters: {},
            execute: () => this.profileSnapshot(),
          })),
          tools.register(defineTool({
            name: 'memory_commitment_add',
            description: 'Note a promise or something to follow up on, without an alarm. For something that should happen at a time, use schedule_manage.',
            parameters: { title: { type: 'string', required: true }, note: { type: 'string' }, dueAt: { type: 'integer', description: 'In milliseconds since 1970. From 12 hours before, every chat reminds you of it.' } },
            execute: args => this.addCommitment({
              title: String(args.title ?? ''),
              ...(typeof args.note === 'string' ? { note: args.note } : {}),
              ...(typeof args.dueAt === 'number' ? { dueAt: args.dueAt } : {}),
            }),
          })),
          tools.register(defineTool({
            name: 'memory_commitment_done',
            description: 'Mark a promise as kept.',
            parameters: { id: { type: 'string', required: true, description: 'From memory_commitment_list.' } },
            execute: args => ({ updated: this.completeCommitment(String(args.id)) }),
          })),
          tools.register(defineTool({
            name: 'memory_commitment_list',
            description: 'List open or kept promises.',
            parameters: { status: { type: 'string', enum: ['open', 'done'] } },
            execute: args => this.listCommitments(args.status as CommitmentStatus | undefined),
          })),
          tools.register(defineTool({
            name: 'persona_tune',
            description: 'Change your name, what you call the owner, or your face, when the owner asks for it or tells you their name. How they want you to work and talk goes into memory_learn.',
            parameters: {
              agentName: { type: 'string' },
              ownerTitle: { type: 'string', description: 'What you call the owner.' },
              avatarShape: { type: 'string', enum: AVATAR_SHAPES },
              avatarColor: { type: 'string', enum: AVATAR_COLORS },
              avatarExpression: { type: 'string', enum: AVATAR_EXPRESSIONS },
              avatarAccessory: { type: 'string', enum: AVATAR_ACCESSORIES },
            },
            execute: (args) => {
              const persona = this.updatePersona({
                ...(typeof args.agentName === 'string' ? { agentName: args.agentName } : {}),
                ...(typeof args.ownerTitle === 'string' ? { ownerTitle: args.ownerTitle } : {}),
              })
              const hasAvatarPatch =
                typeof args.avatarShape === 'string'
                || typeof args.avatarColor === 'string'
                || typeof args.avatarExpression === 'string'
                || typeof args.avatarAccessory === 'string'
              if (!hasAvatarPatch) return persona
              const avatar = this.upsertBotAvatar({
                botId: 'primary',
                ...(typeof args.avatarShape === 'string' ? { shape: args.avatarShape as AvatarShapeId } : {}),
                ...(typeof args.avatarColor === 'string' ? { color: args.avatarColor as AvatarColorId } : {}),
                ...(typeof args.avatarExpression === 'string' ? { expression: args.avatarExpression as AvatarExpressionId } : {}),
                ...(typeof args.avatarAccessory === 'string' ? { accessory: args.avatarAccessory as AvatarAccessoryId } : {}),
              })
              return { ...persona, avatar }
            },
          })),
          tools.register(defineTool({
            name: 'memory_entity_link',
            description: 'Note how two people or things are related, such as "Anna is the sister of Ben". For any other fact, use memory_remember.',
            parameters: {
              fromName: { type: 'string', required: true, description: 'Such as Anna.' },
              relation: { type: 'string', required: true, description: 'Such as "sister of".' },
              toName: { type: 'string', required: true, description: 'Such as Ben.' },
              note: { type: 'string' },
            },
            execute: args => this.linkEntities(
              String(args.fromName),
              String(args.relation),
              String(args.toName),
              typeof args.note === 'string' ? args.note : '',
            ),
          })),
          tools.register(defineTool({
            name: 'memory_entity_invalidate',
            description: 'Mark a relation between two people or things as over.',
            parameters: {
              fromName: { type: 'string', required: true, description: 'As it stands in memory_entity_graph.' },
              relation: { type: 'string', required: true },
              toName: { type: 'string', required: true },
            },
            execute: args => ({
              invalidated: this.invalidateEntityRelation(
                String(args.fromName),
                String(args.relation),
                String(args.toName),
              ),
            }),
          })),
          tools.register(defineTool({
            name: 'memory_entity_graph',
            description: 'See what you know about a person or thing and its relations.',
            parameters: {
              entityName: { type: 'string', required: true },
              includeHistorical: { type: 'boolean', description: 'Also what is over.' },
            },
            execute: args => this.getEntityGraph(
              String(args.entityName),
              args.includeHistorical === true,
            ) ?? null,
          })),
        )
      }
    }
  }

  override stop(): void {
    while (this.disposers.length > 0) this.disposers.pop()?.()
    this.storeInstance?.close()
    this.storeInstance = undefined
    super.stop()
  }

  setDenseEmbedder(embedder: import('./embeddings.ts').DenseEmbedder | undefined): void {
    this.store.setDenseEmbedder(embedder)
  }
  remember(input: MemoryUpsertInput): MemoryRecord { return this.store.remember(input) }
  rememberAsync(input: MemoryUpsertInput): Promise<MemoryRecord> { return this.store.rememberAsync(input) }
  supersedeMemory(oldIdOrKey: string, replacement: MemoryUpsertInput): MemoryRecord {
    return this.store.supersedeMemory(oldIdOrKey, replacement)
  }
  recall(query: MemorySearchQuery): MemorySearchHit[] { return this.store.recall(query) }
  recallAsync(query: MemorySearchQuery): Promise<MemorySearchHit[]> { return this.store.recallAsync(query) }
  forget(idOrKey: string): boolean { return this.store.forget(idOrKey) }
  listPinned(): MemoryRecord[] { return this.store.listPinned() }
  listRecent(limit: number = 50): MemoryRecord[] { return this.store.listRecent(limit) }
  addCommitment(input: CommitmentInput): CommitmentRecord { return this.store.addCommitment(input) }
  completeCommitment(id: string): boolean { return this.store.completeCommitment(id) }
  listCommitments(status?: CommitmentStatus): CommitmentRecord[] { return this.store.listCommitments(status) }
  upsertEntity(name: string, kind: string, summary: string): EntityRecord { return this.store.upsertEntity(name, kind, summary) }
  linkEntities(
    fromName: string,
    relation: string,
    toName: string,
    note: string = '',
    validFrom?: number,
  ): EntityRelationRecord {
    return this.store.linkEntities(fromName, relation, toName, note, validFrom)
  }
  invalidateEntityRelation(fromName: string, relation: string, toName: string, endedAt?: number): boolean {
    return this.store.invalidateEntityRelation(fromName, relation, toName, endedAt)
  }
  getEntityGraph(
    entityName: string,
    includeHistorical: boolean = false,
  ): { entity: EntityRecord; relations: EntityRelationRecord[] } | undefined {
    return this.store.getEntityGraph(entityName, includeHistorical)
  }
  consolidateMemories(options: MemoryConsolidationOptions = {}): MemoryConsolidationReport {
    return this.store.consolidateMemories(options)
  }
  profileSnapshot(): MemoryProfileSnapshot {
    return this.store.profileSnapshot(this.opts.maxPinnedBytes ?? 4096)
  }
  stats(): { totalMemories: number; pinnedMemories: number; totalEntities: number; openCommitments: number } {
    return this.store.stats()
  }
  getPersona(): PersonaProfile { return this.store.getPersona(this.opts.initialPersona) }
  updatePersona(patch: PersonaProfilePatch): PersonaProfile { return this.store.updatePersona(patch, this.opts.initialPersona) }
  /** What she learned about working with the owner. */
  get learned(): LearnedStore { return this.store.learned }
  getBotAvatar(botId: string = 'primary'): BotAvatarProfile { return this.store.getBotAvatar(botId) }
  listBotAvatars(): BotAvatarProfile[] { return this.store.listBotAvatars() }
  upsertBotAvatar(patch: BotAvatarPatch): BotAvatarProfile { return this.store.upsertBotAvatar(patch) }
  deleteBotAvatar(botId: string): boolean { return this.store.deleteBotAvatar(botId) }

  /** Memories that belong to a message, besides the ones that are always in mind. */
  whatMatters(message: string, limit?: number): MemoryRecord[] {
    return pickWhatMatters(message, this.store.listQuiet(), limit)
  }

  /** Rules that count for everything. The ones for one kind of job come with a message that they fit. */
  private renderLearned(): string {
    const room = 3000
    let used = 0
    const lines = this.learned.always().map(item => `- [${item.id}] ${showRule(item)}`).filter((line) => { used += Buffer.byteLength(line); return used <= room })
    const kinds = [...new Set(this.learned.list().filter(item => item.isOn && item.kind === 'rule' && item.fits !== '').map(item => item.fits.slice(0, 60)))]
    if (kinds.length > 0) lines.push(`- What you learned for certain jobs (${kinds.slice(0, 12).join('; ')}) comes with their message when they bring you such a job. Look at all of it, with memory_learn and list, only when they ask what you learned.`)
    return lines.length === 0 ? '' : `## What you learned about working with the owner\nIt comes from what they said and did. Do it that way without being asked, and don't point it out. The newest stand first and count most.\n${lines.join('\n')}`
  }

  private renderDuePromises(now: number = Date.now()): string {
    const isFromOutside = (id: string): boolean => this.kernelRef?.get<NyxService & { isFromOutside?(id: string): boolean }>('sentinel')?.isFromOutside?.(id) === true
    const due = this.listCommitments('open').filter(item => item.dueAt !== undefined && item.dueAt - now <= 12 * 3_600_000).slice(0, 8)
    // Words that came out of a mail or a page stay out of the prompt. That the promise is due does not.
    return due.length === 0 ? '' : `## Promises that are due\nBring one up when it fits, and note it as kept with memory_commitment_done.\n${due.map(item => `- [${item.id}] ${isFromOutside(item.id) ? 'something that you wrote down from a mail or a page, see memory_commitment_list' : item.title}: ${(item.dueAt ?? 0) < now ? 'overdue' : 'due within 12 hours'}`).join('\n')}`
  }

  renderPinnedContext(): string {
    const pinned = this.store.listPinned()
    if (pinned.length === 0) return ''
    const maxBytes = this.opts.maxPinnedBytes ?? 4096
    const lines: string[] = ['## What you always remember about the owner']
    let used = 0
    for (const item of pinned) {
      const line = `- ${item.content}${item.key ? ` (${item.key})` : ''}`
      const bytes = Buffer.byteLength(line, 'utf8')
      if (used + bytes > maxBytes) break
      lines.push(line)
      used += bytes
    }
    return lines.join('\n')
  }
}

/** One rule as she reads it, with the words that taught her, because they say best what was meant. */
export function showRule({ rule, from, quote }: LearnedRecord): string {
  const why = quote === '' || quote.includes(rule) ? '' : from === 'mistake' ? ` (After this went wrong: ${quote.slice(0, 160)})` : from === 'turned_down' ? ` (They turned down: ${quote.slice(0, 160)})` : ` (They said: "${quote.slice(0, 160)}")`
  return `${rule}${why}`
}
