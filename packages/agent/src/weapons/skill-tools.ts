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
      description: 'Save how a kind of job is done as a skill, so that you do it the same way the next time: when the owner shows you how they want it, or asks you to keep how it went. A change to one that is there already waits until the owner has seen it.',
      parameters: {
        name: { type: 'string', required: true },
        description: { type: 'string', required: true, description: 'What it does and when it helps, in one or two sentences, with the words that the owner uses for such a job. Later you see only this, and decide by it.' },
        stepsMarkdown: { type: 'string', required: true, description: 'The steps, as you want to read them then.' },
      },
      execute: (args, callCtx) => skills.crystallize({
        name: String(args.name ?? ''),
        description: String(args.description ?? ''),
        stepsMarkdown: String(args.stepsMarkdown ?? ''),
        // However the owner said it, it is she who writes.
        actor: callCtx.actor === 'owner' ? 'nyx' : callCtx.actor,
        chat: callCtx.sessionId,
      }),
    }),
    defineTool({
      name: 'skill_list',
      description: 'List your skills, and the changes to them that wait for the owner. Ready ones the owner picks in the app under Connections, Skills.',
      parameters: {
        query: { type: 'string', description: 'Optional topic or skill name.' },
        offset: { type: 'integer', description: 'Continue from nextOffset.' },
      },
      execute: (args) => {
        const query = String(args.query ?? '').trim().toLowerCase()
        const offset = Math.max(0, Math.trunc(Number(args.offset) || 0))
        const matches = skills.catalog().filter(skill => !query || [skill.name, skill.slug, skill.description, ...skill.triggers].some(s => s.toLowerCase().includes(query)))
        const waiting = skills.listPendingDiffs().filter(diff => !query || diff.name.toLowerCase().includes(query))
        return {
          skills: matches.slice(offset, offset + 8).map(({ name, slug, description }) => ({ name, slug, description: description.slice(0, 160) })),
          waiting: waiting.slice(offset, offset + 8).map(({ id, name, reason, previousMarkdown }) => ({ diffId: id, name, isNew: previousMarkdown === '', ...(reason === '' ? {} : { reason }) })),
          ...(Math.max(matches.length, waiting.length) > offset + 8 ? { nextOffset: offset + 8 } : {}),
        }
      },
    }),
    defineTool({
      name: 'skill_read',
      description: 'Read one of your skills: how a kind of job was done well before.',
      parameters: { name: { type: 'string', required: true } },
      execute: (args) => {
        const skill = skills.readSkill(String(args.name ?? ''))
        return skill === undefined ? { found: false } : { name: skill.name, description: skill.description, stepsMarkdown: skill.stepsMarkdown }
      },
    }),
    defineTool({
      name: 'skill_history',
      description: 'See what a skill said before, and take a change of yours back when the owner says that it was better before. What the owner changed or deleted, only they bring back, in the app under Connections, Skills.',
      parameters: {
        name: { type: 'string', required: true },
        version: { type: 'integer', description: 'To take back what you did since then: the version that should count again.' },
      },
      describe: (args) => {
        const skill = skills.readSkill(String(args.name ?? ''))
        const wanted = skill === undefined ? undefined : skills.earlier(skill.slug).find(({ n }) => n === args.version)
        return wanted === undefined ? undefined : `Bring this back: "${wanted.skill.name}"\n\n${wanted.skill.stepsMarkdown}`
      },
      execute: (args, { sessionId }) => {
        const skill = skills.readSkill(String(args.name ?? ''))
        if (skill === undefined) return { found: false }
        if (typeof args.version !== 'number') return { name: skill.name, before: skills.earlier(skill.slug).map(({ n, at, by, skill: { stepsMarkdown, description } }) => ({ version: n, at: new Date(at).toISOString(), by, description, stepsMarkdown })) }
        if (!skills.isHersToTakeBack(skill.slug, args.version)) throw new Error('The owner changed it since then, so only they bring this back, in the app under Connections, Skills.')
        const { name, stepsMarkdown } = skills.bringBack(skill.slug, args.version, { by: 'nyx', chat: sessionId })
        return { name, takenBack: true, stepsMarkdown }
      },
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
