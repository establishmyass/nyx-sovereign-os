/**
 * Her tools for what she knows. A few of them stand in front of the others, so that she has less to choose from.
 *
 * What she finds comes in three sizes: a line with its address, a short look at one address, and all of it. So a search
 * costs little, and she reads in full only what she needs.
 * @module @nyx-os/memory/tools
 */

import { defineTool, helperOfChat, type NyxKernel, type NyxTool, type NyxToolCallContext } from '@nyx-os/kernel'
import type { NyxMemoryService } from './index.ts'
import { MemoryValidationError } from './errors.ts'
import { AVATAR_ACCESSORIES, AVATAR_COLORS, AVATAR_SHAPES } from './persona.ts'
import { MAIN_BOT, privateTo, toScope, type MemoryScope } from './scopes.ts'
import type { BotAvatarPatch, CommitmentStatus, MemoryCategory, MemoryRecord, MemoryTrustTier, MemoryUpsertInput } from './types.ts'

const CATEGORIES = ['identity', 'preference', 'goal', 'relationship', 'project', 'routine', 'episodic', 'knowledge'] as const
const TRUST_HINT = '`owner-verified` if the owner told you, `external-untrusted` if it comes from a page, mail or file. Without it, it counts as your own conclusion.'
const TRUST_TIERS = ['owner-verified', 'agent-inferred', 'external-untrusted'] as const
const ONLY_FOR = 'Private to this bot by default. Use "me" for yourself or comma-separated bot IDs only if the owner asks to share.'

/** The helpers, as far as memory has to do with them. */
interface Crew {
  listTeammates(): readonly { readonly id: string, readonly name: string }[]
  upsertTeammate(input: object): unknown
}

type Args = Readonly<Record<string, unknown>>
const words = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
/** Whose tool call this is: hers, or the one of a helper. */
const botOf = (ctx?: Pick<NyxToolCallContext, 'helperId' | 'sessionId'>): string => ctx?.helperId ?? helperOfChat(ctx?.sessionId ?? '') ?? MAIN_BOT

