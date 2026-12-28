import { execFileSync, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createServer as listenPlain, type AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NoWallsError, WalledWorkspace, whyNotFolder, type AllowedFolder, type FileChange, type WallOptions } from '../src/index.ts'
import { isThisComputer } from '../src/walls/net.ts'
import { wallsAround } from '../src/walls/bwrap.ts'

const canBuild = ((): boolean => { try { execFileSync('bwrap', ['--ro-bind', '/', '/', '--unshare-user', '--unshare-net', '--proc', '/proc', 'true'], { stdio: 'ignore' }); return true } catch { return false } })()

it('recognizes local addresses regardless of their IPv6 spelling', () => {
  const details = { internal: false, mac: '', netmask: '', cidr: null }
  const interfaces = { eth0: [
    { ...details, family: 'IPv4' as const, address: '192.0.2.4' },
    { ...details, family: 'IPv6' as const, address: '2001:db8::2', scopeid: 0 },
  ] }
  expect(isThisComputer('::ffff:192.0.2.4', interfaces)).toBe(true)
  expect(isThisComputer('2001:db8:0:0:0:0:0:2', interfaces)).toBe(true)
  expect(isThisComputer('192.0.2.5', interfaces)).toBe(false)
})

describe('which folder her programs may have', () => {
  let folder: string
  let home: string
  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'nyx-folders-')))
    home = join(folder, 'data', 'home')
    for (const path of [join(home, 'workspace'), join(folder, 'work', '.config')]) mkdirSync(path, { recursive: true })
  })
  afterEach(() => { rmSync(folder, { recursive: true, force: true }) })

  it('is no workspace with her memory, her program or the owner\'s whole home in it', () => {
    const asWorkspace = (path: string): string | undefined => whyNotFolder(path, home, { isWorkspace: true })
    expect(asWorkspace(join(folder, 'work'))).toBeUndefined()
    // On a server without a container it lies beside her memory.
    expect(asWorkspace(join(home, 'workspace'))).toBeUndefined()
    for (const path of [homedir(), '/', join(homedir(), '..')]) expect(asWorkspace(path), path).toContain('inside your home folder to keep personal files private')
    for (const path of [home, join(folder, 'data')]) expect(asWorkspace(path), path).toContain('memory and keys')
    expect(asWorkspace(join(import.meta.dirname, '../../..'))).toContain('Nyx program')
    expect(asWorkspace(join(folder, 'nothing'))).toContain('no such folder')
  })

  it('is none with the settings and keys of other programs, and not her own data', () => {
    expect(whyNotFolder(join(folder, 'work'), home)).toBeUndefined()
    symlinkSync(home, join(folder, 'link'))
    for (const path of ['Documents', homedir(), '/', '/home', '/tmp', '/etc/ssl', '/usr/share', '/run', join(folder, 'work', '.config'), home, join(home, 'workspace'), folder, join(folder, 'link'), join(folder, 'nothing')]) expect(whyNotFolder(path, home), path).toBeTruthy()
  })
})

it('tells the program that builds the walls every key where nobody else reads it', () => {
  const { args, input } = wallsAround('bwrap', { folder: '/w', own: ['/w'], run: '/r' }, { command: 'plugin', args: ['--fast'], env: { HUB_KEY: 'a-key', LD_PRELOAD: '/w/evil.so' } })
  expect(args.join(' ')).toMatch(/^--args 3 -- .* plugin --fast$/)
  expect(args.join(' ')).not.toMatch(/a-key|evil/)
  expect(input.split('\0')).toEqual(expect.arrayContaining(['--clearenv', '--unshare-net', 'a-key', '/w/evil.so']))
})

