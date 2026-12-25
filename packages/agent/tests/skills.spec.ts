import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Change } from '@nyx-os/kernel'
import { SkillStore } from '../src/skills.ts'

const HERS: Change = { by: 'nyx' }
const OWNER: Change = { by: 'owner' }

describe('skills that can be taken back', () => {
  let folder: string
  let skills: SkillStore
  const start = (): void => { skills = new SkillStore({ skillsDir: join(folder, 'skills'), dbPath: join(folder, 'agent.sqlite') }) }
  const file = (slug: string): string => join(folder, 'skills', slug, 'SKILL.md')
  const steps = (): string[] => skills.listSkills().map(skill => skill.stepsMarkdown)

  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-skills-')); start() })
  afterEach(() => { skills.close(); rmSync(folder, { recursive: true, force: true }) })

  it('keeps every version, also of what somebody wrote into the file by hand', () => {
    const { slug } = skills.save(undefined, { name: 'Trip', description: 'For trips', stepsMarkdown: 'first' })
    skills.save(slug, { name: 'Trip', description: 'For trips', stepsMarkdown: 'second' })
    writeFileSync(file(slug), readFileSync(file(slug), 'utf8').replace('second', 'by hand'))
    skills.save(slug, { name: 'Trip', description: 'For trips', stepsMarkdown: 'third' })
    expect(skills.earlier(slug).map(({ by, skill }) => [by, skill.stepsMarkdown])).toEqual([['found', 'by hand'], ['owner', 'second'], ['owner', 'first']])
    skills.bringBack(slug, skills.earlier(slug)[0]!.n, OWNER)
    expect(steps()).toEqual(['by hand'])
    expect(existsSync(`${file(slug)}.new`)).toBe(false)
  })

  it('brings back a deleted one with everything in its folder, and leaves nothing after 30 days', () => {
    const { slug } = skills.save(undefined, { name: 'Taxes', description: 'Once a year', stepsMarkdown: 'Use table.csv' })
    writeFileSync(join(folder, 'skills', slug, 'table.csv'), 'a,b')
    expect(skills.remove(slug)).toBe(true)
    expect(skills.listSkills()).toEqual([])
    expect(skills.readSkill('Taxes')).toBeUndefined()
    expect(skills.listGone()).toMatchObject([{ id: slug, by: 'owner', last: { name: 'Taxes' } }])
    expect(() => { skills.remove('../agent.sqlite') }).not.toThrow()

    skills.bringBack(slug, skills.listGone()[0]!.n, OWNER)
    expect(steps()).toEqual(['Use table.csv'])
    expect(readFileSync(join(folder, 'skills', slug, 'table.csv'), 'utf8')).toBe('a,b')
    expect(() => { skills.forgetForGood(slug) }).toThrow('Delete it first.')

    skills.remove(slug)
    skills.tidy(Date.now() + 29 * 86_400_000)
    expect(skills.listGone()).toHaveLength(1)
    skills.tidy(Date.now() + 31 * 86_400_000)
    expect(skills.listGone()).toEqual([])
    expect(existsSync(join(folder, 'skills', '.deleted', slug))).toBe(false)
    skills.close()
    const db = new DatabaseSync(join(folder, 'agent.sqlite'))
    expect(JSON.stringify([db.prepare('SELECT * FROM versions').all(), db.prepare('SELECT * FROM skill_diffs').all()])).not.toContain('table.csv')
    db.close()
    start()
  })

  it('gives a new one with an old name a story of its own, and doesn\'t let two have one name', () => {
    const { slug } = skills.save(undefined, { name: 'Report', description: 'd', stepsMarkdown: 'old' })
    skills.remove(slug)
    const next = skills.save(undefined, { name: 'Report', description: 'd', stepsMarkdown: 'new' })
    expect(next.slug).not.toBe(slug)
    expect(skills.earlier(next.slug)).toEqual([])
    expect(() => skills.bringBack(slug, skills.listGone()[0]!.n, OWNER)).toThrow('There is a skill "Report" now.')
    expect(steps()).toEqual(['new'])
  })

  it('lets a change of hers wait, and keeps the old words of a skill from before', () => {
    mkdirSync(join(folder, 'skills', 'old'), { recursive: true })
    writeFileSync(file('old'), '---\nname: Old\ndescription: From an older version\ntriggers: ["groceries"]\n---\n\nfirst\n')
    const answer = skills.crystallize({ name: 'Old', description: 'Better words', stepsMarkdown: 'second', actor: 'nyx' })
    expect(answer.status).toBe('diff-pending')
    expect(steps()).toEqual(['first'])
    skills.decideDiff(skills.listPendingDiffs()[0]!.id, 'approve')
    expect(skills.listSkills()).toMatchObject([{ stepsMarkdown: 'second', triggers: ['groceries'] }])
    expect(skills.matchSkillsForMessage('We need groceries').map(skill => skill.slug)).toEqual(['old'])
    expect(skills.earlier('old')).toMatchObject([{ by: 'found', skill: { stepsMarkdown: 'first' } }])
    expect(skills.isHersToTakeBack('old', skills.earlier('old')[0]!.n)).toBe(true)
    skills.save('old', { name: 'Old', description: 'mine', stepsMarkdown: 'third' })
    expect(skills.listSkills()).toMatchObject([{ triggers: ['groceries'] }])
    expect(skills.isHersToTakeBack('old', skills.earlier('old').at(-1)!.n)).toBe(false)
  })

  it('saves a new one of hers at once, and knows when she last offered one by herself', () => {
    expect(skills.crystallize({ name: 'New', description: 'd', stepsMarkdown: 's', actor: 'nyx', chat: 'c1' }).status).toBe('saved')
    expect(skills.lastOffer('look-back')).toEqual({ at: 0, refusedAt: 0 })
    const { id, createdAt } = skills.propose({ name: 'Trains', description: 'd', stepsMarkdown: '1.\n2.', actor: 'look-back', reason: 'Find a train' })
    expect(skills.listPendingDiffs()).toMatchObject([{ name: 'Trains', previousMarkdown: '', reason: 'Find a train' }])
    expect(skills.lastOffer('look-back')).toEqual({ at: createdAt, refusedAt: 0 })
    skills.decideDiff(id, 'reject')
    expect(skills.lastOffer('look-back')).toEqual({ at: createdAt, refusedAt: createdAt })
    expect(skills.listSkills().map(skill => skill.name)).toEqual(['New'])
    // What she did for the owner is no offer.
    skills.crystallize({ name: 'New', description: 'd', stepsMarkdown: 'other', actor: 'nyx' })
    expect(skills.lastOffer('look-back').at).toBe(createdAt)
  })

  it('doesn\'t take one for deleted whose folder is there again', () => {
    const { slug } = skills.save(undefined, { name: 'Copy', description: 'd', stepsMarkdown: 'one' })
    skills.remove(slug)
    mkdirSync(join(folder, 'skills', slug))
    writeFileSync(file(slug), '---\nname: Copy\n---\ntwo')
    expect(skills.listGone()).toEqual([])
    skills.tidy(Date.now() + 40 * 86_400_000)
    expect(steps()).toEqual(['two'])
    skills.remove(slug)
    expect(skills.listGone()).toMatchObject([{ last: { stepsMarkdown: 'two' } }])
  })

  it('finds what an older Nyx deleted, and lets go of its text in time', () => {
    const { slug } = skills.save(undefined, { name: 'Gone', description: 'd', stepsMarkdown: 'private words' }, HERS)
    skills.close()
    rmSync(join(folder, 'skills', slug), { recursive: true })
    start()
    expect(skills.listGone()).toMatchObject([{ id: slug, by: 'found' }])
    skills.bringBack(slug, skills.listGone()[0]!.n, OWNER)
    expect(steps()).toEqual(['private words'])
  })
})
