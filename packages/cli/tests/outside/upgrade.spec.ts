/**
 * The owner's data through a change of version, and back again. It needs the program of the other version:
 *
 *   NYX_OLD_BIN=/path/to/main/packages/cli/dist/bin.js pnpm exec vitest run packages/cli/tests/outside/upgrade.spec.ts
 *
 * GitHub runs it for every change, with `main` as the other version.
 */
import { cpSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BIN, Outside, allWords, command, use, until, type Json, type Reply } from './support/nyx.ts'

const OLD = process.env.NYX_OLD_BIN ?? ''

describe.skipIf(OLD === '')('from the other version to this one, and back', () => {
  let nyx: Outside
  beforeEach(() => { nyx = new Outside() })
  afterEach(async () => { await nyx.end() })
  const inOrder = (...replies: Reply[]): void => { let next = 0; nyx.answer = () => replies[next++] }
  const startAs = async (bin: string): Promise<void> => { await nyx.stop(); nyx.bin = bin; await nyx.start() }

  /** An owner's first week with her, as far as it leaves something behind. */
  async function live(): Promise<void> {
    nyx.answer = () => ({ content: 'The blue bike.' })
    await nyx.talk('Which bike did we choose?')
    await nyx.post('/api/memories/save', { content: 'The owner rides a blue bike.', category: 'knowledge' })
    await nyx.post('/api/learned/save', { rule: 'Never book anything before 10 in the morning.' })
    await nyx.post('/api/crew/playbook', { name: 'Weekly review', description: 'When the owner wants to look back at a week', words: ['review'], steps: '1. Ask what went well.' })
    await nyx.post('/api/crew/helper', { name: 'Coach', job: 'You help with habits.', budget: 1, reach: 'all', role: 'companion' })
    await nyx.post('/api/plans/save', { title: 'Plants', prompt: 'Say what to water', when: { kind: 'days', time: '18:00', days: [1, 3] }, timeZone: 'UTC' })
    await nyx.post('/api/nyx/daily-limit', { usd: 7 })
    await nyx.post('/api/nyx/policy', { id: 'sharing', choice: 'deny' })
    await nyx.post('/api/nyx/key', { name: 'TAVILY_API_KEY', value: 'tvly-key-of-the-owner-1234' })
    inOrder(use('artifact_publish', { title: 'Trip to Rome', kind: 'markdown-report', content: '# Rome\n\nBring good shoes.' }), use('fs_write', { path: 'notes.md', content: 'Buy paint.' }), { content: 'Saved.' })
    await nyx.talk('Make a page', { sessionId: 'rome' })
  }

  /** What an owner looks for first after an update. */
  async function look(): Promise<Json> {
    const [sessions, memories, learned, crew, plans, library, state, approvals] = await Promise.all(['/api/sessions', '/api/memories', '/api/learned', '/api/crew', '/api/plans', '/api/library', '/api/nyx', '/api/approvals'].map(path => nyx.get(path))) as [Json, Json, Json, Json, Json, Json, Json, Json]
    const page = (library.items as Json[]).find(item => item.title === 'Trip to Rome')
    return {
      chats: (sessions.sessions as Json[]).map(({ id, title }) => ({ id, title })).sort((a, b) => String(a.id).localeCompare(String(b.id))),
      messages: (await nyx.messages()).map(message => message.content),
      memories: (memories.memories as Json[]).map(item => item.content).sort(),
      rules: (learned.rules as Json[]).map(item => item.rule),
      skills: (crew.playbooks as Json[]).map(({ name, description, steps }) => ({ name, description, steps })),
      helpers: (crew.helpers as Json[]).map(({ name, job, budget }) => ({ name, job, budget })),
      plans: (plans.plans as Json[]).map(({ title, prompt, when, enabled }) => ({ title, prompt, when, enabled })),
      page: await (await nyx.call(`/api/library/view?id=${String(page?.id)}`)).text(),
      limit: state.dailyLimitUsd ?? state.budget ?? null,
      waiting: (approvals.pending as Json[]).map(item => item.detail),
      file: nyx.file('notes.md'),
    }
  }

  it('keeps everything, on the way there and on the way back', async () => {
    await startAs(OLD)
    await live()
    const before = await look()
    expect(before).toMatchObject({ messages: ['Which bike did we choose?', 'The blue bike.'], rules: ['Never book anything before 10 in the morning.'], file: 'Buy paint.' })
    expect(before.page).toContain('Bring good shoes.')

    // A 4.x server has no per-bot access checks for a 5.x library. Model the supported downgrade:
    // the prior executable takes an encrypted copy before migration, then restores its own snapshot.
    const legacy = nyx.run('version').out.startsWith('Nyx OS v4.')
    const snapshot = join(nyx.folder, 'before-upgrade.nyxbak')
    const oldWork = join(nyx.folder, 'before-upgrade-work')
    if (legacy) {
      await nyx.stop()
      const backup = nyx.run('backup', '--out', snapshot, '--passphrase', 'local test recovery key')
      expect(backup.code, backup.out).toBe(0)
      // This fixture uses an external workspace volume, which the VPS snapshots separately.
      cpSync(nyx.work, oldWork, { recursive: true })
    }

    await startAs(BIN)
    expect(await look()).toEqual(before)
    nyx.answer = () => ({ content: 'With the new one.' })
    expect(await nyx.talk('And now?')).toBe('With the new one.')
    expect(allWords(nyx.requests.at(-1)!)).toContain('The blue bike.')
    await nyx.post('/api/memories/save', { content: 'The owner has a new helmet.', category: 'knowledge' })

    if (legacy) {
      await nyx.stop()
      const upgraded = nyx.home
      writeFileSync(join(nyx.work, 'private-after-upgrade.txt'), 'Never expose this to an older server.')
      const current = nyx
      nyx = new Outside()
      try {
        nyx.bin = OLD
        cpSync(oldWork, nyx.work, { recursive: true })
        const restore = nyx.run('restore', snapshot, '--passphrase', 'local test recovery key')
        expect(restore.code, restore.out).toBe(0)
        await nyx.start()
        expect(await look()).toEqual(before)
        expect(nyx.file('private-after-upgrade.txt')).toBeUndefined()
        nyx.answer = () => ({ content: 'With the old one.' })
        expect(await nyx.talk('Still there?')).toBe('With the old one.')
        expect(allWords(nyx.requests.at(-1)!)).toContain('The blue bike.')
        expect(allWords(nyx.requests.at(-1)!)).not.toContain('With the new one.')
      } finally {
        await nyx.end()
        nyx = current
      }

      // A later recovery of the upgraded installation keeps all new messages, memory and files.
      expect(nyx.home).toBe(upgraded)
      await startAs(BIN)
      expect(nyx.file('private-after-upgrade.txt')).toBe('Never expose this to an older server.')
    } else {
      // Preserve the direct backwards-compatibility check for format-compatible versions.
      await startAs(OLD)
    }
    const back = await look()
    expect(back).toEqual({ ...before, messages: [...before.messages, 'And now?', 'With the new one.'], memories: [...before.memories, 'The owner has a new helmet.'].sort() })
    if (!legacy) {
      nyx.answer = () => ({ content: 'With the old one.' })
      expect(await nyx.talk('Still there?')).toBe('With the old one.')
    }
  }, 60_000)

  it('goes on as goals with what the other version called projects, and shows it there what came out', async () => {
    // The other version would begin with it at once, and this is about one that it has only planned.
    nyx.env = { NYX_GOALS_EVERY_MS: '100', NYX_MISSION_AUTOPILOT_MS: '0' }
    await startAs(OLD)
    const activityBefore = await nyx.get('/api/activity')
    const hasLegacyMissions = Array.isArray(activityBefore.missions)
    if (hasLegacyMissions) {
      inOrder(use('mission_create', { title: 'Garden', objective: 'Plant the roses', steps: [{ title: 'Buy roses', verification: 'They are here' }, { title: 'Dig' }] }), { content: 'Made.' })
      await nyx.talk('Start the garden')
      const [project] = (await nyx.get('/api/activity')).missions as Json[]
      if (project === undefined) throw new Error(`The old version made no project: ${nyx.said}`)

      nyx.answer = request => allWords(request).includes('[Goal check]') ? { content: 'MET: they stand in the garden' } : request.messages.some(message => message.role === 'tool') ? { content: 'Ok.' } : use('goal_update', { state: 'done', text: 'The roses are planted.' })
      await startAs(BIN)
      await until('it is done', async () => ((await nyx.get('/api/activity')).goals as Json[]).length === 0)
      const turn = nyx.requests.map(allWords).find(words => words.includes('[Goal] "Garden"'))
      expect(turn).toContain('Plant the roses')
      expect(turn).toContain('- [ ] Buy roses (done when: They are here)')

      await startAs(OLD)
      expect((await nyx.get('/api/activity')).missions).toEqual([])
      inOrder(use('mission_list', {}), { content: 'All planted.' })
      await nyx.talk('And the garden?')
      expect(allWords(nyx.requests.at(-1)!)).toContain('The roses are planted.')
      return
    }

    // Both versions already use goals: start a goal on OLD, finish it on BIN, and verify OLD sees it done.
    nyx.env = { NYX_GOALS_EVERY_MS: '0' }
    await startAs(OLD)
    inOrder(use('goal_start', { title: 'Garden', wish: 'Plant the roses' }), { content: 'Started.' })
    await nyx.talk('Start the garden')
    const [goal] = (await nyx.get('/api/activity')).goals as Json[]
    if (goal === undefined) throw new Error(`The old version made no goal: ${nyx.said}`)

    nyx.env = { NYX_GOALS_EVERY_MS: '100' }
    nyx.answer = request => allWords(request).includes('[Goal check]') ? { content: 'MET: they stand in the garden' } : request.messages.some(message => message.role === 'tool') ? { content: 'Ok.' } : use('goal_update', { state: 'done', text: 'The roses are planted.' })
    await startAs(BIN)
    await until('it is done', async () => ((await nyx.get('/api/activity')).goals as Json[]).length === 0)
    const turn = nyx.requests.map(allWords).find(words => words.includes('[Goal] "Garden"'))
    expect(turn).toContain('Plant the roses')

    await startAs(OLD)
    expect((await nyx.get('/api/activity')).goals).toEqual([])
  }, 60_000)

  it('brings back what was changed on either side', async () => {
    const memories = async (): Promise<Json[]> => (await nyx.get('/api/memories')).memories as Json[]
    const skills = async (): Promise<Json[]> => ((await nyx.get('/api/crew')).playbooks as Json[]).filter(({ id }) => id === 'baking')
    await startAs(OLD)
    await nyx.post('/api/memories/save', { content: 'Bread is in the left drawer.', category: 'knowledge' })
    await nyx.post('/api/memories/save', { content: 'Salt is in the right drawer.', category: 'knowledge' })
    await nyx.post('/api/crew/playbook', { name: 'Baking', description: 'For bread', words: ['bread'], steps: 'Wait two hours.' })
    const [skill] = await skills()
    const hasLegacyWords = Array.isArray(skill?.words)

    await startAs(BIN)
    const bread = (await memories()).find(item => String(item.content).startsWith('Bread'))
    await nyx.post('/api/memories/save', { id: bread?.id, content: 'Bread is on the shelf.', category: 'knowledge' })
    await nyx.post('/api/crew/playbook', { id: skill?.id, name: 'Baking', description: 'For bread', steps: 'Wait three hours.' })

    await startAs(OLD)
    expect((await memories()).map(item => item.content).sort()).toEqual(['Bread is on the shelf.', 'Salt is in the right drawer.'])
    await nyx.post('/api/memories/forget', { id: (await memories()).find(item => String(item.content).startsWith('Salt'))?.id })
    // The words of the old version stay with it when the old version still exposes trigger words.
    expect(await skills()).toMatchObject([hasLegacyWords ? { steps: 'Wait three hours.', words: ['bread'] } : { steps: 'Wait three hours.' }])
    await nyx.post('/api/crew/playbook', { id: skill?.id, name: 'Baking', description: 'For bread', words: ['bread'], steps: 'Wait four hours.' })
    await nyx.post('/api/memories/forget', { id: bread?.id })

    await startAs(BIN)
    // Also the one that this version never touched.
    const all = (await nyx.get('/api/versions/gone?kind=memory')).gone as Json[]
    expect(all.map(item => item.text).sort()).toEqual(['Bread is on the shelf.', 'Salt is in the right drawer.'])
    const lost = all.find(item => item.id === bread?.id)
    expect(lost).toMatchObject({ text: 'Bread is on the shelf.' })
    await nyx.post('/api/versions/back', { kind: 'memory', id: lost?.id, n: lost?.n })
    const [first] = (await nyx.get(`/api/versions?kind=memory&id=${String(bread?.id)}`)).earlier as Json[]
    expect(first).toMatchObject({ text: 'Bread is in the left drawer.' })
    const before = (await nyx.get(`/api/versions?kind=skill&id=${String(skill?.id)}`)).earlier as Json[]
    expect(before.map(item => String(item.text).split('\n').at(-1))).toEqual(['Wait three hours.', 'Wait two hours.'])
    await nyx.post('/api/versions/back', { kind: 'skill', id: skill?.id, n: before[0]?.n })
    expect(await skills()).toMatchObject([{ steps: 'Wait three hours.' }])
  }, 60_000)

  it('takes over a question that still waits, and asks no second time', async () => {
    await startAs(OLD)
    inOrder(command('echo yes >> yes.txt'), { content: 'Done.' })
    const { runId } = await nyx.send('Go')
    const question = await nyx.waitsFor(runId)
    await startAs(BIN)
    expect(await nyx.waitsFor(runId)).toMatchObject({ code: question.code, detail: question.detail })
    await nyx.decide(question.code, 'approve')
    expect((await nyx.over(runId)).status).toBe('done')
    expect(nyx.linesIn('yes.txt')).toBe(1)
  }, 30_000)

  it('goes on with an answer that the update cut off', async () => {
    await startAs(OLD)
    nyx.answer = () => ({ content: 'A long answer, word for word, that takes its time.', chunkSize: 4, chunkDelayMs: 50 })
    const { runId } = await nyx.send('Explain')
    await until('she is speaking', async () => (await nyx.runOf(runId)).status === 'running')
    nyx.answer = () => ({ content: 'The whole answer.' })
    await startAs(BIN)
    expect((await nyx.over(runId)).status).toBe('done')
    expect((await nyx.messages()).map(message => message.content)).toEqual(['Explain', 'The whole answer.'])
  }, 30_000)

  it('brings back a backup of the other version', async () => {
    await startAs(OLD)
    await live()
    const before = await look()
    await nyx.stop()
    const file = join(nyx.folder, 'copy.nyxbak')
    expect(nyx.run('backup', '--out', file, '--passphrase', 'a long passphrase').code).toBe(0)
    nyx.home = join(nyx.folder, 'other-server')
    nyx.bin = BIN
    expect(nyx.run('restore', file, '--passphrase', 'a long passphrase').code).toBe(0)
    await nyx.start()
    expect(await look()).toEqual(before)
  }, 60_000)
})
