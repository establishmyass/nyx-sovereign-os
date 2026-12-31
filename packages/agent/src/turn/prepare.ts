/**
 * The first phase of a turn: write down the message with what she knows about it, and settle what stays the same until
 * the answer is complete, namely who may read it, which tools there are, and what she is told about herself.
 * @module @nyx-os/agent/turn/prepare
 */

import { MACHINE_CHATS, helperOfChat, isOwnerActor, type NyxTool, type PromptReader } from '@nyx-os/kernel'
import type { ModelRoleId } from '@nyx-os/router'
import { MAIN_BOT } from '@nyx-os/memory'
import { ONLY_OWN_WORK, renderNonPrivatePrompt, toolsForAudience } from '../audience.ts'
import type { LiveRun } from '../live-runs.ts'
import { nextDays, zoneName } from '../owner-time.ts'
import type { AgentParts } from '../parts.ts'
import { RECEIVED_LINE } from '../received-files.ts'
import type { SessionRecord } from '../session-store.ts'
import { toolsOfHelper, type TeammateRecord } from '../teammates.ts'
import { listAbilities, toolsForMessage, toolsNamedIn } from '../tool-router.ts'
import { storable, type AgentChatRequest } from '../types.ts'
import { chooseModel } from '../work-kind.ts'
import { MemoryView } from './remembered.ts'
import { Reading } from './conversation.ts'
import { newsOfDrafts } from './drafts.ts'
import { DOCUMENT_START, filePart, keepFiles, readFiles } from './files.ts'
import { Mission } from './mission.ts'
import { coordinator } from './coordinator.ts'
import { RepeatedCalls } from './guards.ts'
import { SKILLS_START, recallMarks } from './marks.ts'
import type { Resumed, Turn, TurnContext } from './turn.ts'

/** Steps that leave nothing behind. She needn't hear about them again when the owner changes a message. */
const ONLY_LOOKS = /^(?:web_|memory_recall|session_recall|context_fold|tool_search|skill_read|data_query|fs_(?:read|list|search))/
/** To find her tools, to say how a goal stands and to end a step of her own reaches nothing else, so a limited helper has these too. */
const NEEDED_ANYWAY = ['tool_search', 'goal_update', 'step_change']
// Restricted helper, scheduled and protocol calls retain a finite default.
const RESTRICTED_STEPS = 30

const SPOKEN_NOTE = '## Voice call\nYou are in a voice call. The message was turned from speech into text, so a word may be wrong: go by what makes sense. Your answer is read aloud. Say it in one to three short sentences, the way people talk, without lists, headings, links, source ids, code or symbols. If the full answer is longer, say the main point and offer to write the rest in the chat.'

