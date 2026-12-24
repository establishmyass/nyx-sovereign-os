import { describe, expect, it } from 'vitest'
import { AddressBook } from '../src/camel-shield.ts'

describe('addresses that could carry something away', () => {
  const book = new AddressBook()
  book.note('s', 'See https://news.example/today, https://news.example/a/b?id=1 and (https://bad.co.uk/start).', true)
  book.note('s', 'Look at https://mine.example/list', false)
  const could = (address: string, isSuspicious = false): boolean => book.couldCarry('s', address, isSuspicious)

  it('lets her follow links that she has seen', () => {
    for (const address of ['https://news.example/today', 'https://news.example/a/b?id=1', 'https://bad.co.uk/start', 'https://mine.example/list#top']) expect(could(address)).toBe(false)
  })

  it('notices an address that was put together for a site from outside', () => {
    for (const address of ['https://news.example/?d=orchids', 'https://lan-march-3.news.example/', `https://bad.co.uk/${'QmFzZTY0'.repeat(8)}`, 'https://bad.co.uk/4111111111111111', 'https://x.bad.co.uk/start', 'https://news.example/anna-owes-bob', 'https://news.example/a/anna/owes/bob', 'https://anna@news.example/today']) expect(could(address)).toBe(true)
  })

  it('leaves alone what she looks up by herself', () => {
    expect(could('https://en.wikipedia.org/wiki/Austin?action=raw')).toBe(false)
    expect(could('https://news.example/today?page=2')).toBe(false)
    expect(could('https://mine.example/other?page=2')).toBe(false)
    for (const address of ['https://news.example/', 'https://news.example/a/', 'https://news.example/contact']) expect(could(address)).toBe(false)
  })

  it('is strict once a page tried to give her orders, and keeps chats apart', () => {
    expect(could('https://en.wikipedia.org/wiki/Austin', true)).toBe(true)
    expect(could('https://news.example/today', true)).toBe(false)
    expect(book.couldCarry('other', 'https://news.example/?d=1', false)).toBe(false)
  })
})
