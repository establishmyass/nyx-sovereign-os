/**
 * Routes for sending a message, following its run from any device, and answering what Nyx asks.
 * @module @nyx-os/web/run-routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { isBareZone, isTimeZone, type AgentChatRequest, type NyxAgentService, type NyxGoalsService, type TeammateRecord } from '@nyx-os/agent'
import {
  MACHINE_CHATS,
  openSseStream,
  writeJson,
  type Disposer,
  type NyxHttpServer,
  type NyxKernel,
  type SettingsStore,
} from '@nyx-os/kernel'
import type { NyxMemoryService } from '@nyx-os/memory'
import type { LlmAttachment } from '@nyx-os/llm'
import type { NyxRouterService } from '@nyx-os/router'
import type { NyxPulseService } from '@nyx-os/pulse'
import type { ApprovalDecisionAction, NyxSentinelService, PendingImApproval } from '@nyx-os/sentinel'
import { checkPairedComputer } from './computer-routes.ts'
import { checkSpokenRequest } from './voice-routes.ts'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

const HEARTBEAT_MS = 20_000
const DECISIONS = new Set<ApprovalDecisionAction>(['approve', 'trust', 'deny'])

/** Keep only attachments with the fields that the models know. */
function readAttachments(value: unknown): LlmAttachment[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, 10).flatMap((item: unknown) => {
    const { kind, mimeType, dataBase64, filename } = (item ?? {}) as Record<string, unknown>
    if (kind !== 'image' && kind !== 'document' && kind !== 'audio') return []
    if (typeof mimeType !== 'string' || typeof dataBase64 !== 'string') return []
    return [{ kind, mimeType, dataBase64, ...(typeof filename === 'string' ? { filename: filename.slice(0, 200) } : {}) }]
  })
}

/** Browser EventSource cannot observe comments. A ping has no id, so it never advances the replay cursor.
 * The native push channel still uses its original comment-only protocol. */
export function keepStreamAlive(res: ServerResponse, sse: { send(event: string, data: unknown): void, comment(text: string): void }, everyMs: number = HEARTBEAT_MS, visible = true): void {
  const timer = setInterval(() => { if (visible) sse.send('ping', {}); else sse.comment('still here') }, everyMs)
  timer.unref()
  res.once('close', () => { clearInterval(timer) })
}

