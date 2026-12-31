/**
 * Owner-controlled permission presets, explicit exceptions and temporary workspace access.
 * @module @nyx-os/web/autonomy-routes
 */

import { helperOfChat, type Disposer, type NyxHttpServer, type NyxKernel, type SettingsStore } from '@nyx-os/kernel'
import type { NyxAgentService } from '@nyx-os/agent'
import { AUTONOMY_PRESETS, readPolicy, resolveAutonomyPreset, type AutonomyPreset, type NyxSentinelService } from '@nyx-os/sentinel'
import { RequestError, readJson, sendJson, text } from './json-route.ts'

/** What would count without the owner's own choices. */
const usual = (settings: SettingsStore, isSeparate: boolean): ReturnType<typeof readPolicy> => readPolicy({ get: name => name === 'policy' ? {} : settings.get(name) }, isSeparate)

/** The chosen preset. An owner from before the presets has one only when it is exactly what counts for them. */
export function activePreset(settings: SettingsStore, isSeparate: boolean): AutonomyPreset | undefined {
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
      kind:'exact', method:'POST', path:'/api/autonomy/scope', auth:'required',
      handler:async (req,res) => {
        await sendJson(res, async () => {
          const body = await readJson(req, maxBodyBytes)
          const sentinel = kernel.get<NyxSentinelService>('sentinel')
          const scopes = sentinel?.scopes
          if (!sentinel || !scopes) throw new RequestError('Workspace authorization is unavailable.',503)
          const session = text(body.sessionId)
          if (!session) throw new RequestError('Select a bot.')
          if (body.action === 'revoke') scopes.end(session)
          else {
            const bot = helperOfChat(session)
            if (session !== 'app-main' && (!bot || !kernel.get<NyxAgentService>('agent')?.listTeammates().some(item=>item.id===bot))) {
              throw new RequestError('Select an existing bot.')
            }
            if (body.action !== 'grant' || typeof body.hours !== 'number' || !sentinel.grantWorkspace(session,text(body.workspaceId),body.hours,
                body.code === undefined ? undefined : text(body.code))) {
              throw new RequestError('The workspace or permissions changed. Review the current scope.',409)
            }
          }
          return scopes.describe()
        })
      },
    }),
    http.register({
      kind: 'exact', method: 'GET', path: '/api/autonomy/presets', auth: 'required',
      handler: async (_req, res) => {
        await sendJson(res, () => {
          const isSeparate = kernel.get<NyxSentinelService>('sentinel')?.isWorkspaceSeparate() === true
          const without = new Map(usual(settings(), isSeparate).map(({ id, choice }) => [id, choice]))
          return {
            workScope: kernel.get<NyxSentinelService>('sentinel')?.scopes?.describe(),
            bots: kernel.get<NyxAgentService>('agent')?.listTeammates().map(({id,name})=>({id,name})) ?? [],
            offlineCommands: kernel.get<NyxSentinelService>('sentinel')?.hasOfflineShell() === true,
            active: activePreset(settings(), isSeparate)?.id ?? '',
            presets: AUTONOMY_PRESETS,
            groups: readPolicy(settings(), isSeparate).filter(group => !group.isHidden).map(({ id, label, choice, isOwn, mayAlways, workspaceEdits }) => ({ id, label, choice, isOwn, mayAlways, workspaceEdits, usual: without.get(id) })),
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
          const separate = kernel.get<NyxSentinelService>('sentinel')?.isWorkspaceSeparate() === true
          const kept = readPolicy(settings(), separate).filter(group => group.isOwn).map(({ id, label, choice }) => ({ id, label, choice }))
          return { active: preset.id, preset, kept }
        })
      },
    }),
  ]
}