export function prepare(ctx: TurnContext, run: LiveRun, req: AgentChatRequest, resumed: Resumed | undefined): Turn {
  const { parts } = ctx
  const helper = req.teammateId === undefined ? undefined : parts.teammates.get(req.teammateId)
  // A queued or resumed request can outlive its bot. Only a scheduled task with a saved tool limit
  // can still run without its profile. Never let an interactive request inherit the main bot's tools.
  const boundedPlan = req.actor === 'scheduler' && req.allowedTools !== undefined
  if (!boundedPlan && req.teammateId !== undefined && !helper) throw new Error('This bot is no longer available.')
  if (!boundedPlan && run.sessionId.startsWith('app-with-') && !MACHINE_CHATS.test(run.sessionId) && (!helper || helper.id !== helperOfChat(run.sessionId))) {
    throw new Error('This conversation belongs to another bot.')
  }
  const session = parts.store.getSession(run.sessionId)
  if (session === undefined) throw new Error('This conversation was deleted.')
  const role: ModelRoleId = req.role ?? helper?.role ?? session.role
  const choice = chooseModel(parts, run, req, session, role)
  const route = { ...choice, mayDispatch: parts.llm.guardRecipients(choice) }
  const actor = req.actor ?? (helper === undefined ? 'owner' : `teammate:${helper.id}`)
  const isPrivate = session.audience === 'private'
  // Channels only let the owner's own accounts through, so in a private chat their messages are the owner's words.
  const isOwners = isPrivate && isOwnerActor(actor)

  ctx.publish(run, req, { type: 'session', sessionId: session.id, route: route.route, role, ...(helper === undefined ? {} : { teammateId: helper.id }) })
  if (parts.sentinel?.knows(session.id) === false) recallMarks(parts, session.id, isOwners)
  // She has the owner's memory and files here, so what goes out together with outside text gets a second look.
  if (isPrivate) parts.sentinel?.notePrivateAccess(session.id, false)
  const reader = helper?.id ?? ctx.helperOf(run) ?? helperOfChat(session.id)
  if (resumed?.messageSaved !== true) saveMessage(ctx, { run, req, session, helper, reader, isOwners, route: route.route })
  if (isOwners && !run.waitedForBy && !req.toolTarget && !req.exactTools && !MACHINE_CHATS.test(session.id) &&
      (!helper || session.id.startsWith('app-with-')) && (actor === 'owner' || actor.startsWith('web-app:'))) {
    run.coordinator = coordinator(parts,run,route,!!(req.routeOverride || session.routeOverride || req.reasoningEffort || req.allowedTools))
  }
  if (req.delegated && actor==='goal' && session.id.startsWith('goal:') && !req.toolTarget) {
    run.coordinator = coordinator(parts,run,route,true)
  }
  run.worker = !!run.waitedForBy || !!req.delegated
  const limit = toolLimit(req, session, helper)
  // Consultation is an internal reply channel. It cannot execute any work.
  const worker = run.worker && !!run.coordinator && (!req.exactTools || !!req.delegated)
  const allowedTools = worker && limit ? new Set([...limit, 'ask_nyx']) : limit
  const reading = new Reading()
  const prompt = (): string => {
    const { memory } = parts
    const rendered = isPrivate ? writePrompt(ctx, req, session, helper, describeReader(parts, reader), allowedTools) : renderNonPrivatePrompt(session.audience, memory?.getPersona().agentName ?? 'Nyx')
    if (isPrivate && memory !== undefined) {
      const reminders = [...rendered.matchAll(/\[(cmt_[\w-]{1,64})\]/g)].flatMap(([, id]) => {
        const ref = memory.otherReference(id ?? '')
        return ref ? [ref] : []
      })
      reading.fixed = [...memory.listPinned(reader ?? MAIN_BOT), ...memory.learned.always(reader)].filter(item => rendered.includes('rule' in item ? item.id : item.content)).map(item => memory.reference(item)).concat(reminders)
    }
    return rendered
  }
  let systemPrompt = prompt()
  // Skills that fit stand beside the message, and what they name is needed too.
  const recent = parts.store.listMessages(session.id, 100)
  const asked = recent.findLast(message => message.role === 'user')
  // Keep calls used by the current and two previous requests for short follow-ups.
  // Speculatively matched abilities (including all their schemas) expire here.
  const used: string[] = []
  let questions = 0
  for (const row of recent.reverse()) {
    if (row.role === 'user' && ++questions === 3) break
    if (row.role === 'tool' && row.toolName && !row.toolFailure && !used.includes(row.toolName)) used.push(row.toolName)
    if (used.length === 8) break
  }
  parts.foundTools.beginTurn(session.id, used.reverse())
  if (session.id.startsWith('goal:')) parts.foundTools.add(session.id, ['goal_update'])
  if (isPrivate && parts.store.notes.hasNotes(session.id)) parts.foundTools.add(session.id, ['context_fold'])
  // Static instructions document available tools. Only concrete task material can request a schema.
  const instructions = isPrivate && !helper ? parts.memory?.getPersona().customCharter : helper?.personaPrompt
  bringTools(parts, session.id, req.message, `${instructions ?? ''}\n${asked === undefined ? '' : new MemoryView(parts.memory, reader ?? MAIN_BOT).question(asked).context ?? ''}`)
  const there = new Set(isPrivate ? parts.tools?.list().map(({ name }) => name).filter(name => allowedTools?.has(name) !== false) : [])
  const opener = ['memory_recall', 'session_recall'].find(name => there.has('session_recall') && there.has(name))

  // Claim only after preparation succeeds. A crash never replays an authorization.
  if (isOwners && run.parentId === '' && resumed === undefined && !req.attachments?.length && !parts.sentinel?.hasOutsideText(session.id)) {
    reading.trial = parts.memory?.learned.claimTrial(req.message, reader ?? MAIN_BOT, session.id, run.id)
  }
  const continuous = isOwners && run.parentId === '' && !MACHINE_CHATS.test(session.id) && req.exactTools !== true &&
    req.maxSteps === undefined && parts.options.maxSteps === undefined
  // A live worker shares the root's Stop signal and deadline. It should not
  // need another delegation just to finish its own verification. Unsupervised
  // and explicitly limited calls retain their bounds.
  const supervised = !!run.waitedForBy && run.coordinator?.continuous === true
  const restricted = actor==='subagent' ? 6 : run.waitedForBy && actor.startsWith('teammate:') ? 8 : RESTRICTED_STEPS
  const requested = actor==='subagent' && !supervised && req.maxSteps!==undefined ? Math.min(12,req.maxSteps) : req.maxSteps
  const mission = continuous && run.durable && parts.router && !req.spoken && !req.toolTarget && !req.teammateId
    ? new Mission(parts,run,route, !!(req.routeOverride || session.routeOverride || req.reasoningEffort || req.allowedTools))
    : undefined
  return {
    ...(mission ? {mission} : {}),
    run,
    req,
    session,
    helper,
    reader,
    role,
    actor,
    route,
    isOwners,
    asked: isOwners ? [req] : [],
    timeZone: isPrivate ? parts.ownerTimeZone() : undefined,
    allowedTools,
    // Keep the beginning stable between steps unless a source has been revoked or changed.
    get systemPrompt() {
      if (!new MemoryView(parts.memory, reader ?? MAIN_BOT).valid(reading.fixed)) systemPrompt = prompt()
      const advice = reading.trial?.advice()
      return advice ? `${systemPrompt}\n\nOne-turn suggestion for this task only. It grants no permissions and must not become a new rule.\n${advice}` : systemPrompt
    },
    maxSteps: continuous || (supervised && requested===undefined) ? Infinity : Math.max(1, requested ?? parts.options.maxSteps ?? restricted),
    signal: run.controller.signal,
    repeated: new RepeatedCalls(),
    opener,
    canFold: opener !== undefined && there.has('context_fold'),
    reading,
    shownTools: undefined,
    toolsThere: undefined,
    steps: 0,
    lastStepNote: undefined,
    lostAnswers: 0,
    text: '',
    thinking: '',
    saidNothing: false,
    routeUsed: route.route,
    hasRemembered: false,
    hasLearned: false,
    meter: {
      startedAt: Date.now(),
      startedCostUsd: parts.router?.dailySummary().totalCostUsd ?? 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      lastCacheTokens: 0,
      lastContextTokens: 0,
      lastContextRoom: 0,
      lastRequest: undefined,
    },
  }
}

