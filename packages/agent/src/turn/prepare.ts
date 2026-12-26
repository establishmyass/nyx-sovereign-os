/**
 * The first phase of a turn: write down the message with what she knows about it, and settle what stays the same until
 * the answer is complete, namely who may read it, which tools there are, and what she is told about herself.
 * @module @nyx-os/agent/turn/prepare
 */

import { isOwnerActor, type NyxTool, type PromptReader } from '@nyx-os/kernel'
import type { ModelRoleId } from '@nyx-os/router'
import { isRuleFor, showRule } from '@nyx-os/memory'
import { renderNonPrivatePrompt, toolsForAudience } from '../audience.ts'
import { cutWords } from '../library.ts'
import type { LiveRun } from '../live-runs.ts'
import { nextDays, zoneName } from '../owner-time.ts'
import type { AgentParts } from '../parts.ts'
import { RECEIVED_LINE } from '../received-files.ts'
import type { SessionRecord } from '../session-store.ts'
import type { TeammateRecord } from '../teammates.ts'
import { listAbilities, toolsForMessage, toolsNamedIn } from '../tool-router.ts'
import { storable, type AgentChatRequest } from '../types.ts'
import { newsOfDrafts } from './drafts.ts'
import { DOCUMENT_START, filePart, keepFiles, readFiles } from './files.ts'
import { RepeatedCalls } from './guards.ts'
import { recallMarks } from './marks.ts'
import type { Resumed, Turn, TurnContext } from './turn.ts'

/** Steps that leave nothing behind. She needn't hear about them again when the owner changes a message. */
const ONLY_LOOKS = /^(?:web_|memory_recall|session_recall|tool_search|skill_read|data_query|fs_(?:read|list|search))/
/** To find her tools, to say how a goal stands and to end a step of her own reaches nothing else, so a limited helper has these too. */
const NEEDED_ANYWAY = ['tool_search', 'goal_update', 'step_change']
const DEFAULT_STEPS = 30
const MOST_STEPS = 60

const SPOKEN_NOTE = '## Voice call\nYou are in a voice call. The message was turned from speech into text, so a word may be wrong: go by what makes sense. Your answer is read aloud. Say it in one to three short sentences, the way people talk, without lists, headings, links, code or symbols. If the full answer is longer, say the main point and offer to write the rest in the chat.'

export function prepare(ctx: TurnContext, run: LiveRun, req: AgentChatRequest, resumed: Resumed | undefined): Turn {
  const { parts } = ctx
  const helper = req.teammateId === undefined ? undefined : parts.teammates.get(req.teammateId)
  const session = parts.store.getSession(run.sessionId)
  if (session === undefined) throw new Error('This conversation was deleted.')
  const role: ModelRoleId = req.role ?? helper?.role ?? session.role
  const route = parts.routeFor(role, req.routeOverride ?? session.routeOverride)
  const actor = req.actor ?? (helper === undefined ? 'owner' : `teammate:${helper.id}`)
  const isPrivate = session.audience === 'private'
  // Channels only let the owner's own accounts through, so in a private chat their messages are the owner's words.
  const isOwners = isPrivate && isOwnerActor(actor)

  ctx.publish(run, req, { type: 'session', sessionId: session.id, route: route.route, role, ...(helper === undefined ? {} : { teammateId: helper.id }) })
  if (parts.sentinel?.knows(session.id) === false) recallMarks(parts, session.id, isOwners)
  // She has the owner's memory and files here, so what goes out together with outside text gets a second look.
  if (isPrivate) parts.sentinel?.notePrivateAccess(session.id, false)
  if (resumed?.messageSaved !== true) saveMessage(ctx, { run, req, session, helper, isOwners, route: route.route })
  const allowedTools = toolLimit(req, session, helper)
  const systemPrompt = isPrivate ? writePrompt(ctx, req, session, helper, allowedTools) : renderNonPrivatePrompt(session.audience, parts.memory?.getPersona().agentName ?? 'Nyx')
  bringTools(parts, session.id, req.message, systemPrompt)

  return {
    run,
    req,
    session,
    helper,
    role,
    actor,
    route,
    isOwners,
    asked: isOwners ? [req] : [],
    timeZone: isPrivate ? parts.ownerTimeZone() : undefined,
    allowedTools,
    systemPrompt,
    maxSteps: Math.max(1, Math.min(MOST_STEPS, req.maxSteps ?? parts.options.maxSteps ?? DEFAULT_STEPS)),
    signal: run.controller.signal,
    repeated: new RepeatedCalls(),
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
  }
}

