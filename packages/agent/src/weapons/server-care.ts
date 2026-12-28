/**
 * Looking after the server that Nyx runs on: `server_look` and `server_change`.
 *
 * She lives in a container that can't touch the server. A small program on the server does a fixed list of things for
 * her, and only while the owner turned it on there (`deploy/vps/server-care`). For a change it writes down what exactly
 * will happen. The owner's device signs those words, and the program checks the signature. This side only carries both.
 * @module @nyx-os/agent/weapons/server-care
 */

import { lstatSync } from 'node:fs'
import { connect } from 'node:net'
import { defineTool, type NyxTool } from '@nyx-os/kernel'
import type { NyxSentinelService } from '@nyx-os/sentinel'
import { readOwnerTime } from '../owner-time.ts'

const LOOKS = ['overview', 'updates', 'disk', 'services', 'containers', 'logs', 'firewall', 'sign_ins', 'changes'] as const
const CHANGES = ['install_updates', 'restart_service', 'restart_container', 'clean_disk', 'update_nyx', 'backup', 'restart_server', 'cancel_restart'] as const
const MAX_ANSWER = 1_000_000
const JOB_MINUTES = 60

export const SERVER_CARE_OFF = 'Server care is off, so I can\'t see or change anything on the server itself. The owner turns it on there, with SSH, with this command: nyx server-care on'
/** For a setup that has no such door at all. */
export const NO_SERVER_CARE = 'Server management is unavailable here. It requires the Nyx VPS installer and an enabled management service.'

/** Ask the program on the server. It answers one line for one line. */
export function askServerCare(socketPath: string, request: object, { signal, seconds = 30 }: { readonly signal?: AbortSignal | undefined, readonly seconds?: number } = {}): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const connection = connect({ path: socketPath })
    let answer = ''
    const timer = setTimeout(() => { connection.destroy(new Error('The server takes too long to answer.')) }, seconds * 1000)
    const stop = (): void => { connection.destroy(new Error('Stopped.')) }
    signal?.addEventListener('abort', stop, { once: true })
    connection.setEncoding('utf8')
    connection.on('connect', () => { connection.write(`${JSON.stringify(request)}\n`) })
    connection.on('data', (part: string) => {
      answer += part
      if (answer.length > MAX_ANSWER) connection.destroy(new Error('The answer of the server is too long.'))
    })
    connection.on('error', (error: NodeJS.ErrnoException) => {
      reject(error.code === 'ENOENT' || error.code === 'ECONNREFUSED' || error.code === 'ENOTDIR' ? new Error(SERVER_CARE_OFF) : error)
    })
    connection.on('close', () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      try {
        const { ok, error, ...rest } = JSON.parse(answer) as { ok?: boolean, error?: string }
        if (ok === true) resolve(rest)
        else reject(new Error(error ?? 'The server gave no answer.'))
      } catch {
        reject(new Error('The server gave no answer.'))
      }
    })
    if (signal?.aborted === true) stop()
  })
}

const unknown = (): Error => new Error(JSON.stringify({
  state: 'unknown', note: 'No final result. Check server_look with changes. Do not repeat the change.',
}))

const pause = (ms: number, signal: AbortSignal | undefined): Promise<void> => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(unknown()); return }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve() }, ms)
  const stop = (): void => { clearTimeout(timer); reject(unknown()) }
  signal?.addEventListener('abort', stop, { once: true })
})

/** The server stores a job under the signed plan id before acknowledging start.
 * Read only that job, even if the connection ended before the reply reached us. */
async function followJob(path: string, id: string, signal: AbortSignal | undefined, pollMs: number, started: boolean, recovered = false): Promise<Record<string, unknown>> {
  if (!/^[0-9a-f]{32}$/.test(id)) throw unknown()
  const until = Date.now() + JOB_MINUTES * 60_000
  let misses = 0
  while (!signal?.aborted && Date.now() < until) {
    const job = await askServerCare(path, { do: 'job', job: id }, { signal }).catch(() => undefined)
    if (!job) {
      // Allow a brief race between a lost reply and creation. Never reissue the start request.
      if (!started && ++misses >= 3) throw unknown()
    } else {
      started = true
      if (job.state !== 'waiting' && job.state !== 'running') {
        if (job.state !== 'done' && job.state !== 'failed') throw unknown()
        if (typeof job.what !== 'string' || !job.what.trim()) throw unknown()
        const report = { ...job, what: 'changes', did: job.what, ...(recovered ? { recovered: true } : {}) }
        // The read-only tool succeeded in finding the record. Its caller still evaluates the original action.
        if (recovered) return report
        if (job.state === 'failed') {
          throw new Error(JSON.stringify({ ...report, note: 'Check server_look with changes before any further action. Do not repeat the change.' }))
        }
        return report
      }
    }
    await pause(pollMs, signal)
  }
  throw unknown()
}

