/**
 * @nyx-os/memory — What she remembers about the owner, what she learned about working with them, and who she is.
 * @module @nyx-os/memory
 */

import {
  BaseNyxService,
  offerAbility,
  type AbilityRegistry,
  type Change,
  type ChangedBy,
  type Disposer,
  type Gone,
  type NyxKernel,
  type NyxService,
  type PromptReader,
  type SystemPromptRegistry,
  type ToolRegistry,
} from '@nyx-os/kernel'
import type { DocumentImport, DocumentResult } from './documents.ts'
import { MemoryValidationError } from './errors.ts'
import { hashOf, type FileProblem, type Times } from './files.ts'
import type { GitRunner, HistoryEntry } from './history.ts'
import { chosenTitle } from './names.ts'
import { firstWords, readPage, readTime } from './page.ts'
import { RETIRED_SEED_KEYS, renderPersonaCharter } from './persona.ts'
import type { LearnedRecord, LearnedStore } from './learned.ts'
import type { PromiseStore } from './promises.ts'
import type { RelationStore, ThingStore } from './relations.ts'
import { MAIN_BOT, canSee, type MemoryScope } from './scopes.ts'
import { PersonalMemoryStore, idOf, type MeaningService } from './store.ts'
import { memoryTools } from './tools.ts'
import { pickWhatMatters } from './what-matters.ts'
import type {
  BotAvatarPatch,
  BotAvatarProfile,
  CommitmentInput,
  CommitmentRecord,
  CommitmentStatus,
  EarlierMemory,
  EntityRecord,
  EntityRelationRecord,
  MemoryProfileSnapshot,
  MemoryRecord,
  MemoryReference,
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
export { LEARNED_FROM, LearnedStore, isCleanStyleLesson, type TrialClaim, type LearnInput, type LearnResult, type LearnedFrom, type LearnedRecord } from './learned.ts'
export { keywords, pickWhatMatters } from './what-matters.ts'
export { MemoryValidationError } from './errors.ts'
export type { FileProblem } from './files.ts'
export type { GitRunner } from './history.ts'
export { MAIN_BOT, membersOf, privateTo, canSee, toScope } from './scopes.ts'
export { PersonalMemoryStore, computeRecencyWeight, type MeaningService } from './store.ts'

export interface NyxMemoryOptions {
  readonly path?: string
  /** The folder where her memory stands as files. The database at `path` is an index of them. */
  readonly folder?: string
  /** Runs Git for the history of that folder. */
  readonly git?: (folder: string) => GitRunner
  /** The service that the owner chose for searching by meaning. None without that choice. */
  readonly meaning?: () => MeaningService | undefined
  readonly maxPinnedBytes?: number
  readonly maxContentBytes?: number
  readonly registerTools?: boolean
  readonly injectPrompt?: boolean
  readonly initialPersona?: PersonaProfilePatch
}

/** One thing in the tree of her memory. */
export interface MemoryItem {
  readonly id: string
  readonly address: string
  readonly folder: string
  readonly line: string
  readonly scope: MemoryScope
  readonly updated: number
}

/** One step in the history, with what each thing said before and after it. */
export interface MemoryStep {
  readonly commit: string
  readonly at: number
  readonly by: ChangedBy
  readonly items: readonly { readonly id: string, readonly before: string, readonly after: string }[]
}

/** The same things, folder by folder. */
export function byFolder(items: readonly MemoryItem[]): Map<string, MemoryItem[]> {
  const folders = new Map<string, MemoryItem[]>()
  for (const item of items) { const others = folders.get(item.folder); if (others === undefined) folders.set(item.folder, [item]); else others.push(item) }
  return folders
}

const SHORT_LOOK = 400
const MOST_LINES = 60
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
    this.storeInstance = new PersonalMemoryStore(this.opts.path ?? ':memory:', this.opts.maxContentBytes ?? 8192, { folder: this.opts.folder, git: this.opts.git, titleSetting: this.opts.initialPersona?.ownerTitle })
    // The command line and the setup don't know the choice, so they leave alone what the service made.
    if (this.opts.meaning !== undefined) this.chooseMeaning()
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
            render: (reader, tools) => renderPersonaCharter(reader === undefined ? this.getPersona() : { ...this.getPersona(), agentName: reader.name, customCharter: '' }, id => kernel.get<AbilityRegistry>('abilities')?.isOn(id) !== false, tools),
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
            render: (reader, tools) => tools?.has('memory_recall') === false ? '' : this.renderDuePromises(reader),
          }),
        )
      }
    }

    if (this.opts.registerTools !== false) {
      const tools = kernel.get<ToolRegistry>('tools')
      if (tools !== undefined) for (const tool of memoryTools(this, kernel)) this.disposers.push(tools.register(tool))
    }
  }

  override async stop(): Promise<void> {
    while (this.disposers.length > 0) this.disposers.pop()?.()
    const store = this.storeInstance
    this.storeInstance = undefined
    super.stop()
    await store?.close()
  }

  /** The owner chose a service for searching by meaning, or turned it off. */
  chooseMeaning(): void {
    this.store.useMeaning(this.opts.meaning?.())
    void this.store.fillMeaning()
  }

  /** Ask the service that is chosen now for one word. Throws the reason when it doesn't answer. */
  async tryMeaning(): Promise<void> {
    const vector = await this.opts.meaning?.()?.embed('Nyx')
    if (this.opts.meaning?.() !== undefined && (vector === undefined || vector.length === 0)) throw new Error('This service answered without numbers, so it can\'t search by meaning.')
  }

  importDocument(input: DocumentImport, change: Change): DocumentResult { return this.store.importDocument(input, change) }

  importFacts(lines: readonly string[], change: Change): number { return this.store.importFacts(lines, change) }

  /** Without a `change`, it counts as hers. */
  remember(input: MemoryUpsertInput, change?: Change): MemoryRecord { return this.store.remember(input, change) }
  supersedeMemory(oldIdOrKey: string, replacement: MemoryUpsertInput, change?: Change, bot?: string): MemoryRecord { return this.store.supersedeMemory(oldIdOrKey, replacement, change, bot) }
  recall(query: MemorySearchQuery): MemorySearchHit[] { return this.store.recall(query) }
  /** The same with the service for meaning, when the owner chose one. */
  recallAsync(query: MemorySearchQuery): Promise<MemorySearchHit[]> { return this.store.recallAsync(query) }
  closeTo(memory: MemoryRecord, bot?: string): Promise<MemoryRecord[]> { return this.store.closeTo(memory, bot) }
  /** Several changes that belong together. They are one step in the history. */
  together<Result>(work: () => Result): Result { return this.store.together(work) }
  reference(item: MemoryRecord | LearnedRecord): MemoryReference {
    const kind = 'rule' in item ? 'rule' : 'memory'
    return { kind, id: item.id, version: this.store.revision(kind, item.id), scope: item.scope }
  }

  /** Track the exact audience and version even when a prompt contains only a promise or a relation. */
  otherReference(id: string): MemoryReference | undefined {
    const kind = id.startsWith('cmt_') ? 'promise' : 'relation'
    const item = (kind === 'promise' ? this.store.promises : this.store.relations).now(id)
    return item && { kind, id, version: this.store.revision(kind, id), scope: item.state.scope ?? 'shared' }
  }

  /** A restored or edited item is a new version. Never put its new words under an old question. */
  resolveReference({ kind, id, version, scope }: MemoryReference, bot?: string): MemoryRecord | LearnedRecord | { readonly content: string } | undefined {
    if (kind === 'audience' || !canSee(scope, bot) || version <= 0 || this.store.revision(kind, id) !== version) return undefined
    if (kind === 'promise' || kind === 'relation') {
      const ref = this.otherReference(id)
      return ref?.kind === kind && ref.scope === scope ? { content: this.lineOf(id) } : undefined
    }
    if (kind === 'rule') {
      const item = this.learned.get(id)
      return item !== undefined && this.learned.active(item) && item.scope === scope ? item : undefined
    }
    const item = this.read(id)
    return item?.scope === scope && item.supersededBy === undefined ? item : undefined
  }

  /** One memory, also when another one took its place. */
  read(id: string): MemoryRecord | undefined { return this.store.get(id) }
  forget(idOrKey: string, change?: Change, bot?: string): boolean { return this.store.forget(idOrKey, change, bot) }
  earlier(id: string): EarlierMemory[] { return this.store.earlier(id) }
  bringBack(id: string, n: number, change: Change): MemoryRecord { return this.store.bringBack(id, n, change) }
  listGone(): Gone<MemoryState>[] { return this.store.listGone() }
  /** Each of these is done when nothing of the words is left, also not in the history. */
  forgetForGood(id: string): Promise<void> { this.store.forgetForGood(id); return this.reallyGone() }
  forgetVersion(id: string, n: number): Promise<void> { this.store.forgetVersion(id, n); return this.reallyGone() }
  forgetRule(id: string, n: number): Promise<void> { this.store.forgetRule(id, n); return this.reallyGone() }
  private async reallyGone(): Promise<void> {
    await this.store.history?.settled()
    if (this.store.isWipeOpen) throw new Error('Removed from memory. Git history cleanup failed and will resume on startup.')
  }
  listPinned(bot?: string): MemoryRecord[] { return this.store.listPinned(bot) }
  listRecent(limit: number = 50): MemoryRecord[] { return this.store.listRecent(limit) }
  addCommitment(input: CommitmentInput): CommitmentRecord { return this.store.promises.add(input) }
  completeCommitment(id: string, by?: 'nyx' | 'owner', bot?: string): boolean { return this.store.promises.keep(id, by, bot) }
  listCommitments(status?: CommitmentStatus, bot?: string): CommitmentRecord[] { return this.store.promises.list(status, bot) }
  linkEntities(fromName: string, relation: string, toName: string, note?: string, validFrom?: number, scope?: MemoryScope): EntityRelationRecord { return this.store.relations.link(fromName, relation, toName, note, validFrom, scope) }
  invalidateEntityRelation(fromName: string, relation: string, toName: string, endedAt?: number, scope?: MemoryScope): boolean { return this.store.relations.end(fromName, relation, toName, endedAt, scope) }
  getEntityGraph(entityName: string, includeHistorical?: boolean, bot?: string): { entity: EntityRecord; relations: EntityRelationRecord[] } | undefined { return this.store.relations.about(entityName, includeHistorical, bot) }

  // ── The tree ───────────────────────────────────────────────────────────────

  /** Everything that a bot knows, or that the owner sees, folder by folder. */
  items(bot?: string): MemoryItem[] {
    return this.store.files.all().flatMap(shelf => shelf.ids().flatMap((id): MemoryItem[] => {
      const now = shelf.now(id)
      const scope = (now?.state as { readonly scope?: MemoryScope } | undefined)?.scope ?? 'shared'
      if (now === undefined || !canSee(scope, bot)) return []
      if (bot !== undefined && id.startsWith('lrn_')) {
        const item = this.learned.get(id)
        if (!item || !this.learned.active(item)) return []
      }
      const { folder } = shelf.page(now.state)
      return [{ id, folder, address: `nyx://${folder}/${id}`, line: shelf.line(now.state), scope, updated: now.updated }]
    })).sort((a, b) => a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : b.updated - a.updated)
  }

  /** One thing on one line, with its address in front. */
  lineOf(id: string): string {
    const shelf = this.store.files.shelfOf(id)
    const now = shelf?.now(id)
    return shelf === undefined || now === undefined ? '' : `nyx://${shelf.page(now.state).folder}/${id} ${shelf.line(now.state)}`
  }

  /** What stands at an address: a line for each thing in a folder, a short look at one thing, or all of it. */
  lookAt(address: string, { isFull = false, bot }: { readonly isFull?: boolean, readonly bot?: string } = {}): object {
    const items = this.items(bot)
    const wanted = items.some(({ id }) => id === idOf(address)) ? idOf(address) : this.store.find(address, bot)?.id
    const item = items.find(({ id }) => id === wanted)
    if (item !== undefined) return this.showItem(item, isFull)
    const folder = address.trim().replace(/^nyx:\/\//, '').replace(/^\/+|\/+$/g, '')
    const inside = items.filter(one => folder === '' || one.folder === folder || one.folder.startsWith(`${folder}/`))
    if (inside.length === 0) return { note: `There is nothing at ${address.trim().slice(0, 120)}. nyx:// lists the folders.` }
    if (folder === '') return { folders: [...byFolder(inside)].map(([name, all]) => `nyx://${name} (${all.length})`) }
    return { found: inside.slice(0, MOST_LINES).map(one => `${one.address} ${one.line}`), ...(inside.length > MOST_LINES ? { note: `These are the newest ${MOST_LINES} of ${inside.length}. Search with a query for the others.` } : {}) }
  }

  private showItem({ id, address, updated }: MemoryItem, isFull: boolean): object {
    const shelf = this.store.files.shelfOf(id)
    const now = shelf?.now(id)
    if (shelf === undefined || now === undefined) return {}
    // The shield knows an older relation by the two that it is about.
    const relation = this.store.relations.record(id)
    if (relation !== undefined) return { address, ...relation }
    const { head, text } = shelf.page(now.state)
    const about = Object.fromEntries(Object.entries(head).filter(([, value]) => value !== undefined && value.length > 0))
    const isCut = !isFull && text.length > SHORT_LOOK
    const earlier = isFull ? this.store.earlier(id).length : 0
    return {
      address, text: isCut ? firstWords(text, SHORT_LOOK) : text, ...(isCut ? { note: `This is the beginning of ${text.length} characters. With full: true you read all of it.` } : {}),
      ...about, since: new Date(now.created).toISOString(), changed: new Date(updated).toISOString(), ...(earlier > 0 ? { earlierVersions: earlier } : {}),
    }
  }

  /** Promises, relations, and people and things. A memory and a rule have ways of their own. */
  private get others(): (PromiseStore | RelationStore | ThingStore)[] { return [this.store.promises, this.store.relations, this.store.things] }
  /** The owner takes one of the others off the list. */
  letGo(id: string, change: Change): boolean {
    const shelf = this.others.find(({ prefix }) => id.startsWith(prefix))
    if (shelf?.now(id) === undefined) return false
    shelf.put(id, undefined, change)
    return true
  }
  /** Which of the others were deleted. */
  listOthersGone(): { readonly id: string, readonly at: number, readonly by: ChangedBy, readonly n: number, readonly line: string }[] {
    return this.others.flatMap(shelf => (shelf.gone() as Gone<never>[]).map(({ id, at, by, n, last }) => ({ id, at, by, n, line: shelf.line(last) }))).sort((a, b) => b.at - a.at)
  }
  bringOtherBack(id: string, n: number, change: Change): void { this.otherShelf(id).bringBack(id, n, change) }
  forgetOtherForGood(id: string): Promise<void> { this.store.forgetOther(this.otherShelf(id), id); return this.reallyGone() }
  private otherShelf(id: string): PromiseStore | RelationStore | ThingStore { return this.others.find(({ prefix }) => id.startsWith(prefix)) ?? this.store.promises }

  // ── The files and their history ────────────────────────────────────────────

  /** Where the files are, what is wrong with them, and whether Git keeps their history. */
  about(): { readonly folder: string, readonly problems: readonly FileProblem[], readonly hasHistory: boolean, readonly why: string } {
    const { history, files } = this.store
    return { folder: this.opts.folder ?? '', problems: [...files.problems, ...(history?.damaged() ?? [])], hasHistory: history !== undefined && history.why === '', why: history?.why ?? '' }
  }
  /** Everything until now stands in the history. */
  async settled(): Promise<void> { await this.store.history?.settled() }
  /** Make the index anew from the files. @returns how many things she knows */
  rebuild(): number { return this.store.rebuild() }

  /** What changed in the files, the newest first. */
  async steps(skip: number, limit: number): Promise<MemoryStep[]> {
    await this.settled()
    const entries = await this.store.history?.list(skip, limit) ?? []
    return entries.map(({ files, ...entry }) => ({ ...entry, items: this.itemsIn(files) }))
  }

  private itemsIn(files: HistoryEntry['files']): MemoryStep['items'] {
    const items = new Map<string, { id: string, before: string, after: string }>()
    for (const { path, ...sides } of files) {
      for (const side of ['before', 'after'] as const) {
        const raw = sides[side]
        if (raw === undefined) continue
        const { id, line } = this.readOld(path, raw)
        items.set(id, { ...items.get(id) ?? { id, before: '', after: '' }, [side]: line })
      }
    }
    return [...items.values()]
  }

  /** A file as it was once. */
  private readOld(path: string, raw: string): { readonly id: string, readonly line: string, readonly state?: object, readonly times: Times } {
    const { head, text } = readPage(raw)
    const id = head.id ?? path
    const shelf = this.store.files.shelfOf(id)
    const now = Date.now()
    try {
      const state = shelf?.read(head, text, path.split('/').slice(0, -1).join('/'), undefined)
      return { id, line: shelf === undefined || state === undefined ? firstWords(text) : shelf.line(state), ...(state === undefined ? {} : { state }), times: { created: readTime(head.created) ?? now, updated: now } }
    } catch {
      return { id, line: firstWords(text), times: { created: now, updated: now } }
    }
  }

  /**
   * The owner takes one step back, or goes back to how everything was right after it. That is a new change like any other,
   * so it can be taken back too. @returns how many things are different now
   */
  async goBack(commit: string, isAll: boolean, change: Change): Promise<number> {
    const { history, files } = this.store
    if (history === undefined) throw new MemoryValidationError('There is no history on this computer.')
    await history.settled()
    const wanted = new Map<string, ReturnType<NyxMemoryService['readOld']> | undefined>()
    if (isAll) {
      for (const { id } of this.items()) wanted.set(id, undefined)
      for (const [path, raw] of await history.textsAt(commit)) { const old = this.readOld(path, raw); wanted.set(old.id, old) }
    } else {
      const { files: changed } = await history.entry(commit)
      for (const { path, after } of changed) if (after !== undefined) wanted.set(this.readOld(path, after).id, undefined)
      for (const { path, before } of changed) if (before !== undefined) { const old = this.readOld(path, before); wanted.set(old.id, old) }
    }
    return this.store.together(() => {
      let count = 0
      // First what goes, so that its name is free. Two that changed names with each other need a second time.
      const all = [...wanted].filter(([id, old]) => files.shelfOf(id) !== undefined && (old === undefined || old.state !== undefined)).sort(([, a], [, b]) => Number(a !== undefined) - Number(b !== undefined))
      for (let round = 0; round < 2; round += 1) {
        for (const [id, old] of all) {
          const shelf = files.shelfOf(id)
          const now = shelf?.now(id)
          if (shelf === undefined || (old?.state === undefined ? now === undefined : now !== undefined && hashOf(now.state) === hashOf(old.state))) continue
          shelf.put(id, old?.state, change, old === undefined ? undefined : { ...old.times, created: now?.created ?? old.times.created })
          // A rule that was taken back already stays as it is.
          const after = shelf.now(id)
          if (round === 0 && (after === undefined ? '' : hashOf(after.state)) !== (now === undefined ? '' : hashOf(now.state))) count += 1
        }
      }
      return count
    })
  }

  /** Once a day. It loses nothing that says something of its own. */
  tidy(now?: number): { readonly same: number, readonly gone: number } { return this.store.tidy(now) }

  /** Where it comes from. In a chat with text from outside, only what the owner said themselves counts as theirs, whatever she says about it. */
  trustOf({ content, trustTier }: { readonly content?: unknown, readonly trustTier?: unknown }, sessionId: string): MemoryTrustTier {
    const sentinel = this.kernelRef?.get<NyxService & { hasOutsideText?(id: string): boolean, isOwnersOwn?(id: string, text: string): boolean, taintStatus?(): readonly { readonly sessionId: string, readonly suspicious: boolean }[] }>('sentinel')
    const isDoubtful = sentinel?.hasOutsideText?.(sessionId) === true && sentinel.isOwnersOwn?.(sessionId, String(content ?? '')) !== true
    const claimed = (trustTier as MemoryTrustTier | undefined) ?? 'agent-inferred'
    if (!isDoubtful) return claimed
    const isSuspicious = sentinel?.taintStatus?.().some(mark => mark.sessionId === sessionId && mark.suspicious) === true
    if (isSuspicious) return 'external-untrusted'
    return claimed === 'owner-verified' ? 'agent-inferred' : claimed
  }

  /**
   * Why the owner has to say yes before something that they told her goes, or gets other words. In a chat with text from
   * outside, a page or a mail could want exactly that. What the owner says themselves needs no question.
   */
  whyAskToLose(idOrKey: string, instead: string | undefined, sessionId: string, bot?: string): string | undefined {
    const sentinel = this.kernelRef?.get<NyxService & { hasOutsideText?(id: string): boolean, isOwnersOwn?(id: string, text: string): boolean }>('sentinel')
    const memory = idOrKey === '' || sentinel?.hasOutsideText?.(sessionId) !== true ? undefined : this.store.find(idOrKey, bot)
    if (memory === undefined || memory.supersededBy !== undefined || (memory.trustTier !== 'owner-verified' && !memory.pinned) || memory.content === instead) return undefined
    if (instead !== undefined && sentinel?.isOwnersOwn?.(sessionId, instead) === true) return undefined
    return `Nyx read outside content in this chat, and now wants to ${instead === undefined ? 'forget' : 'replace'} a saved memory: "${firstWords(memory.content, 300)}"`
  }

  /** What she may take back of one memory or rule: what it was before her own changes, and nothing from before the owner's last one. */
  wayBack(id: string, bot?: string): { readonly id: string, readonly n: number, readonly at: number, readonly text: string }[] {
    // What was deleted is only for the owner to see.
    const [memory, rule] = [this.store.get(id), this.learned.get(id)]
    const it = memory ?? rule
    if (it === undefined || !canSee(it.scope, bot) || (rule && !this.learned.active(rule))) return []
    const now = memory?.supersededBy === undefined ? memory?.content ?? rule?.rule : undefined
    return [
      ...this.store.earlier(id).map(({ id: item, n, at, state }) => ({ id: item, n, at, text: state.content, scope: state.scope, from: this.store })),
      ...this.learned.earlier(id).map(({ n, at, state }) => ({ id, n, at, text: state?.rule ?? '', scope: state?.scope, from: this.learned })),
      // What it was before may have been for fewer of them.
    ].filter(({ id: item, n, text, scope, from }) => text !== now && canSee(scope ?? 'shared', bot) && from.isHersToTakeBack(item, n)).map(({ id: item, n, at, text }) => ({ id: item, n, at, text }))
  }

  /** What one bot changed lately, and taking one of those changes back. */
  herHistory(id: string, version: number | undefined, chat: string, bot: string = MAIN_BOT): object {
    const show = ({ id: item, n, at, text }: { readonly id: string, readonly n: number, readonly at: number, readonly text: string }): object => ({ id: item, version: n, at: new Date(at).toISOString(), was: text })
    if (id === '') {
      const sees = (state: { readonly scope?: MemoryScope } | undefined): boolean => canSee(state?.scope ?? 'shared', bot)
      const changes = [
        ...this.store.latestChanges(15).filter(({ state }) => sees(state)).map(({ id: item, at, state }) => ({ id: item, at, memory: state?.content })),
        ...this.learned.latestChanges(15).filter(({ state, id }) => sees(state) && this.learned.active(this.learned.get(id))).map(({ id: item, at, state }) => ({ id: item, at, rule: state?.rule })),
      ]
      return { yourChanges: changes.sort((a, b) => b.at - a.at).slice(0, 15).map(change => ({ ...change, at: new Date(change.at).toISOString(), before: this.wayBack(change.id, bot).slice(0, 1).map(show)[0] ?? 'It is new.' })) }
    }
    const wayBack = this.wayBack(id, bot)
    if (version === undefined) return { before: wayBack.map(show), ...(wayBack.length === 0 ? { note: 'There is nothing that you could take back. What the owner changed, only they bring back, in the app under Memory.' } : {}) }
    const wanted = wayBack.find(({ n }) => n === version)
    if (wanted === undefined) throw new Error('The owner changed it since then, or it isn\'t yours. They bring back what they want in the app under Memory.')
    const { id: item, ...now } = (id.startsWith('lrn_') ? this.learned : this.store).bringBack(wanted.id, version, { by: 'nyx', chat })
    return { id: item, takenBack: true, now: 'rule' in now ? now.rule : now.content }
  }
  profileSnapshot(bot?: string): MemoryProfileSnapshot {
    return this.store.profileSnapshot(this.opts.maxPinnedBytes ?? 4096, bot)
  }
  stats(): { totalMemories: number; pinnedMemories: number; totalEntities: number; openCommitments: number } {
    return this.store.stats()
  }
  /** What the owner decided. Before that, what the server's settings say, without a pet name that nobody chose. */
  getPersona(): PersonaProfile { return this.store.getPersona(this.defaults) }
  updatePersona(patch: PersonaProfilePatch): PersonaProfile { return this.store.updatePersona(patch, this.defaults) }
  private get defaults(): PersonaProfilePatch { return { ...this.opts.initialPersona, ownerTitle: chosenTitle(this.opts.initialPersona?.ownerTitle) } }
  /** What she learned about working with the owner. */
  get learned(): LearnedStore { return this.store.learned }
  getBotAvatar(botId: string = 'primary'): BotAvatarProfile { return this.store.getBotAvatar(botId) }
  upsertBotAvatar(patch: BotAvatarPatch): BotAvatarProfile { return this.store.upsertBotAvatar(patch) }
  deleteBotAvatar(botId: string): boolean { return this.store.deleteBotAvatar(botId) }

  /** Memories that belong to a message, besides the ones that are always in mind. */
  whatMatters(message: string, bot: string = MAIN_BOT): MemoryRecord[] {
    return pickWhatMatters(message, this.store.listQuiet(bot))
  }

  /** Rules that count for everything. The ones for one kind of job come with a message that they fit. What the owner told one helper is for that one alone. */
  private renderLearned(reader?: PromptReader): string {
    const bot = reader?.id ?? MAIN_BOT
    const room = 3000
    let used = 0
    const lines = this.learned.always(bot).map(item => `- [${item.id}] ${showRule(item)}`).filter((line) => { used += Buffer.byteLength(line); return used <= room })
    const kinds = this.learned.jobs(bot)
    if (kinds.length > 0) lines.push(`- What you learned for certain jobs (${kinds.slice(0, 12).join('; ')}) comes with their message when they bring you such a job. Look at all of it, with memory_learn and list, only when they ask what you learned.`)
    return lines.length === 0 ? '' : `## What you learned about working with the owner\nIt comes from what they said and did. Do it that way without being asked, and don't point it out. The newest stand first and count most.\n${lines.join('\n')}`
  }

  /** A helper brings up only what belongs to its job. The others are hers. */
  private renderDuePromises(reader?: PromptReader, now: number = Date.now()): string {
    const isFromOutside = (id: string): boolean => this.kernelRef?.get<NyxService & { isFromOutside?(id: string): boolean }>('sentinel')?.isFromOutside?.(id) === true
    const open = this.listCommitments('open', reader?.id ?? MAIN_BOT).filter(item => item.dueAt !== undefined && item.dueAt - now <= 12 * 3_600_000)
    const due = (reader === undefined ? open : pickWhatMatters(`${reader.name} ${reader.job}`, open.map(item => ({ ...item, content: item.title, tags: [], importance: 0 })), open.length)).slice(0, 8)
    // Words that came out of a mail or a page stay out of the prompt. That the promise is due does not.
    return due.length === 0 ? '' : `## Promises that are due\nBring one up when it fits, and note it as kept with memory_forget.\n${due.map(item => `- [${item.id}] ${isFromOutside(item.id) ? 'something that you wrote down from a mail or a page, see memory_recall with where: promises' : item.title}: ${(item.dueAt ?? 0) < now ? 'overdue' : 'due within 12 hours'}`).join('\n')}`
  }

  /** A helper keeps in mind who the owner is, what they like, and what belongs to its job. For anything else it can look. */
  renderPinnedContext(reader?: PromptReader): string {
    const all = this.store.listPinned(reader?.id ?? MAIN_BOT)
    const fitting = reader === undefined ? all : pickWhatMatters(`${reader.name} ${reader.job}`, all, all.length)
    const pinned = all.filter(item => item.scope !== 'shared' || item.category === 'identity' || item.category === 'preference' || fitting.includes(item))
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
