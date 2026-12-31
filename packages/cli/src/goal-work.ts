/**
 * How she works on a goal: each turn is a conversation of its own with the agent. What the shield knows about the text
 * that she read goes along with the goal, from one turn to the next.
 * @module @nyx-os/cli/goal-work
 */

import { createHash } from 'node:crypto'
import type { AgentChatEvent, GoalStep, GoalWorker, NyxAgentService } from '@nyx-os/agent'
import type { NyxForgeService } from '@nyx-os/forge'
import type { NyxRouterService } from '@nyx-os/router'
import type { NyxSentinelService } from '@nyx-os/sentinel'

/** All that the second look may use. None of these changes anything. */
export const ONLY_READ: ReadonlySet<string> = new Set(['fs_read', 'fs_list', 'fs_search', 'web_fetch', 'data_query', 'library_look', 'memory_recall', 'mail_search', 'mail_read', 'calendar_look', 'draft_list'])
/** The kind of work that the owner chose a model for. */
const ROLE = 'coder'
const JOURNALED = new Set(['mail_draft', 'connector_execute', 'draft_decide'])

export const createGoalWorker = (agent: NyxAgentService, sentinel: NyxSentinelService, router: NyxRouterService, forge: NyxForgeService): GoalWorker => ({
  // A turn that begins while she shuts down would only be cut off.
  isReady: () => !agent.isStopping && !router.isUsedUpFor(ROLE),

  async inspectChange(goal, { tool, input }, plan, signal) {
    const required = ['fs_read', tool]
    if (goal.tools && !required.every(name => goal.tools.split(',').includes(name))) return 'unknown'
    if (goal.helper) {
      const bot = agent.listTeammates().find(item => item.id === goal.helper)
      if (!bot || (bot.allowedTools.length && !required.every(name => bot.allowedTools.includes(name)))) return 'unknown'
    }
    return agent.inspectChange(tool, input, plan, signal)
  },

  async inspect(path, goal) {
    if (goal.helper) {
      const bot = agent.listTeammates().find(item => item.id === goal.helper)
      if (!bot || (bot.allowedTools.length > 0 && !bot.allowedTools.includes('fs_read'))) return undefined
    }
    const file = await agent.openFile(path)
    if (file === undefined) return undefined
    try {
      if (file.size <= 0 || file.size > 32 * 1024 * 1024) return undefined
      const hash = createHash('sha256')
      let size = 0
      for await (const chunk of file.content as AsyncIterable<Buffer>) {
        size += chunk.length
        if (size > file.size) return undefined
        hash.update(chunk)
      }
      return size === file.size ? { path, size, sha256: hash.digest('hex') } : undefined
    } finally { file.content.destroy() }
  },

  judged: (sessionId, verdict) => { router.noteVerdict(sessionId, verdict) },

  async turn({ goalId, delegated, sessionId, message, words, about, maxSteps, onlyReads, isRepair, helper, tools, signal, onStep }) {
    sentinel.startMarked(`project:${goalId}`, sessionId, words)
    const onEvent = (event: AgentChatEvent): void => {
      if (event.type !== 'tool-end') return
      const unknownDelivery = JOURNALED.has(event.call.name) && forge.unresolvedDelivery(sessionId, event.callId)
      const uncertainChange = event.goesOn === true && ['fs_write', 'fs_edit'].includes(event.call.name)
      onStep({ ...(event.callId ? { callId: event.callId } : {}), ...(uncertainChange ? { uncertainChange } : {}), tool: event.call.name, input: JSON.stringify(event.call.arguments), output: event.output, ok: event.ok, unknownDelivery })
    }
    // The end of a turn has to be said, whatever else is allowed.
    const limit = tools === undefined ? undefined : new Set([...tools, 'goal_update'])
    const allowedTools = !onlyReads ? limit : limit === undefined ? ONLY_READ : new Set([...ONLY_READ].filter(name => limit.has(name)))
    const end = delegated ? sentinel.supervise(sessionId) : undefined
    try {
      const { text, saidNothing } = await agent.chat({ sessionId, ...(delegated ? {delegated:true} : {}), ...(helper === undefined ? { role: onlyReads ? 'architect' : ROLE } : { teammateId: helper }), work: onlyReads ? 'check' : isRepair ? 'repair' : 'goal', about, message, actor: 'goal', maxSteps, signal, onEvent, ...(allowedTools === undefined ? {} : { allowedTools, exactTools: tools !== undefined }) })
      return saidNothing === true ? '' : text
    } finally {
      end?.()
      // What the turn brought back stands in the next ones.
      sentinel.passMarks(sessionId, `project:${goalId}`)
    }
  },

  say: ({ sessionId, text, from, read }) => agent.passWords(sessionId, { text, read, ...(from === undefined ? {} : { from }) }),

  doing(goalId, sessionId) {
    // What she reads about it in a chat can come from a page that this very turn opened.
    sentinel.passMarks(sessionId, `project:${goalId}`)
    return agent.lastSteps(sessionId)
  },

  link: (sessionId, text) => agent.linkSources(sessionId, text),

  tell: ({ id, chat, helper }, words) => agent.tellInChat(chat, words, { fromWork: id, helperId: helper, marks: `project:${id}` }),

  retryable: step => forge.retryableDelivery(step),
  retireUnsubmittedMail: step => forge.retireUnsubmittedMail(step),

  async reconcile(goal, sessionId, { callId, tool, input }, signal, mode) {
    if (!callId || !sessionId.startsWith(`goal:${goal.id}:turn:`) || signal.aborted) return undefined
    if (tool === 'schedule_manage') {
      if (goal.tools && !goal.tools.split(',').includes(tool)) return undefined
      if (goal.helper) {
        const bot = agent.listTeammates().find(item => item.id === goal.helper)
        if (!bot || (bot.allowedTools.length && !bot.allowedTools.includes(tool))) return undefined
      }
      return agent.confirmsSchedule(sessionId, callId, goal.helper, input) ? 'scheduled' : undefined
    }
    if (!JOURNALED.has(tool)) return undefined
    // Searching the original mailbox needs both read permissions, even when sending was allowed.
    const required = tool === 'mail_draft' ? [tool, 'mail_read', 'mail_search'] : [tool]
    const scope = new Set(goal.tools.split(','))
    const allowProbe = mode === 'probe' && goal.helper === '' && (!goal.tools || required.every(name => scope.has(name)))
    let empty = false
    const proof = await forge.checkDelivery({ sessionId, callId, tool }, signal, allowProbe, () => { empty = true })
    if (!proof && empty && !signal.aborted) return 'pending'
    if (proof === 'mail-sent-copy') return 'sent-copy'
    return proof === 'mail-accepted' ? 'accepted' : proof === 'gmail-sent' ? 'sent' : proof === 'calendar-confirmed' ? 'confirmed' : undefined
  },

  takeUp(goalId, sessionId) {
    // A power cut left no time for this at the end of that turn.
    sentinel.passMarks(sessionId, `project:${goalId}`)
    let page = agent.listMessages(sessionId, 1000)
    const messages = [...page]
    while (page.length === 1000 && page[0]) {
      page = agent.listMessages(sessionId, 1000, page[0].id)
      messages.unshift(...page)
    }
    // A provider can reuse its call ids across rounds. Never borrow an earlier answer for a later send.
    const steps: GoalStep[] = []
    for (const [at, row] of messages.entries()) {
      if (row.role !== 'assistant' || !row.toolCalls.length) continue
      let next = at + 1
      while (next < messages.length && messages[next]?.role === 'tool') next++
      const results = messages.slice(at + 1, next)
      for (const [index, { id, name, arguments: input }] of row.toolCalls.entries()) {
        const callId = `${row.id}:${index}`
        const matches = results.filter(result => result.role === 'tool' && result.toolCallId === id && result.toolName === name)
        const unresolved = JOURNALED.has(name) && forge.unresolvedDelivery(sessionId, callId)
        const output = !unresolved && matches.length === 1 && row.toolCalls.filter(call => call.id === id).length === 1 ? matches[0]?.content : undefined
        const uncertain = output === undefined || output.startsWith('Nyx restarted while this step was running.') || output.startsWith('[Not done yet]')
        // Reads and local bookkeeping can be picked up. Other interrupted tools, including new
        // connectors and shell commands, may already have caused an external side effect.
        const unknownDelivery = uncertain && !ONLY_READ.has(name) && !['fs_write', 'fs_edit', 'goal_update', 'tool_search', 'context_fold'].includes(name)
        const uncertainChange = uncertain && ['fs_write', 'fs_edit'].includes(name)
        steps.push({ tool: name, callId, ...(uncertainChange ? { uncertainChange } : {}), input: JSON.stringify(input), output: output ?? 'Cut off while it ran. It may or may not have worked.', ok: !uncertain && !matches[0]?.toolFailure, unknownDelivery })
      }
    }
    return steps
  },
})