export function registerRunRoutes(kernel: NyxKernel, http: NyxHttpServer, maxBodyBytes: number, developer?: ReturnType<typeof import('./developer.ts').registerDeveloper>): Disposer[] {
  const agent = (): NyxAgentService => kernel.require<NyxAgentService>('agent')
  const sentinel = (): NyxSentinelService => kernel.require<NyxSentinelService>('sentinel')

  const get = (path: string, handler: (req: IncomingMessage, res: ServerResponse, url: URL) => void | Promise<void>): Disposer =>
    http.register({ kind: 'exact', method: 'GET', path, auth: 'required', handler })
  const post = (path: string, run: (body: JsonBody, req: IncomingMessage) => object): Disposer => http.register({
    kind: 'exact',
    method: 'POST',
    path,
    auth: 'required',
    handler: async (req, res) => { await sendJson(res, async () => run(await readJson(req, maxBodyBytes), req)) },
  })

  /** Her clock is the one of the device that the owner used last. */
  const noteTimeZone = (timeZone: string): void => {
    const settings = kernel.get<SettingsStore>('settings')
    if (settings === undefined || !isTimeZone(timeZone) || settings.get('timeZone') === timeZone) return
    settings.set('timeZone', timeZone)
    const pulse = kernel.get<NyxPulseService>('pulse')
    // Quiet hours that the owner set themselves keep their zone.
    if (pulse !== undefined && settings.get('quietHours') === undefined) pulse.setQuietHours({ ...pulse.quietHours, timeZone })
  }

  /** A chat with one of her helpers says so in its id. Without the helper, she answers herself. */
  const helperOf = (sessionId: string): TeammateRecord | undefined => {
    const id = /^app-with-(.+)--[^-]+$/.exec(sessionId)?.[1]
    return id === undefined ? undefined : agent().listTeammates().find(helper => helper.id === id)
  }

  /** What a goal that began in this chat has to ask before a step. The questions of the chat itself come with its run. */
  const questionsFor = (sessionId: string): PendingImApproval[] => {
    const begun = (kernel.get<NyxGoalsService>('goals')?.list() ?? []).filter(goal => goal.chat === sessionId).map(({ id }) => `goal:${id}:`)
    return begun.length === 0 ? [] : sentinel().pendingApprovals().filter(question => begun.some(start => question.sessionId.startsWith(start)))
  }

  return [
    // Before the first message in the app, she knows her owner's clock from the setup at best.
    post('/api/nyx/time-zone', (body) => {
      const known = kernel.get<SettingsStore>('settings')?.get('timeZone')
      if (!isTimeZone(known) || isBareZone(known)) noteTimeZone(text(body.timeZone))
      return {}
    }),
    // `clientKey` comes from the device. Sending the same message again, for example after a lost connection,
    // joins the first run and never starts a second one.
    post('/api/tasks', (body, req) => {
      if (body.computerTask !== undefined || body.computerId !== undefined || body.spoken !== undefined ||
        body.replaces !== undefined || (body.attachments !== undefined && (!Array.isArray(body.attachments) || body.attachments.length))) {
        throw new RequestError('Send attachments, edits and device requests in the conversation.')
      }
      if (body.project !== undefined) {
        if (!developer || body.limitUsd !== undefined) throw new RequestError('Project tasks require the Developer channel and use your Codex subscription.', 409)
        return developer(body, req)
      }
      if (body.limitUsd !== undefined && (typeof body.limitUsd !== 'number' || !Number.isFinite(body.limitUsd) || body.limitUsd <= 0)) throw new RequestError('Set a positive task budget.')
      try {
        const goalId = agent().startBackground(text(body.sessionId), text(body.clientKey), text(body.text), body.limitUsd)
        return { goalId }
      } catch (error) {
        throw new RequestError(error instanceof Error ? error.message : String(error), 409)
      }
    }),
    post('/api/messages', async (body, req) => {
      if (body.background === true || body.project !== undefined) throw new RequestError('Use the independent task endpoint.')
      const message = text(body.text)
      const attachments = readAttachments(body.attachments)
      if (message === '' && attachments.length === 0) throw new RequestError('Write something first.')
      const sessionId = text(body.sessionId)
      // Her own work would break off, and nobody there would read it.
      if (MACHINE_CHATS.test(sessionId)) throw new RequestError('Nobody reads along here. Open Activity to view goals and respond.')
      if (body.computerId !== undefined && body.spoken !== true) throw new RequestError('Start a voice task first.')
      if (body.spoken === true) checkSpokenRequest(kernel, http, req, body)
      let computerId: string | undefined
      let selected: { pairedAt: number, app?: string } | undefined
      if (body.computerTask !== undefined) {
        const task = body.computerTask as { id?: unknown, pairedAt?: unknown, app?: unknown } | null
        if (body.spoken === true || body.computerId !== undefined || typeof task?.pairedAt !== 'number' || !Number.isSafeInteger(task.pairedAt)) {
          throw new RequestError('Select a paired computer first.')
        }
        if (task.app !== undefined && (typeof task.app !== 'string' || !task.app.trim() || task.app.length > 200 || /[\p{Cc}\p{Cf}]/u.test(task.app))) throw new RequestError('Select an app again.')
        selected = { pairedAt: task.pairedAt, ...(task.app === undefined ? {} : { app: task.app }) }
        computerId = await checkPairedComputer(kernel, sessionId, task.id, task.pairedAt)
        const principal = http.principalOf(req)
        if (!principal || req.socket.destroyed || http.authenticate(req)?.id !== principal.id) throw new RequestError('Sign in again.', 401)
      } else if (body.computerId !== undefined) {
        computerId = await checkPairedComputer(kernel, sessionId, body.computerId)
        checkSpokenRequest(kernel, http, req, body)
      }
      const clientKey = text(body.clientKey)
      if (body.clientKey !== undefined && (!clientKey || clientKey.length > 100 || clientKey !== body.clientKey)) throw new RequestError('Invalid message ID.')
      const helper = helperOf(sessionId)
      // A stale shortcut or queued message must never fall through to the main bot with broader permissions.
      if (sessionId.startsWith('app-with-') && !helper) throw new RequestError('This bot is no longer available.', 409)
      const effort = text(body.reasoningEffort)
      noteTimeZone(text(body.timeZone))
      const request: AgentChatRequest = {
        message: message || 'Please look at this.',
        ...(sessionId === '' ? {} : { sessionId }),
        ...(helper === undefined ? {} : { teammateId: helper.id }),
        ...(clientKey === '' ? {} : { clientKey }),
        ...(attachments.length === 0 ? {} : { attachments }),
        ...(effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'max' ? { reasoningEffort: effort } : {}),
        ...(Number.isSafeInteger(body.replaces) ? { replaces: Number(body.replaces) } : {}),
        ...(body.spoken === true ? { spoken: true } : {}),
        actor: `web-app:${http.principalOf(req)?.name ?? 'owner'}`,
        // Device selection applies to this request only. No delegation or replay after a restart.
        ...(computerId === undefined ? { durable: true } : {
          toolTarget: { tool: 'computer', id: computerId, ...selected },
          allowedTools: new Set(['computer']),
          exactTools: true,
          durable: false,
        }),
      }
      try {
        const run = agent().startRun(request)
        if (developer && sessionId === 'app-main' && run.result && !helper && !computerId) {
          developer.bindRun(run.runId, http.principalOf(req)?.id ?? '', run.result)
        }
        return { runId: run.runId, sessionId: run.sessionId }
      } catch (error) {
        throw new RequestError(error instanceof Error ? error.message : String(error), 409)
      }
    }),
    get('/api/runs', (_req, res, url) => {
      const before = Number(url.searchParams.get('before') ?? '')
      const sessionId = url.searchParams.get('sessionId')
      writeJson(res, 200, {
        ok: true,
        runs: agent().listRuns({
          ...(sessionId === null ? {} : { sessionId }),
          ...(url.searchParams.get('open') === '1' ? { open: true } : {}),
          ...(before > 0 ? { before } : {}),
          limit: 50,
        }),
      })
    }),
    get('/api/runs/stream', (req, res, url) => {
      const runId = url.searchParams.get('id') ?? ''
      // A browser that reconnects by itself says where it stopped.
      const after = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? 0)
      const record = agent().getRun(runId)
      if (record === undefined) {
        writeJson(res, 404, { ok: false, error: 'unknown_run' })
        return
      }
      const sse = openSseStream(res)
      keepStreamAlive(res, sse)
      const finish = (): void => {
        // Without this last event a browser would connect again and again.
        sse.send('end', { status: agent().getRun(runId)?.status ?? 'done' })
        sse.close()
      }
      const leave = agent().followRun(runId, Number.isFinite(after) ? after : 0, ({ seq, event }) => { sse.send(event.type, event, seq) }, finish)
      if (leave === undefined) finish()
      else res.once('close', leave)
    }),
    get('/api/sessions', async (_req, res) => { await sendJson(res, () => ({ sessions: agent().listSessions(50) })) }),
    get('/api/sessions/search', async (_req, res, url) => { await sendJson(res, () => ({ hits: agent().searchSessions(url.searchParams.get('q') ?? '', 20) })) }),
    http.register({
      kind: 'exact',
      method: 'DELETE',
      path: '/api/sessions',
      auth: 'required',
      handler: async (_req, res, url) => { await sendJson(res, () => ({ deleted: agent().deleteSession(url.searchParams.get('id') ?? '') })) },
    }),
    post('/api/sessions/rename', (body) => {
      const title = text(body.title).replace(/\s+/g, ' ').slice(0, 100)
      if (title === '') throw new RequestError('Write a name.')
      if (!agent().renameSession(text(body.id), title)) throw new RequestError('This chat is gone.', 404)
      return { title }
    }),
    post('/api/runs/stop', body => ({ stopped: agent().stopRun(text(body.runId)) })),
    // Read on demand. Do not add billing detail or another copy of memory text to the offline cache.
    post('/api/conversation/details', body => {
      const session = text(body.sessionId)
      if (!session) throw new RequestError('Choose a chat.')
      const recent = kernel.get<NyxRouterService>('router')?.recentRuns(10, session) ?? []
      const memory = kernel.get<NyxMemoryService>('memory')
      const reader = helperOf(session)?.id
      const rows = agent().listMessages(session, 100)
      const seen = new Set<string>()
      const sources = rows.toReversed().flatMap(row => row.contextRefs ?? []).flatMap(ref => {
        if (seen.has(ref.id)) return []
        seen.add(ref.id)
        const item = memory?.resolveReference(ref, reader)
        return item ? [{ kind: ref.kind, version: ref.version, title: ('rule' in item ? item.rule : item.content).slice(0, 140) }] : []
      }).slice(0, 12)
      return { recent: recent.map(({ route, at, effort, costUsd, ended, why, destinations }) => ({ route, at, effort, costUsd, ended, why, destinations })), sources }
    }),
    get('/api/conversation', async (_req, res, url) => {
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const before = Number(url.searchParams.get('before') ?? '')
      const openRuns = agent().openRuns(sessionId)
      // The open run's own steps come from its stream, so they are left out here.
      const base = Math.min(...openRuns.map(run => run.baseMessageId ?? Number.MAX_SAFE_INTEGER))
      const messages = agent().listMessages(sessionId, 100, before > 0 ? before : undefined)
      // After a restart the stream also begins the steps again that were cut off.
      const ended = new Set(messages.map(message => message.toolCallId))
      // Whoever wasn't there when the last answer failed should still see why.
      // One that waited for a yes ends later than the messages that were answered meanwhile.
      const lastRun = agent().listRuns({ sessionId, limit: 20 }).toSorted((a, b) => b.endedAt - a.endedAt)[0]
      const problem = openRuns.length === 0 && (lastRun?.status === 'failed' || lastRun?.status === 'interrupted') ? lastRun.error : ''
      writeJson(res, 200, {
        ok: true,
        messages: messages.filter(message => message.id <= base).map(({ attachments, ...message }) => ({
          ...message,
          ...(openRuns.length === 0 ? {} : { toolCalls: message.toolCalls.filter(({ id }) => ended.has(id)) }),
          ...(attachments === undefined ? {} : { attachments: attachments.map(({ dataBase64: _data, ...attachment }) => attachment) }),
        })),
        hasMore: messages.length === 100,
        openRuns,
        backgroundTasksEnabled: agent().backgroundTasksEnabled,
        questions: questionsFor(sessionId),
        problem,
        learned: (kernel.get<NyxMemoryService>('memory')?.learned.list() ?? []).filter(item => item.sessionId === sessionId && item.kind === 'rule' && !item.trial && (item.validUntil === undefined || item.validUntil > Date.now())).map(({ id, rule, isOn, updatedAt }) => ({ id, rule, isOn, at: updatedAt })),
        isKeyMissing: await agent().isKeyMissing(),
        helper: helperOf(sessionId)?.name ?? '',
        isHersAlone: MACHINE_CHATS.test(sessionId),
      })
    }),
    get('/api/approvals', (_req, res) => {
      writeJson(res, 200, { ok: true, pending: sentinel().pendingApprovals().map(question => question.toolName === 'browser:hand_over'
        ? { ...question, bot: agent().handoffBot(question.sessionId) } : question), recent: sentinel().recentApprovals(30) })
    }),
    post('/api/approvals/decide', (body, req) => {
      const decision = text(body.decision) as ApprovalDecisionAction
      const code = text(body.code).toUpperCase()
      if (!DECISIONS.has(decision)) throw new RequestError('Choose approve, trust or deny.')
      const decided = sentinel().decidePending(code, decision, http.principalOf(req)?.name ?? 'owner', text(body.proof).slice(0, 1000))
      // Another device, or the clock, may have been faster.
      return { decided, status: sentinel().recentApprovals(200).find(item => item.code === code)?.status ?? 'unknown' }
    }),
  ]
}
