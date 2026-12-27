import { describe, expect, it } from 'vitest'
import { keywords, pickWhatMatters } from '../src/index.ts'
import type { MemoryRecord } from '../src/types.ts'

const memory = (content: string, more: Partial<MemoryRecord> = {}): MemoryRecord =>
  ({ id: content as MemoryRecord['id'], category: 'knowledge', scope: 'shared', content, tags: [], importance: 5, pinned: false, source: 'app', trustTier: 'owner-verified', createdAt: 0, updatedAt: 0, accessCount: 0, ...more })

describe('what comes to her mind', () => {
  const all = [
    memory('The owner\'s mother is called Lan. Her birthday is March 3, and she loves orchids.'),
    memory('The owner prefers an aisle seat on flights.'),
    memory('Sam is the owner\'s brother and lives in Denver.'),
    memory('The backup of the server runs on Sundays.'),
    memory('主人平时喜欢喝冰美式。'),
  ]
  const found = (message: string): string[] => pickWhatMatters(message, all).map(item => item.content.slice(0, 20))

  it('finds the memory that a message is about', () => {
    expect(found('What could I get my mother for her birthday?')).toEqual(['The owner\'s mother i'])
    expect(found('Find me flights to Denver')).toEqual(expect.arrayContaining(['The owner prefers an', 'Sam is the owner\'s b']))
    expect(found('Did the backups run?')).toEqual(['The backup of the se'])
    expect(found('帮我点一杯美式咖啡')).toEqual(['主人平时喜欢喝冰美式。'])
  })

  it('stays quiet when nothing belongs to it', () => {
    for (const message of ['hey', 'What time is it?', 'Thank you, that was good', 'Write a poem about the sea', '你好', '']) expect(found(message)).toEqual([])
  })

  it('gives little for a word that stands everywhere', () => {
    const many = Array.from({ length: 200 }, (_, index) => memory(`Project note ${index} about the server`))
    expect(pickWhatMatters('How is the server?', many)).toEqual([])
    expect(pickWhatMatters('Tell me about the server at the vineyard', [...many, memory('The vineyard belongs to Kim.')]).map(item => item.content)).toEqual(['The vineyard belongs to Kim.'])
  })

  it('reads words in their plain form', () => {
    expect([...keywords('Birthdays, flights and THE boxes')]).toEqual(['birthday', 'flight', 'box'])
  })
})
