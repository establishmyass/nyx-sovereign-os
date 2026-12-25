/**
 * How she works on a goal: each turn is a conversation of its own with the agent. What the shield knows about the text
 * that she read goes along with the goal, from one turn to the next.
 * @module @nyx-os/cli/goal-work
 */

import type { AgentChatEvent, NyxAgentService } from '@nyx-os/agent'
import type { GoalStep, GoalWorker } from '@nyx-os/goals'
import type { NyxSentinelService } from '@nyx-os/sentinel'

/** All that the second look may use. None of these changes anything. */
const ONLY_READ: ReadonlySet<string> = new Set(['fs_read', 'fs_list', 'fs_search', 'web_fetch', 'data_query', 'library_look', 'memory_recall', 'mail_search', 'mail_read', 'calendar_list', 'draft_list'])

export const createGoalWorker = (agent: NyxAgentService, sentinel: NyxSentinelService): GoalWorker => ({
  async turn({ goalId, sessionId, message, words, maxSteps, onlyReads, signal, onStep }) {
    sentinel.startMarked(`project:${goalId}`, sessionId, words)
    const onEvent = (event: AgentChatEvent): void => {
      if (event.type === 'tool-end') onStep({ tool: event.call.name, input: JSON.stringify(event.call.arguments), output: event.output, ok: event.ok })
    }
    try {
      const { text, saidNothing } = await agent.chat({ sessionId, role: 'coder', message, actor: 'goal', maxSteps, signal, onEvent, ...(onlyReads ? { allowedTools: ONLY_READ } : {}) })
      return saidNothing === true ? '' : text
    } finally {
      // What the turn brought back stands in the next ones.
      sentinel.passMarks(sessionId, `project:${goalId}`)
    }
  },

  stepsOf(sessionId) {
    const messages = agent.listMessages(sessionId, 200)
    const answers = new Map(messages.flatMap(({ toolCallId, content }) => toolCallId === undefined ? [] : [[toolCallId, content] as const]))
    return messages.flatMap(message => message.toolCalls).map(({ id, name, arguments: input }): GoalStep => {
      const output = answers.get(id)
      return { tool: name, input: JSON.stringify(input), output: output ?? 'Cut off while it ran. It may or may not have worked.', ok: output !== undefined }
    })
  },
})
