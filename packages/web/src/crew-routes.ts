/**
 * Her skills and her helpers, for the owner to read and change.
 * @module @nyx-os/web/crew-routes
 */

import { parseSkillMd, readThinks, thinksOf, workFor, type NyxAgentService, type PendingSkillDiff, type TeammateRecord } from '@nyx-os/agent'
import { writeJson, type AbilityRegistry, type Disposer, type NyxHttpServer, type NyxKernel } from '@nyx-os/kernel'
import { AVATAR_COLORS, AVATAR_SHAPES, type BotAvatarPatch, type BotAvatarProfile, type NyxMemoryService } from '@nyx-os/memory'
import { MODELS_SLOT, type ModelHosts } from '@nyx-os/slots'
import { SKILL_PICKS } from './ready-made.ts'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

const WEB = ['web_search', 'web_fetch']
const FILES = [...WEB, 'fs_read', 'fs_list', 'fs_search', 'fs_write', 'fs_edit', 'attached_file', 'file_show', 'artifact_publish', 'tracker_make', 'tracker_change', 'library_look', 'memory_recall']
/** What a helper may use at most. Her rules for each step hold for a helper too. */
const REACH: Readonly<Record<string, readonly string[]>> = { all: [], files: FILES, web: WEB }

/** A helper's face. One that nobody chose comes from its id, so that it stays the same and helpers look different. */
export function lookOf(memory: NyxMemoryService, id: string): BotAvatarProfile {
  const saved = memory.getBotAvatar(id)
  if (saved.updatedAt > 0) return saved
  let sum = 7
  for (const char of id) sum = (sum * 31 + char.charCodeAt(0)) % 100_003
  // The first of each is hers.
  const shape = AVATAR_SHAPES[1 + sum % (AVATAR_SHAPES.length - 1)] ?? saved.shape
  const color = AVATAR_COLORS[1 + Math.floor(sum / 13) % (AVATAR_COLORS.length - 1)] ?? saved.color
  return { ...saved, shape, color, expression: 'curious' }
}

function readLook(id: string, value: unknown): BotAvatarPatch {
  const look = (value ?? {}) as Record<string, unknown>
  return { botId: id, shape: text(look.shape), color: text(look.color), expression: text(look.expression), accessory: text(look.accessory), customImage: text(look.customImage) } as BotAvatarPatch
}

