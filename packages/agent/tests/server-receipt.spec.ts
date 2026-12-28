import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NyxToolCallContext } from '@nyx-os/kernel'
import type { NyxSentinelService } from '@nyx-os/sentinel'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServerCareTools } from '../src/weapons/server-care.ts'

describe.skipIf(process.platform === 'win32')('server receipts on the private helper socket', () => {
  const plan = '1'.repeat(32)
  const other = '2'.repeat(32)
  const approval = { sessionId: 'app-test', runId: 'r', callId: '4:0', toolName: 'server_change', status: 'started', argsHash: plan }
  const ctx = { sessionId: 'app-test', runId: 'r', callId: '4:0', actor: 'owner' } as NyxToolCallContext
  let directory: string
  let server: Server
  let requests: Record<string, unknown>[]
  let reply: (request: Record<string, unknown>, socket: Socket) => void
  const tools = (row: object = approval) => createServerCareTools({
    socketPath: join(directory, 'test.sock'), pollMs: 3, ownerTimeZone: () => 'UTC',
    sentinel: () => ({
      askAboutStep: async () => ({ id: plan, proof: '{}' }),
      approvalForCall: () => row,
    } as unknown as NyxSentinelService),
  })
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'nyx-job-'))
    requests = []
    server = createServer(socket => {
      let buf = ''
      socket.on('error', () => {})
      socket.on('data', part => {
        buf += String(part)
        if (!buf.endsWith('\n')) return
        const request = JSON.parse(buf)
        requests.push(request)
        reply(request, socket)
      })
    })
    server.listen(join(directory, 'test.sock'))
    await once(server, 'listening')
  })
  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(directory, { force: true, recursive: true })
  })

  it.each(['lost', 'mismatched'])('looks up only the signed job on a %s start reply', async mode => {
    reply = (request, socket) => {
      if (request.do === 'start') {
        if (mode === 'lost') socket.destroy()
        else socket.end(JSON.stringify({ ok: true, job: other }))
      } else socket.end(JSON.stringify({ ok: true, state: requests.length === 2 ? 'running' : 'done', what: 'Backup' }))
    }
    expect(await tools()[1]!.execute({ action: 'backup' }, ctx)).toMatchObject({ state: 'done', did: 'Backup' })
    expect(requests).toEqual([{ do: 'start', plan }, { do: 'job', job: plan }, { do: 'job', job: plan }])
  })

  it('leaves a missing job unresolved after a bounded lookup without resubmitting', async () => {
    reply = (_, socket) => socket.destroy()
    await expect(tools()[1]!.execute({ action: 'backup' }, ctx)).rejects.toThrow('"state":"unknown"')
    expect(requests.map(r => r.do)).toEqual(['start', 'job', 'job', 'job'])
  })

  it('stops immediately if polling is cancelled in the middle of a read', async () => {
    const controller = new AbortController()
    reply = (request, socket) => {
      if (request.do === 'start') socket.end(JSON.stringify({ ok: true, job: plan }))
      else controller.abort()
    }
    await expect(tools()[1]!.execute({ action: 'backup' }, { ...ctx, signal: controller.signal })).rejects.toThrow('"state":"unknown"')
    expect(requests.map(r => r.do)).toEqual(['start', 'job'])
  })

  it('rejects mismatched or unstarted approvals without asking for any job or change history', async () => {
    reply = (_, socket) => socket.destroy()
    for (const wrong of [{ sessionId: 'other' }, { runId: 'other' }, { callId: 'other' }, { status: 'approved' }, { toolName: 'other' }, { argsHash: '' }]) {
      await expect(tools({ ...approval, ...wrong })[0]!.execute({ what: 'changes' }, { ...ctx, receiptFor: 'server_change' })).rejects.toThrow('"state":"unknown"')
    }
    expect(requests).toEqual([])
  })
})
