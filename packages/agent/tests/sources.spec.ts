import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { renderNonPrivatePrompt } from '../src/audience.ts'
import { SourceBook, withoutSources } from '../src/sources.ts'

it('gives each page of a conversation one id, also after a restart', () => {
  const folder = mkdtempSync(join(tmpdir(), 'nyx-sources-'))
  try {
    let book = new SourceBook(join(folder, 'agent.db'))
    expect([book.idOf('a', 'https://one.example/'), book.idOf('a', 'https://two.example/x#part'), book.idOf('b', 'https://two.example/x')]).toEqual(['s1', 's2', 's1'])
    book.close()
    book = new SourceBook(join(folder, 'agent.db'))
    // It is known by the address that led to it too.
    expect([book.idOf('a', 'https://two.example/x'), book.idOf('a', 'https://moved.example/', 'https://one.example/'), book.idOf('a', 'https://three.example/')]).toEqual(['s2', 's1', 's3'])
    book.forget('a')
    expect(book.idOf('a', 'https://three.example/')).toBe('s1')
    book.close()
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

it('puts the real address behind an id, and never one that she or a page made up', () => {
  const book = new SourceBook()
  book.idOf('a', 'https://one.example/a_(b)')
  book.idOf('a', 'https://two.example/')
  expect(book.link('a', 'Green [s1]. Black [s1, s2]. White [s2](https://evil.example/).')).toBe('Green [s1](https://one.example/a_%28b%29). Black [s1](https://one.example/a_%28b%29) [s2](https://two.example/). White [s2](https://two.example/).')
  expect(book.link('a', 'Red [s9](https://evil.example/), blue [s7, s8].')).toBe('Red [s9], blue [s7, s8].')
  expect(book.link('a', 'No [s7], and `list[s1]`\n```\nx[s1]\n```')).toBe('No [s7], and `list[s1]`\n```\nx[s1]\n```')
  expect(withoutSources('Green [s1](https://one.example/). Black [s2].')).toBe('Green. Black.')
})

it('gives what a helper found the ids of the conversation that it worked for', () => {
  const book = new SourceBook()
  book.idOf('a', 'https://first.example/')
  book.idOf('a:sub:1', 'https://found.example/')
  const reply = book.link('a:sub:1', 'It costs 5 [s1].')
  expect(book.takeOver('a', reply)).toEqual({ reply: 'It costs 5 [s2].', sources: [{ source: 's2', url: 'https://found.example/' }] })
  // A page that both of them found has one id, also with brackets in its address.
  book.idOf('a', 'https://wiki.example/Tea_(drink)')
  book.idOf('a:sub:1', 'https://wiki.example/Tea_(drink)')
  expect(book.takeOver('a', book.link('a:sub:1', 'Green [s2].')).reply).toBe('Green [s3].')
  expect(book.takeOver('a', 'Nothing.')).toEqual({ reply: 'Nothing.' })
})

it('knows the date where others read along, and not where her owner lives', () => {
  for (const audience of ['shared', 'event'] as const) expect(renderNonPrivatePrompt(audience, 'Nyx', Date.UTC(2026, 11, 26, 23, 30))).toContain('Today is Saturday, December 26, 2026 (UTC).')
})