export function createServerCareTools({ socketPath, sentinel, ownerTimeZone, pollMs = 2000 }: {
  readonly socketPath: string
  readonly sentinel: () => NyxSentinelService | undefined
  readonly ownerTimeZone: () => string
  readonly pollMs?: number
}): NyxTool[] {
  // While it is off, there is no socket behind the door.
  const missing = (): string | undefined => lstatSync(socketPath, { throwIfNoEntry: false })?.isSocket() === true ? undefined : SERVER_CARE_OFF
  return [
    defineTool({
      name: 'server_look',
      missing,
      description: 'Look at the server (VPS) that you run on: `overview` (load, memory, disk, updates, what failed), `updates`, `disk`, `services`, `containers`, `logs` of a service or container, `firewall`, `sign_ins` with SSH, and `changes` that you made there. Use this for questions about the server, because bash_exec only sees your own container.',
      parameters: {
        what: { type: 'string', required: true, enum: LOOKS },
        name: { type: 'string', description: 'For logs: a service such as nginx, or one of your own containers: nyx, browser, web.' },
        lines: { type: 'integer', description: 'For logs: how many of the last lines, up to 200.' },
      },
      execute: async (args, { signal, sessionId, runId, callId, receiptFor }) => {
        if (receiptFor === 'server_change') {
          if (!runId || !callId || args.what !== 'changes') throw unknown()
          const approval = sentinel()?.approvalForCall(runId, callId)
          if (approval?.toolName !== receiptFor || approval.sessionId !== sessionId || approval.runId !== runId ||
              approval.callId !== callId || !['started', 'finished'].includes(approval.status)) throw unknown()
          return followJob(socketPath, approval.argsHash, signal, pollMs, false, true)
        }
        const what = String(args.what ?? 'overview')
        const { found } = await askServerCare(socketPath, {
          do: 'look', what,
          ...(what === 'logs' ? { name: String(args.name ?? ''), ...(args.lines === undefined ? {} : { lines: Math.floor(Number(args.lines)) }) } : {}),
        }, { signal, seconds: 240 })
        return { what, ...found as object }
      },
    }),
    defineTool({
      name: 'server_change',
      missing,
      description: 'Change something on the server (VPS) that you run on, when the owner wants it: `install_updates`, `restart_service`, `restart_container`, `clean_disk`, `update_nyx` (your own newest version), `backup`, `restart_server`, `cancel_restart`. Nothing else is possible there: no commands, and nothing about SSH, the firewall, users or keys. The owner sees exactly what will happen and says yes on their own device, so don\'t ask in words first.',
      parameters: {
        action: { type: 'string', required: true, enum: CHANGES },
        name: { type: 'string', description: 'For restart_service: the service, such as nginx. For restart_container: nyx (yourself), workspace, browser or web.' },
        at: { type: 'string', description: 'For restart_server: `now`, or date and time on the owner\'s clock, such as 2026-12-25T04:00, within 7 days.' },
      },
      execute: async (args, ctx) => {
        const shield = sentinel()
        if (shield === undefined) throw new Error('Nobody can ask the owner right now.')
        const action = String(args.action ?? '')
        const { id, proof } = await shield.askAboutStep('server_change', ctx, 'Nyx wants to change something on your server.', async () => {
          const plan = await askServerCare(socketPath, { do: 'plan', action, with: readDetails(action, args, ownerTimeZone()) }, { signal: ctx.signal, seconds: 240 })
          return { id: String(plan.id), detail: String(plan.text) }
        })
        const { device, at, signature } = JSON.parse(proof || '{}') as { device?: unknown, at?: unknown, signature?: unknown }
        if (ctx.signal?.aborted || !/^[0-9a-f]{32}$/.test(id)) throw unknown()
        const reply = await askServerCare(socketPath, { do: 'start', plan: id, device, at, signature }, { signal: ctx.signal }).catch(() => undefined)
        return followJob(socketPath, id, ctx.signal, pollMs, reply?.job === id)
      },
    }),
  ]
}

function readDetails(action: string, args: Readonly<Record<string, unknown>>, timeZone: string): object {
  if (action === 'restart_service' || action === 'restart_container') return { name: String(args.name ?? '') }
  if (action !== 'restart_server') return {}
  const at = String(args.at ?? '').trim()
  if (at.toLowerCase() === 'now') return {}
  const due = readOwnerTime(at, timeZone)
  if (due === undefined) throw new Error('Say in `at` when: now, or a date and time such as 2026-12-25T04:00.')
  return { at: Math.floor(due / 1000), zone: timeZone }
}
