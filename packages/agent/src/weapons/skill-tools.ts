/**
 * Her tools for keeping how a kind of job is done.
 * @module @nyx-os/agent/weapons/skill-tools
 */

import { defineTool, type NyxTool } from '@nyx-os/kernel'
import type { SkillStore } from '../skills.ts'

export function createSkillTools(skills: SkillStore): NyxTool[] {
  return [
    defineTool({
      name: 'skill_crystallize',
      description: 'Save how a kind of job is done as a skill, so that you do it the same way the next time. A change to one that is there already waits until the owner has seen it.',
      parameters: {
        name: { type: 'string', required: true },
        description: { type: 'string', required: true, description: 'When it helps, in one sentence.' },
        triggers: { type: 'array', required: true, items: { type: 'string' }, description: 'Words in the owner\'s message that bring it to mind.' },
        stepsMarkdown: { type: 'string', required: true, description: 'The steps, as you want to read them then.' },
      },
      execute: (args, callCtx) => skills.crystallize({
        name: String(args.name ?? ''),
        description: String(args.description ?? ''),
        triggers: Array.isArray(args.triggers) ? args.triggers.map(String) : [],
        stepsMarkdown: String(args.stepsMarkdown ?? ''),
        actor: callCtx.actor,
      }),
    }),
    defineTool({
      name: 'skill_list',
      description: 'List your skills, and the changes to them that wait for the owner. Ready ones the owner picks in the app under Connections, Skills.',
      parameters: {},
      execute: () => ({ skills: skills.listSkills(), pendingDiffs: skills.listPendingDiffs() }),
    }),
    defineTool({
      name: 'skill_read',
      description: 'Read one of your skills: how a kind of job was done well before.',
      parameters: { name: { type: 'string', required: true } },
      execute: args => skills.readSkill(String(args.name ?? '')) ?? { found: false },
    }),
    defineTool({
      name: 'skill_decide_diff',
      description: 'Accept or refuse a waiting change to a skill, as the owner said in the chat. Accepting always asks them once more.',
      parameters: {
        diffId: { type: 'string', required: true, description: 'From skill_list.' },
        decision: { type: 'string', required: true, enum: ['approve', 'reject'] },
      },
      describe: (args) => {
        const diff = skills.listPendingDiffs().find(item => item.id === args.diffId)
        return diff === undefined ? undefined : `${String(args.decision)}: "${diff.name}"\n\nBefore:\n${diff.previousMarkdown}\n\nAfter:\n${diff.proposedMarkdown}`
      },
      execute: args => skills.decideDiff(
        String(args.diffId ?? ''),
        args.decision === 'approve' ? 'approve' : 'reject',
      ) ?? { found: false },
    }),
  ]
}
