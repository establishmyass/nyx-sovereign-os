import { mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createServer as listenPlain, connect, type AddressInfo, type Server as PlainServer } from 'node:net'
import { join } from 'node:path'
import { Inward } from '../../src/door/inward.ts'
import { serveProgram } from '../../src/door/programs.ts'
import { serveWorkspace } from '../../src/door/worker.ts'
import { LocalWorkspace, type DoorStatus } from '../../src/index.ts'

export interface DoorStandin {
  readonly door: string
  /** Where the container keeps the folders of plugins. */
  readonly plugins: string
  /** The worker, the keeper, and what passes things on to the worker. */
  readonly servers: (Server | PlainServer)[]
  status: DoorStatus
  close(): void
}

/** As the container does it, but as the user of the test: a worker, and in front of it a program that only passes things on. */
export async function startDoorStandin(folder: string, root: string): Promise<DoorStandin> {
  const [door, plugins, inner] = [join(folder, 'door'), join(folder, 'plugins-there'), join(folder, 'inner.sock')]
  mkdirSync(door)
  const inward = new Inward()
  const leadsIn = listenPlain((near) => { inward.take(near) })
  await new Promise<void>((done) => { leadsIn.listen(0, '127.0.0.1', done) })
  const worker = serveWorkspace(new LocalWorkspace({ root }), 'first')
  const keeper = createServer((_req, res) => { res.end(JSON.stringify(standin.status)) }).on('upgrade', (req, line, head) => {
    if (req.url?.startsWith('/inward') === true) inward.offer(line)
    else void serveProgram(line, head, (name) => {
      const own = join(plugins, name)
      mkdirSync(own, { recursive: true })
      return { folder: own, env: { PATH: process.env.PATH ?? '', HOME: own } }
    })
  })
  const front = listenPlain({ allowHalfOpen: true }, (app) => { const way = connect({ path: inner, allowHalfOpen: true }); way.on('error', () => app.destroy()); app.on('error', () => way.destroy()); app.pipe(way).pipe(app) })
  const standin: DoorStandin = {
    door, plugins, servers: [worker, keeper, front, leadsIn],
    status: { isSeparate: true, problem: '', boot: 'first', freeBytes: 1, packages: ['jq'], inward: (leadsIn.address() as AddressInfo).port },
    close() { for (const server of standin.servers) { if ('closeAllConnections' in server) server.closeAllConnections(); server.close() } rmSync(door, { recursive: true, force: true }) },
  }
  for (const [server, path] of [[worker, inner], [keeper, join(door, 'keeper.sock')], [front, join(door, 'work.sock')]] as const) await new Promise<void>((done) => { server.listen(path, done) })
  return standin
}
