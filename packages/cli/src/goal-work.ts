/**
 * How she works on a goal: each turn is a conversation of its own with the agent. What the shield knows about the text
 * that she read goes along with the goal, from one turn to the next.
 * @module @nyx-os/cli/goal-work
 */

import type { AgentChatEvent, GoalStep, GoalWorker, NyxAgentService } from '@nyx-os/agent'
import type { NyxRouterService } from '@nyx-os/router'
import type { NyxSentinelService } from '@nyx-os/sentinel'

/** All that the second look may use. None of these changes anything. */
export const ONLY_READ: ReadonlySet<string> = new Set(['fs_read', 'fs_list', 'fs_search', 'web_fetch', 'data_query', 'library_look', 'memory_recall', 'mail_search', 'mail_read', 'calendar_look', 'draft_list'])
/** The kind of work that the owner chose a model for. */
const ROLE = 'coder'

export const createGoalWorker = (agent: NyxAgentService, sentinel: NyxSentinelService, router: NyxRouterService): GoalWorker => ({
  isReady: () => !router.isUsedUpFor(ROLE),

  judged: (sessionId, verdict) => { router.noteVerdict(sessionId, verdict) },

  async turn({ goalId, sessionId, message, words, about, maxSteps, onlyReads, isRepair, signal, onStep }) {
    sentinel.startMarked(`project:${goalId}`, sessionId, words)
    const onEvent = (event: AgentChatEvent): void => {
      if (event.type === 'tool-end') onStep({ tool: event.call.name, input: JSON.stringify(event.call.arguments), output: event.output, ok: event.ok })
    }
    try {
      const { text, saidNothing } = await agent.chat({ sessionId, role: ROLE, work: onlyReads ? 'check' : isRepair ? 'repair' : 'goal', about, message, actor: 'goal', maxSteps, signal, onEvent, ...(onlyReads ? { allowedTools: ONLY_READ } : {}) })
      return saidNothing === true ? '' : text
    } finally {
      // What the turn brought back stands in the next ones.
      sentinel.passMarks(sessionId, `project:${goalId}`)
    }
  },

  takeUp(goalId, sessionId) {
    // A power cut left no time for this at the end of that turn.
    sentinel.passMarks(sessionId, `project:${goalId}`)
    const messages = agent.listMessages(sessionId, 200)
    const answers = new Map(messages.flatMap(({ toolCallId, content }) => toolCallId === undefined ? [] : [[toolCallId, content] as const]))
    return messages.flatMap(message => message.toolCalls).map(({ id, name, arguments: input }): GoalStep => {
      const output = answers.get(id)
      return { tool: name, input: JSON.stringify(input), output: output ?? 'Cut off while it ran. It may or may not have worked.', ok: output !== undefined }
    })
  },
})