export function memoryTools(memory: NyxMemoryService, kernel: NyxKernel): NyxTool[] {
  const crew = (): Crew | undefined => kernel.get<Crew>('agent')

  const scopeFor = (value: unknown, bot: string): MemoryScope | undefined => {
    const names = words(value).split(/[,+]/).map(name => name.trim()).filter(Boolean)
    if (names.length === 0) return undefined
    const known = crew()?.listTeammates() ?? []
    const ids = names.map((name) => {
      if (/^me$/i.test(name)) return bot
      if (/^(?:nyx|primary)$/i.test(name)) return MAIN_BOT
      const helper = known.find(({ id, name: called }) => id === name || called.toLowerCase() === name.toLowerCase())
      if (helper === undefined) throw new MemoryValidationError(`There is no helper "${name.slice(0, 40)}". teammate_manage lists them.`)
      return helper.id
    })
    // A helper can't hide something from itself in the notes of another one.
    return toScope(`team:${[...new Set(bot === MAIN_BOT ? ids : [bot, ...ids])].join('+')}`)
  }

  const sharing = (args: Args, helperId?: string): string | undefined => {
    const scope = scopeFor(args.onlyFor, helperId ?? MAIN_BOT)
    if (scope === undefined || scope === privateTo(helperId)) return undefined
    return `Share this memory with ${scope.split(':')[1]?.split('+').join(', ')}? ${words(args.content)}`
  }

  const inputOf = (args: Args, ctx: NyxToolCallContext): MemoryUpsertInput => {
    const scope = scopeFor(args.onlyFor, botOf(ctx)) ?? privateTo(botOf(ctx))
    return {
      ...(words(args.key) === '' ? {} : { key: words(args.key) }),
      category: (args.category as MemoryCategory | undefined) ?? 'knowledge',
      content: String(args.content ?? ''),
      ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
      ...(typeof args.importance === 'number' ? { importance: args.importance } : {}),
      pinned: args.pinned === true,
      trustTier: memory.trustOf(args, ctx.sessionId),
      source: 'agent',
      scope,
    }
  }

  /** What was saved, with what stands close to it, because that may not be true any more. */
  const saved = async (record: MemoryRecord, bot: string): Promise<object> => {
    const close = await memory.closeTo(record, bot)
    return {
      ...record,
      ...(close.length === 0 ? {} : { close: close.map(item => memory.lineOf(item.id)), note: 'You knew these already. If the new one makes one of them wrong, call memory_remember again now with the same words and `replaces`. If they are all true, do nothing.' }),
    }
  }

  return [
    defineTool({
      name: 'memory_remember',
      description: 'Remember something for all later conversations: who the owner is, what they like, people, plans, decisions. Write one fact as a full sentence that makes sense alone, in the words that the owner used. It also notes a promise to come back to, and how two people or things belong together. Never store passwords or keys.',
      parameters: {
        content: { type: 'string', required: true, description: 'The fact, or what was promised.' },
        kind: { type: 'string', enum: ['fact', 'promise', 'relation'], description: 'A fact without it. A promise is something to come back to, without an alarm: for that there is schedule_manage. A relation needs from, relation and to.' },
        category: { type: 'string', enum: CATEGORIES, description: 'For a fact.' },
        key: { type: 'string', description: 'For a fact: a short name, such as owner.birthday. The same key again replaces what stood there.' },
        replaces: { type: 'string', description: 'The address or key of a memory that isn\'t true any more, from memory_recall.' },
        pinned: { type: 'boolean', description: 'Only for what matters in nearly every conversation, such as the owner\'s name.' },
        onlyFor: { type: 'string', description: ONLY_FOR },
        trustTier: { type: 'string', enum: TRUST_TIERS, description: TRUST_HINT },
        dueAt: { type: 'integer', description: 'For a promise, in milliseconds since 1970. From 12 hours before, your own chats remind you of it.' },
        from: { type: 'string', description: 'For a relation, such as Anna.' },
        relation: { type: 'string', description: 'Such as "sister of".' },
        to: { type: 'string', description: 'Such as Ben.' },
      },
      stepOf: ({ kind, content, replaces, from, relation, to, dueAt, ...rest }) => {
        if (kind === 'promise') return { name: 'memory_commitment_add', args: { title: content, ...(dueAt === undefined ? {} : { dueAt }) } }
        if (kind === 'relation' || (from !== undefined && relation !== undefined && to !== undefined)) return { name: 'memory_entity_link', args: { fromName: from, relation, toName: to, ...(typeof content === 'string' ? { note: content } : {}) } }
        return typeof replaces === 'string' && replaces.trim() !== '' ? { name: 'memory_supersede', args: { ...rest, content, oldIdOrKey: replaces } } : undefined
      },
      // The same key again takes the place of what stood there.
      needsYes: (args, about) => sharing(args, botOf(about)) ?? memory.whyAskToLose(words(args.key), String(args.content ?? ''), about?.sessionId ?? '', botOf(about)),
      execute: async (args, ctx) => saved(memory.remember(inputOf(args, ctx), { by: 'nyx', chat: ctx.sessionId }), botOf(ctx)),
    }),
    defineTool({
      name: 'memory_supersede',
      behind: 'memory_remember',
      description: 'Replace a memory that is no longer true with the new fact.',
      parameters: {
        oldIdOrKey: { type: 'string', required: true, description: 'From memory_recall.' },
        category: { type: 'string', required: true, enum: CATEGORIES },
        content: { type: 'string', required: true },
        key: { type: 'string' },
        pinned: { type: 'boolean' },
        onlyFor: { type: 'string', description: ONLY_FOR },
        trustTier: { type: 'string', enum: TRUST_TIERS, description: TRUST_HINT },
      },
      needsYes: (args, about) => sharing(args, botOf(about)) ?? memory.whyAskToLose(words(args.oldIdOrKey), String(args.content ?? ''), about?.sessionId ?? '', botOf(about)) ?? memory.whyAskToLose(words(args.key), String(args.content ?? ''), about?.sessionId ?? '', botOf(about)),
      execute: (args, ctx) => memory.supersedeMemory(String(args.oldIdOrKey), inputOf(args, ctx), { by: 'nyx', chat: ctx.sessionId }, botOf(ctx)),
    }),
    defineTool({
      name: 'memory_recall',
      description: 'Look in your long-term memory, or in the text of earlier chats. Do it before you ask the owner something that they may have told you already. You get one line for each thing, with its address. With the address you read more of it.',
      parameters: {
        query: { type: 'string', description: 'A few words. Without it only for address, promises, pinned and about.' },
        address: { type: 'string', description: 'Of one thing, such as nyx://preference/mem_…, or of a folder, such as nyx://relationship or nyx:// for all of them.' },
        full: { type: 'boolean', description: 'With an address: every word of it, and not only a short look.' },
        where: { type: 'string', enum: ['memory', 'chats', 'promises', 'pinned'], description: 'What you noted, without it. `chats` searches the very words of earlier conversations in every app, `promises` lists the open ones, and `pinned` shows what is always in mind.' },
        about: { type: 'string', description: 'The name of a person or thing, to see all that you know about it and how it belongs to others.' },
        category: { type: 'string', enum: CATEGORIES },
        limit: { type: 'integer' },
        includeSuperseded: { type: 'boolean', description: 'Also what isn\'t true any more.' },
        number: { type: 'integer', description: 'Open this message, such as 12 for #12, also one that was left out here.' },
        to: { type: 'integer', description: 'With number: how each message up to this one begins.' },
        part: { type: 'integer', description: 'With number: which part of a long one.' },
      },
      stepOf: ({ query, where, about, address, limit, includeSuperseded, number, to, part }) => {
        if (where === 'chats' || number !== undefined) return { name: 'session_recall', args: Object.fromEntries(Object.entries({ query, limit, number, to, part }).filter(([, value]) => value !== undefined)) }
        if (where === 'promises') return { name: 'memory_commitment_list', args: includeSuperseded === true ? {} : { status: 'open' } }
        if (where === 'pinned') return { name: 'memory_profile', args: {} }
        return words(address) === '' && words(about) !== '' ? { name: 'memory_entity_graph', args: { entityName: about, ...(includeSuperseded === true ? { includeHistorical: true } : {}) } } : undefined
      },
      execute: async (args, ctx) => {
        if (words(args.address) !== '') return memory.lookAt(words(args.address), { isFull: args.full === true, bot: botOf(ctx) })
        const hits = await memory.recallAsync({
          query: String(args.query ?? ''),
          bot: botOf(ctx),
          ...(typeof args.category === 'string' ? { category: args.category as MemoryCategory } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          ...(typeof args.minTrustTier === 'string' ? { minTrustTier: args.minTrustTier as MemoryTrustTier } : {}),
          ...(args.includeSuperseded === true ? { includeSuperseded: true } : {}),
        })
        return { found: hits.map(({ record }) => memory.lineOf(record.id)) }
      },
    }),
    defineTool({
      name: 'memory_forget',
      description: 'Delete a memory, when the owner asks for it or it was wrong. It also takes a promise off the list that is kept, and marks a relation as over.',
      parameters: {
        idOrKey: { type: 'string', description: 'The address or key of the memory, or the id of the promise, from memory_recall.' },
        isKeptPromise: { type: 'boolean', description: 'True for a promise that you or the owner kept.' },
        from: { type: 'string', description: 'For a relation that is over, with relation and to, as memory_recall shows them.' },
        relation: { type: 'string' },
        to: { type: 'string' },
      },
      stepOf: ({ idOrKey, isKeptPromise, from, relation, to }) => {
        if (isKeptPromise === true) return { name: 'memory_commitment_done', args: { id: idOrKey } }
        return from !== undefined && relation !== undefined && to !== undefined ? { name: 'memory_entity_invalidate', args: { fromName: from, relation, toName: to } } : undefined
      },
      needsYes: (args, about) => memory.whyAskToLose(words(args.idOrKey), undefined, about?.sessionId ?? '', botOf(about)),
      execute: (args, ctx) => memory.forget(String(args.idOrKey), { by: 'nyx', chat: ctx.sessionId }, botOf(ctx))
        ? { deleted: true, note: 'You don\'t see it any more. The owner can bring it back for 30 days in the app under Memory, or delete it there for good.' }
        : { deleted: false },
    }),
    defineTool({
      name: 'memory_history',
      description: 'See what you changed lately in your memory and in what you learned, and what it was before, and take a change of yours back when it was wrong. What the owner changed, only they bring back, in the app.',
      parameters: {
        id: { type: 'string', description: 'The memory (mem_…) or the rule (lrn_…). Without it, your latest changes.' },
        version: { type: 'integer', description: 'To take back what you did since then: the version that should count again.' },
      },
      describe: ({ id, version }, about) => {
        const wanted = version === undefined ? undefined : memory.wayBack(words(id), botOf(about)).find(({ n }) => n === version)
        return wanted === undefined ? undefined : `Bring this back: ${wanted.text}`
      },
      execute: (args, ctx) => memory.herHistory(words(args.id), typeof args.version === 'number' ? args.version : undefined, ctx.sessionId, botOf(ctx)),
    }),
    defineTool({
      name: 'memory_profile',
      behind: 'memory_recall',
      description: 'See the memories that are always in mind, open promises and numbers about your memory.',
      parameters: {},
      execute: (_args, ctx) => memory.profileSnapshot(botOf(ctx)),
    }),
    defineTool({
      name: 'memory_commitment_add',
      behind: 'memory_remember',
      description: 'Note a promise or something to follow up on, without an alarm. For something that should happen at a time, use schedule_manage.',
      parameters: { title: { type: 'string', required: true }, note: { type: 'string' }, dueAt: { type: 'integer', description: 'In milliseconds since 1970. From 12 hours before, your own chats remind you of it.' } },
      execute: (args, ctx) => memory.addCommitment({
        scope: privateTo(botOf(ctx)),
        title: String(args.title ?? ''),
        ...(typeof args.note === 'string' ? { note: args.note } : {}),
        ...(typeof args.dueAt === 'number' ? { dueAt: args.dueAt } : {}),
      }),
    }),
    defineTool({
      name: 'memory_commitment_done',
      behind: 'memory_forget',
      description: 'Mark a promise as kept.',
      parameters: { id: { type: 'string', required: true, description: 'From memory_recall, with where: promises.' } },
      execute: (args, ctx) => ({ updated: memory.completeCommitment(String(args.id), 'nyx', botOf(ctx)) }),
    }),
    defineTool({
      name: 'memory_commitment_list',
      behind: 'memory_recall',
      description: 'List open or kept promises.',
      parameters: { status: { type: 'string', enum: ['open', 'done'] } },
      execute: (args, ctx) => memory.listCommitments(args.status as CommitmentStatus | undefined, botOf(ctx)),
    }),
    defineTool({
      name: 'persona_tune',
      description: 'Change your name, what you call the owner, or your face, when the owner asks for it or tells you their name. How they want you to work and talk goes into memory_learn.',
      parameters: {
        agentName: { type: 'string' },
        ownerTitle: { type: 'string', description: 'What you call the owner.' },
        avatarShape: { type: 'string', enum: AVATAR_SHAPES },
        avatarColor: { type: 'string', enum: AVATAR_COLORS },
        avatarAccessory: { type: 'string', enum: AVATAR_ACCESSORIES },
      },
      execute: (args, ctx) => {
        const bot = botOf(ctx)
        const look = Object.fromEntries((['Shape', 'Color', 'Accessory'] as const).flatMap(part => typeof args[`avatar${part}`] === 'string' ? [[part.toLowerCase(), args[`avatar${part}`]]] : [])) as BotAvatarPatch
        const avatar = Object.keys(look).length === 0 ? {} : { avatar: memory.upsertBotAvatar({ ...look, botId: bot }) }
        if (bot === MAIN_BOT) {
          return {
            ...memory.updatePersona({
              ...(typeof args.agentName === 'string' ? { agentName: args.agentName } : {}),
              ...(typeof args.ownerTitle === 'string' ? { ownerTitle: args.ownerTitle } : {}),
            }),
            ...avatar,
          }
        }
        // What a helper is told about itself changes that helper, and nobody else.
        const helper = crew()?.listTeammates().find(({ id }) => id === bot)
        const name = words(args.agentName).slice(0, 40)
        const title = words(args.ownerTitle).slice(0, 40)
        if (name !== '' && helper !== undefined) crew()?.upsertTeammate({ ...helper, name })
        if (title !== '') memory.learned.keep({ rule: `Call the owner ${title}.`, from: 'said', quote: title, sessionId: ctx.sessionId, scope: `private:${bot}` })
        return { you: name || helper?.name || bot, ...(title === '' ? {} : { youCallTheOwner: title }), ...avatar, note: 'It counts for you. Nyx and the other helpers stay as they are.' }
      },
    }),
    defineTool({
      name: 'memory_entity_link',
      behind: 'memory_remember',
      description: 'Note how two people or things are related, such as "Anna is the sister of Ben". For any other fact, use memory_remember.',
      parameters: {
        fromName: { type: 'string', required: true, description: 'Such as Anna.' },
        relation: { type: 'string', required: true, description: 'Such as "sister of".' },
        toName: { type: 'string', required: true, description: 'Such as Ben.' },
        note: { type: 'string' },
      },
      execute: (args, ctx) => memory.linkEntities(words(args.fromName), words(args.relation), words(args.toName), words(args.note), undefined, privateTo(botOf(ctx))),
    }),
    defineTool({
      name: 'memory_entity_invalidate',
      behind: 'memory_forget',
      description: 'Mark a relation between two people or things as over.',
      parameters: {
        fromName: { type: 'string', required: true, description: 'As memory_recall shows it.' },
        relation: { type: 'string', required: true },
        toName: { type: 'string', required: true },
      },
      execute: (args, ctx) => ({ invalidated: memory.invalidateEntityRelation(words(args.fromName), words(args.relation), words(args.toName), undefined, privateTo(botOf(ctx))) }),
    }),
    defineTool({
      name: 'memory_entity_graph',
      behind: 'memory_recall',
      description: 'See what you know about a person or thing and its relations.',
      parameters: {
        entityName: { type: 'string', required: true },
        includeHistorical: { type: 'boolean', description: 'Also what is over.' },
      },
      execute: (args, ctx) => memory.getEntityGraph(String(args.entityName), args.includeHistorical === true, botOf(ctx)) ?? null,
    }),
  ] as NyxTool[]
}
