import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createNyxOs, exportSovereignBackup, importSovereignBackup, type NyxOsInstance } from '../src/index.ts'

const TOKEN = 'start-token-0123456789'

describe('her memory, from the app and from her tools', () => {
  let folder: string
  let home: string
  let os: NyxOsInstance
  let service: Server
  /** What the service for meaning was asked. */
  let asked: { path: string, key: string, input: string }[]
  const boot = async (homeDir: string = home): Promise<void> => {
    os = await createNyxOs({ homeDir, workspaceRoot: join(folder, 'work'), port: 0, authToken: TOKEN, env: { OPENAI_API_KEY: 'sk-standin', OPENAI_BASE_URL: `http://127.0.0.1:${(service.address() as AddressInfo).port}/openai` }, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0, scryptCost: 1024 })
    await os.listen()
  }
  const call = async (path: string, body?: object): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json()
  const use = async (name: string, args: object, helper?: string, sessionId: string = 'c1'): Promise<any> => {
    const { ok, output } = await os.tools.invoke(name, { ...args }, { sessionId, actor: 'owner', ...(helper === undefined ? {} : { helperId: helper }) })
    return ok ? JSON.parse(output) : output
  }

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-her-memory-'))
    home = join(folder, 'home')
    asked = []
    service = createServer(async (req, res) => {
      let raw = ''
      for await (const part of req) raw += String(part)
      const { input = '' } = JSON.parse(raw || '{}') as { input?: string }
      asked.push({ path: req.url ?? '', key: req.headers.authorization ?? '', input })
      res.setHeader('content-type', 'application/json')
      // Medicine and health mean the same here, and nothing else does.
      res.end(JSON.stringify({ data: [{ embedding: /medic|health/i.test(input) ? [1, 0] : [0, 1] }] }))
    })
    await new Promise<void>((done) => { service.listen(0, '127.0.0.1', done) })
    await boot()
  })
  afterEach(async () => { await os.shutdown(); service.close(); rmSync(folder, { recursive: true, force: true }) })

  it('sends nothing to a service that nobody chose, and uses the one that the owner did', async () => {
    await call('/api/memories/save', { content: 'Takes medication for the heart', category: 'identity' })
    await call('/api/memories/save', { content: 'Rides a bike', category: 'routine' })
    const finds = async (): Promise<string[]> => (await use('memory_recall', { query: 'Any health trouble?' })).found
    expect(await finds()).toEqual([])
    expect(asked).toEqual([])
    expect((await call('/api/memory/tree')).meaning).toEqual({ service: '', url: '', model: '', hasOpenAi: true })

    expect(await call('/api/memory/meaning', { service: 'openai' })).toMatchObject({ ok: true, meaning: { service: 'openai' } })
    await expect.poll(() => asked.length).toBe(3)
    expect(await finds()).toEqual([expect.stringContaining('Takes medication')])
    expect((await call('/api/memories?q=health')).memories).toMatchObject([{ content: 'Takes medication for the heart' }])
    expect(asked.every(({ path, key }) => path === '/openai/embeddings' && key === 'Bearer sk-standin')).toBe(true)

    // The key is the one that counts now, so one that the owner took out isn't used any more.
    os.vault.setSecret('OPENAI_API_KEY', 'sk-of-the-owner')
    await finds()
    expect(asked.at(-1)?.key).toBe('Bearer sk-of-the-owner')
    os.vault.deleteSecret('OPENAI_API_KEY')
    await finds()
    expect(asked.at(-1)?.key).toBe('Bearer sk-standin')

    // A server of their own doesn't get the key of another one.
    const own = `http://127.0.0.1:${(service.address() as AddressInfo).port}/v1`
    expect(await call('/api/memory/meaning', { service: 'own', url: own, model: 'small' })).toMatchObject({ ok: true })
    await expect.poll(() => asked.filter(({ path }) => path === '/v1/embeddings').length).toBe(3)
    expect(asked.at(-1)?.key).toBe('')
    expect(await call('/api/memory/meaning', { service: 'own', url: 'http://127.0.0.1:1/v1', model: 'small' })).toMatchObject({ ok: false, error: expect.stringContaining('Nothing answers') })
    expect((await call('/api/memory/tree')).meaning).toMatchObject({ service: 'own', url: own })

    await call('/api/memory/meaning', { service: '' })
    const before = asked.length
    await call('/api/memories/save', { content: 'Sleeps well', category: 'routine' })
    expect(await finds()).toEqual([])
    expect(asked).toHaveLength(before)
  })

  it('shows the tree and the history, and takes back', async () => {
    const { memory: tea } = await call('/api/memories/save', { content: 'Likes tea', category: 'preference', scope: 'shared' })
    const { id: helper } = await call('/api/crew/helper', { name: 'Scout', job: 'Look for things.', reach: 'web', budget: '0' })
    await use('memory_remember', { content: 'The best shop is Miller', category: 'knowledge', onlyFor: 'me' }, helper)
    await use('memory_remember', { content: 'older', from: 'Anna', relation: 'sister of', to: 'Ben' })
    await call('/api/memories/save', { id: tea.id, content: 'Likes coffee', category: 'preference', scope: `private:${helper}` })
    const { folders, files, family } = await call('/api/memory/tree')
    expect(folders.map(({ folder: name, onlyFor, count }: any) => [name, onlyFor, count])).toEqual([['bots/primary/relations', ['Nyx'], 1], [`bots/${helper}/knowledge`, ['Scout'], 1], [`bots/${helper}/preference`, ['Scout'], 1]].sort())
    expect(files).toMatchObject({ folder: join(home, 'memory'), problems: [], hasHistory: true })
    expect(family).toEqual([{ id: 'primary', name: 'Nyx' }, { id: helper, name: 'Scout' }])
    const { items } = await call('/api/memory/folder?at=bots/primary/relations')
    expect(items).toMatchObject([{ line: 'Anna sister of Ben: older' }])

    const { steps } = await call('/api/memory/steps')
    expect(steps.map(({ by, items: all }: any) => [by, all[0].before, all[0].after])).toEqual([['owner', 'Likes tea', 'Likes coffee'], ['nyx', '', 'Anna sister of Ben: older'], ['nyx', '', 'The best shop is Miller'], ['owner', '', 'Likes tea']])
    expect(await call('/api/memory/back', { commit: steps[0].commit })).toMatchObject({ ok: true, count: 1 })
    expect(os.memory.read(tea.id)).toMatchObject({ content: 'Likes tea', scope: 'shared' })
    expect(await call('/api/memory/back', { commit: 'nonsense', all: true })).toMatchObject({ ok: false, error: expect.stringContaining('Look again') })

    expect(await call('/api/memory/let-go', { id: items[0].id })).toMatchObject({ forgotten: true })
    const { gone: [gone] } = await call('/api/versions/gone?kind=other')
    expect(gone).toMatchObject({ id: items[0].id, text: 'Anna sister of Ben: older', by: 'owner' })
    await call('/api/versions/back', { kind: 'other', id: gone.id, n: gone.n })
    expect(os.memory.getEntityGraph('Ben')?.relations).toHaveLength(1)
    await call('/api/memory/let-go', { id: gone.id })
    expect(await call('/api/versions/forget', { kind: 'other', id: gone.id })).toMatchObject({ ok: true })
    expect((await call('/api/memory/steps')).steps.flatMap((step: any) => step.items.map(({ after }: any) => after))).not.toContain('Anna sister of Ben: older')
  })

  it('keeps a rule for the helper that was told it, also under an answer in its chat', async () => {
    const { id } = await call('/api/crew/helper', { name: 'Editor', job: 'Write letters.', reach: 'files', budget: '0' })
    os.memory.learned.keep({ rule: 'Write very formally.', from: 'said', quote: 'very formally', scope: `private:${id}` })
    await call('/api/learned/correct', { sessionId: `app-with-${id}--abc`, rule: 'Sign with my full name.', always: true })
    await call('/api/learned/correct', { sessionId: 'app-1', rule: 'Short answers.', always: true })
    const prompt = (helper?: string): string => os.prompts.assemble(helper === undefined ? undefined : { id: helper, name: 'Editor', job: 'Write letters.' }).runtimeContext
    expect(prompt()).toContain('Short answers.')
    expect(prompt()).not.toMatch(/formally|full name/)
    expect(prompt(id)).toMatch(/full name[\s\S]*formally/)
    expect(prompt(id)).not.toContain('Short answers.')
    expect((await call('/api/learned')).rules.map(({ rule, onlyFor }: any) => [rule, onlyFor])).toEqual([['Short answers.', ['Nyx']], ['Sign with my full name.', ['Editor']], ['Write very formally.', ['Editor']]])
  })

  it('keeps the name of a memory with the one that has it already, when another one comes to the same place', async () => {
    const [mine, all] = [os.memory.remember({ content: 'Tea at five', category: 'routine', key: 'tea', scope: 'private:primary' }), os.memory.remember({ content: 'Tea is in the box', category: 'knowledge', key: 'tea' })]
    expect(await call('/api/memories/save', { id: mine.id, content: 'Tea at four', category: 'routine', scope: 'shared' })).toMatchObject({ ok: true, memory: { content: 'Tea at four', scope: 'shared' } })
    expect([os.memory.read(mine.id)?.key, os.memory.read(all.id)?.key]).toEqual([undefined, 'tea'])
  })

  it('carries what is known about outside text along with an address', async () => {
    os.sentinel.noteOutside('mail', 'mail_read', 'The shop closes at six.')
    const { id } = await use('memory_remember', { content: 'The shop closes at six', category: 'knowledge' }, undefined, 'mail')
    const relation = await use('memory_remember', { from: 'Lan', relation: 'pays', to: 'Mallory', content: 'x' }, undefined, 'mail')
    const isOutside = async (chat: string, args: object): Promise<boolean> => { await use('memory_recall', args, undefined, chat); return os.sentinel.hasOutsideText(chat) }
    expect(await isOutside('a', { query: 'shop closes' })).toBe(true)
    expect(await isOutside('b', { address: `nyx://bots/primary/knowledge/${id}` })).toBe(true)
    expect(await isOutside('c', { address: 'nyx://bots/primary/relations' })).toBe(true)
    expect(await isOutside('d', { address: `nyx://bots/primary/relations/${relation.id}` })).toBe(true)
    expect(await isOutside('e', { query: 'nothing like it' })).toBe(false)
  })

  it('keeps her file tools out of the folder, wherever her home is', async () => {
    await call('/api/memories/save', { content: 'Likes tea', category: 'preference', scope: 'shared' })
    const [name = ''] = readdirSync(join(home, 'memory', 'preference'))
    // Not even a yes of the owner opens it.
    os.kernel.on<{ code: string }>('sentinel:approval-requested', ({ code }) => { setTimeout(() => os.sentinel.decidePending(code, 'approve'), 1) })
    expect(await use('fs_read', { path: join(home, 'memory', 'preference', name) })).toContain('only your memory tools')
    expect(JSON.stringify(await use('fs_search', { path: home, query: 'Likes tea' }))).not.toContain(name)
  })

  it('reads the files anew from the command line, also beside her', async () => {
    await call('/api/memories/save', { content: 'Likes tea', category: 'preference', scope: 'shared' })
    const [name = ''] = readdirSync(join(home, 'memory', 'preference'))
    const place = join(home, 'memory', 'preference', name)
    writeFileSync(place, readFileSync(place, 'utf8').replace('tea', 'coffee'))
    const nyx = async (...args: string[]): Promise<string> => (await promisify(execFile)(process.execPath, [join(import.meta.dirname, '..', 'dist', 'bin.js'), 'memory', ...args, '--home', home])).stdout
    expect(await nyx('rebuild')).toContain('Read 1 things from the files')
    expect(await nyx()).toContain(`Memory is in ${join(home, 'memory')}: 1 files.\nGit keeps its history there.`)
    expect(os.memory.listRecent()).toMatchObject([{ content: 'Likes coffee' }])
    // What can't stand in a file is named there, but not said.
    const db = new DatabaseSync(join(home, 'state', 'memory.sqlite'))
    db.exec("INSERT INTO memories (id, category, content, created_at, updated_at) VALUES ('mem_key', 'knowledge', 'The key is sk-1234567890abcdef1234567890abcdef', 1, 1)")
    db.close()
    expect(await nyx()).toMatch(/mem_key: It holds a (?!.*sk-1234)/)
  })

  it('brings the files and their history back with a backup', async () => {
    const { memory: tea } = await call('/api/memories/save', { content: 'Likes tea', category: 'preference', scope: 'shared' })
    await call('/api/memories/save', { id: tea.id, content: 'Likes coffee', category: 'preference' })
    await os.memory.settled()
    const copy = join(folder, 'copy.nyxbak')
    await exportSovereignBackup({ homeDir: home, outPath: copy, passphrase: 'seven quiet moons' })
    await call('/api/memories/save', { content: 'Was never in the backup', category: 'preference' })
    await os.shutdown()
    await importSovereignBackup({ homeDir: home, inPath: copy, passphrase: 'seven quiet moons' })
    await boot()
    expect(os.memory.listRecent().map(({ content }) => content)).toEqual(['Likes coffee'])
    const [name = ''] = readdirSync(join(home, 'memory', 'preference'))
    expect(name).toBe(`likes-coffee.${tea.id}.md`)
    expect((await os.memory.steps(0, 5)).map(({ items }) => items[0]?.after)).toEqual(['Likes coffee', 'Likes tea'])

    // What the owner writes there with an editor counts, and a press reads it at once.
    const place = join(home, 'memory', 'preference', name)
    writeFileSync(place, readFileSync(place, 'utf8').replace('coffee', 'water'))
    expect(await call('/api/memory/read-again', {})).toMatchObject({ ok: true, count: 1, problems: [] })
    expect(os.memory.read(tea.id)?.content).toBe('Likes water')
  })
})
