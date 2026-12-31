/** The offline socket accepts only foreground shell work. The app mounts its directory read-only. */
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceJobs } from '../jobs.ts'
import { MAX_JOB, readBody } from './worker.ts'

export function serveOffline(root: string): ReturnType<typeof createServer> {
  const run = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST' || new URL(req.url ?? '/', 'http://offline').pathname !== '/offline') { res.writeHead(404); res.end(); return }
    // The runtime enforces network=none and drops NET_ADMIN. Reject a misconfigured deployment.
    if (Object.values(networkInterfaces()).flat().some(address => !address?.internal)) {
      throw new Error('The offline worker has an external interface. Check the deployment.')
    }
    const stop = new AbortController()
    res.once('close', () => { if (!res.writableFinished) stop.abort() })
    const args = JSON.parse((await readBody(req, MAX_JOB)).toString('utf8')) as Record<string, unknown>
    if (args.background === true || args.network === true) throw new Error('Expected an offline foreground command.')
    const home = await mkdtemp(join(tmpdir(), 'nyx-job-'))
    try {
      const jobs = new WorkspaceJobs({ root, env: {
        HOME: home, TMPDIR: home, USER: 'nyx', LOGNAME: 'nyx', LANG: 'C.UTF-8', TZ: process.env.TZ ?? 'UTC',
        PATH: '/usr/local/bin:/usr/bin:/bin', SHELL: '/bin/bash', TERM: 'dumb', PYTHONUNBUFFERED: '1',
      } })
      stop.signal.throwIfAborted()
      const result = await jobs.run('bash_exec', args, stop.signal)
      res.end(JSON.stringify({ result }))
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }
  return createServer((req, res) => {
    void run(req, res).catch((error: unknown) => {
      if (res.headersSent) { res.destroy(); return }
      res.writeHead(400)
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'Offline command failed.' }))
    })
  })
}