export function registerCrewRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const agent = (): NyxAgentService => kernel.require<NyxAgentService>('agent')
  const memory = (): NyxMemoryService => kernel.require<NyxMemoryService>('memory')
  const post = (path: string, run: (body: JsonBody) => object): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => {
      await sendJson(res, async () => {
        const body = await readJson(req, 524_288)
        try {
          return run(body)
        } catch (error) {
          throw error instanceof RequestError ? error : new RequestError(error instanceof Error ? error.message : String(error))
        }
      })
    },
  })
  const reachOf = (allowed: readonly string[]): string => Object.entries(REACH).find(([, tools]) => tools.length === allowed.length && tools.every(tool => allowed.includes(tool)))?.[0] ?? 'own'
  const showHelper = ({ id, name, role, personaPrompt, allowedTools, dailyBudgetUsd, spentTodayUsd }: TeammateRecord): object => ({ id, name, thinks: thinksOf(role), job: personaPrompt, budget: dailyBudgetUsd, spent: spentTodayUsd, reach: reachOf(allowedTools), look: lookOf(memory(), id) })
  const showChange = ({ id, name, previousMarkdown, proposedMarkdown }: PendingSkillDiff): object => ({ id, name, before: previousMarkdown, after: proposedMarkdown })

  return [
    http.register({
      kind: 'exact', method: 'GET', path: '/api/crew', auth: 'required',
      handler: (_req, res) => {
        writeJson(res, 200, {
          ok: true,
          playbooks: agent().listSkills().map(({ slug, name, description, triggers, stepsMarkdown }) => ({ id: slug, name, description, words: triggers, steps: stepsMarkdown })),
          picks: SKILL_PICKS.map(({ id, name, about }) => ({ id, name, about, isAdded: agent().listSkills().some(skill => skill.name === name) })),
          changes: agent().listPendingSkillDiffs().map(showChange),
          helpers: agent().listTeammates().map(showHelper),
          hasOwnModel: kernel.get<AbilityRegistry>('abilities')?.slot<ModelHosts>(MODELS_SLOT)?.ready.some(maker => maker.hosts().length > 0) === true,
        })
      },
    }),
    post('/api/crew/playbook', (body) => {
      const words = Array.isArray(body.words) ? body.words.map(text).filter(Boolean).slice(0, 20) : []
      const { slug } = agent().saveSkill(text(body.id) || undefined, { name: text(body.name).slice(0, 80), description: text(body.description).slice(0, 1000), triggers: words, stepsMarkdown: text(body.steps).slice(0, 60_000) })
      return { id: slug }
    }),
    // A file as other assistants write it, too. It only fills the form: the owner reads it and saves.
    post('/api/crew/playbook/read', (body) => {
      const { name, description, triggers, stepsMarkdown } = parseSkillMd('', text(body.file).slice(0, 60_000), '')
      return { name, description, words: triggers, steps: stepsMarkdown }
    }),
    post('/api/crew/skill/take', (body) => {
      const pick = SKILL_PICKS.find(item => item.id === body.id)
      if (pick === undefined) throw new RequestError('There is no such skill.')
      const { slug } = agent().saveSkill(undefined, { name: pick.name, description: pick.about, triggers: pick.words, stepsMarkdown: pick.steps })
      return { id: slug }
    }),
    post('/api/crew/playbook/forget', body => ({ removed: agent().removeSkill(text(body.id)) })),
    post('/api/crew/playbook/decide', (body) => {
      if (body.accept !== true && body.accept !== false) throw new RequestError('Say yes or no.')
      if (agent().decideSkillDiff(text(body.id), body.accept ? 'approve' : 'reject') === undefined) throw new RequestError('This change is gone.', 404)
      return {}
    }),
    post('/api/crew/helper', (body) => {
      const id = text(body.id)
      const name = text(body.name).replace(/\s+/g, ' ').slice(0, 40)
      const job = text(body.job).slice(0, 8000)
      if (name === '' || job === '') throw new RequestError('A helper needs a name and a job.')
      const old = agent().listTeammates().find(helper => helper.id === id)
      if (id !== '' && old === undefined) throw new RequestError('This helper is gone.', 404)
      if (agent().listTeammates().some(helper => helper.id !== id && helper.name.toLowerCase() === name.toLowerCase())) throw new RequestError(`There is a helper "${name}" already.`)
      const budget = Number(body.budget)
      if (!Number.isFinite(budget) || budget < 0) throw new RequestError('Write the limit as a number, or 0 for none.')
      const reach = REACH[text(body.reach)]
      const thinks = readThinks(body.thinks)
      const saved = agent().upsertTeammate({
        ...(old === undefined ? {} : { id }), name, personaPrompt: job, dailyBudgetUsd: budget,
        // One from before keeps its model until the owner chooses here.
        role: thinks === undefined || (old !== undefined && thinksOf(old.role) === thinks) ? old?.role ?? workFor('usual') : workFor(thinks),
        ...(reach === undefined ? {} : { allowedTools: reach }),
      })
      if (typeof body.look === 'object' && body.look !== null) memory().upsertBotAvatar(readLook(saved.id, body.look))
      return { id: saved.id }
    }),
    post('/api/nyx/look', body => ({ look: memory().upsertBotAvatar(readLook('primary', body)) })),
    post('/api/crew/helper/forget', (body) => {
      const id = text(body.id)
      const removed = agent().deleteTeammate(id)
      if (removed) memory().deleteBotAvatar(id)
      return { removed }
    }),
  ]
}