// On GitHub they have to stand, so that nobody is told of walls that were never tried.
describe.skipIf(!canBuild && process.env.NYX_NEEDS_WALLS === undefined)('the walls around her programs', () => {
  let base: string
  let work: string
  let home: string
  let papers: string
  let folders: AllowedFolder[]
  let app: Server
  let site: Server
  let workspace: WalledWorkspace | undefined
  const open = async (more: Partial<WallOptions> = {}): Promise<WalledWorkspace> => {
    // One address of this computer stands for a site on the internet.
    const isBlocked = (ip: string): boolean => ip !== '127.0.0.9'
    return workspace = await WalledWorkspace.open({ root: work, homeDir: home, folders: () => folders, isBlocked, ...more })
  }
  const run = async (command: string): Promise<{ ok: boolean, stdout: string, stderr: string }> => await workspace!.run('bash_exec', { command, timeoutMs: 20_000 }) as { ok: boolean, stdout: string, stderr: string }
  const says = async (command: string): Promise<string> => { const { stdout, stderr } = await run(command); return `${stdout}${stderr}`.trim() }
  const portOf = (server: Server): number => (server.address() as AddressInfo).port

  beforeEach(async () => {
    workspace = undefined
    base = realpathSync(mkdtempSync(join(tmpdir(), 'nyx-walls-spec-')))
    ;[work, home, papers] = [join(base, 'work'), join(base, 'home'), join(base, 'papers')]
    for (const path of [work, join(home, 'state'), papers]) mkdirSync(path, { recursive: true })
    writeFileSync(join(home, 'settings.json'), '{"key":"of the owner"}')
    writeFileSync(join(home, 'state', 'auth.sqlite'), 'sign-in')
    writeFileSync(join(papers, 'tax.txt'), 'a paper of the owner')
    folders = []
    ;[app, site] = [createServer((_req, res) => { res.end('Nyx herself') }), createServer((req, res) => { res.end(`a site: ${req.method} ${req.url} at ${req.headers.host}`) })]
    await Promise.all([new Promise<void>((done) => { app.listen(0, '127.0.0.1', done) }), new Promise<void>((done) => { site.listen(0, '127.0.0.9', done) })])
  })
  afterEach(async () => {
    await workspace?.close()
    for (const server of [app, site]) { server.closeAllConnections(); server.close() }
    rmSync(base, { recursive: true, force: true })
  })

  it('guards interrupted edits across the isolated workspace boundary', async () => {
    const space = await open()
    const changes: FileChange[] = []
    const guard = { previous: changes, prepare(change: FileChange) { changes.push(change) } }
    const args = { path: 'log.txt', oldText: 'HEADER', newText: 'HEADER\nrow' }
    const file = join(work, args.path)
    writeFileSync(file, 'HEADER\n')
    await space.run('fs_edit', args, undefined, guard)
    expect(await space.inspectChange(changes[0]!)).toBe('applied')
    expect(await space.run('fs_edit', args, undefined, guard)).toMatchObject({ recovered: true })
    expect(readFileSync(file, 'utf8')).toBe('HEADER\nrow\n')
    writeFileSync(file, 'HEADER\nowner\n')
    await expect(space.run('fs_edit', args, undefined, guard)).rejects.toThrow()
    expect(readFileSync(file, 'utf8')).toBe('HEADER\nowner\n')
  })

  it('hide her memory, her keys, her sign-in, the owner\'s files and every other program', async () => {
    await open()
    expect(workspace?.isSeparate()).toBe(true)
    expect(workspace?.describe()).toEqual({ kind: 'walls', problem: '' })
    for (const path of [join(home, 'settings.json'), join(home, 'state', 'auth.sqlite'), join(papers, 'tax.txt'), '/etc/shadow', '/run/user', '/var/log', '/sys/class']) expect(await says(`ls ${path}`), path).toMatch(/No such file/)
    // Only what her programs install lies there.
    expect(await says(`ls -A ${home}`)).toBe('programs')
    expect(await says('ps -e | wc -l')).toMatch(/^\d{1,2}$/)
    expect(await says('env')).not.toMatch(/NYX_HOME|NYX_AUTH|SSH_AUTH_SOCK|DBUS/)
    // The tools for files work behind them too, and no link leads out.
    symlinkSync(join(home, 'settings.json'), join(work, 'link'))
    await expect(workspace?.run('fs_read', { path: 'link' })).rejects.toThrow()
    await expect(workspace?.run('fs_read', { path: join(papers, 'tax.txt') })).rejects.toThrow('no such file')
    await run(`echo '{}' > ${join(home, 'settings.json')}`)
    expect(readFileSync(join(home, 'settings.json'), 'utf8')).toContain('of the owner')
    expect((await run('unshare -Ur true')).ok).toBe(false)
  })

  it('lead to the internet, and neither to Nyx herself nor into the owner\'s network', async () => {
    await open({ ownHosts: () => ['nyx.example'] })
    const [own, there] = [portOf(app), portOf(site)]
    const through = '--proxy http://127.0.0.1:3128 --noproxy ""'
    expect(await says(`curl -s ${through} 'http://127.0.0.9:${there}/a?b=1'`)).toBe(`a site: GET /a?b=1 at 127.0.0.9:${there}`)
    expect(await says(`curl -s -p ${through} http://127.0.0.9:${there}/`)).toContain('a site: GET /')
    expect((await run(`curl -s -m 3 http://127.0.0.1:${own}/`)).ok).toBe(false)
    for (const host of [`127.0.0.1:${own}`, `localhost:${own}`, `[::1]:${own}`, '192.168.1.1', '169.254.169.254', 'nyx.example', 'www.nyx.example']) {
      expect(await says(`curl -gs -m 3 ${through} 'http://${host}/'`), host).toContain('can\'t be reached')
      expect(await says(`curl -gs -m 3 -p -o /dev/null -w '%{http_connect}' ${through} 'http://${host}/'`), host).toBe('403')
    }
    // An answer that is none ends only itself, and not the app in which the proxy runs.
    const odd = listenPlain((line) => { line.on('error', () => undefined).once('data', () => { line.end('HTTP/1.1 000 Odd\r\ncontent-length: 1\r\n\r\nx') }) })
    await new Promise<void>((done) => { odd.listen(0, '127.0.0.9', done) })
    expect(await says(`curl -s -m 5 -o /dev/null -w '%{http_code}' ${through} http://127.0.0.9:${(odd.address() as AddressInfo).port}/`)).toBe('502')
    odd.close()
    // Programs on the inner computer still reach each other.
    await workspace?.run('process_manage', { op: 'start', command: `"${process.execPath}" -e "require('http').createServer((q,s)=>s.end('mine')).listen(8123)"` })
    await vi.waitFor(async () => { expect(await says('curl -s http://localhost:8123/')).toBe('mine') }, 5000)
  })

  it('show a folder that the owner allowed, to read or to change, and nothing that took its place', async () => {
    folders = [{ path: papers, mayChange: false }]
    await open()
    expect(await says(`cat ${papers}/tax.txt`)).toBe('a paper of the owner')
    expect((await run(`echo x > ${papers}/tax.txt`)).ok).toBe(false)
    folders = [{ path: papers, mayChange: true }]
    await workspace?.rebuild()
    expect((await run(`echo changed > ${papers}/tax.txt`)).ok).toBe(true)
    expect(readFileSync(join(papers, 'tax.txt'), 'utf8')).toBe('changed\n')
    // A program could put a link there, and wait for the next start.
    renameSync(papers, `${papers}-before`)
    symlinkSync(join(home, 'state'), papers)
    await workspace?.rebuild()
    expect(await says(`ls ${papers}`)).toMatch(/No such file/)
    expect(await says('echo here')).toBe('here')
  })

  it('give the program of a plugin a folder of its own, and none of hers', async () => {
    await open()
    writeFileSync(join(work, 'note.txt'), 'hers')
    const heard = async (name: string, command: string, args: string[], env: Record<string, string> = {}): Promise<string> => {
      const program = await workspace!.startProgram({ name, command, args, env })
      let said = ''
      for (const stream of [program.stdout, program.stderr]) stream.on('data', (chunk: Buffer) => { said += chunk.toString() })
      await program.ended
      return said.trim()
    }
    const own = join(home, 'programs', 'plugins', 'one')
    const paths = [join(work, 'note.txt'), join(home, 'settings.json'), join(own, 'own.txt')]
    const look = ['-e', `const fs=require('fs');const t=p=>{try{return fs.readFileSync(p,'utf8')}catch(e){return e.code}};console.log(process.env.HUB_KEY,process.cwd(),...${JSON.stringify(paths)}.map(t));fs.writeFileSync('own.txt','mine')`]
    expect(await heard('one', process.execPath, look, { HUB_KEY: 'a-key' })).toBe(`a-key ${own} ENOENT ENOENT ENOENT`)
    expect(await heard('one', process.execPath, look)).toBe(`undefined ${own} ENOENT ENOENT mine`)
    expect(await heard('two', process.execPath, look)).toContain('ENOENT ENOENT ENOENT')
    expect(await heard('three', 'no-such-program', [])).toContain('spawn no-such-program ENOENT')
    await workspace?.forgetProgram('one')
    expect(existsSync(own)).toBe(false)
  })

  it('leave an address in there that leads to the app, as long as it wants that', async () => {
    await open()
    const answers = createServer((req, res) => { res.end(`the app heard ${req.headers['x-key'] ?? 'nothing'}`) })
    const inside = workspace!.serveInside((line) => { answers.emit('connection', line) })
    await vi.waitFor(async () => { expect(await says(`curl -s -m 5 -H 'x-key: token' ${inside?.address}/`)).toBe('the app heard token') }, 10_000)
    const many = await says(`for i in 1 2 3 4 5 6 7 8 9 10; do curl -s -m 8 -H "x-key: $i" ${inside?.address}/ & done; wait`)
    expect(many.match(/the app heard/g)).toHaveLength(10)
    inside?.close()
    expect((await run(`curl -s -m 2 ${inside?.address}/`)).ok).toBe(false)
  }, 30_000)

  it('bring along what a plugin kept before there were walls, and let Git take a commit', async () => {
    const before = join(home, 'state', 'plugins', 'notes')
    mkdirSync(before, { recursive: true })
    writeFileSync(join(before, 'memory.json'), 'kept for years')
    // Use the distribution Git for this identity check. Host wrappers in /usr/local
    // can override the identity from the isolated /etc/gitconfig on every commit.
    if (existsSync('/usr/bin/git')) {
      const tools = join(home, 'programs', 'hers', '.local', 'bin')
      mkdirSync(tools, { recursive: true })
      symlinkSync('/usr/bin/git', join(tools, 'git'))
    }
    await open()
    const program = await workspace!.startProgram({ name: 'notes', command: 'cat', args: ['memory.json'], env: {}, folder: before })
    let said = ''
    program.stdout.on('data', (chunk: Buffer) => { said += chunk.toString() })
    await program.ended
    expect(said).toBe('kept for years')
    expect(readFileSync(join(before, 'memory.json'), 'utf8')).toBe('kept for years')
    await run('git init -q site && echo one > site/index.js')
    expect(await workspace?.run('git_ops', { op: 'commit', cwd: 'site', message: 'First', files: ['index.js'] })).toMatchObject({ ok: true })
    expect(await says('git -C site log --format=%an')).toBe('Nyx')
  })

  it('say it when her folder is gone, and the app goes on', async () => {
    await open()
    renameSync(work, `${work}-away`)
    await workspace?.look()
    expect(workspace?.isSeparate()).toBe(false)
    expect(workspace?.describe().problem).toContain('The workspace folder isn\'t where it was')
    // Another one in its place isn't the one behind the walls.
    mkdirSync(work)
    await workspace?.look()
    expect(workspace?.isSeparate()).toBe(false)
    rmSync(work, { recursive: true })
    renameSync(`${work}-away`, work)
    await workspace?.look()
    expect(workspace?.isSeparate()).toBe(true)
  })

  it('stand again when what works behind them ended', async () => {
    await open()
    const worker = (workspace as unknown as { worker: ChildProcess }).worker
    worker.kill('SIGKILL')
    await vi.waitFor(() => { expect(workspace?.isSeparate()).toBe(true); expect((workspace as unknown as { worker?: ChildProcess }).worker).not.toBe(worker) }, { timeout: 10_000 })
    await vi.waitFor(async () => { expect(await says('echo back')).toBe('back') }, { timeout: 10_000, interval: 200 })
  }, 20_000)

  it('count for nothing when they don\'t hold, or when they can\'t be built', async () => {
    // A way to the internet that also leads to this computer.
    await expect(open({ isBlocked: () => false })).rejects.toThrow('they could reach')
    await expect(open({ bwrap: join(base, 'no-bwrap') })).rejects.toThrow(NoWallsError)
    const broken = join(base, 'bwrap')
    writeFileSync(broken, '#!/bin/sh\necho "bwrap: setting up uid map: Permission denied" >&2\nexit 1\n', { mode: 0o755 })
    await expect(open({ bwrap: broken })).rejects.toThrow('Bubblewrap can\'t build walls here: bwrap: setting up uid map: Permission denied')
    await expect(open({ root: join(base, 'gone') })).rejects.toThrow('no such folder')
    // Nothing stays of walls that never stood, and neither of those of a program that was cut off.
    const { pid = 0 } = spawnSync(process.execPath, ['-e', ''])
    const left = mkdtempSync(join(tmpdir(), `nyx-walls-${pid}-`))
    await open()
    expect(existsSync(left)).toBe(false)
    expect(readdirSync(tmpdir()).filter(name => name.startsWith(`nyx-walls-${process.pid}-`))).toHaveLength(1)
  })
})
