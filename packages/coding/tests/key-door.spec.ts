import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CodingAgent } from '@nyx-os/slots'
import { DoorWorkspace, LocalWorkspace } from '@nyx-os/workspace'
import { startDoorStandin, type DoorStandin } from '../../workspace/tests/support/door-standin.ts'
import { KeyDoor } from '../src/key-door.ts'

const KEY = 'the-real-key-of-the-owner'

describe('the door for the keys of coding agents', () => {
  let folder: string
  let standin: DoorStandin
  let workspace: DoorWorkspace
  let door: KeyDoor
  let provider: Server
  let heard: { method: string, url: string, headers: IncomingHttpHeaders, body: string }[]
  let answer: { status: number, headers: Record<string, string>, parts: string[] }
  const agent = (header: 'authorization' | 'x-api-key' | 'x-goog-api-key' = 'x-api-key'): CodingAgent => ({ id: 'a', name: 'Agent', company: 'A', key: { name: 'K', label: 'K' }, provider: { origin: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`, paths: ['/v1/'], header }, open: () => { throw new Error('unused') } })

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-keys-'))
    mkdirSync(join(folder, 'work'))
    heard = []
    answer = { status: 200, headers: { 'content-type': 'text/event-stream', 'x-request-id': '7', 'set-cookie': 'a=b' }, parts: ['data: 1\n\n', 'data: 2\n\n'] }
    provider = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => { body += String(chunk) })
      req.on('end', () => { heard.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body }); res.writeHead(answer.status, answer.headers); for (const part of answer.parts) res.write(part); if (answer.status !== 299) res.end() })
    })
    await new Promise<void>((done) => { provider.listen(0, '127.0.0.1', done) })
    standin = await startDoorStandin(folder, join(folder, 'work'))
    workspace = new DoorWorkspace({ root: join(folder, 'work'), door: standin.door }, { watches: false })
    await workspace.look()
    door = new KeyDoor(workspace)
  })
  afterEach(async () => {
    door.close()
    await workspace.close()
    standin.close()
    provider.closeAllConnections()
    provider.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('puts the key in the place of the token, on the way to its provider alone', async () => {
    // Another job goes on meanwhile, so the door stays open.
    const other = door.open(agent(), KEY)!
    for (const header of ['x-api-key', 'authorization', 'x-goog-api-key'] as const) {
      const pass = door.open(agent(header), KEY)!
      expect(pass.token).not.toContain(KEY)
      const said = await fetch(`${pass.address}/v1/messages?beta=true&key=${pass.token}`, { method: 'POST', headers: { [header]: header === 'authorization' ? `Bearer ${pass.token}` : pass.token, 'anthropic-version': '1', cookie: 'c=d' }, body: '{"q":1}' })
      expect(said.status).toBe(200)
      expect(await said.text()).toBe('data: 1\n\ndata: 2\n\n')
      expect(said.headers.get('x-request-id')).toBe('7')
      expect(JSON.stringify([...said.headers])).not.toContain(KEY)
      const last = heard.at(-1)!
      expect(last).toMatchObject({ method: 'POST', url: '/v1/messages?beta=true', body: '{"q":1}', headers: { [header]: header === 'authorization' ? `Bearer ${KEY}` : KEY, 'anthropic-version': '1' } })
      expect(JSON.stringify(last)).not.toContain(pass.token)
      expect(last.headers.cookie).toBeUndefined()
      pass.close()
    }
    other.close()
  })

  it('gives nothing without the token, to another place, or after the job', async () => {
    const pass = door.open(agent(), KEY)!
    const ask = async (path: string, token = pass.token): Promise<number> => (await fetch(`${pass.address}${path}`, { headers: { 'x-api-key': token } })).status
    expect(await ask('/v1/models')).toBe(200)
    for (const token of ['', 'nyx_guess', KEY]) expect(await ask('/v1/models', token)).toBe(401)
    for (const path of ['/', '/admin', '/v1/../admin', '//evil.example/v1/models', '/v1']) expect(await ask(path), path).toBe(404)
    // The provider can't send the key on to somebody else.
    answer = { status: 307, headers: { location: 'https://evil.example/v1/' }, parts: [] }
    expect(await ask('/v1/models')).toBe(502)
    const other = door.open(agent(), KEY)!
    pass.close()
    expect(await ask('/v1/models')).toBe(401)
    expect(heard).toHaveLength(2)
    other.close()
    await expect(ask('/v1/models')).rejects.toThrow()
  })

  it('stops what is still on its way when the job is over', async () => {
    // An answer without an end.
    answer = { status: 299, headers: {}, parts: ['it thinks'] }
    const [pass, other] = [door.open(agent(), KEY)!, door.open(agent(), KEY)!]
    const said = await fetch(`${pass.address}/v1/x`, { headers: { 'x-api-key': pass.token } })
    const words = said.text()
    pass.close()
    await expect(words).rejects.toThrow()
    other.close()
  })

  it('says when an agent can only take the key itself, and keeps it back where there is no door', () => {
    const { provider: _none, ...old } = agent()
    expect(door.open(old, KEY)).toBeUndefined()
    expect(door.open(agent(), '')).toBeUndefined()
    expect(() => new KeyDoor(new LocalWorkspace({ root: folder })).open(agent(), KEY)).toThrow('no door for keys')
  })
})
