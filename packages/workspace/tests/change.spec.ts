import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { changeIntent, changePath, DoorWorkspace, LocalWorkspace, type FileChange, type FileChangeGuard, type Workspace } from '../src/index.ts'
import { startDoorStandin, type DoorStandin } from './support/door-standin.ts'

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')

describe.each(['folder', 'door'])('interrupted file changes via %s', (kind) => {
  let base: string
  let root: string
  let file: string
  let space: Workspace
  let door: DoorStandin | undefined
  let changes: FileChange[]
  let guard: FileChangeGuard
  const append = { path: 'log.txt', oldText: 'HEADER', newText: 'HEADER\nrow' }
  const first = { path: 'log.txt', content: 'HEADER\n' }
  const read = (): string => readFileSync(file, 'utf8')

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), 'nyx-changes-'))
    root = join(base, 'work')
    mkdirSync(root)
    file = join(root, 'log.txt')
    door = kind === 'door' ? await startDoorStandin(base, root) : undefined
    space = door ? new DoorWorkspace({ root, door: door.door }) : new LocalWorkspace({ root })
    changes = []
    guard = { previous: changes, prepare(change) { changes.push(change) } }
  })

  afterEach(async () => {
    await space.close()
    door?.close()
    rmSync(base, { recursive: true, force: true })
  })

  it('compares hashes before replaying a non-idempotent edit, even with an alias for the same path', async () => {
    writeFileSync(file, first.content, { mode: 0o700 })
    await space.run('fs_edit', append, undefined, guard)
    const ino = statSync(file).ino
    expect(changes).toEqual([{ path: 'log.txt', intent: changeIntent('fs_edit', append, 'log.txt'), before: sha(first.content), after: sha('HEADER\nrow\n') }])
    expect(changePath(space.root, './log.txt')).toBe('log.txt')
    expect(await space.inspectChange(changes[0]!)).toBe('applied')
    expect(await space.run('fs_edit', { ...append, path: './log.txt', allowMultiple: false }, undefined, guard))
      .toMatchObject({ ok: true, recovered: true, path: 'log.txt' })
    expect(changes).toHaveLength(1)
    expect(statSync(file).ino).toBe(ino)
    expect(statSync(file).mode & 0o777).toBe(0o700)
    expect(read()).toBe('HEADER\nrow\n')
    // A later ordinary chat can intentionally do the same edit.
    await space.run('fs_edit', append)
    expect(read()).toBe('HEADER\nrow\nrow\n')
  })

  it('recovers even if oldText disappeared and refuses to undo the newer edit by replaying a historical write', async () => {
    await space.run('fs_write', first, undefined, guard)
    const replace = { ...append, newText: 'DONE' }
    await space.run('fs_edit', replace, undefined, guard)
    expect(await space.run('fs_edit', replace, undefined, guard)).toMatchObject({ recovered: true })
    await expect(space.run('fs_write', first, undefined, guard)).rejects.toThrow()
    expect(read()).toBe('DONE\n')
    expect(changes).toHaveLength(2)
    await space.run('fs_edit', { path: first.path, oldText: 'DONE', newText: 'FINAL' }, undefined, guard)
    expect(read()).toBe('FINAL\n')
  })

  it('does not even create parents before the journal commits, then permits the exact untouched job', async () => {
    const args = { path: 'new/result.dat', content: 'ready' }
    const stop = { ...guard, prepare(change: FileChange) { changes.push(change); throw new Error('Interrupted') } }
    await expect(space.run('fs_write', args, undefined, stop)).rejects.toThrow('Interrupted')
    expect(changes[0]?.before).toBeNull()
    expect(await space.inspectChange(changes[0]!)).toBe('untouched')
    expect(existsSync(join(root, 'new'))).toBe(false)
    await expect(space.run('fs_write', { ...args, content: 'different' }, undefined, guard)).rejects.toThrow()
    await space.run('fs_write', args, undefined, guard)
    expect(await space.run('fs_write', args, undefined, guard)).toMatchObject({ recovered: true })
    expect(readFileSync(join(root, args.path), 'utf8')).toBe(args.content)
    expect(changes).toHaveLength(2)
  })

  it('checks the original again if another writer acted during journal preparation', async () => {
    writeFileSync(file, first.content)
    const concurrent = { ...guard, prepare(change: FileChange) { changes.push(change); writeFileSync(file, 'HEADER\nOwner\n') } }
    await expect(space.run('fs_edit', append, undefined, concurrent)).rejects.toThrow()
    expect(await space.inspectChange(changes[0]!)).toBe('unknown')
    await expect(space.run('fs_edit', append, undefined, guard)).rejects.toThrow()
    await expect(space.run('fs_write', { ...first, content: 'other plan' }, undefined, guard)).rejects.toThrow()
    expect(read()).toBe('HEADER\nOwner\n')
    expect(readdirSync(root)).toEqual(['log.txt'])
    expect(changes).toHaveLength(1)
  })

  it('honors cancellation and refuses incomplete guards instead of falling back to a write', async () => {
    const stop = new AbortController()
    await expect(space.run('fs_write', first, stop.signal, { ...guard, prepare(change) { changes.push(change); stop.abort() } })).rejects.toThrow()
    expect(await space.inspectChange(changes[0]!, stop.signal)).toBe('unknown')
    const invalid = { ...changes[0]!, after: 'bad' }
    expect(await space.inspectChange(invalid)).toBe('unknown')
    await expect(space.run('fs_write', first, undefined, { ...guard, previous: [invalid] })).rejects.toThrow()
    await expect(space.run('fs_write', first, undefined, { ...guard, prepare: async () => {} })).rejects.toThrow('synchronous')
    expect(existsSync(file)).toBe(false)
  })

  it('rejects a workspace root redirected to another directory during preparation', async () => {
    await expect(space.run('fs_write', first, undefined, { ...guard, prepare(change) {
      changes.push(change)
      renameSync(root, join(base, 'old'))
      symlinkSync(base, root)
    } })).rejects.toThrow()
    expect(await space.inspectChange(changes[0]!)).toBe('unknown')
    expect(existsSync(join(base, 'log.txt'))).toBe(false)
  })

  it('does not escape the workspace, read reserved files or follow links in either phase', async () => {
    const outside = join(base, 'outside')
    writeFileSync(outside, 'keep')
    symlinkSync(base, join(root, 'dir'))
    linkSync(outside, join(root, 'hard'))
    for (const path of ['../outside', 'dir/outside', 'hard', 'auth.sqlite', '.master.key']) {
      await expect(space.run('fs_write', { ...first, path }, undefined, guard)).rejects.toThrow()
    }
    expect(changes).toHaveLength(0)
    await expect(space.run('fs_write', first, undefined, { ...guard, prepare(change) {
      changes.push(change)
      symlinkSync(outside, file)
    } })).rejects.toThrow()
    expect(await space.inspectChange(changes[0]!)).toBe('unknown')
    expect(readFileSync(outside, 'utf8')).toBe('keep')
  })

  if (kind === 'door') it('never downgrades a guarded call if the worker cannot plan it or returns another intent', async () => {
    const socket = join(door!.door, 'work.sock')
    door!.servers[2]?.close()
    rmSync(socket, { force: true })
    const seen: string[] = []
    const worker = createServer((req, res) => {
      seen.push(new URL(req.url ?? '/', 'http://workspace').pathname)
      res.writeHead(seen.length === 1 ? 404 : 200)
      res.end(JSON.stringify({ path: first.path, before: null, intent: sha('wrong'), after: sha(first.content) }))
    })
    door!.servers[2] = worker
    await new Promise<void>((done) => { worker.listen(socket, done) })
    for (let count = 0; count < 2; count++) await expect(space.run('fs_write', first, undefined, guard)).rejects.toThrow()
    expect(seen).toEqual(['/change/plan', '/change/plan'])
    expect(changes).toHaveLength(0)
    expect(existsSync(file)).toBe(false)
  })
})
