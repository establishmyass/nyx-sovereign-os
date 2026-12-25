import { describe, expect, it } from 'vitest'
import { PrivateWords } from '../src/private-words.ts'

describe('codes in a mail', () => {
  const heldBy = (mail: string, text: string, site = 'other.example', from = 'Shop <hello@mail.shop.example>'): boolean => {
    const words = new PrivateWords()
    words.note('s', JSON.stringify({ mails: [{ from, text: mail }] }))
    return words.holds('s', text, site)
  }

  it('are known however the mail says it, and however they are typed', () => {
    for (const [mail, typed] of [
      ['Your code is 483 920. Tell nobody.', '483920'], ['G-482913 is your Google verification code.', '482913'], ['G-482913 is your Google verification code.', 'g-482913'], ['FB-48291 is your confirmation code', '48291'],
      ['Use 482913 to verify your account', '482 913'], ['482913\n\nEnter it on the page to sign in.', '482913'], ['Ihr Bestätigungscode lautet 482913', '482913'], ['Your login code:\n\n\nQWHJKT', 'qwhjkt'], ['Your code is KXWZ-PLMR.', 'KXWZPLMR'],
      ['Mã xác nhận của bạn là 482913', '482913'], ['您的验证码为 482913', '482913'], ['Mã OTP: BKTVNA', 'bktvna'],
    ] as const) expect(heldBy(mail, typed), `${mail} / ${typed}`).toBe(true)
  })

  it('may go back to whoever sent them, and other words and numbers are none', () => {
    for (const site of ['shop.example', 'mail.shop.example', 'www.mail.shop.example']) expect(heldBy('Your code is 482913', '482913', site), site).toBe(false)
    for (const [mail, typed] of [
      ['Your code is 482913', '482914'], ['The house was built in 1987. Use the back door.', '1987'], ['We have 48291 visitors.', '48291'], ['Your code is valid for ten minutes', 'valid'], ['The dress code is casual.\nHELLO\nSee you', 'casual'],
    ] as const) expect(heldBy(mail, typed), `${mail} / ${typed}`).toBe(false)
  })

  it('are known from their first two signs when they go into a row of boxes', () => {
    const words = new PrivateWords()
    words.note('s', JSON.stringify({ from: 'hello@shop.example', text: 'Your code is 482913' }))
    expect(['4', '48', '4829', '4 8 2', '49'].map(row => words.startsCode('s', row, 'other.example'))).toEqual([false, true, true, true, false])
    expect([words.startsCode('s', '48', 'shop.example'), words.startsCode('t', '48', 'other.example')]).toEqual([false, false])
  })
})