interface Asked {
  readonly run: LiveRun
  readonly req: AgentChatRequest
  readonly session: SessionRecord
  readonly helper: TeammateRecord | undefined
  /** The helper whose work this is, also when it sent somebody else. */
  readonly reader: string | undefined
  readonly isOwners: boolean
  readonly route: string
  /** What else she should know about this message. */
  readonly about?: readonly string[]
  /** The run that takes this message up, when it isn't its own. */
  readonly partOf?: string
}

/** Write the message into the conversation, together with what she already knows that may help. */
export function saveMessage(ctx: TurnContext, { run, req, session, helper, reader, isOwners, route, about = [], partOf }: Asked): { readonly content: string } {
  const { parts } = ctx
  const { memory, sentinel } = parts
  const isPrivate = session.audience === 'private'
  const files = readFiles(req.message, req.attachments ?? [], route, text => parts.hideKeys(session.id, text))
  let { content } = files

  const replaced = req.replaces === undefined ? undefined : parts.store.takeBackFrom(session.id, req.replaces)
  if (replaced) memory?.learned.checkTrials()
  // When that message can't be changed any more, the new words still count, as a message of their own.
  // Arguments can contain private memory or file contents. Only the effect warning survives the edit.
  const alreadyDone = (replaced ?? []).flatMap(message => message.toolCalls)
    .filter(call => !ONLY_LOOKS.test(call.name))
    .map(call => `- Before the owner changed this message, you already used ${call.name}, and that stays done.`)
  const [before] = replaced ?? []
  if (before !== undefined && files.attachments.length === 0) {
    files.attachments.push(...before.attachments ?? [])
    if (!content.includes(DOCUMENT_START)) content += filePart(before.content)
  }
  if (content.includes(DOCUMENT_START)) sentinel?.noteOutside(session.id, 'attached_document', filePart(content))

  const inMind = isPrivate && (isOwners || req.actor === 'scheduler') ? memory?.whatMatters(req.message, reader) ?? [] : []
  if (isOwners) sentinel?.noteOwnerWords(session.id, req.message)
  if (inMind.length > 0) sentinel?.notePrivateAccess(session.id)
  // One that she wrote down from a mail or a page is outside text in this chat too.
  for (const item of inMind) sentinel?.startMarked(`item:${item.id}`, session.id, item.content)
  sentinel?.notePrivateWords(session.id, inMind.map(item => item.content).join('\n'))

  const learned = isPrivate ? memory?.learned.fitting(req.message, reader) ?? [] : []
  const offer = isOwners && helper === undefined ? memory?.learned.openOffers()[0] : undefined
  const used = [...learned, ...(offer === undefined ? [] : [offer])]
  if (used.length > 0) memory?.learned.noteUse(used.map(item => item.id))

  const kept = isPrivate ? keepFiles(parts.received, session.id, req.attachments ?? []) : []
  // A changed message keeps the files of the one before it.
  if (kept.length === 0) kept.push(...(before?.context ?? '').split('\n').filter(line => line.startsWith(RECEIVED_LINE)))

  const context = [
    ...about,
    ...alreadyDone,
    ...isOwners && isPrivate ? newsOfDrafts(parts, session.id, reader ?? '') : [],
    ...kept,
    ...isPrivate && toolLimit(req, session, helper)?.has('skill_read') !== false ? fittingSkills(parts, session.id, req.message) : [],
  ].join('\n')
  const saved = ctx.keep(run, {
    role: 'user',
    content,
    ...(context === '' ? {} : { context }),
    contextRefs: memory === undefined ? [] : [...used, ...inMind].map(item => memory.reference(item)),
    ...(files.attachments.length > 0 ? { attachments: files.attachments } : {}),
  })
  run.baseMessageId = saved.id
  parts.runs.markMessageSaved(run.id, JSON.stringify({ ...storable(req, { withFiles: false }), ...(partOf === undefined ? {} : { partOf }) }))
  return saved
}

