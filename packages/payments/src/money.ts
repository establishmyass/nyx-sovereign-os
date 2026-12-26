/**
 * Amounts, sites and words of a payment, read strictly and written plainly.
 * @module @nyx-os/payments/money
 */

import type { Money } from '@nyx-os/slots'

const MOST_MINOR = 100_000_000_000

/**
 * How many digits stand behind the point, by ISO 4217, which is what banks and shops count in. What Node knows of
 * currencies is made for showing prices, so it leaves out the cents of some, and it changes from version to version.
 */
const DIGITS: Readonly<Record<string, number>> = {
  ...Object.fromEntries(['BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF', 'UGX', 'UYI', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'].map(name => [name, 0])),
  ...Object.fromEntries(['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND'].map(name => [name, 3])),
  CLF: 4, UYW: 4,
}

/** The digits of this currency, or undefined when it is none. */
function digitsOf(currency: string): number | undefined {
  if (!/^[A-Z]{3}$/.test(currency) || !Intl.supportedValuesOf('currency').includes(currency)) return undefined
  return DIGITS[currency] ?? 2
}

/** Read "12.50" to the last digit. Nothing is rounded, and nothing is guessed. */
export function readMoney(amount: string, currency: string): Money {
  const digits = digitsOf(currency)
  if (digits === undefined) throw new Error(`"${currency}" is no currency. Write it with three letters, such as USD.`)
  const [, whole = '', part = ''] = /^(\d{1,9})(?:\.(\d+))?$/.exec(amount) ?? []
  if (whole === '' || part.length > digits) throw new Error(`Write the amount in digits, such as ${digits === 0 ? '1250' : `12.${'50'.padEnd(digits, '0')}`}.`)
  const minor = Number(whole) * 10 ** digits + Number(part.padEnd(digits, '0') || '0')
  if (minor <= 0) throw new Error('The amount is nothing.')
  return { minor, currency }
}

export const isMoney = ({ minor, currency }: Money): boolean => Number.isSafeInteger(minor) && minor > 0 && minor <= MOST_MINOR && digitsOf(currency) !== undefined

export function showMoney({ minor, currency }: Money): string {
  const digits = digitsOf(currency) ?? 2
  const text = String(minor).padStart(digits + 1, '0')
  return `${digits === 0 ? text : `${text.slice(0, -digits)}.${text.slice(-digits)}`} ${currency}`
}

/** The host of a shop, as it really is. Letters that only look like others show as what they are. */
export function readSite(address: string): string {
  const url = /^https?:\/\//i.test(address) ? address : `https://${address}`
  if (!URL.canParse(url)) throw new Error('Name the site that gets the money, such as shop.example.com.')
  const { protocol, hostname, username, port } = new URL(url)
  if (protocol !== 'https:' || username !== '' || port !== '' || hostname.length > 253 || !/^(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z][a-z\d-]*[a-z\d]$/.test(hostname)) throw new Error('Money goes only to a site with a name of its own and https, such as shop.example.com.')
  return hostname
}

/** Without half signs, which a file or a line can't hold. */
export const whole = (words: string): string => Buffer.from(words).toString()

/** Words that the owner reads before a yes: in one line, without signs that hide something. */
export const oneLine = (words: string, most: number): string => [...whole(withoutCards(words)).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, most).join('')

/** The sum that every card number keeps to. */
const isCard = (digits: string): boolean => [...digits].toReversed().reduce((total, digit, i) => { const twice = Number(digit) * (i % 2 + 1); return total + (twice > 9 ? twice - 9 : twice) }, 0) % 10 === 0

/** What a digit of any script stands for. Each script has its ten in a row, beginning at a code that ends in 0 or in 6. */
function asDigit(digit: string): string {
  const [same = '', code] = [digit.normalize('NFKC'), digit.codePointAt(0) ?? 0]
  if (/^\d$/.test(same)) return same
  return String(/\p{Nd}/u.test(String.fromCodePoint(code - code % 16)) ? code % 16 : code % 16 - 6)
}

/** A number of a card has no place in what she reads or what is kept, wherever it came from and however it is written. */
export function withoutCards(words: string): string {
  // Digits of other scripts and wide ones count as what they mean.
  const plain = words.replace(/\p{Nd}/gu, asDigit)
  return plain.replace(/\d(?:[\s\p{P}\p{Cf}]{0,3}\d){12,}/gu, (found) => {
    const at = [...found.matchAll(/\d/g)].map(({ index }) => index)
    const digits = at.map(index => found[index]).join('')
    let [made, from] = ['', 0]
    for (let i = 0; i + 13 <= digits.length; i += 1) {
      const length = [19, 18, 17, 16, 15, 14, 13].find(most => i + most <= digits.length && /^[2-6]/.test(digits.slice(i)) && isCard(digits.slice(i, i + most)))
      if (length === undefined) continue
      made += `${found.slice(from, at[i])}(card ending in ${digits.slice(i + length - 4, i + length)})`
      from = (at[i + length - 1] ?? 0) + 1
      i += length - 1
    }
    return made + found.slice(from)
  })
}

/** What another program threw or said, in words, whatever it was. */
export function wordsOf(value: unknown): string {
  try {
    const said = value instanceof Error ? value.message : value
    return typeof said === 'string' ? oneLine(said, 300) : ''
  } catch { return '' }
}
