/**
 * What a memory, a rule or a skill was before, and what was deleted, for the owner to bring back.
 * @module @nyx-os/web/version-routes
 */

import type { NyxAgentService, SkillEntry } from '@nyx-os/agent'
import type { Change, Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import type { NyxMemoryService } from '@nyx-os/memory'
import type { NyxSentinelService } from '@nyx-os/sentinel'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

export const OWNER: Change = { by: 'owner' }

/** One line in the list of versions. `id` is another one when this took the place of that. */
interface Shown { readonly id: string, readonly n: number, readonly at: number, readonly by: string, readonly text: string }
interface Kept {
  /** What it says now, so that only what was different is shown. */
  now(id: string): string
  earlier(id: string): readonly Shown[]
  bringBack(id: string, n: number): void
  /** A rule is never deleted, only taken back. */
  gone?(): readonly Shown[]
  forgetForGood?(id: string): void
}

const skillText = (skill: SkillEntry | undefined): string => skill === undefined ? '' : `${skill.name}\n${skill.description}\n\n${skill.stepsMarkdown}`
const ruleText = (rule: { readonly rule: string, readonly fits: string } | undefined): string => rule === undefined ? '' : rule.fits === '' ? rule.rule : `${rule.rule} (${rule.fits})`

export function registerVersionRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const agent = (): NyxAgentService => kernel.require<NyxAgentService>('agent')
  const memory = (): NyxMemoryService => kernel.require<NyxMemoryService>('memory')
  // The owner saw all of the text and wants it, so it is theirs now.
  const trust = (id: string): void => { kernel.get<NyxSentinelService>('sentinel')?.trustItem(id) }
  const kinds: Readonly<Record<string, Kept>> = {
    memory: {
      now: id => memory().read(id)?.content ?? '',
      earlier: id => memory().earlier(id).map(({ state, ...version }) => ({ ...version, text: state.content })),
      bringBack: (id, n) => { memory().bringBack(id, n, OWNER); trust(id) },
      gone: () => memory().listGone().map(({ last, ...item }) => ({ ...item, text: last.content })),
      forgetForGood: (id) => { memory().forgetForGood(id) },
    },
    rule: {
      now: id => ruleText(memory().learned.get(id)),
      earlier: id => memory().learned.earlier(id).flatMap(({ state, n, at, by }) => state === undefined ? [] : [{ id, n, at, by, text: ruleText(state) }]),
      bringBack: (id, n) => { memory().learned.bringBack(id, n, OWNER) },
    },
    skill: {
      now: id => skillText(agent().listSkills().find(skill => skill.slug === id)),
      earlier: id => agent().skills.earlier(id).map(({ n, at, by, skill }) => ({ id, n, at, by, text: skillText(skill) })),
      bringBack: (id, n) => { agent().skills.bringBack(id, n, OWNER) },
      gone: () => agent().skills.listGone().map(({ last, ...item }) => ({ ...item, text: skillText(last) })),
      forgetForGood: (id) => { agent().skills.forgetForGood(id) },
    },
  }
  const kindOf = (name: string): Kept => {
    const kind = Object.hasOwn(kinds, name) ? kinds[name] : undefined
    if (kind === undefined) throw new RequestError('There is no such thing.')
    return kind
  }
  const get = (path: string, look: (url: URL) => object): Disposer => http.register({ kind: 'exact', method: 'GET', path, auth: 'required', handler: async (_req, res, url) => { await sendJson(res, () => look(url)) } })
  const post = (path: string, run: (body: JsonBody) => void): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => {
      await sendJson(res, async () => {
        const body = await readJson(req, 4096)
        try { run(body) } catch (error) { throw error instanceof RequestError ? error : new RequestError(error instanceof Error ? error.message : String(error)) }
        return {}
      })
    },
  })

  return [
    get('/api/versions', (url) => {
      const [kind, id] = [kindOf(url.searchParams.get('kind') ?? ''), url.searchParams.get('id') ?? '']
      const seen = new Set([kind.now(id)])
      return { earlier: kind.earlier(id).filter(({ text: words }) => !seen.has(words) && seen.add(words)) }
    }),
    get('/api/versions/gone', url => ({ gone: kindOf(url.searchParams.get('kind') ?? '').gone?.() ?? [] })),
    post('/api/versions/back', (body) => { kindOf(text(body.kind)).bringBack(text(body.id), Number(body.n)) }),
    post('/api/versions/forget', (body) => { kindOf(text(body.kind)).forgetForGood?.(text(body.id)) }),
  ]
}
