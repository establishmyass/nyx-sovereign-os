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
      ['Your code: 4 8 2 9 1 3', '482913'], ['Your code is k3x9p2', 'K3X9P2'], ['Your code is 482913', '4 8 2 9 1 3'], ['Your code is 482913', '4-8-2, then 9.1.3'], ['Please verify your address.\n\n482913\n', '482913'],
      ['Mã xác nhận của bạn là 482913', '482913'], ['您的验证码为 482913', '482913'], ['Mã OTP: BKTVNA', 'bktvna'],
    ] as const) expect(heldBy(mail, typed), `${mail} / ${typed}`).toBe(true)
  })

  it('may go back to whoever sent them, and other words and numbers are none', () => {
    expect(heldBy('Your code is 482913', '482913', 'mail.shop.example')).toBe(false)
    for (const site of ['shop.example', 'www.mail.shop.example']) expect(heldBy('Your code is 482913', '482913', site), site).toBe(true)
    expect(heldBy('Your code is 482913', '482913', 'github.io', 'team@client.github.io')).toBe(true)
    for (const [mail, typed] of [
      ['Your code is 482913', '482914'], ['The house was built in 1987. Use the back door.', '1987'], ['We have 48291 visitors.', '48291'], ['Your code is valid for ten minutes', 'valid'], ['The dress code is casual.\nHELLO\nSee you', 'casual'], ['Please confirm the table for 1230 on Friday', '1230'], ['Use 4 eggs and type 0405 flour', '4'], ['Order 48291 is on its way. Sign in to see it.', '48291'],
    ] as const) expect(heldBy(mail, typed), `${mail} / ${typed}`).toBe(false)
  })

  it('are known from their first two signs when they go into a row of boxes', () => {
    const words = new PrivateWords()
    words.note('s', JSON.stringify({ from: 'hello@shop.example', text: 'Your code is 482913' }))
    expect(['4', '48', '4829', '4 8 2', '49'].map(row => words.isPartOfCode('s', row, 'other.example'))).toEqual([false, true, true, true, false])
    // The last half goes first.
    expect(['913', '13', 'Your code'].map(row => words.isPartOfCode('s', row, 'other.example'))).toEqual([true, false, false])
    expect([words.isPartOfCode('s', '48', 'shop.example'), words.isPartOfCode('t', '48', 'other.example')]).toEqual([false, false])
  })
})

describe('words from a page where the owner is signed in', () => {
  it('may go back to that site and to no other, unless they stood somewhere else too', () => {
    const words = new PrivateWords()
    words.note('s', 'Grandpa Joe is allergic to penicillin. Call 312 555 0148.', false, 'mail.example')
    for (const text of ['Grandpa Joe is allergic', '3125550148']) expect(['mail.example', 'www.mail.example', 'evil.example', ''].map(site => words.holds('s', text, site)), text).toEqual([false, true, true, true])
    words.pass('s', 't')
    expect([words.holds('t', 'Grandpa Joe is allergic', 'mail.example'), words.holds('t', 'Grandpa Joe is allergic', 'evil.example')]).toEqual([false, true])
    words.note('s', 'Grandpa Joe is allergic to penicillin.')
    expect(words.holds('s', 'Grandpa Joe is allergic', 'mail.example')).toBe(true)
  })
})

describe('what the owner wrote themselves', () => {
  it('may go anywhere in a few words, and a longer copy still counts', () => {
    const words = new PrivateWords()
    words.note('s', 'The Griddle World scraper with a long handle for flat tops, sixteen inches', false, 'mail.example')
    words.note('s', 'find me the griddle world scraper', true)
    expect(words.holds('s', 'griddle world scraper', 'shop.example')).toBe(false)
    expect([words.holds('s', 'long handle for flat tops', 'shop.example'), words.holds('s', 'Griddle World scraper with a long handle for flat tops', 'shop.example')]).toEqual([true, true])
    words.pass('s', 't')
    expect(words.holds('t', 'griddle world scraper', 'shop.example')).toBe(false)
  })
})
