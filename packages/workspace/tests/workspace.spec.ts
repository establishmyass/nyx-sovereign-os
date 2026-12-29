import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { serveWorkspace } from '../src/door/worker.ts'
import { DoorWorkspace, LocalWorkspace, type KeptFile, type Workspace } from '../src/index.ts'
import { startDoorStandin, type DoorStandin } from './support/door-standin.ts'

const all = async (stream: AsyncIterable<Buffer>): Promise<string> => { let out = ''; for await (const part of stream) out += part.toString(); return out }
async function kept(files: AsyncGenerator<KeptFile, number>): Promise<{ names: Record<string, string>, leftOut: number }> {
  const names: Record<string, string> = {}
  for (;;) {
    const next = await files.next()
    if (next.done === true) return { names, leftOut: next.value }
    names[next.value.path] = await all(next.value.content)
  }
}

describe.each(['folder', 'door'])('her workspace as a %s', (kind) => {
  let folder: string
  let root: string
  let workspace: Workspace
  let standin: DoorStandin

  async function openDoor(): Promise<DoorWorkspace> {
    standin = await startDoorStandin(folder, root)
    const opened = new DoorWorkspace({ root, door: standin.door })
    await opened.look()
    return opened
  }

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-ws-'))
    root = join(folder, 'work')
    mkdirSync(root)
    writeFileSync(join(folder, 'secret.txt'), 'outside')
    workspace = kind === 'door' ? await openDoor() : new LocalWorkspace({ root })
  })
  afterEach(async () => {
    await workspace.close()
    if (kind === 'door') standin.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('keeps ordinary Git queries local and declines projects that require external filters', async () => {
    const git = (...args: string[]): void => {
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgSign=false', ...args], { cwd: root })
    }
    git('init', '-q', '-b', 'main')
    writeFileSync(join(root, 'note.txt'), 'one\n')
    git('add', 'note.txt')
    git('commit', '-qm', 'First')
    writeFileSync(join(root, 'note.txt'), 'two\n')
    for (const [op, text] of [['status', 'note.txt'], ['diff', '+two'], ['log', 'First'], ['branch', 'main']] as const) {
      expect(await workspace.run('git_ops', { op })).toMatchObject({ ok: true, output: expect.stringContaining(text) })
    }
    git('config', 'filter.example.clean', 'example-filter')
    for (const op of ['status', 'diff']) {
      expect(await workspace.run('git_ops', { op })).toMatchObject({ ok: false, error: expect.stringContaining('external file filters') })
    }
  })

  it('runs commands, and ends one with everything that it started', async () => {
    expect(await workspace.run('bash_exec', { command: 'echo out; echo err >&2; pwd; exit 3' })).toMatchObject({ ok: false, exitCode: 3, stdout: `out\n${root}\n`, stderr: 'err\n' })
    const mark = join(root, 'late')
    expect(await workspace.run('bash_exec', { command: `(sleep 3; touch ${mark}) & sleep 30`, timeoutMs: 1000 })).toMatchObject({ ok: false, stopped: expect.stringContaining('1 seconds') })
    const stop = new AbortController()
    const running = workspace.run('bash_exec', { command: `sleep 2; touch ${mark}` }, stop.signal).catch(() => 'stopped')
    setTimeout(() => { stop.abort() }, 200)
    await running
    await new Promise(done => setTimeout(done, 2500))
    expect((await workspace.run('fs_list', {}) as { entries: unknown[] }).entries).toEqual([])
    expect(await workspace.run('bash_exec', { command: 'sleep 60 & echo done' })).toMatchObject({ ok: true, stdout: 'done\n', hint: expect.stringContaining('process_manage') })
    const { stdout } = await workspace.run('bash_exec', { command: 'seq 1 100000' }) as { stdout: string }
    expect(stdout).toContain('characters left out')
    expect(stdout).toMatch(/^1\n2\n[\s\S]*100000\n$/)
  }, 15_000)

  it('keeps a program running in the background', async () => {
    const { id } = await workspace.run('process_manage', { op: 'start', command: 'echo ready; sleep 30' }) as { id: string }
    await expect.poll(async () => await workspace.run('process_manage', { op: 'logs', id })).toMatchObject({ stdout: 'ready\n', exitCode: null })
    expect(await workspace.run('process_manage', { op: 'kill', id })).toMatchObject({ killed: true })
    await expect.poll(async () => await workspace.run('process_manage', { op: 'list' })).toMatchObject({ processes: [{ id, exitCode: 137 }] })
  })

  it('supports bash_exec timeoutSeconds, background mode, and spills truncated output to .nyx-jobs', async () => {
    expect(await workspace.run('bash_exec', { command: 'sleep 5', timeoutSeconds: 1 })).toMatchObject({ ok: false, stopped: expect.stringContaining('1 seconds') })
    const small = await workspace.run('bash_exec', { command: 'echo tiny' }) as { stdout: string, outputFile?: string }
    expect(small.stdout).toBe('tiny\n')
    expect(small.outputFile).toBeUndefined()

    const big = await workspace.run('bash_exec', { command: 'seq 1 100000' }) as { stdout: string, outputFile?: string, hint?: string }
    expect(big.stdout).toContain('characters left out')
    expect(big.outputFile).toMatch(/^\.nyx-jobs\/cmd-.*\.log$/)
    expect(big.hint).toContain(big.outputFile ?? '')
    const full = await workspace.run('fs_read', { path: big.outputFile, startLine: 49_998, endLine: 50_002 }) as { content: string }
    expect(full.content).toContain('50000')

    const bg = await workspace.run('bash_exec', { command: 'echo bg-ready; sleep 20', background: true }) as { ok: boolean, running: boolean, id: string, logPath: string }
    expect(bg).toMatchObject({ ok: true, running: true, logPath: expect.stringMatching(/^\.nyx-jobs\/.*\.log$/) })
    await expect.poll(async () => await workspace.run('process_manage', { op: 'logs', id: bg.id })).toMatchObject({ stdout: 'bg-ready\n', exitCode: null })
    await expect.poll(async () => (await workspace.run('fs_read', { path: bg.logPath }) as { content: string }).content).toContain('bg-ready')
    expect(await workspace.run('process_manage', { op: 'kill', id: bg.id })).toMatchObject({ killed: true })

    // Temporary .nyx-jobs logs stay out of workspace backups.
    const { names } = await kept(workspace.keep())
    expect(Object.keys(names).some(name => name.startsWith('.nyx-jobs'))).toBe(false)
  }, 15_000)

  it('writes, changes, finds and reads files', async () => {
    await workspace.run('fs_write', { path: 'a/b.txt', content: 'one $& two' })
    expect(await workspace.run('fs_edit', { path: 'a/b.txt', oldText: 'two', newText: '$& three' })).toMatchObject({ replaced: 1 })
    expect(readFileSync(join(root, 'a/b.txt'), 'utf8')).toBe('one $& $& three')
    await workspace.run('fs_edit', { path: 'a/b.txt', oldText: '$&', newText: '$$', allowMultiple: true })
    expect(await workspace.run('fs_read', { path: 'a/b.txt' })).toMatchObject({ content: '1: one $$ $$ three', path: join(root, 'a/b.txt') })
    expect(await workspace.run('fs_search', { query: 'THREE' })).toMatchObject({ hits: [{ line: 1 }] })
    await expect(workspace.run('fs_edit', { path: 'a/b.txt', oldText: 'nothing', newText: '' })).rejects.toThrow('doesn\'t stand in')
    await expect(workspace.run('fs_read', { path: 'gone.txt' })).rejects.toThrow('ENOENT')
    writeFileSync(join(root, 'rows.csv'), 'name,age\nLan,7\n')
    expect(await workspace.run('data_query', { filePath: 'rows.csv', sql: 'select age from dataset' })).toMatchObject({ rows: [{ age: 7 }] })
    // She can call the table what she likes.
    expect(await workspace.run('data_query', { jsonRows: '[{"n":1},{"n":2}]', sql: 'select sum(n) as all_of_it from (select n from "rows" where n > 1)' })).toMatchObject({ rows: [{ all_of_it: 2 }] })
    expect(await workspace.run('git_ops', { op: 'status' })).toMatchObject({ ok: false })
  })

  it('hands over only what is in it, and never replaces a file', async () => {
    symlinkSync(join(folder, 'secret.txt'), join(root, 'link.txt'))
    writeFileSync(join(root, '.hidden'), 'x')
    expect(await workspace.save('mail', '../../evil.txt', Buffer.from('one'))).toBe('mail/evil.txt')
    expect(await workspace.save('mail', 'evil.txt', Buffer.from('two'))).toBe('mail/2 evil.txt')
    await expect(workspace.save('../mail', 'x', Buffer.from(''))).rejects.toThrow('outside')
    expect((await workspace.take('mail/evil.txt', 100)).content.toString()).toBe('one')
    for (const path of ['link.txt', '../secret.txt', join(folder, 'secret.txt')]) await expect(workspace.take(path, 100), path).rejects.toThrow(/Only files in the workspace|can't be taken from the workspace/)
    await expect(workspace.take('mail/evil.txt', 2)).rejects.toThrow('too large')
    const file = await workspace.open('mail/2 evil.txt')
    expect(file).toMatchObject({ name: '2 evil.txt', size: 3 })
    expect(await all(file?.content as AsyncIterable<Buffer>)).toBe('two')
    for (const path of ['link.txt', '.hidden', '../secret.txt', 'gone', 'mail']) expect(await workspace.open(path), path).toBeUndefined()
    expect((await workspace.list()).map(item => item.path).sort()).toEqual(['mail/2 evil.txt', 'mail/evil.txt'])
  })

  it('gives every file for a backup, with the newest rows of a database', async () => {
    mkdirSync(join(root, 'node_modules'))
    writeFileSync(join(root, 'node_modules', 'x'), 'x')
    writeFileSync(join(root, 'empty'), '')
    writeFileSync(join(root, 'big'), 'x'.repeat(300_000))
    symlinkSync(join(folder, 'secret.txt'), join(root, 'link.txt'))
    const db = new DatabaseSync(join(root, 'own.sqlite'))
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE t(x); INSERT INTO t VALUES (\'newest\')')
    const { names, leftOut } = await kept(workspace.keep())
    db.close()
    expect(Object.keys(names).sort()).toEqual(['big', 'empty', 'own.sqlite'])
    expect(names.big).toHaveLength(300_000)
    expect(names['own.sqlite']).toContain('newest')
    expect(leftOut).toBe(0)
  })

  if (kind === 'folder') {
    it('is never apart from the rest', () => { expect(workspace.isSeparate()).toBe(false) })
    return
  }

  it('is apart only while the container says so, and goes on with a new one only when nothing got worse', async () => {
    expect(workspace.isSeparate()).toBe(true)
    // The container started again. The new one knows no old question.
    standin.servers[0]?.close()
    const next = serveWorkspace(new LocalWorkspace({ root }), 'second')
    standin.servers.push(next)
    rmSync(join(folder, 'inner.sock'), { force: true })
    await new Promise<void>((done) => { next.listen(join(folder, 'inner.sock'), done) })
    standin.status = { ...standin.status, boot: 'second' }
    expect(await workspace.run('bash_exec', { command: 'echo again' })).toMatchObject({ stdout: 'again\n' })
    standin.status = { ...standin.status, boot: 'third', isSeparate: false, problem: 'x' }
    await (workspace as DoorWorkspace).look()
    expect(workspace.isSeparate()).toBe(false)
    await expect(workspace.run('bash_exec', { command: 'echo no' })).rejects.toThrow('doesn\'t answer')
  })

  it('uses a fresh connection per job and never replays a lost response', async () => {
    let connections = 0
    standin.servers[2]?.on('connection', () => { connections++ })
    await workspace.run('fs_list', { path: '.' })
    await workspace.run('fs_list', { path: '.' })
    expect(connections).toBe(2)
    standin.servers[2]?.close()
    const socket = join(standin.door, 'work.sock')
    rmSync(socket, { force: true })
    let submissions = 0
    const lost = createServer((req) => {
      req.on('end', () => { submissions++; req.socket.destroy() })
      req.resume()
    })
    standin.servers[2] = lost
    await new Promise<void>((done) => { lost.listen(socket, done) })
    await expect(workspace.run('fs_write', { path: 'note', content: 'draft' })).rejects.toThrow('result is unknown')
    expect(submissions).toBe(1)
  })

  it('does nothing in here when the container is away, and follows no link to another program', async () => {
    standin.close()
    mkdirSync(standin.door)
    await (workspace as DoorWorkspace).look()
    expect(workspace.isSeparate()).toBe(false)
    await expect(workspace.run('bash_exec', { command: 'touch /tmp/never' })).rejects.toThrow('nothing was done')
    const other = createServer((_req, res) => { res.end('{"result":"wrong program"}') })
    await new Promise<void>((done) => { other.listen(join(folder, 'other.sock'), done) })
    rmSync(join(folder, 'door', 'work.sock'), { force: true })
    symlinkSync(join(folder, 'other.sock'), join(folder, 'door', 'work.sock'))
    await expect(workspace.run('bash_exec', { command: 'x' })).rejects.toThrow('nothing was done')
    other.close()
  })

  it('believes nothing that a container in strange hands says', async () => {
    const say = async (answer: (path: string) => { head?: Record<string, string>, body: Buffer | string }): Promise<DoorWorkspace> => {
      standin.servers[2]?.close()
      rmSync(join(folder, 'door', 'work.sock'), { force: true })
      const evil = createServer((req, res) => { const { head = {}, body } = answer(new URL(req.url ?? '/', 'http://x').pathname); res.writeHead(200, head); res.end(body) })
      standin.servers[2] = evil
      await new Promise<void>((done) => { evil.listen(join(folder, 'door', 'work.sock'), done) })
      return workspace as DoorWorkspace
    }
    const frame = (head: object): Buffer => { const raw = Buffer.from(JSON.stringify(head)); const size = Buffer.alloc(4); size.writeUInt32BE(raw.length); return Buffer.concat([size, raw]) }
    for (const path of ['../../state/auth.sqlite', '/etc/passwd', 'a/../../b', 'a//b', '', 'a\0b', '..\\x']) {
      await expect(kept((await say(() => ({ body: frame({ path, mode: 0o4777, size: 0 }) }))).keep()), path).rejects.toThrow('no file')
    }
    await expect(kept((await say(() => ({ body: frame({ path: 'x', mode: 0, size: 5e9 }) }))).keep())).rejects.toThrow('no file')
    await expect(kept((await say(() => ({ body: frame({ path: 'x', mode: 0, size: 10 }) }))).keep())).rejects.toThrow('broke off')
    await expect((await say(() => ({ body: Buffer.alloc(9_000_000, 'x') }))).run('fs_list', {})).rejects.toThrow('more than fits')
    await expect((await say(() => ({ body: 'x'.repeat(200) }))).take('a', 100)).rejects.toThrow('more than fits')
    expect(await (await say(() => ({ body: JSON.stringify({ files: [{ path: '../x' }, { path: 'ok.txt', size: 'many' }] }) }))).list()).toEqual([{ path: 'ok.txt', size: 0, changedAt: 0 }])
    const file = await (await say(() => ({ head: { 'x-name': encodeURIComponent('../../a\u202Egpj.exe'), 'content-length': '3' }, body: 'abc' }))).open('x')
    expect(file?.name).toBe('.._.._a_gpj.exe')
    file?.content.destroy()
  })
})

describe('her memory, seen from the workspace', () => {
  it('stands behind her tools for it, also through a link', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'nyx-ws-'))
    mkdirSync(join(folder, 'home', 'memory', 'bots', 'scout'), { recursive: true })
    mkdirSync(join(folder, 'work'))
    writeFileSync(join(folder, 'home', 'memory', 'bots', 'scout', 'a.md'), 'for Scout alone')
    symlinkSync(join(folder, 'home', 'memory'), join(folder, 'work', 'link'))
    const workspace = new LocalWorkspace({ root: join(folder, 'work'), hidden: [join(folder, 'home', 'memory')] })
    for (const path of [join(folder, 'home', 'memory', 'bots', 'scout', 'a.md'), 'link/bots/scout/a.md']) {
      await expect(workspace.run('fs_read', { path })).rejects.toThrow('only your memory tools')
      await expect(workspace.run('fs_write', { path, content: 'x' })).rejects.toThrow('only your memory tools')
    }
    expect(await workspace.run('fs_search', { path: folder, query: 'Scout alone' })).toMatchObject({ hits: [] })
    expect(readFileSync(join(folder, 'home', 'memory', 'bots', 'scout', 'a.md'), 'utf8')).toBe('for Scout alone')
    await workspace.close()
    rmSync(folder, { recursive: true, force: true })
  })
})
