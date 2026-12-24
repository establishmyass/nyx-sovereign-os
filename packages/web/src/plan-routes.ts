/**
 * Plans: what she does by herself at a time, when mail comes, or when an address is called.
 * @module @nyx-os/web/plan-routes
 */

import { randomBytes } from 'node:crypto'
import { isTimeZone, readOwnerTime, type NyxAgentService, type ScheduledTaskRecord } from '@nyx-os/agent'
import type { NyxForgeService } from '@nyx-os/forge'
import { publicAddress, readBoundedBody, writeJson, type CredentialsVault, type Disposer, type NyxHttpServer, type NyxKernel, type SettingsStore } from '@nyx-os/kernel'
import type { NyxSentinelService } from '@nyx-os/sentinel'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

const MAIL_MINUTES = 5

/** When a plan runs, in the words of the form in the app. */
export type PlanTime =
  | { readonly kind: 'once', readonly at: string }
  | { readonly kind: 'days', readonly time: string, readonly days: readonly number[] }
  | { readonly kind: 'hours', readonly from: number, readonly to: number, readonly every: number, readonly days: readonly number[] }
  | { readonly kind: 'month', readonly time: string, readonly day: number }
  | { readonly kind: 'every', readonly minutes: number }
  | { readonly kind: 'mail', readonly from: string, readonly subject: string }
  | { readonly kind: 'hook' }
  | { readonly kind: 'custom', readonly cron: string }

const number = (value: unknown, low: number, high: number, problem: string): number => {
  const read = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '') ? Number(value) : Number.NaN
  if (!Number.isInteger(read) || read < low || read > high) throw new RequestError(problem)
  return read
}
const readClock = (value: unknown): { readonly hour: number, readonly minute: number } => {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text(value))
  if (match === null) throw new RequestError('Choose a time.')
  return { hour: Number(match[1]), minute: Number(match[2]) }
}
const readDays = (value: unknown): string => {
  const days = [...new Set((Array.isArray(value) ? value : []).map(Number).filter(day => Number.isInteger(day) && day >= 0 && day <= 6))].sort((a, b) => a - b)
  if (days.length === 0) throw new RequestError('Choose at least one day.')
  return days.length === 7 ? '*' : days.join(',')
}
const listDays = (field: string): number[] => field === '*' ? [0, 1, 2, 3, 4, 5, 6] : field.split(',').flatMap((part) => {
  const [low = Number.NaN, high = low] = part.split('-').map(Number)
  return Array.from({ length: high - low + 1 }, (_day, i) => low + i)
})
const clock = (hour: string, minute: string): string => `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`

/** The other way round: what stands in the form for a plan that she or the owner made earlier. */
export function describeTime(task: Pick<ScheduledTaskRecord, 'scheduleKind' | 'cronExpr' | 'intervalMs' | 'trigger' | 'nextRunAt'>): PlanTime {
  if (task.scheduleKind === 'mail') return { kind: 'mail', from: task.trigger?.from ?? '', subject: task.trigger?.subject ?? '' }
  if (task.scheduleKind === 'hook') return { kind: 'hook' }
  if (task.scheduleKind === 'interval') return { kind: 'every', minutes: Math.round(task.intervalMs / 60_000) }
  if (task.scheduleKind === 'once') return { kind: 'once', at: '' }
  const cron = (task.cronExpr ?? '').trim()
  const [minute = '', hour = '', day = '', month = '', week = ''] = cron.split(/\s+/)
  const hasWeek = /^(?:\*|[0-6](?:-[0-6])?(?:,[0-6](?:-[0-6])?)*)$/.test(week)
  if (/^\d+$/.test(minute) && month === '*' && hasWeek) {
    if (/^\d+$/.test(hour) && day === '*') return { kind: 'days', time: clock(hour, minute), days: listDays(week) }
    if (/^\d+$/.test(hour) && /^\d+$/.test(day) && week === '*') return { kind: 'month', time: clock(hour, minute), day: Number(day) }
    const span = /^(\d+)-(\d+)\/(\d+)$/.exec(hour)
    if (span !== null && minute === '0' && day === '*') return { kind: 'hours', from: Number(span[1]), to: Number(span[2]), every: Number(span[3]), days: listDays(week) }
  }
  return { kind: 'custom', cron }
}

type PlanInput = Parameters<NyxAgentService['scheduleTask']>[0]

