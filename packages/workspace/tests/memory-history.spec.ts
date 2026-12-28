import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NyxKernel, type Change } from '@nyx-os/kernel'
import { NyxMemoryService } from '@nyx-os/memory'
import { privateGit } from '../src/index.ts'

const OWNER: Change = { by: 'owner' }

// It runs Git often, and that takes a while on a slow machine.
describe('the history of her memory', { timeout: 20_000 }, () => {
  let folder: string
  let kernel: NyxKernel
  let memory: NyxMemoryService
  const home = (): string => join(folder, 'memory')
  const start = async (): Promise<void> => {
    kernel = new NyxKernel()
    memory = await kernel.mount(new NyxMemoryService({ path: join(folder, 'state', 'memory.sqlite'), folder: home(), git: privateGit }))
  }
  const again = async (between: () => void = () => undefined): Promise<void> => { await kernel.shutdown(); between(); await start() }
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: home(), encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim()
  /** Every text that Git still has in any corner of the folder. */
  const allTexts = (): string => {
    const names = git('cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)').split('\n').filter(Boolean).map(line => line.split(' ')[0] ?? '')
    return names.map(name => git('cat-file', '-p', name)).join('\n')
  }
  const known = (): string[] => memory.listRecent().map(item => item.content).sort()

  beforeEach(async () => { folder = mkdtempSync(join(tmpdir(), 'nyx-history-')); await start() })
  afterEach(async () => { vi.unstubAllEnvs(); await kernel.shutdown(); rmSync(folder, { recursive: true, force: true }) })

  it('keeps each change as a step of its own, and says who did it', async () => {
    const { id } = memory.remember({ content: 'Likes tea', category: 'preference' })
    memory.remember({ id, content: 'Likes coffee', category: 'preference' }, OWNER)
    memory.linkEntities('Anna', 'sister of', 'Ben')
    memory.forget(id, OWNER)
    const steps = await memory.steps(0, 10)
    expect(steps.map(({ by, items }) => [by, items.map(({ before, after }) => [before, after])])).toEqual([
      ['owner', [['Likes coffee', '']]], ['nyx', [['', 'Anna sister of Ben']]], ['owner', [['Likes tea', 'Likes coffee']]], ['nyx', [['', 'Likes tea']]],
    ])
    expect(await memory.steps(1, 1)).toMatchObject([{ by: 'nyx' }])
    // A person who looks there finds an ordinary repository, without another place to send it to, and no words in its messages.
    expect(git('status', '--short')).toBe('')
    expect(git('remote')).toBe('')
    expect(git('log', '--format=%an: %s')).toBe('Owner: The owner: forgot one thing\nNyx: Wrote down one thing\nOwner: The owner: changed 2 files\nNyx: Wrote down one thing')
    expect(statSync(join(home(), '.git')).mode & 0o77).toBe(0)
  })

  it('takes one step back, or goes back to how all of it was', async () => {
    const tea = memory.remember({ content: 'Likes tea', category: 'preference', key: 'drink' })
    const promise = memory.addCommitment({ title: 'Send the photos' })
    await memory.settled()
    const [then] = await memory.steps(0, 1)
    const next = memory.supersedeMemory(tea.id, { content: 'Likes coffee', category: 'preference', key: 'drink' }, OWNER)
    memory.completeCommitment(promise.id)
    memory.learned.keep({ rule: 'Short answers.', from: 'said', quote: 'short' })
    const steps = await memory.steps(0, 10)
    const replaced = steps.find(({ items }) => items.some(({ after }) => after.startsWith('Likes coffee')))
    expect(await memory.goBack(replaced!.commit, false, OWNER)).toBe(2)
    expect(memory.listRecent()).toMatchObject([{ id: tea.id, content: 'Likes tea', key: 'drink' }])
    expect(memory.listCommitments('open')).toEqual([])
    // That was a step too, so it can be taken back.
    const [last] = await memory.steps(0, 1)
    await memory.goBack(last!.commit, false, OWNER)
    expect(memory.listRecent()).toMatchObject([{ id: next.id, content: 'Likes coffee', key: 'drink' }])

    await memory.goBack(then!.commit, true, OWNER)
    expect(known()).toEqual(['Likes tea'])
    expect(memory.listCommitments('open')).toMatchObject([{ id: promise.id }])
    expect(memory.learned.always()).toEqual([])
    expect(memory.listGone()).toMatchObject([{ id: next.id }])
    await expect(memory.goBack('--all', true, OWNER)).rejects.toThrow('Look again')
  })

  it('has nothing left of what was deleted for good, and keeps the rest', async () => {
    const { id } = memory.remember({ content: 'Has a bad knee and lives in Hue', category: 'identity' })
    memory.remember({ id, content: 'Lives in Hue', category: 'identity' }, OWNER)
    const other = memory.remember({ content: 'The alarm word is zebrastripe', category: 'knowledge' })
    memory.supersedeMemory(other.id, { content: 'The alarm word is quokkasmile', category: 'knowledge' })
    const { record: rule } = memory.learned.keep({ rule: 'Never mention otters again.', from: 'said', quote: 'x' })
    memory.learned.change(rule.id, { rule: 'Never mention animals.', from: 'said' })
    await memory.settled()
    expect(allTexts()).toMatch(/knee[\s\S]*/)

    await memory.forgetVersion(id, memory.earlier(id)[0]!.n)
    await memory.forgetRule(rule.id, memory.learned.earlier(rule.id)[0]!.n)
    expect(allTexts()).not.toMatch(/knee|otters/)
    expect(allTexts()).toMatch(/zebrastripe/)
    const next = memory.listRecent().find(item => item.content.includes('quokka'))
    memory.forget(next!.id, OWNER)
    await memory.forgetForGood(next!.id)
    expect(allTexts()).not.toMatch(/zebrastripe|quokkasmile|knee|otters/)
    expect(readdirSync(home()).filter(name => name.startsWith('.git'))).toEqual(['.git'])
    // The way back to what is left still works.
    expect((await memory.steps(0, 20)).flatMap(({ items }) => items.map(({ after }) => after))).toContain('Lives in Hue')
    expect(git('status', '--short')).toBe('')

    // The same a month after it was deleted.
    const old = memory.remember({ content: 'Was in Paris in May', category: 'episodic' })
    memory.forget(old.id, OWNER)
    await memory.settled()
    expect(allTexts()).toContain('Paris')
    memory.tidy(Date.now() + 31 * 86_400_000)
    await memory.settled()
    expect(allTexts()).not.toContain('Paris')
  })

  it('has nothing left of what somebody wrote into a file without its lines at the top, and no empty steps', async () => {
    const { id } = memory.remember({ content: 'Likes tea', category: 'preference' })
    memory.remember({ content: 'Rides a bike', category: 'routine' })
    await memory.settled()
    await again(() => { const [name = ''] = readdirSync(join(home(), 'preference')); writeFileSync(join(home(), 'preference', name), 'The alarm word is zebrastripe') })
    expect(await memory.steps(0, 1)).toMatchObject([{ by: 'found', items: [{ id, before: 'Likes tea', after: 'The alarm word is zebrastripe' }] }])
    memory.forget(id, OWNER)
    await memory.forgetForGood(id)
    expect(allTexts()).not.toContain('zebrastripe')
    expect((await memory.steps(0, 10)).map(({ items }) => items.map(({ after }) => after))).toEqual([['Rides a bike']])
  })

  it.each(['the name of the last commit', 'the commits'])('deletes for good also when %s got lost, and begins a new history', async (what) => {
    const { id } = memory.remember({ content: 'The alarm word is zebrastripe', category: 'knowledge' })
    memory.remember({ content: 'Rides a bike', category: 'routine' })
    memory.forget(id, OWNER)
    await memory.settled()
    if (what === 'the commits') for (const name of readdirSync(join(home(), '.git', 'objects')).filter(part => part !== 'pack')) rmSync(join(home(), '.git', 'objects', name), { recursive: true })
    else writeFileSync(join(home(), '.git', 'refs', 'heads', 'main'), '')
    await memory.forgetForGood(id)
    expect(allTexts()).not.toContain('zebrastripe')
    expect(await memory.steps(0, 5)).toMatchObject([{ items: [{ after: 'Rides a bike' }] }])
    expect(readdirSync(home()).filter(name => name.startsWith('.git'))).toEqual(['.git'])
  })

  it('counts only what is different after going back', async () => {
    memory.remember({ content: 'Likes tea', category: 'preference' })
    const [then] = await memory.steps(0, 1)
    memory.learned.keep({ rule: 'Short answers.', from: 'said', quote: 'short' })
    expect(await memory.goBack(then!.commit, true, OWNER)).toBe(1)
    expect(await memory.goBack(then!.commit, true, OWNER)).toBe(0)
  })

  it('finishes a deletion that was cut off', async () => {
    const { id } = memory.remember({ content: 'The alarm word is zebrastripe', category: 'knowledge' })
    memory.forget(id, OWNER)
    await memory.settled()
    const path = process.env.PATH
    vi.stubEnv('PATH', join(folder, 'nothing-here'))
    await expect(memory.forgetForGood(id)).rejects.toThrow('Git history cleanup failed and will resume on startup')
    expect(memory.about()).toMatchObject({ hasHistory: false, why: 'Git isn\'t on this computer.' })
    vi.stubEnv('PATH', path)
    await again()
    await memory.settled()
    expect(allTexts()).not.toContain('zebrastripe')
    expect(memory.about()).toMatchObject({ hasHistory: true, why: '' })
  })

  it('brings in what changed by hand or was cut off, and starts a new one beside a damaged one', async () => {
    const { id } = memory.remember({ content: 'Likes tea', category: 'preference' })
    await again(() => {
      const [name = ''] = readdirSync(join(home(), 'preference'))
      writeFileSync(join(home(), 'preference', name), readFileSync(join(home(), 'preference', name), 'utf8').replace('tea', 'coffee'))
    })
    expect(await memory.steps(0, 1)).toMatchObject([{ by: 'found', items: [{ id, before: 'Likes tea', after: 'Likes coffee' }] }])
    await again(() => { rmSync(join(home(), '.git', 'objects'), { recursive: true }); mkdirSync(join(home(), '.git', 'objects')) })
    expect(await memory.steps(0, 5)).toMatchObject([{ items: [{ after: 'Likes coffee' }] }])
    expect(memory.about().hasHistory).toBe(true)
    // The owner hears where the old one is, and when the name of the last commit is what broke, it is the same.
    expect(memory.about().problems).toMatchObject([{ path: expect.stringContaining('.git-damaged-') }])
    await again(() => { writeFileSync(join(home(), '.git', 'refs', 'heads', 'main'), '') })
    memory.remember({ content: 'Rides a bike', category: 'routine' })
    expect((await memory.steps(0, 5)).flatMap(({ items }) => items.map(({ after }) => after))).toEqual(['Rides a bike', 'Likes coffee'])
  })

  it('purges a first write queued while the repository is still opening', async () => {
    const { id } = memory.remember({ content: 'firstqueuedprivatevalue', category: 'knowledge' })
    memory.remember({ content: 'firstqueuedretainedvalue', category: 'knowledge' })
    memory.forget(id, OWNER)
    await memory.forgetForGood(id)
    expect(allTexts()).not.toContain('firstqueuedprivatevalue')
    expect(allTexts()).toContain('firstqueuedretainedvalue')
  })

  it('works without Git, and says so', async () => {
    await kernel.shutdown()
    rmSync(folder, { recursive: true })
    vi.stubEnv('PATH', join(folder, 'nothing-here'))
    await start()
    const { id } = memory.remember({ content: 'Likes tea', category: 'preference' })
    expect(await memory.steps(0, 5)).toEqual([])
    expect(memory.about()).toMatchObject({ hasHistory: false, why: 'Git isn\'t on this computer.' })
    memory.forget(id, OWNER)
    await memory.forgetForGood(id)
    expect(existsSync(join(home(), '.git'))).toBe(false)
  })

  it('runs no hook and heeds no settings of others, and gives Git none of her keys', async () => {
    const ran = join(folder, 'ran')
    const hook = join(folder, 'hook')
    writeFileSync(hook, `#!/bin/sh\necho "$0" >> ${ran}\n`)
    chmodSync(hook, 0o755)
    // Somebody who can write there tries every way that Git has to start a program.
    const bad = `[core]\n\tfsmonitor = ${hook}\n\thooksPath = ${folder}/hooks\n\tpager = ${hook}\n[filter "x"]\n\tclean = ${hook}\n\tsmudge = ${hook}\n[gc]\n\tauto = 1\n`
    mkdirSync(join(folder, 'hooks'))
    for (const name of ['post-commit', 'reference-transaction', 'post-index-change', 'pre-auto-gc']) for (const place of [join(folder, 'hooks'), join(home(), '.git', 'hooks')]) { mkdirSync(place, { recursive: true }); writeFileSync(join(place, name), readFileSync(hook)); chmodSync(join(place, name), 0o755) }
    writeFileSync(join(folder, 'gitconfig'), bad)
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(folder, 'gitconfig'))
    vi.stubEnv('OPENAI_API_KEY', 'sk-not-for-git')
    // A stand-in for Git writes down what it is given, and then calls the real one.
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    mkdirSync(join(folder, 'bin'))
    writeFileSync(join(folder, 'bin', 'git'), `#!/bin/sh\nenv >> ${folder}/env\nexec ${real} "$@"\n`)
    chmodSync(join(folder, 'bin', 'git'), 0o755)
    vi.stubEnv('PATH', `${join(folder, 'bin')}${delimiter}${process.env.PATH}`)
    await again(() => {
      writeFileSync(join(home(), '.git', 'config'), bad)
      writeFileSync(join(home(), '.gitattributes'), '* filter=x\n')
    })
    memory.remember({ content: 'Likes tea', category: 'preference' })
    memory.tidy()
    expect(await memory.steps(0, 5)).toHaveLength(1)
    expect(existsSync(ran)).toBe(false)
    expect(readFileSync(join(folder, 'env'), 'utf8')).toContain('GIT_DIR=')
    expect(readFileSync(join(folder, 'env'), 'utf8')).not.toContain('sk-not-for-git')
  })
})
