import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it } from 'vitest'
import { KEPT_MS, VersionLog, atOnce } from '../src/index.ts'

interface Note { readonly text: string }

describe('what something was before', () => {
  let db: DatabaseSync
  let log: VersionLog<Note>
  /** What stands there now, as the owner of the log would keep it. */
  let there: Map<string, Note>
  const change = (item: string, text: string | undefined, by: 'owner' | 'nyx' | 'tidying' = 'nyx', now?: number): void => {
    const after = text === undefined ? undefined : { text }
    log.note(item, there.get(item), after, { by, chat: 'c1' }, now)
    if (after === undefined) there.delete(item)
    else there.set(item, after)
  }
  const texts = (item: string): (string | undefined)[] => log.of(item).map(version => version.state?.text)

  beforeEach(() => {
    db = new DatabaseSync(':memory:')
    log = new VersionLog(db, 'note')
    there = new Map()
  })

  it('keeps every state with who made it, and notes nothing when nothing changed', () => {
    change('a', 'one', 'owner')
    change('a', 'two')
    change('a', 'two')
    expect(log.of('a')).toMatchObject([{ by: 'nyx', chat: 'c1', state: { text: 'two' } }, { by: 'owner', state: { text: 'one' } }])
    expect(log.need('a', log.of('a')[1]!.n)).toEqual({ text: 'one' })
    expect(() => log.need('a', 99)).toThrow('This version is gone.')
    expect(() => log.need('b', log.of('a')[1]!.n)).toThrow('This version is gone.')
  })

  it('takes a state for the same whatever order its parts come in', () => {
    const wide = new VersionLog<{ readonly a: number, readonly b: number }>(db, 'wide')
    wide.note('x', undefined, { a: 1, b: 2 }, { by: 'owner' })
    wide.note('x', { b: 2, a: 1 }, { b: 3, a: 1 }, { by: 'nyx' })
    expect(wide.of('x').map(version => version.by)).toEqual(['nyx', 'owner'])
  })

  it('finds what somebody changed without it, before the next change covers that', () => {
    // From a time before there were versions.
    there.set('old', { text: 'from before' })
    change('old', 'new')
    expect(log.of('old')).toMatchObject([{ by: 'nyx', state: { text: 'new' } }, { by: 'found', state: { text: 'from before' } }])
    there.set('old', { text: 'by hand' })
    change('old', undefined, 'owner')
    expect(texts('old')).toEqual([undefined, 'by hand', 'new', 'from before'])
    expect(log.gone()).toMatchObject([{ id: 'old', by: 'owner', last: { text: 'by hand' } }])
  })

  it('lets her take back only what she did since the owner\'s last change', () => {
    change('a', 'one', 'owner')
    change('a', 'two')
    change('a', 'three')
    const [, two, one] = log.of('a').map(version => version.n)
    expect([one, two].map(n => log.isHersToTakeBack('a', n!, there.get('a')))).toEqual([true, true])
    change('a', 'four', 'owner')
    change('a', 'five')
    expect([one, two].map(n => log.isHersToTakeBack('a', n!, there.get('a')))).toEqual([false, false])
    expect(log.isHersToTakeBack('a', log.of('a')[0]!.n, there.get('a'))).toBe(false)
    expect(log.isHersToTakeBack('a', log.of('a')[1]!.n, there.get('a'))).toBe(true)
    // By hand, a moment ago, so no version says so yet.
    there.set('a', { text: 'by hand' })
    expect(log.isHersToTakeBack('a', log.of('a')[1]!.n, there.get('a'))).toBe(false)
    expect(log.earlier('a', there.get('a')).map(version => version.state?.text)).toEqual(['five', 'four', 'three', 'two', 'one'])
    there.set('a', { text: 'five' })
    expect(log.earlier('a', there.get('a')).map(version => version.state?.text)).toEqual(['four', 'three', 'two', 'one'])
    // What was deleted, only the owner brings back.
    change('a', undefined)
    expect(log.isHersToTakeBack('a', log.of('a')[1]!.n, there.get('a'))).toBe(false)
  })

  it('leaves nothing of a text after 30 days, or at once when the owner wants that', () => {
    const day = 86_400_000
    change('a', 'secret a', 'owner', 0)
    change('a', undefined, 'owner', day)
    change('b', 'secret b', 'owner', 0)
    change('b', undefined, 'owner', 20 * day)
    change('c', 'stays', 'owner', 0)
    expect(log.tidy(day + KEPT_MS)).toEqual([])
    expect(log.tidy(day + KEPT_MS + 1)).toEqual(['a'])
    expect(log.gone().map(item => item.id)).toEqual(['b'])
    log.empty('b')
    expect(log.gone()).toEqual([])
    const all = JSON.stringify(db.prepare('SELECT * FROM versions').all())
    expect(all).not.toContain('secret')
    expect(all).toContain('stays')
    // The same name again begins a new story.
    change('a', 'back again', 'owner')
    expect(texts('a')).toEqual(['back again', undefined])
    expect(log.tidy(400 * day)).toEqual([])
  })

  it('keeps the last hundred texts of one thing', () => {
    change('other', 'other')
    for (let i = 0; i < 105; i += 1) change('a', `text ${i}`)
    log.tidy()
    expect(texts('a')).toHaveLength(100)
    expect(texts('a').at(-1)).toBe('text 5')
    expect(JSON.stringify(db.prepare('SELECT state FROM versions').all())).not.toContain('text 4"')
    expect(texts('other')).toEqual(['other'])
  })

  it('catches up with what another version of Nyx did, once', () => {
    change('gone', 'one')
    change('changed', 'two')
    change('back', 'three')
    change('back', undefined, 'owner')
    there.delete('gone')
    there.set('changed', { text: 'two and a half' })
    there.set('back', { text: 'three' })
    there.set('new', { text: 'four' })
    const last = (): unknown[] => ['gone', 'changed', 'back', 'new'].map(item => [log.of(item)[0]?.by, log.of(item)[0]?.at, log.of(item)[0]?.state?.text])
    log.catchUp(() => there, 5)
    expect(last()).toEqual([['found', 5, undefined], ['found', 5, 'two and a half'], ['found', 5, 'three'], ['found', 5, 'four']])
    expect(log.gone()).toMatchObject([{ id: 'gone', by: 'found', last: { text: 'one' } }])
    log.catchUp(() => there, 6)
    expect(last().flat()).not.toContain(6)
  })

  it('starts beside another program that is just writing, when it missed nothing', () => {
    const folder = mkdtempSync(join(tmpdir(), 'nyx-log-'))
    const [one, two] = [new DatabaseSync(join(folder, 'a.sqlite')), new DatabaseSync(join(folder, 'a.sqlite'))]
    try {
      one.exec('PRAGMA journal_mode = WAL')
      new VersionLog<Note>(one, 'note').note('a', undefined, { text: 'one' }, { by: 'owner' })
      one.exec('BEGIN IMMEDIATE')
      const second = new VersionLog<Note>(two, 'note')
      second.catchUp(() => new Map([['a', { text: 'one' }]]))
      one.exec('COMMIT')
      // What came in between counts too, because it looks again once the file is its own.
      let looks = 0
      second.catchUp(() => {
        looks += 1
        if (looks === 2) return new Map([['a', { text: 'one' }]])
        return new Map()
      })
      expect(second.gone()).toEqual([])
    } finally {
      one.close()
      two.close()
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('lets go of the words of one version, and never of what counts now', () => {
    for (const text of ['private', 'other', 'private', 'now']) change('a', text)
    log.emptySome('a', state => state.text !== 'other')
    expect(texts('a')).toEqual(['now', 'other'])
    expect(JSON.stringify(db.prepare('SELECT * FROM versions').all())).not.toContain('private')
  })

  it('removes every matching copy beyond the visible version limit before a tidy', () => {
    change('a', 'older private text')
    for (let i = 0; i < 110; i += 1) change('a', `revision ${i}`)
    change('a', 'older private text')
    change('a', 'now')
    log.emptySome('a', state => state.text === 'older private text')
    expect(db.prepare("SELECT n FROM versions WHERE state LIKE '%private%'").all()).toEqual([])
    expect(texts('a')[0]).toBe('now')
  })

  it('keeps apart what shares a file, and lets nobody rewrite it', () => {
    const others = new VersionLog<Note>(db, 'other')
    change('a', 'one')
    others.note('a', undefined, { text: 'else' }, { by: 'owner' })
    others.empty('a')
    expect(texts('a')).toEqual(['one'])
    expect(() => db.exec("UPDATE versions SET state = '{\"text\":\"forged\"}'")).toThrow('A version stays as it was.')
    expect(() => db.exec("UPDATE versions SET by = 'owner', state = ''")).toThrow('A version stays as it was.')
    expect(() => db.exec('DELETE FROM versions')).toThrow('A version stays as it was.')
  })

  it('says what she changed lately, without what is deleted now', () => {
    change('a', 'one')
    change('b', 'two')
    change('b', undefined, 'owner')
    change('c', 'three', 'owner')
    change('a', 'four')
    expect(log.hers(5).map(({ id, state, before }) => [id, state?.text, before?.state?.text])).toEqual([['a', 'four', 'one']])
    change('d', 'five')
    expect(log.hers(5).map(({ id, before }) => [id, before])).toEqual([['d', undefined], ['a', expect.objectContaining({ by: 'nyx' })]])
    expect(log.hers(1)).toHaveLength(1)
    change('a', 'six', 'owner')
    expect(log.hers(5).map(({ id }) => id)).toEqual(['d'])
  })

  it('does all of a change or nothing', () => {
    db.exec('CREATE TABLE things (text TEXT)')
    expect(() => atOnce(db, () => {
      db.exec("INSERT INTO things VALUES ('x')")
      atOnce(db, () => { change('a', 'one') })
      throw new Error('The power went.')
    })).toThrow('The power went.')
    expect(db.prepare('SELECT * FROM things').all()).toEqual([])
    expect(log.of('a')).toEqual([])
  })
})
