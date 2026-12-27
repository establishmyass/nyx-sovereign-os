/**
 * The coding agents that the owner connected, their sign-in, and what they did.
 * @module @nyx-os/web/coding-routes
 */

import type { NyxCodingService } from '@nyx-os/coding'
import type { AbilityRegistry, CredentialsVault, Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import { redactSecrets } from '@nyx-os/sentinel'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

export function registerCodingRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const coding = (): NyxCodingService => kernel.require<NyxCodingService>('coding')
  const safe = (words: string): string => redactSecrets(kernel.get<CredentialsVault>('vault')?.redact(words) ?? words)
  const read = (): object => ({
    isPossible: coding().isPossible,
    isOn: kernel.get<AbilityRegistry>('abilities')?.isOn('coding-agents') !== false,
    agents: coding().agents(),
    signIn: coding().signInView ?? null,
    jobs: coding().list(15).map(({ id, agent, project, task, state, note, branch, usd, startedAt, endedAt }) => ({
      id, agent: coding().nameOf(agent), project: safe(project), task: safe(task).slice(0, 300), state, note: safe(note).slice(0, 600), branch, usd, startedAt, endedAt,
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
    http.register({
      kind: 'exact', method: 'GET', path: '/api/coding/receipt', auth: 'required',
      handler: async (_req, res, url) => {
        await sendJson(res, () => {
          const id = url.searchParams.get('id')
          const job = coding().list(200).find(job => job.id === id)
          if (job === undefined) throw new RequestError('This job is no longer available.', 404)
          return { job: {
            id: job.id, project: safe(job.project), agent: coding().nameOf(job.agent), task: safe(job.task),
            origin: job.origin, state: job.state, startedAt: job.startedAt, endedAt: job.endedAt, usd: job.usd,
            note: safe(job.note), branch: job.branch, commit: job.commit, changed: safe(job.changed),
            tests: 'unverified', preview: job.commit !== '' && job.state !== 'working' && coding().isPossible,
          } }
        })
      },
    }),
    http.register({
      kind: 'exact', method: 'POST', path: '/api/coding/changes', auth: 'required',
      handler: async (req, res) => {
        await sendJson(res, async () => {
          const body = await readJson(req, 2048)
          try {
            const preview = await coding().preview(text(body.id), text(body.commit))
            return { text: safe(preview.text), truncated: preview.truncated }
          } catch { throw new RequestError('These changes are no longer available. Open the job again to check the latest result.', 409) }
        })
      },
    }),
    post('/api/coding/sign-in', body => coding().signIn(text(body.agent))),
    post('/api/coding/sign-in/say', (body) => { coding().saySignIn(text(body.words)) }),
    post('/api/coding/sign-in/stop', () => { coding().stopSignIn() }),
    post('/api/coding/sign-out', body => coding().signOut(text(body.agent))),
    post('/api/coding/stop', body => coding().stopJob(text(body.id))),
  ]
}