interface Asked {
  readonly run: LiveRun
  readonly req: AgentChatRequest
  readonly session: SessionRecord
  readonly helper: TeammateRecord | undefined
  readonly isOwners: boolean
  readonly route: string
  /** What else she should know about this message. */
  readonly about?: readonly string[]
  /** The run that takes this message up, when it isn't its own. */
  readonly partOf?: string
}

/** Write the message into the conversation, together with what she already knows that may help. */
export function saveMessage(ctx: TurnContext, { run, req, session, helper, isOwners, route, about = [], partOf }: Asked): { readonly content: string } {
  const { parts } = ctx
  const { memory, sentinel } = parts
  const isPrivate = session.audience === 'private'
  const files = readFiles(req.message, req.attachments ?? [], route, text => parts.hideKeys(session.id, text))
  let { content } = files

  const replaced = req.replaces === undefined ? undefined : parts.store.takeBackFrom(session.id, req.replaces)
  // When that message can't be changed any more, the new words still count, as a message of their own.
  const alreadyDone = (replaced ?? []).flatMap(message => message.toolCalls)
    .filter(call => !ONLY_LOOKS.test(call.name))
    .map(call => `- Before the owner changed this message, you already used ${call.name}, and that stays done: ${JSON.stringify(call.arguments).slice(0, 300)}`)
  const [before] = replaced ?? []
  if (before !== undefined && files.attachments.length === 0) {
    files.attachments.push(...before.attachments ?? [])
    if (!content.includes(DOCUMENT_START)) content += filePart(before.content)
  }
  if (content.includes(DOCUMENT_START)) sentinel?.noteOutside(session.id, 'attached_document', filePart(content))

  const inMind = isPrivate && (isOwners || req.actor === 'scheduler') ? memory?.whatMatters(req.message) ?? [] : []
  if (isOwners) sentinel?.noteOwnerWords(session.id, req.message)
  if (inMind.length > 0) sentinel?.notePrivateAccess(session.id)
  // One that she wrote down from a mail or a page is outside text in this chat too.
  for (const item of inMind) sentinel?.startMarked(`item:${item.id}`, session.id, item.content)
  sentinel?.notePrivateWords(session.id, inMind.map(item => item.content).join('\n'))

  const learned = isPrivate ? (memory?.learned.fitting(req.message) ?? []).filter(item => isRuleFor(item, helper?.id)) : []
  const offer = isOwners && helper === undefined ? memory?.learned.openOffers()[0] : undefined
  const used = [...learned, ...(offer === undefined ? [] : [offer])]
  if (used.length > 0) memory?.learned.noteUse(used.map(item => item.id))

  const kept = isPrivate ? keepFiles(parts.received, session.id, req.attachments ?? []) : []
  // A changed message keeps the files of the one before it.
  if (kept.length === 0) kept.push(...(before?.context ?? '').split('\n').filter(line => line.startsWith(RECEIVED_LINE)))

  const context = [
    ...about,
    ...alreadyDone,
    ...isOwners && isPrivate ? newsOfDrafts(parts, session.id) : [],
    ...kept,
    ...learned.map(item => `- How they want it [${item.id}]: ${showRule(item)}`),
    ...(offer === undefined ? [] : [`- After your answer to this message, ask them one thing: ${offer.rule} They brought it up on several days (${offer.quote}). Only ask it, and do nothing for it now.`]),
    ...inMind.map(item => `- ${cutWords(item.content.replace(/\s+/g, ' '), 500)}`),
  ].join('\n')
  const saved = ctx.keep(run, {
    role: 'user',
    content,
    ...(context === '' ? {} : { context }),
    ...(files.attachments.length > 0 ? { attachments: files.attachments } : {}),
  })
  run.baseMessageId = saved.id
  parts.runs.markMessageSaved(run.id, JSON.stringify({ ...storable(req, { withFiles: false }), ...(partOf === undefined ? {} : { partOf }) }))
  return saved
}

