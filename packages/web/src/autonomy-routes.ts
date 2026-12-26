/**
 * How much she may do without asking, as one choice for all groups under Permissions.
 * @module @nyx-os/web/autonomy-routes
 */

import type { Disposer, NyxHttpServer, NyxKernel, SettingsStore } from '@nyx-os/kernel'
import { AUTONOMY_PRESETS, DEFAULT_POLICY_GROUPS, readOwnChoices, resolveAutonomyPreset, type NyxSentinelService } from '@nyx-os/sentinel'
import { RequestError, readJson, sendJson, text } from './json-route.ts'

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
        await sendJson(res, () => ({
          active: resolveAutonomyPreset(text(settings().get('autonomyPreset')))?.id ?? (settings().get('outsideSteps') === 'go' ? 'turbo' : 'ask-first'),
          presets: AUTONOMY_PRESETS,
        }))
      },
    }),
    http.register({
      kind: 'exact', method: 'POST', path: '/api/autonomy/preset', auth: 'required',
      handler: async (req, res) => {
        await sendJson(res, async () => {
          const preset = resolveAutonomyPreset(text((await readJson(req, maxBodyBytes)).id))
          if (preset === undefined) throw new RequestError('Choose one of the presets.')
          // A preset says what she may do, and never takes back a "Never" of the owner.
          const own = readOwnChoices(settings().get('policy'))
          const kept = DEFAULT_POLICY_GROUPS.filter(({ id }) => own[id] === 'deny').map(({ id, label }) => ({ id, label }))
          settings().set('policy', Object.fromEntries(kept.map(({ id }) => [id, 'deny'])))
          settings().set('autonomyPreset', preset.id)
          settings().set('outsideStepsOver', '')
          settings().set('outsideSteps', preset.id === 'turbo' || preset.id === 'full-access' ? 'go' : 'ask')
          kernel.get<NyxSentinelService>('sentinel')?.endTrust()
          return { active: preset.id, preset, kept }
        })
      },
    }),
  ]
}