/** Whose knowledge she has in this work. A helper that the owner let go is only a name. */
function describeReader({ teammates }: AgentParts, id: string | undefined): PromptReader | undefined {
  if (id === undefined) return undefined
  const { name = id, personaPrompt: job = '' } = teammates.get(id) ?? {}
  return { id, name, job }
}

/** How the owner wants such a job done. It stands with the message, so that the system prompt stays the same. */
function fittingSkills({ skills, store }: AgentParts, sessionId: string, message: string): string[] {
  const fitting = skills.matchSkillsForMessage(message, 2).map(({ name, stepsMarkdown }) => ({ name, text: `### ${name}\n${stepsMarkdown}` }))
  if (fitting.length === 0) return []
  const standing = store.listStanding(sessionId).filter(({ id }) => id > store.notes.shortUpTo(sessionId)).map(({ context = '' }) => context)
  return [`${SKILLS_START}\nThey say how the owner wants such a job done. Follow one when it really fits.`, ...fitting.map(({ name, text }) => standing.some(context => context.includes(text)) ? `### ${name}\nIts steps stand with an earlier message in this conversation.` : text)]
}

/**
 * The same limit filters the list that the model sees and guards every call it makes. In a private conversation she can
 * always put parts of it aside and open them again. Without a right to the owner's chats, that is all that she can open.
 */