/** The same limit filters the list that the model sees and guards every call it makes. */
function toolLimit(req: AgentChatRequest, session: SessionRecord, helper: TeammateRecord | undefined): ReadonlySet<string> | undefined {
  const limits = [
    toolsForAudience(session.audience),
    req.allowedTools,
    helper !== undefined && helper.allowedTools.length > 0 ? new Set([...helper.allowedTools.map(tool => tool === 'browser_cdp' ? 'browser' : tool), ...NEEDED_ANYWAY]) : undefined,
  ].filter((limit): limit is ReadonlySet<string> => limit !== undefined)
  const [first] = limits
  return first === undefined ? undefined : new Set([...first].filter(name => limits.every(limit => limit.has(name))))
}

/** Have at hand what this message will most likely need, and every tool that a text in front of her names. */
export function bringTools({ tools, abilities, foundTools }: AgentParts, sessionId: string, message: string, systemPrompt: string): void {
  if (tools === undefined) return
  const all = tools.list()
  foundTools.add(sessionId, [...toolsNamedIn(`${systemPrompt}\n${message}`, all), ...toolsForMessage(message, abilities, all as NyxTool<never, unknown>[])])
}

/** What she is told about herself and the owner in a private conversation. */
function writePrompt({ parts }: TurnContext, req: AgentChatRequest, session: SessionRecord, helper: TeammateRecord | undefined, limit: ReadonlySet<string> | undefined): string {
  const fitting = parts.skills.matchSkillsForMessage(req.message, 2)
  const others = parts.skills.listSkills().filter(skill => !fitting.some(({ slug }) => slug === skill.slug)).slice(0, 40)
  const reader: PromptReader | undefined = helper === undefined ? undefined : { id: helper.id, name: helper.name, job: helper.personaPrompt }
  const assembled = parts.prompts?.assemble(reader)
  parts.sentinel?.notePrivateWords(session.id, assembled?.runtimeContext ?? '')
  return [
    assembled?.systemPrompt || 'You are Nyx OS.',
    // With a few tools of its own, a helper needn't hear what the others are.
    limit === undefined && parts.tools !== undefined ? listAbilities(parts.abilities, parts.tools.list()) : '',
    assembled?.runtimeContext ?? '',
    helper === undefined ? '' : `## Who you are in this conversation\nYou are ${helper.name}, a helper of the owner with a job of your own. Answer as ${helper.name}, and do this job:\n${helper.personaPrompt}\nYour own folder in the workspace: ${helper.workspaceSubdir}`,
    fitting.length === 0 ? '' : `## Skills that may fit this message\nThey say how the owner wants such a job done. Follow one when it really fits.\n${fitting.map(skill => `### ${skill.name}\n${skill.stepsMarkdown}`).join('\n\n')}`,
    others.length === 0 ? '' : `## More skills\nBefore a job that one of these is about, read it with skill_read.\n${others.map(skill => `- ${skill.name}: ${skill.description.slice(0, 200)}`).join('\n')}`,
    `## Time\nThe owner's time zone is ${zoneName(parts.ownerTimeZone())}. Each message starts with the time it was sent, on their clock. Don't write such a line yourself.\n${nextDays(Date.now(), parts.ownerTimeZone())}`,
    req.spoken === true ? SPOKEN_NOTE : '',
  ].filter(Boolean).join('\n\n')
}
