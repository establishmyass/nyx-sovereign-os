/**
 * How much she may do without asking: one preset for everything, and the owner's own choice for each kind of step.
 * @module @nyx-os/web/autonomy-routes
 */

import type { Disposer, NyxHttpServer, NyxKernel, SettingsStore } from '@nyx-os/kernel'
import { AUTONOMY_PRESETS, DEFAULT_POLICY_GROUPS, readOwnChoices, readPolicy, resolveAutonomyPreset, type AutonomyPreset, type NyxSentinelService } from '@nyx-os/sentinel'
import { RequestError, readJson, sendJson, text } from './json-route.ts'

/** What would count without the owner's own choices. */
const usual = (settings: SettingsStore, isSeparate: boolean): ReturnType<typeof readPolicy> => readPolicy({ get: name => name === 'policy' ? {} : settings.get(name) }, isSeparate)

/** The chosen preset. An owner from before the presets has one only when it is exactly what counts for them. */
function activePreset(settings: SettingsStore, isSeparate: boolean): AutonomyPreset | undefined {
  const chosen = resolveAutonomyPreset(text(settings.get('autonomyPreset')))
  if (chosen !== undefined) return chosen
  const now = usual(settings, isSeparate).filter(group => !group.isHidden)
  return AUTONOMY_PRESETS.find(preset => now.every(group => preset.policy[group.id] === group.choice))
}

export function registerAutonomyRoutes(kernel: NyxKernel, http: NyxHttpServer, maxBodyBytes: number): Disposer[] {
  const settings = (): SettingsStore => {
    const store = kernel.get<SettingsStore>('settings')
    if (store === undefined) throw new RequestError('Settings are not available here.', 503)
    return store
  }

  return [
    http.register({
      kind: 'exact', method: 'GET', path: '/api/autonomy/presets', auth: 'required',
      handler: async (_req, res) => {
        await sendJson(res, () => {
          const isSeparate = kernel.get<NyxSentinelService>('sentinel')?.isWorkspaceSeparate() === true
          const without = new Map(usual(settings(), isSeparate).map(({ id, choice }) => [id, choice]))
          return {
            active: activePreset(settings(), isSeparate)?.id ?? '',
            presets: AUTONOMY_PRESETS,
            groups: readPolicy(settings(), isSeparate).filter(group => !group.isHidden).map(({ id, label, choice, isOwn, mayAlways }) => ({ id, label, choice, isOwn, mayAlways, usual: without.get(id) })),
          }
        })
      },
    }),
    http.register({
      kind: 'exact', method: 'POST', path: '/api/autonomy/preset', auth: 'required',
      handler: async (req, res) => {
        await sendJson(res, async () => {
          const preset = resolveAutonomyPreset(text((await readJson(req, maxBodyBytes)).id))
          if (preset === undefined) throw new RequestError('Choose one of the presets.')
          settings().set('autonomyPreset', preset.id)
          kernel.get<NyxSentinelService>('sentinel')?.endTrust()
          // What the owner chose for one kind of step goes on, whatever preset they take.
          const own = readOwnChoices(settings().get('policy'))
          return { active: preset.id, preset, kept: DEFAULT_POLICY_GROUPS.filter(({ id }) => own[id] !== undefined).map(({ id, label }) => ({ id, label, choice: own[id] })) }
        })
      },
    }),
  ]
}
