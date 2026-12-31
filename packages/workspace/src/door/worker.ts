/**
 * Does the work in the container of her workspace, as the user that her programs run as. It never has more rights than
 * they have, so nothing is lost when one of them takes it over.
 * @module @nyx-os/workspace/door/worker
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { requireSame } from '../change.ts'
import { LocalWorkspace } from '../local.ts'
import { JOBS, type FileChange, type JobName } from '../types.ts'
import { writeFrames } from './frames.ts'

export const MAX_JOB = 20_000_000
const MAX_FILE = 100_000_000

export async function readBody(req: IncomingMessage, most: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > most) throw new Error('This is too large.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export function serveWorkspace(workspace: LocalWorkspace, boot: string): ReturnType<typeof createServer> {
  const answer = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://workspace')
    const value = (name: string): string => url.searchParams.get(name) ?? ''
    const send = (body: unknown): void => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    // The app has seen another container than this one, so what it believes about it may be old.
    if (req.headers['x-nyx-boot'] !== boot) { res.writeHead(409); res.end(); return }
    switch (`${req.method ?? ''} ${url.pathname}`) {
      case 'GET /change/observe': send({ current: workspace.observe(value('path')) }); return
      case 'POST /change/plan':
      case 'POST /change/commit': {
        const name = value('name')
        if (name !== 'fs_edit' && name !== 'fs_write') throw new Error('That job cannot be prepared.')
        const request = JSON.parse((await readBody(req, MAX_JOB)).toString('utf8')) as Record<string, unknown>
        if (url.pathname === '/change/plan') { send(workspace.previewChange(name, request)); return }
        const { args, change } = request as { args: Record<string, unknown>, change: FileChange }
        const stop = new AbortController()
        res.once('close', () => { if (!res.writableFinished) stop.abort() })
        send({ result: await workspace.run(name, args, stop.signal, { previous: [], prepare: actual => requireSame(change, actual) }) })
        return
      }
      case 'POST /job': {
        const name = value('name') as JobName
        if (!JOBS.includes(name)) throw new Error('There is no such job.')
        const args = JSON.parse((await readBody(req, MAX_JOB)).toString('utf8')) as Record<string, unknown>
        const stop = new AbortController()
        res.once('close', () => { if (!res.writableFinished) stop.abort() })
        send({ result: await workspace.run(name, args, stop.signal) })
        return
      }
      case 'POST /save': send({ path: await workspace.save(value('folder'), value('name'), await readBody(req, MAX_FILE)) }); return
      case 'POST /folder': await workspace.makeFolder(value('path')); send({}); return
      case 'GET /list': send({ files: await workspace.list(Number(value('limit')) || 100) }); return
      case 'GET /take': {
        const { name, content } = await workspace.take(value('path'), Number(value('most')) || 0)
        res.writeHead(200, { 'x-name': encodeURIComponent(name), 'content-length': content.length })
        res.end(content)
        return
      }
      case 'GET /open': {
        const file = await workspace.open(value('path'))
        if (file === undefined) { res.writeHead(404); res.end(); return }
        res.writeHead(200, { 'x-name': encodeURIComponent(file.name), 'content-length': file.size })
        await pipeline(file.content, res)
        return
      }
      case 'GET /keep': res.writeHead(200); await pipeline(Readable.from(writeFrames(workspace.keep())), res); return
      default: res.writeHead(404); res.end()
    }
  }
  return createServer((req, res) => {
    answer(req, res).catch((error: unknown) => {
      if (res.headersSent) { res.destroy(); return }
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: (error instanceof Error ? error.message : String(error)).slice(0, 4000) }))
    })
  })
}

if (process.env.NYX_WORKER_SOCKET !== undefined) {
  const { NYX_WORKER_SOCKET: socket, NYX_WORKER_BOOT: boot = '', NYX_WORKER_ROOT: root = '/workspace', ...env } = process.env
  // A mistake in one job must not end the others.
  process.on('uncaughtException', (error) => { console.error(error) })
  process.on('unhandledRejection', (error) => { console.error(error) })
  serveWorkspace(new LocalWorkspace({ root, env }), boot).listen(socket)
}
