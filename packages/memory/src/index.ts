/**
 * @nyx-os/memory — What she remembers about the owner, what she learned about working with them, and who she is.
 * @module @nyx-os/memory
 */

import {
  BaseNyxService,
  offerAbility,
  defineTool,
  type AbilityRegistry,
  type Change,
  type Disposer,
  type Gone,
  type NyxKernel,
  type NyxService,
  type PromptReader,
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
  EarlierMemory,
  EntityRecord,
  EntityRelationRecord,
  MemoryCategory,
  MemoryProfileSnapshot,
  MemoryRecord,
  MemorySearchHit,
  MemorySearchQuery,
  MemoryState,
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
      if (item.source === 'awakening' && RETIRED_SEED_KEYS.includes(item.key ?? '')) this.store.forget(item.id, { by: 'tidying' })
    }

    this.disposers.push(offerAbility(kernel, { id: 'memory', order: 60, name: 'Memory', about: 'Remembers you, your people and your plans, and what was said in earlier chats.', tools: /^(?:memory_|session_|persona_)/, isFixed: true, words: /\b(?:forget|forgot|promised?|call (?:me|you|yourself)|your name|my name|you look)\b|忘|答应|承诺|叫我|叫你|你的名字|我的名字/ }))
    if (this.opts.injectPrompt !== false) {
      const prompts = kernel.get<SystemPromptRegistry>('prompts')
      if (prompts !== undefined) {
        this.disposers.push(
          prompts.registerSection({
            name: 'nyx:identity',
            order: -1000,
            // A helper is somebody of its own, and what the owner wants Nyx to be like is hers.
            render: reader => renderPersonaCharter(reader === undefined ? this.getPersona() : { ...this.getPersona(), agentName: reader.name, customCharter: '' }, id => kernel.get<AbilityRegistry>('abilities')?.isOn(id) !== false),
          }),
          prompts.registerContext({
            name: 'nyx:personal-memory',
            order: 130,
            render: reader => this.renderPinnedContext(reader),
          }),
          prompts.registerContext({
            name: 'nyx:learned',
            order: 135,
            render: reader => this.renderLearned(reader),
          }),
          prompts.registerContext({
            name: 'nyx:promises',
            order: 145,
            render: reader => this.renderDuePromises(reader),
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
            description: 'Remember something for all later conversations: who the owner is, what they like, people, plans, decisions. Write one fact as a full sentence that makes sense alone, in the words that the owner used. It also notes a promise to come back to, and how two people or things belong together. Never store passwords or keys.',
            parameters: {
              content: { type: 'string', required: true, description: 'The fact, or what was promised.' },
              kind: { type: 'string', enum: ['fact', 'promise', 'relation'], description: 'A fact without it. A promise is something to come back to, without an alarm: for that there is schedule_manage. A relation needs from, relation and to.' },
              category: { type: 'string', enum: CATEGORIES, description: 'For a fact.' },
              key: { type: 'string', description: 'For a fact: a short name, such as owner.birthday. The same key again replaces what stood there.' },
              replaces: { type: 'string', description: 'The id or key of a memory that isn\'t true any more, from memory_recall.' },
              pinned: { type: 'boolean', description: 'Only for what matters in nearly every conversation, such as the owner\'s name.' },
              trustTier: { type: 'string', enum: TRUST_TIERS, description: TRUST_HINT },
              dueAt: { type: 'integer', description: 'For a promise, in milliseconds since 1970. From 12 hours before, every chat reminds you of it.' },
              from: { type: 'string', description: 'For a relation, such as Anna.' },
              relation: { type: 'string', description: 'Such as "sister of".' },
              to: { type: 'string', description: 'Such as Ben.' },
            },
            stepOf: ({ kind, content, replaces, from, relation, to, dueAt, ...rest }) => {
              if (kind === 'promise') return { name: 'memory_commitment_add', args: { title: content, ...(dueAt === undefined ? {} : { dueAt }) } }
              if (kind === 'relation' || (from !== undefined && relation !== undefined && to !== undefined)) return { name: 'memory_entity_link', args: { fromName: from, relation, toName: to, ...(typeof content === 'string' ? { note: content } : {}) } }
              return typeof replaces === 'string' && replaces.trim() !== '' ? { name: 'memory_supersede', args: { ...rest, content, oldIdOrKey: replaces } } : undefined
            },
            execute: (args, ctx) => this.remember({
              ...(typeof args.key === 'string' && args.key.trim().length > 0 ? { key: args.key.trim() } : {}),
              category: (args.category as MemoryCategory | undefined) ?? 'knowledge',
              content: String(args.content ?? ''),
              ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
              ...(typeof args.importance === 'number' ? { importance: args.importance } : {}),
              pinned: args.pinned === true,
              trustTier: this.trustOf(args, ctx.sessionId),
              source: 'agent',
            }, { by: 'nyx', chat: ctx.sessionId }),
          })),
          tools.register(defineTool({
            name: 'memory_supersede',
            behind: 'memory_remember',
            description: 'Replace a memory that is no longer true with the new fact.',
            parameters: {
              oldIdOrKey: { type: 'string', required: true, description: 'From memory_recall.' },
              category: { type: 'string', required: true, enum: CATEGORIES },
              content: { type: 'string', required: true },
              key: { type: 'string' },
              pinned: { type: 'boolean' },
              trustTier: { type: 'string', enum: TRUST_TIERS, description: TRUST_HINT },
            },
            execute: (args, ctx) => this.supersedeMemory(String(args.oldIdOrKey), {
              ...(typeof args.key === 'string' && args.key.trim().length > 0 ? { key: args.key.trim() } : {}),
              category: (args.category as MemoryCategory | undefined) ?? 'knowledge',
              content: String(args.content ?? ''),
              pinned: args.pinned === true,
              trustTier: this.trustOf(args, ctx.sessionId),
              source: 'agent',
            }, { by: 'nyx', chat: ctx.sessionId }),
          })),
          tools.register(defineTool({
            name: 'memory_recall',
            description: 'Look in your long-term memory, or in the text of earlier chats. Do it before you ask the owner something that they may have told you already.',
            parameters: {
              query: { type: 'string', description: 'A few words. Without it only for promises, pinned and about.' },
              where: { type: 'string', enum: ['memory', 'chats', 'promises', 'pinned'], description: 'What you noted, without it. `chats` searches the very words of earlier conversations in every app, `promises` lists the open ones, and `pinned` shows what is always in mind.' },
              about: { type: 'string', description: 'The name of a person or thing, to see all that you know about it and how it belongs to others.' },
              category: { type: 'string', enum: CATEGORIES },
              limit: { type: 'integer' },
              includeSuperseded: { type: 'boolean', description: 'Also what isn\'t true any more.' },
            },
            stepOf: ({ query, where, about, limit, includeSuperseded }) => {
              if (where === 'chats') return { name: 'session_recall', args: { query, ...(limit === undefined ? {} : { limit }) } }
              if (where === 'promises') return { name: 'memory_commitment_list', args: includeSuperseded === true ? {} : { status: 'open' } }
              if (where === 'pinned') return { name: 'memory_profile', args: {} }
              return typeof about === 'string' && about.trim() !== '' ? { name: 'memory_entity_graph', args: { entityName: about, ...(includeSuperseded === true ? { includeHistorical: true } : {}) } } : undefined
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
            description: 'Delete a memory, when the owner asks for it or it was wrong. It also takes a promise off the list that is kept, and marks a relation as over.',
            parameters: {
              idOrKey: { type: 'string', description: 'Of the memory or the promise, from memory_recall.' },
              isKeptPromise: { type: 'boolean', description: 'True for a promise that you or the owner kept.' },
              from: { type: 'string', description: 'For a relation that is over, with relation and to, as memory_recall shows them.' },
              relation: { type: 'string' },
              to: { type: 'string' },
            },
            stepOf: ({ idOrKey, isKeptPromise, from, relation, to }) => {
              if (isKeptPromise === true) return { name: 'memory_commitment_done', args: { id: idOrKey } }
              return from !== undefined && relation !== undefined && to !== undefined ? { name: 'memory_entity_invalidate', args: { fromName: from, relation, toName: to } } : undefined
            },
            execute: (args, ctx) => this.forget(String(args.idOrKey), { by: 'nyx', chat: ctx.sessionId })
              ? { deleted: true, note: 'You don\'t see it any more. The owner can bring it back for 30 days in the app under Memory, or delete it there for good.' }
              : { deleted: false },
          })),
          tools.register(defineTool({
            name: 'memory_history',
            description: 'See what you changed lately in your memory and in what you learned, and what it was before, and take a change of yours back when it was wrong. What the owner changed, only they bring back, in the app.',
            parameters: {
              id: { type: 'string', description: 'The memory (mem_…) or the rule (lrn_…). Without it, your latest changes.' },
              version: { type: 'integer', description: 'To take back what you did since then: the version that should count again.' },
            },
            describe: ({ id, version }) => {
              const wanted = version === undefined ? undefined : this.herWayBack(String(id).trim()).find(({ n }) => n === version)
              return wanted === undefined ? undefined : `Bring this back: ${wanted.text}`
            },
            execute: (args, ctx) => this.history(typeof args.id === 'string' ? args.id.trim() : '', typeof args.version === 'number' ? args.version : undefined, ctx.sessionId),
          })),
          tools.register(defineTool({
            name: 'memory_profile',
            behind: 'memory_recall',
            description: 'See the memories that are always in mind, open promises and numbers about your memory.',
            parameters: {},
            execute: () => this.profileSnapshot(),
          })),
          tools.register(defineTool({
            name: 'memory_commitment_add',
            behind: 'memory_remember',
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
            behind: 'memory_forget',
            description: 'Mark a promise as kept.',
            parameters: { id: { type: 'string', required: true, description: 'From memory_recall, with where: promises.' } },
            execute: args => ({ updated: this.completeCommitment(String(args.id)) }),
          })),
          tools.register(defineTool({
            name: 'memory_commitment_list',
            behind: 'memory_recall',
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
            behind: 'memory_remember',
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
            behind: 'memory_forget',
            description: 'Mark a relation between two people or things as over.',
            parameters: {
              fromName: { type: 'string', required: true, description: 'As memory_recall shows it.' },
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
            behind: 'memory_recall',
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
  /** Without a `change`, it counts as hers. */
  remember(input: MemoryUpsertInput, change?: Change): MemoryRecord { return this.store.remember(input, change) }
  rememberAsync(input: MemoryUpsertInput, change?: Change): Promise<MemoryRecord> { return this.store.rememberAsync(input, change) }
  supersedeMemory(oldIdOrKey: string, replacement: MemoryUpsertInput, change?: Change): MemoryRecord {
    return this.store.supersedeMemory(oldIdOrKey, replacement, change)
  }
  recall(query: MemorySearchQuery): MemorySearchHit[] { return this.store.recall(query) }
  recallAsync(query: MemorySearchQuery): Promise<MemorySearchHit[]> { return this.store.recallAsync(query) }
  /** One memory, also when another one took its place. */
  read(id: string): MemoryRecord | undefined { return this.store.read(id) }
  forget(idOrKey: string, change?: Change): boolean { return this.store.forget(idOrKey, change) }
  earlier(id: string): EarlierMemory[] { return this.store.earlier(id) }
  bringBack(id: string, n: number, change: Change): MemoryRecord { return this.store.bringBack(id, n, change) }
  listGone(): Gone<MemoryState>[] { return this.store.listGone() }
  forgetForGood(id: string): void { this.store.forgetForGood(id) }
  forgetVersion(id: string, n: number): void { this.store.forgetVersion(id, n) }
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
  /** Once a day. It loses nothing that says something of its own. */
  tidy(now?: number): { readonly same: number, readonly gone: number } { return this.store.tidy(now) }

  /** Where it comes from. In a chat with text from outside, only what the owner said themselves counts as theirs, whatever she says about it. */
  private trustOf({ content, trustTier }: { readonly content?: unknown, readonly trustTier?: unknown }, sessionId: string): MemoryTrustTier {
    const sentinel = this.kernelRef?.get<NyxService & { hasOutsideText?(id: string): boolean, isOwnersOwn?(id: string, text: string): boolean }>('sentinel')
    const isDoubtful = sentinel?.hasOutsideText?.(sessionId) === true && sentinel.isOwnersOwn?.(sessionId, String(content ?? '')) !== true
    const claimed = (trustTier as MemoryTrustTier | undefined) ?? 'agent-inferred'
    return claimed === 'owner-verified' && isDoubtful ? 'agent-inferred' : claimed
  }

  /** What she may take back of one memory or rule: what it was before her own changes, and nothing from before the owner's last one. */
  private herWayBack(id: string): { readonly id: string, readonly n: number, readonly at: number, readonly text: string }[] {
    // What was deleted is only for the owner to see.
    const [memory, rule] = [this.store.read(id), this.learned.get(id)]
    if ((memory ?? rule) === undefined) return []
    const now = memory?.supersededBy === undefined ? memory?.content ?? rule?.rule : undefined
    return [
      ...this.store.earlier(id).map(({ id: item, n, at, state }) => ({ id: item, n, at, text: state.content, from: this.store })),
      ...this.learned.earlier(id).map(({ n, at, state }) => ({ id, n, at, text: state?.rule ?? '', from: this.learned })),
    ].filter(({ id: item, n, text, from }) => text !== now && from.isHersToTakeBack(item, n)).map(({ id: item, n, at, text }) => ({ id: item, n, at, text }))
  }

  private history(id: string, version: number | undefined, chat: string): object {
    const show = ({ id: item, n, at, text }: { readonly id: string, readonly n: number, readonly at: number, readonly text: string }): object => ({ id: item, version: n, at: new Date(at).toISOString(), was: text })
    if (id === '') {
      const changes = [
        ...this.store.latestChanges(15).map(({ id: item, at, state }) => ({ id: item, at, memory: state?.content })),
        ...this.learned.latestChanges(15).map(({ id: item, at, state }) => ({ id: item, at, rule: state?.rule })),
      ]
      return { yourChanges: changes.sort((a, b) => b.at - a.at).slice(0, 15).map(change => ({ ...change, at: new Date(change.at).toISOString(), before: this.herWayBack(change.id).slice(0, 1).map(show)[0] ?? 'It is new.' })) }
    }
    const wayBack = this.herWayBack(id)
    if (version === undefined) return { before: wayBack.map(show), ...(wayBack.length === 0 ? { note: 'There is nothing that you could take back. What the owner changed, only they bring back, in the app under Memory.' } : {}) }
    const wanted = wayBack.find(({ n }) => n === version)
    if (wanted === undefined) throw new Error('The owner changed it since then, or it isn\'t yours. They bring back what they want in the app under Memory.')
    const { id: item, ...now } = (id.startsWith('lrn_') ? this.learned : this.store).bringBack(wanted.id, version, { by: 'nyx', chat })
    return { id: item, takenBack: true, now: 'rule' in now ? now.rule : now.content }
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

  /** Rules that count for everything. The ones for one kind of job come with a message that they fit. What the owner told one helper is for that one alone. */
  private renderLearned(reader?: PromptReader): string {
    const room = 3000
    let used = 0
    const lines = this.learned.always().filter(item => isRuleFor(item, reader?.id)).map(item => `- [${item.id}] ${showRule(item)}`).filter((line) => { used += Buffer.byteLength(line); return used <= room })
    const kinds = [...new Set(this.learned.list().filter(item => isRuleFor(item, reader?.id) && item.isOn && item.kind === 'rule' && item.fits !== '').map(item => item.fits.slice(0, 60)))]
    if (kinds.length > 0) lines.push(`- What you learned for certain jobs (${kinds.slice(0, 12).join('; ')}) comes with their message when they bring you such a job. Look at all of it, with memory_learn and list, only when they ask what you learned.`)
    return lines.length === 0 ? '' : `## What you learned about working with the owner\nIt comes from what they said and did. Do it that way without being asked, and don't point it out. The newest stand first and count most.\n${lines.join('\n')}`
  }

  /** A helper brings up only what belongs to its job. The others are hers. */
  private renderDuePromises(reader?: PromptReader, now: number = Date.now()): string {
    const isFromOutside = (id: string): boolean => this.kernelRef?.get<NyxService & { isFromOutside?(id: string): boolean }>('sentinel')?.isFromOutside?.(id) === true
    const open = this.listCommitments('open').filter(item => item.dueAt !== undefined && item.dueAt - now <= 12 * 3_600_000)
    const due = (reader === undefined ? open : pickWhatMatters(`${reader.name} ${reader.job}`, open.map(item => ({ ...item, content: item.title, tags: [], importance: 0 })), open.length)).slice(0, 8)
    // Words that came out of a mail or a page stay out of the prompt. That the promise is due does not.
    return due.length === 0 ? '' : `## Promises that are due\nBring one up when it fits, and note it as kept with memory_forget.\n${due.map(item => `- [${item.id}] ${isFromOutside(item.id) ? 'something that you wrote down from a mail or a page, see memory_recall with where: promises' : item.title}: ${(item.dueAt ?? 0) < now ? 'overdue' : 'due within 12 hours'}`).join('\n')}`
  }

  /** A helper keeps in mind who the owner is, what they like, and what belongs to its job. For anything else it can look. */
  renderPinnedContext(reader?: PromptReader): string {
    const all = this.store.listPinned()
    const fitting = reader === undefined ? all : pickWhatMatters(`${reader.name} ${reader.job}`, all, all.length)
    const pinned = all.filter(item => item.category === 'identity' || item.category === 'preference' || fitting.includes(item))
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

/** What the owner said in a helper's own chat counts for that helper. Everything else counts for the whole family. */
export function isRuleFor({ sessionId }: Pick<LearnedRecord, 'sessionId'>, helperId: string | undefined): boolean {
  const [, helper] = /^app-with-(.+)--[^-]+$/.exec(sessionId) ?? []
  return helper === undefined || helper === helperId
}

/** One rule as she reads it, with the words that taught her, because they say best what was meant. */
export function showRule({ rule, from, quote }: LearnedRecord): string {
  const why = quote === '' || quote.includes(rule) ? '' : from === 'mistake' ? ` (After this went wrong: ${quote.slice(0, 160)})` : from === 'turned_down' ? ` (They turned down: ${quote.slice(0, 160)})` : ` (They said: "${quote.slice(0, 160)}")`
  return `${rule}${why}`
}