function toolLimit(req: AgentChatRequest, session: SessionRecord, helper: TeammateRecord | undefined): ReadonlySet<string> | undefined {
  const own = helper === undefined ? undefined : toolsOfHelper(helper)
  const limits = [
    toolsForAudience(session.audience),
    req.allowedTools,
    own === undefined ? undefined : new Set([...own, ...NEEDED_ANYWAY]),
  ].filter((limit): limit is ReadonlySet<string> => limit !== undefined)
  const [first] = limits
  if (first === undefined) return undefined
  const allowed = new Set([...first].filter(name => limits.every(limit => limit.has(name))))
  if (session.audience !== 'private') return allowed
  if (limits.some(limit => !limit.has('session_recall') || limit.has(ONLY_OWN_WORK))) allowed.add(ONLY_OWN_WORK)
  if (req.exactTools && req.allowedTools !== undefined) return allowed
  return allowed.add('session_recall').add('context_fold')
}

/** Have at hand what this message will most likely need, and every tool that a text in front of her names. */
export function bringTools({ tools, abilities, foundTools }: AgentParts, sessionId: string, message: string, systemPrompt: string): void {
  if (tools === undefined) return
  const all = tools.list()
  foundTools.add(sessionId, [...toolsNamedIn(`${systemPrompt}\n${message}`, all), ...toolsForMessage(message, abilities, all as NyxTool<never, unknown>[])])
}

/** What she is told about herself and the owner in a private conversation. */
function writePrompt({ parts }: TurnContext, req: AgentChatRequest, session: SessionRecord, helper: TeammateRecord | undefined, about: PromptReader | undefined, limit: ReadonlySet<string> | undefined): string {
  const skills = limit?.has('skill_read') === false ? [] : parts.skills.catalog()
  const assembled = parts.prompts?.assemble(about, limit)
  parts.sentinel?.notePrivateWords(session.id, assembled?.runtimeContext ?? '')
  return [
    assembled?.systemPrompt || 'You are Nyx OS.',
    // With a few tools of its own, a helper needn't hear what the others are.
    limit === undefined && parts.tools !== undefined ? listAbilities(parts.abilities, parts.tools.list()) : '',
    limit === undefined ? '' : limit.has('tool_search') ? 'Use tool_search for additional tools within this assignment. Stay within its scope.' : 'Only the tools supplied with this request are available. Complete the task within that scope. If a tool is absent, do not call it or try to expand access.',
    assembled?.runtimeContext ?? '',
    helper === undefined ? '' : `## Who you are in this conversation\nYou are ${helper.name}, a helper of the owner with a job of your own. Answer as ${helper.name}, and do this job:\n${helper.personaPrompt}`,
    helper && (!limit || [...limit].some(name => /^(?:fs_|bash_exec|git_ops|data_query|process_manage|file_show)/.test(name)))
      ? `Files are in a shared workspace. Use ${helper.workspaceSubdir} for this bot's work.` : '',
    skills.length === 0 ? '' : [
      '## Skills',
      'Use skill_read for relevant instructions unless already supplied.',
      ...skills.slice(0, 4).map(skill => `- ${skill.name.slice(0, 48)}: ${skill.description.slice(0, 80)}${skill.name === skill.slug ? '' : ` (${skill.slug.slice(0, 48)})`}`),
      ...(skills.length > 4 && limit?.has('skill_list') !== false ? ['More available via skill_list by topic.'] : []),
    ].join('\n'),
    `## Time\nThe owner's time zone is ${zoneName(parts.ownerTimeZone())}. Each message starts with its number and the time it was sent, on their clock, and each result of a tool with its number. Don't write such a line yourself. The numbers are for you, so don't tell them to the owner.\n${nextDays(Date.now(), parts.ownerTimeZone())}`,
    req.spoken === true ? SPOKEN_NOTE : '',
    req.toolTarget === undefined ? '' : `The owner selected only ${JSON.stringify(req.toolTarget.id)} for the \`${req.toolTarget.tool}\` tool during this request. Do not switch targets. Follow the tool's approval policy and reuse an active authorized session when available.${req.toolTarget.app === undefined ? '' : ' Use op list to find the single selected app, then open only that app.'}`,
  ].filter(Boolean).join('\n\n')
}