export function readTimeOf(when: Record<string, unknown>, timeZone: string, old: ScheduledTaskRecord | undefined): Pick<PlanInput, 'scheduleKind' | 'cronExpr' | 'intervalMs' | 'runAt' | 'trigger'> {
  const cron = (cronExpr: string): ReturnType<typeof readTimeOf> => ({ scheduleKind: 'cron', cronExpr })
  switch (when.kind) {
    case 'once': {
      const runAt = readOwnerTime(text(when.at), timeZone)
      if (runAt === undefined) throw new RequestError('Choose a day and a time.')
      if (runAt < Date.now()) throw new RequestError('That time is over.')
      return { scheduleKind: 'once', runAt }
    }
    case 'days': {
      const { hour, minute } = readClock(when.time)
      return cron(`${minute} ${hour} * * ${readDays(when.days)}`)
    }
    case 'hours': {
      const from = number(when.from, 0, 23, 'Choose from when.')
      const to = number(when.to, from, 23, 'The last time is before the first one.')
      return cron(`0 ${from}-${to}/${number(when.every, 1, 12, 'Choose how often.')} * * ${readDays(when.days)}`)
    }
    case 'month': {
      const { hour, minute } = readClock(when.time)
      return cron(`${minute} ${hour} ${number(when.day, 1, 31, 'Choose a day from 1 to 31.')} * *`)
    }
    case 'every': return { scheduleKind: 'interval', intervalMs: number(when.minutes, 5, 40_320, 'Choose at least 5 minutes.') * 60_000 }
    case 'mail': return { scheduleKind: 'mail', intervalMs: MAIL_MINUTES * 60_000, trigger: { from: text(when.from).slice(0, 300), subject: text(when.subject).slice(0, 300) } }
    case 'hook': return { scheduleKind: 'hook', trigger: { secret: old?.trigger?.secret ?? randomBytes(24).toString('base64url') } }
    case 'custom': return old?.cronExpr === undefined ? cron(text(when.cron)) : cron(old.cronExpr)
    default: throw new RequestError('Choose when.')
  }
}

export function registerPlanRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const agent = (): NyxAgentService => kernel.require<NyxAgentService>('agent')
  const settings = kernel.get<SettingsStore>('settings')
  const vault = kernel.get<CredentialsVault>('vault')
  const post = (path: string, run: (body: JsonBody) => object): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => { await sendJson(res, async () => run(await readJson(req, 65_536))) },
  })
  const show = ({ trigger, sessionId, ...task }: ScheduledTaskRecord): object => ({
    ...task,
    when: describeTime({ ...task, ...(trigger === undefined ? {} : { trigger }) }),
    chat: sessionId,
    ...(trigger?.secret === undefined ? {} : { address: `${publicAddress(settings, vault?.resolve('NYX_PUBLIC_URL')) ?? http.baseUrl}/hooks/${trigger.secret}` }),
  })
  const find = (body: JsonBody): ScheduledTaskRecord => {
    const task = agent().listScheduledTasks().find(item => item.id === text(body.id))
    if (task === undefined) throw new RequestError('This plan is gone.', 404)
    return task
  }

  return [
    http.register({
      kind: 'exact', method: 'GET', path: '/api/plans', auth: 'required',
      handler: (_req, res) => {
        writeJson(res, 200, {
          ok: true,
          // A reminder that has come is over.
          plans: agent().listScheduledTasks().filter(task => task.enabled || task.scheduleKind !== 'once' || (task.lastRunAt ?? 0) < task.nextRunAt).map(show),
          hasMail: kernel.get<NyxForgeService>('forge')?.accounts.list().some(account => account.hasMail) ?? false,
        })
      },
    }),
    post('/api/plans/save', (body) => {
      const old = text(body.id) === '' ? undefined : find(body)
      const prompt = text(body.prompt).slice(0, 8000)
      if (prompt === '') throw new RequestError('Write what she should do.')
      const title = text(body.title).replace(/\s+/g, ' ').slice(0, 100)
      const timezone = isTimeZone(body.timeZone) ? body.timeZone : agent().ownerTimeZone()
      const when = typeof body.when === 'object' && body.when !== null ? body.when as Record<string, unknown> : {}
      const sessionId = old?.sessionId ?? `app-plan-${randomBytes(5).toString('hex')}`
      let plan: PlanInput
      try {
        plan = { sessionId, title, prompt, timezone, ...readTimeOf(when, timezone, old) }
        const task = old === undefined ? agent().scheduleTask(plan) : agent().updateScheduledTask(old.id, plan)
        if (task === undefined) throw new RequestError('This plan is gone.', 404)
        // The owner has read it and saved it as theirs, so it doesn't count as outside text any more.
        kernel.get<NyxSentinelService>('sentinel')?.clearTaint(`plan:${task.id}`)
        kernel.get<NyxSentinelService>('sentinel')?.trustAddresses(prompt)
        // What she writes for it gets a chat of its own.
        if (old === undefined && task.scheduleKind !== 'hook') agent().openChat(sessionId, title || prompt.slice(0, 60))
        return { plan: show(task) }
      } catch (error) {
        throw error instanceof RequestError ? error : new RequestError(error instanceof Error ? error.message : String(error))
      }
    }),
    post('/api/plans/pause', body => ({ changed: agent().pauseScheduledTask(find(body).id, body.paused === true) })),
    post('/api/plans/run', body => ({ started: agent().startScheduledTask(find(body).id) })),
    post('/api/plans/delete', body => ({ removed: agent().deleteScheduledTask(find(body).id) })),
    // The address itself is the key. It says as little as possible to whoever tries one.
    http.register({
      kind: 'prefix', method: 'POST', path: '/hooks/', auth: 'anonymous',
      handler: async (req, res, url) => {
        const body = await readBoundedBody(req, 65_536)
        if (body === undefined) { writeJson(res, 413, { ok: false }); return }
        const outcome = agent().callHook(url.pathname.slice('/hooks/'.length), body.toString('utf8'))
        writeJson(res, outcome === 'started' ? 202 : outcome === 'busy' ? 429 : 404, { ok: outcome === 'started' })
      },
    }),
  ]
}
