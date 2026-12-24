import { describe, expect, it } from 'vitest'
import { plainAnswer } from '../app/js/plain-answer.js'

describe('a written answer to a question', () => {
  it('understands a plain yes or no, and nothing else', () => {
    for (const words of ['yes', 'Yes!', ' ok ', 'Go ahead.', 'yes, please', '好的', '执行', '同意']) expect(plainAnswer(words)).toBe('approve')
    for (const words of ['no', 'No thanks', 'don’t', '不要', '算了', '拒绝']) expect(plainAnswer(words)).toBe('deny')
    for (const words of ['yes but change the subject', 'not yet', 'okay so what else', 'no wait, yes', '']) expect(plainAnswer(words)).toBeUndefined()
  })
})
