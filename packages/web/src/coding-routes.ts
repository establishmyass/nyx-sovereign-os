/**
 * The coding agents that the owner connected, their sign-in, and what they did.
 * @module @nyx-os/web/coding-routes
 */

import type { NyxCodingService } from '@nyx-os/coding'
import type { AbilityRegistry, Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

export function registerCodingRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const coding = (): NyxCodingService => kernel.require<NyxCodingService>('coding')
  const read = (): object => ({
    isPossible: coding().isPossible,
    isOn: kernel.get<AbilityRegistry>('abilities')?.isOn('coding-agents') !== false,
    agents: coding().agents(),
    signIn: coding().signInView ?? null,
    jobs: coding().list(15).map(({ id, agent, project, task, state, note, branch, usd, startedAt, endedAt }) => ({
      id, agent: coding().nameOf(agent), project, task: task.slice(0, 300), state, note: note.slice(0, 600), branch, usd, startedAt, endedAt,
    })),
  })
  const post = (path: string, run: (body: JsonBody) => unknown): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => {
      await sendJson(res, async () => {
        const body = await readJson(req, 16_384)
        try { await run(body) } catch (error) { throw new RequestError(error instanceof Error ? error.message : String(error)) }
        return read()
      })
    },
  })
  return [
    http.register({ kind: 'exact', method: 'GET', path: '/api/coding', auth: 'required', handler: async (_req, res) => { await sendJson(res, read) } }),
    post('/api/coding/sign-in', body => coding().signIn(text(body.agent))),
    post('/api/coding/sign-in/say', (body) => { coding().saySignIn(text(body.words)) }),
    post('/api/coding/sign-in/stop', () => { coding().stopSignIn() }),
    post('/api/coding/sign-out', body => coding().signOut(text(body.agent))),
    post('/api/coding/stop', body => coding().stopJob(text(body.id))),
  ]
}
