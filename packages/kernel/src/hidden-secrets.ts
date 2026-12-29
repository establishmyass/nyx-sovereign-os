/**
 * Hides keys, tokens and passwords in what the tools bring back, before a model, the database or a log gets to see them.
 *
 * What the owner saved is in the vault, and `CredentialsVault.redact` knows those values. This finds the ones that
 * nobody saved: a token in a config file that she opens, or a key that a program prints. It looks only for shapes that
 * are keys and nothing else, and for values whose name says so, because hiding ordinary text makes every answer worse.
 *
 * She can still work with a hidden value. In its place stands a sign such as `{{hidden:1a2b3c4d5e}}`. A tool that works
 * in her own workspace gets the value back. The shield judges the step with the value, and the owner, the records and
 * the conversation see the sign.
 *
 * Parts adapted from Alma, MIT, Copyright (c) 2025-2026 yetone. See NOTICE.
 * @module @nyx-os/kernel/hidden-secrets
 */

import { createHash, createHmac, randomBytes } from 'node:crypto'

/**
 * Where a key can begin: behind anything that isn't part of a word. In JSON a line break is a backslash and a letter,
 * and a program may print a color in front, so the letter that ends these is no part of a word either.
 */
const START = String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\[nrtbf])|(?<=(?:\x1b|\\u001b)\[[\d;]{0,12}m))`
/** The same for keys that hold hyphens, which would otherwise begin in the middle of another one. */
const START_OF_ALL = String.raw`(?:(?<![A-Za-z0-9_-])|(?<=\\[nrtbf])|(?<=(?:\x1b|\\u001b)\[[\d;]{0,12}m))`
const from = (source: string, flags: string = 'g', start: string = START): RegExp => new RegExp(start + source, flags)

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

function decodeBase58(raw: string): Uint8Array | undefined {
  let num = 0n
  for (const ch of raw) {
    const idx = BASE58.indexOf(ch)
    if (idx === -1) return undefined
    num = num * 58n + BigInt(idx)
  }
  const bytes: number[] = []
  while (num > 0n) {
    bytes.push(Number(num & 0xffn))
    num >>= 8n
  }
  bytes.reverse()
  let leadingZeros = 0
  while (leadingZeros < raw.length && raw[leadingZeros] === '1') leadingZeros += 1
  const out = new Uint8Array(leadingZeros + bytes.length)
  out.set(bytes, leadingZeros)
  return out
}

/** Verify a Bitcoin mainnet/testnet WIF private key via Base58Check double-SHA-256 checksum. */
function isValidBitcoinWif(raw: string): boolean {
  const bytes = decodeBase58(raw)
  if (bytes === undefined || (bytes.length !== 37 && bytes.length !== 38)) return false
  const version = bytes[0]
  if (version !== 0x80 && version !== 0xef) return false
  if (bytes.length === 38 && bytes[33] !== 0x01) return false
  const payload = bytes.subarray(0, bytes.length - 4)
  const expected = createHash('sha256').update(createHash('sha256').update(payload).digest()).digest()
  return bytes[bytes.length - 4] === expected[0]
    && bytes[bytes.length - 3] === expected[1]
    && bytes[bytes.length - 2] === expected[2]
    && bytes[bytes.length - 1] === expected[3]
}

/** Verify a payment card PAN using IIN prefix length rules and Luhn mod-10 checksum. */
function isValidCardPan(raw: string): boolean {
  const digits = raw.replace(/[ -]/g, '')
  if (!/^\d{15,19}$/.test(digits)) return false
  if (/^3[47]/.test(digits) && digits.length !== 15) return false
  if (!/^3[47]/.test(digits) && (digits.length < 16 || digits.length > 19)) return false
  let sum = 0
  let doubleIt = false
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48
    if (doubleIt) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
    doubleIt = !doubleIt
  }
  return sum % 10 === 0
}

/** Standard BIP-39 mnemonic lengths (12, 15, 18, 21, or 24 lowercase ASCII words). */
function isValidMnemonicPhrase(value: string): boolean {
  const words = value.trim().split(/\s+/)
  return (words.length === 12 || words.length === 15 || words.length === 18 || words.length === 21 || words.length === 24)
    && words.every(word => /^[a-z]{3,12}$/.test(word))
}

interface SecretShape {
  readonly label: string
  readonly pattern: RegExp
  /** So many characters stay, to say which key it was. */
  readonly keep: number
  /** Only the letters in front are typical, and ordinary names begin like that too. So the rest has to look like chance. */
  readonly isLoose?: boolean
  /** Optional mathematical checksum or structural verifier to guarantee zero false positives. */
  readonly verify?: (value: string) => boolean
  /** It can stand inside a picture or another long block, because nothing else looks like it. */
  readonly isUnlike?: boolean
  /** Links in mails carry these too, and a link must stay whole. */
  readonly isInLinks?: boolean
}

const PEM = String.raw`-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----`
const NEW_LINE = String.raw`(?:\\r|\\n|\s){1,8}`

/**
 * Text of one of these shapes is a key. That isn't a guess.
 * No pattern here may take long on any text, because the text can come from anyone. So every open end has a limit.
 */
const SHAPES: readonly SecretShape[] = [
  { label: 'private key', pattern: /-----BEGIN PGP PRIVATE KEY BLOCK-----[\s\S]{0,65536}?(?:-----END PGP PRIVATE KEY BLOCK-----|$)/g, keep: 0, isUnlike: true },
  // The end can be missing, when only a part of the file was read. Then it ends with the last line that looks like a key.
  { label: 'private key', pattern: new RegExp(String.raw`${PEM}(?:(?:(?!-----BEGIN)[\s\S]){0,20000}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|(?:${NEW_LINE}[A-Za-z0-9+/=]{30,100}(?![A-Za-z0-9+/=]))*(?:${NEW_LINE}[A-Za-z0-9+/=]{4,100})?)`, 'g'), keep: 0, isUnlike: true },
  { label: 'private key', pattern: from(String.raw`AGE-SECRET-KEY-1[0-9A-Z]{50,80}`), keep: 14 },
  { label: 'crypto wallet key', pattern: from(String.raw`(?:x|y|z|t|u|v)prv[1-9A-HJ-NP-Za-km-z]{100,112}(?![1-9A-HJ-NP-Za-km-z])`), keep: 4, isUnlike: true },
  { label: 'crypto wallet key', pattern: from(String.raw`(?:[59][1-9A-HJ-NP-Za-km-z]{50}|[KLc][1-9A-HJ-NP-Za-km-z]{51})(?![1-9A-HJ-NP-Za-km-z])`), keep: 0, verify: isValidBitcoinWif },
  { label: 'GitHub token', pattern: from(String.raw`github_pat_[A-Za-z0-9_]{20,}`), keep: 11 },
  { label: 'GitHub token', pattern: from(String.raw`gh[pousr]_[A-Za-z0-9]{16,}`), keep: 4 },
  { label: 'GitLab token', pattern: from(String.raw`glpat-[A-Za-z0-9_-]{16,}`), keep: 6 },
  { label: 'API secret key', pattern: from(String.raw`sk-(?:ant|proj|or|svcacct|admin)-[A-Za-z0-9_-]{16,}`), keep: 7 },
  { label: 'API secret key', pattern: from(String.raw`sk-[A-Za-z0-9_-]{20,}`), keep: 3, isLoose: true },
  { label: 'API secret key', pattern: from(String.raw`(?:fc-|hf_|r8_)[A-Za-z0-9_-]{20,}`), keep: 3, isLoose: true },
  { label: 'API secret key', pattern: from(String.raw`(?:gsk_|xai-|tvly-|pplx-|nvapi-|dop_v1_|lin_api_|ntn_|dckr_pat_)[A-Za-z0-9_-]{20,}`), keep: 4 },
  { label: 'payment key', pattern: from(String.raw`(?:[sr]k_(?:live|test)|whsec)_[A-Za-z0-9]{16,}`), keep: 8 },
  { label: 'shop token', pattern: from(String.raw`shp(?:at|ss|ca|pa)_[A-Fa-f0-9]{32}`), keep: 6 },
  { label: 'Slack token', pattern: from(String.raw`(?:xox[abeoprs]|xapp)-[A-Za-z0-9-]{10,}`), keep: 5 },
  { label: 'webhook address', pattern: /(?<=hooks\.slack\.com\/(?:services|workflows|triggers)\/)[A-Za-z0-9/_-]{20,}/g, keep: 0 },
  { label: 'webhook address', pattern: /(?<=discord(?:app)?\.com\/api\/webhooks\/\d{10,25}\/)[A-Za-z0-9_-]{20,}/g, keep: 0 },
  { label: 'Discord token', pattern: from(String.raw`[MNO][A-Za-z0-9_-]{23,27}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}`, 'g', START_OF_ALL), keep: 0, isUnlike: true },
  { label: 'Google key', pattern: from(String.raw`AIza[A-Za-z0-9_-]{30,}`), keep: 4 },
  { label: 'Google key', pattern: from(String.raw`GOCSPX-[A-Za-z0-9_-]{20,}`), keep: 7 },
  { label: 'Google token', pattern: from(String.raw`(?:ya29\.|1//0)[A-Za-z0-9_-]{30,}`), keep: 4, isUnlike: true },
  { label: 'Brave key', pattern: from(String.raw`BSA[A-Za-z0-9_-]{20,}`), keep: 3, isLoose: true },
  { label: 'npm token', pattern: from(String.raw`npm_[A-Za-z0-9]{30,}`), keep: 4 },
  { label: 'SendGrid key', pattern: from(String.raw`SG\.[A-Za-z0-9_-]{16,100}\.[A-Za-z0-9_-]{16,}`, 'g', START_OF_ALL), keep: 3, isUnlike: true },
  { label: 'vault token', pattern: from(String.raw`hvs\.[A-Za-z0-9_-]{20,}`), keep: 4, isUnlike: true },
  { label: 'AWS key', pattern: from(String.raw`(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9_])`), keep: 4 },
  { label: 'Twilio key', pattern: from(String.raw`SK[0-9a-f]{32}(?![A-Za-z0-9_])`), keep: 2 },
  { label: 'Telegram bot token', pattern: new RegExp(String.raw`(?:${START_OF_ALL}|(?<=/bot))\d{8,12}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])`, 'g'), keep: 0 },
  { label: 'sign-in token', pattern: from(String.raw`eyJ[A-Za-z0-9_-]{10,4000}\.[A-Za-z0-9_-]{10,8000}\.[A-Za-z0-9_-]{10,}`, 'g', START_OF_ALL), keep: 0, isUnlike: true, isInLinks: true },
  { label: 'payment card number', pattern: /(?<![A-Za-z0-9_./+-])(?:(?:4\d{3}|5[1-5]\d{2}|2(?:22[1-9]|2[3-9]\d|[3-6]\d{2}|7[01]\d|720)|6011|65\d{2}|62\d{2})(?:([ -]?)\d{4}\1\d{4}\1\d{4}(?:\1\d{1,3})?)|3[47]\d{2}([ -]?)\d{6}\2\d{5})(?![A-Za-z0-9_./+-])/g, keep: 0, verify: isValidCardPan },
]

/** A name, what stands between it and its value, and the value. A quoted value goes to its closing quote. Inside JSON a quote stands behind a backslash. */
const IS = String.raw`(?:\\{0,7}["'])?\s{0,4}[:=]\s{0,4}`
const named = (name: string, value: string, flags: string = 'g'): RegExp => new RegExp(String.raw`(${name}${IS})(?:(\\{0,7}")([^"\\\r\n]{4,4000})(?=\\{0,7}")|(\\{0,7}')([^'\\\r\n]{4,4000})(?=\\{0,7}')|(${value}))`, flags)
/** `"api_key": "…"` and `ACCESS_TOKEN=…`: the name says that it is a key. */
const KEY = named(String.raw`(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{0,60}?(?:api[_-]?key|access[_-]?key|account[_-]?key|private[_-]?key|priv[_-]?key|privkey|wallet[_-]?key|signing[_-]?key|seed[_-]?key|secret[_-]?key|client[_-]?secret|token|secret)`, String.raw`[^\s"',;}\\]{16,}`, 'gi')
/** Labeled BIP-39 recovery phrases or wallet mnemonics (12/15/18/21/24 lowercase words). */
const MNEMONIC = named(String.raw`(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{0,40}?(?:mnemonic|seed[_ -]?phrase|recovery[_ -]?phrase|wallet[_ -]?seed|bip39[_ -]?seed)`, String.raw`[a-z]{3,12}(?: [a-z]{3,12}){11,23}`, 'gi')
/** A password in a settings file. In plain words, such as "the wifi password: …", it is something that the owner may ask for. */
const PASSWORD = named(String.raw`${START}(?:[A-Z][A-Z0-9_]{0,60}_)?(?:PG|MYSQL_|DB)?(?:PASSWORD|PASSWD|PASSPHRASE|(?<=_)PASS|PASS(?==))`, String.raw`[^\s"',;}\\]{4,}`)
/** The same in small letters, where the name stands in quotes as in JSON, or is put together as in `db_password`. */
const PASSWORD_FIELD = named(String.raw`(?:\\{0,7}["'](?:[A-Za-z][A-Za-z0-9_-]{0,40})?(?:password|passwd|passphrase)(?=\\{0,7}["'])|${START}[a-z][a-z0-9]{0,30}[_-](?:password|passwd|passphrase))`, String.raw`[^\s"',;}\\]{4,}`, 'gi')
/** Values behind a word that isn't followed by `:` or `=`, or only in one place. */
const BESIDE: readonly RegExp[] = [
  /(\b(?:set-)?cookie[ \t]{0,8}:[ \t]{0,8})([^\r\n]+)/gi,
  /("(?:cookie|set-cookie|(?:[\w-]{1,64}[_-])?(?:password|passwd|passphrase))"\s*:\s*")((?:[^"\\\r\n]|\\[^\r\n]){1,4000})(?=")/gi,
  new RegExp(String.raw`(${START}authorization(?:\\{0,7}["'])?\s{0,4}[:=]\s{0,4}(?:\\{0,7}["'])?(?:bearer|token|basic)\s{1,4})([^\s"',}\\]{8,})`, 'gi'),
  /(;\s{0,4}(?:password|pwd)\s{0,4}=\s{0,4})([^;"'\s\\]{4,})/gi,
  /(\smachine\s{1,4}\S{1,200}\s{1,8}login\s{1,4}\S{1,200}\s{1,8}password\s{1,4})(\S{3,})/gi,
  /((?:\s-u|\s--user)[\s=]{1,4}(?:\\{0,7}["'])?[^\s:"'\\]{1,64}:)([^\s"'\\]{3,})/g,
  /("auth\\{0,7}"\s{0,4}:\s{0,4}\\{0,7}")([A-Za-z0-9+/=]{12,})/g,
]
/** The password in an address such as `postgres://user:password@host`. */
const IN_ADDRESS = /(\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s:/@"'\\]{0,100}:)([^\s/@"'\\]{3,200})(?=@)/gi
/** Keep navigation and pagination parameters intact. Remove bearer credentials even in OAuth fragments. */
const LINK_FIELD = /([?&#](?:amp;)?)([^=?&#\s]{1,96})=([^&#\s"'<>\\]+)/gi
const SENSITIVE_FIELD = /^(?:api[_-]?key|access[_-]?key|client[_-]?secret|secret[_-]?key|(?:access|id|refresh|auth|bearer)[_-]?token|x-(?:amz|goog)-(?:signature|security-token))$/i
/** Names that hold the word "token" and mean a place in a list, a count, or a part of a text. */
const NO_KEY = /(?:pag(?:e|ing|ination)|next|prev|previous|cursor|contin(?:ue|uation)|sync|delta|skip|scroll|resum(?:e|ption)|offset|batch|start|end|max|min|stop|bos|eos|pad|unk|mask|sep|cls|special|input|output|prompt|completion|total)[_-]?token/i

/** Pictures and files as text. Some patterns match inside them, and a changed character would break them. */
const BLOB = /[A-Za-z0-9+/_-]{200,}={0,2}/g
const LINK = /\bhttps?:\/\/[^\s"'<>\\`]+/gi

const HIDDEN = '…[hidden, '
/** Behind `token =` in a program stands a variable, mostly. Hiding it would make programs unreadable. */
const isVariable = (value: string): boolean => /^(?:your[_-]|xxx|\.{3}|<|\$|\{|%|\*+$|process\.|env\.|os\.)/i.test(value) || /[()[\]{]/.test(value) || /^[A-Z][A-Za-z0-9]*(?:Key|Token|Secret)$/.test(value)
  || /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+$/.test(value) || (/^[A-Z][A-Z0-9_]*$/.test(value) && value.includes('_'))
const looksLikeKey = (value: string): boolean => value.length >= 16 && !value.includes(' ') && /\d/.test(value) && /[A-Za-z]/.test(value) && !isVariable(value)
const NO_PASSWORD = /^(?:true|false|null|none|nil|undefined|string|str|text|required|optional|password|passwd|secret|changeme|hidden|masked|redacted|enabled|disabled|prompt)$/i
/** In a program or a description, a word behind the name of a password is its type or another name. */
const looksLikePassword = (name: string, value: string): boolean => !isVariable(value) && !NO_PASSWORD.test(value) && !(value.includes(' ') && /[a-z]\\*["']?\s*:/.test(name)) && (/[\d!-/:-@^`~]/.test(value) || /=(?:\\{0,7}["'])?$/.test(name) || /["']$/.test(name))
/** Letters and digits in no order, as a key has them, and not words with hyphens between them. */
const looksLikeChance = (value: string): boolean => value.split(/[_-]/).some(part => part.length >= 12 && /\d/.test(part) && /[A-Za-z]/.test(part))

/** The names and beginnings of all of these, for a first quick look. */
const WORTH_A_LOOK = /cookie|key|token|secret|pass|pwd|auth|mnemonic|seed|recovery|wallet|privkey|[xyztuv]prv|:\/\/|PRIVATE|sk-|gh[pousr]_|github_pat|glpat|xox|xapp|AIza|GOCSPX|ya29|1\/\/0|BSA|npm_|SG\.|hvs\.|AKIA|ASIA|SK[0-9a-f]{32}|\d:[A-Za-z0-9_-]{35}|\.[A-Za-z0-9_-]{6}\.|eyJ|gsk_|xai-|tvly-|pplx-|hf_|r8_|fc-|nvapi-|dop_v1_|lin_api_|ntn_|dckr_pat_|shp(?:at|ss|ca|pa)_|whsec_|[sr]k_|\s-u\s|machine\s|[59KLc][1-9A-HJ-NP-Za-km-z]{50,51}|(?:4\d{3}|5[1-5]\d{2}|2[2-7]\d{2}|3[47]\d{2}|6(?:011|2\d{2}|5\d{2}))[ -]?\d{4}/i

/** Change the parts of a text, but not the ones that a pattern finds. */
function around(text: string, pattern: RegExp, change: (part: string) => string, changeFound: (part: string) => string = part => part): string {
  let out = ''
  let last = 0
  for (const match of text.matchAll(pattern)) {
    out += change(text.slice(last, match.index)) + changeFound(match[0])
    last = match.index + match[0].length
  }
  return out + change(text.slice(last))
}

/** The lines of a private key whose beginning wasn't read. */
function hideKeyEnds(text: string, hide: (value: string) => string): string {
  let out = ''
  let last = 0
  for (const match of text.matchAll(/-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g)) {
    let start = match.index
    while (start > last && match.index - start < 20_000 && /[A-Za-z0-9+/=\s\\]/.test(text.charAt(start - 1))) start -= 1
    const body = text.slice(start, match.index)
    if (!/[A-Za-z0-9+/=]{40}/.test(body)) continue
    out += text.slice(last, start) + hide(body.trim())
    last = match.index + match[0].length
  }
  return last === 0 ? text : out + text.slice(last)
}

const matchesShape = (value: string, { isLoose, verify }: SecretShape): boolean =>
  (isLoose !== true || looksLikeChance(value)) && (verify === undefined || verify(value))

/** Which kind of key a text holds, by its shape alone. */
export function findSecret(text: string): string | undefined {
  if (!WORTH_A_LOOK.test(text)) return undefined
  const found = SHAPES.find((shape) => {
    if (shape.isLoose === true || shape.verify !== undefined) {
      return text.match(shape.pattern)?.some(value => matchesShape(value, shape)) === true
    }
    return text.search(shape.pattern) !== -1
  })
  if (found !== undefined) return found.label
  for (const match of text.matchAll(MNEMONIC)) {
    const value = match[3] ?? match[5] ?? match[6] ?? ''
    if (isValidMnemonicPhrase(value)) return 'recovery phrase'
  }
  return undefined
}

/**
 * Hide every key in a text. `refer` names the sign with which she can use the value again, or says that there is none.
 */
export function hideSecrets(text: string, refer: (value: string, isShape: boolean) => string | undefined = () => undefined): string {
  if (!WORTH_A_LOOK.test(text)) return text
  const hide = (value: string, keep: number, isShape: boolean): string => {
    const sign = refer(value, isShape)
    return `${value.slice(0, keep)}${HIDDEN}${value.length} characters${sign === undefined ? '' : `; write ${sign} in a command or a file to use it`}]`
  }
  const hideShapes = (part: string, which: (shape: SecretShape) => boolean): string => SHAPES.filter(which).reduce((out, shape) =>
    out.replace(shape.pattern, value => !matchesShape(value, shape) ? value : hide(value, shape.keep, true)), part)
  const hideNamed = (part: string, pattern: RegExp, isOne: (name: string, value: string) => boolean): string => part.replace(pattern, (all: string, name: string, quote: string | undefined, quoted: string | undefined, tick: string | undefined, ticked: string | undefined, plain: string | undefined) => {
    const value = quoted ?? ticked ?? plain ?? ''
    const before = `${name}${quote ?? tick ?? ''}`
    return value.includes(HIDDEN) || !isOne(before, value) ? all : `${before}${hide(value, 0, false)}`
  })
  const hideBeside = (part: string, pattern: RegExp): string => part.replace(pattern, (all: string, name: string, value: string) => value.includes(HIDDEN) || isVariable(value) || NO_PASSWORD.test(value) ? all : `${name}${hide(value, 0, false)}`)

  const hideLink = (link: string): string => {
    // Classify the decoded name only. The original value must not be decoded, logged or forwarded.
    const clean = link.replace(LINK_FIELD, (match: string, prefix: string, field: string, value: string) => {
      const name = field.replace(/%([a-f0-9]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
      return SENSITIVE_FIELD.test(name) && !value.includes(HIDDEN) ? `${prefix}${field}=${hide(value, 0, false)}` : match
    })
    return around(clean, BLOB, part => hideShapes(part, shape => shape.isUnlike !== true && shape.isLoose !== true && shape.verify === undefined))
  }

  // What is like nothing else comes first and everywhere, so that no block of letters around it can cover it.
  let out = hideShapes(hideKeyEnds(text, value => hide(value, 0, true)), shape => shape.isUnlike === true && shape.isInLinks !== true)
  out = around(out, LINK, (words) => {
    let rest = hideShapes(words, shape => shape.isInLinks === true)
    rest = around(rest, BLOB, part => hideShapes(part, shape => shape.isUnlike !== true))
    rest = BESIDE.reduce(hideBeside, rest)
    rest = hideNamed(rest, MNEMONIC, (_name, value) => isValidMnemonicPhrase(value))
    rest = hideNamed(rest, KEY, (name, value) => !NO_KEY.test(name) && looksLikeKey(value))
    for (const pattern of [PASSWORD, PASSWORD_FIELD]) rest = hideNamed(rest, pattern, looksLikePassword)
    return rest
  }, hideLink)
  return hideBeside(out, IN_ADDRESS)
}

const SIGN = /\{\{hidden:([0-9a-f]{10})\}\}/g
/** All of what stands in the place of a value, for when she copies a line as she sees it. */
const WHOLE = /([A-Za-z0-9_.-]{0,14})…\[hidden, \d+ characters(?:; write \{\{hidden:([0-9a-f]{10})\}\} in a command or a file to use it)?\]/g
/** So many values of one conversation, and so many conversations. The oldest go first. */
const MAX_VALUES = 1000
const MAX_CONVERSATIONS = 100
const MAX_VALUE_LENGTH = 4000
const MAX_USED = 200
const SHORT_VALUE = 8

/**
 * A helper for one task belongs to the conversation that it works for. A helper with a chat of its own doesn't, so a
 * sign from another chat says nothing to it, and the step ends with the reason.
 */
const conversationOf = (sessionId: string): string => sessionId.split(':sub:')[0] ?? sessionId

/** Add to the end, and take from the front what is too much. */
function remember<T>(map: Map<string, T>, key: string, value: T, max: number): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > max) for (const oldest of map.keys()) { map.delete(oldest); break }
}

/** The hidden values of this process, for the conversation that saw them. Nothing of it is ever written down. */
export class HiddenSecrets {
  /** Without it, somebody with the database could try words until one gives the same sign. */
  private readonly salt = randomBytes(32)
  private readonly seen = new Map<string, Map<string, string>>()
  /** What a tool really got, with the conversation of the step. It can come back anywhere, without its name. */
  private readonly used = new Map<string, Set<string>>()

  private signOf(conversation: string, value: string): string {
    return createHmac('sha256', this.salt).update(`${conversation}\0${value}`).digest('hex').slice(0, 10)
  }

  private refer(sessionId: string, value: string, isShape: boolean): string | undefined {
    // The owner sees the sign when they are asked. So behind it stands only what reads like a key, and never an address or a path.
    const isPlain = /^[A-Za-z0-9_][A-Za-z0-9_+/=~-]*$/.test(value) && !value.includes('//')
    if (value.length > MAX_VALUE_LENGTH || !(isPlain || (isShape && /^[A-Za-z0-9_.:/-]+$/.test(value)))) return undefined
    const conversation = conversationOf(sessionId)
    const values = this.seen.get(conversation) ?? new Map<string, string>()
    remember(this.seen, conversation, values, MAX_CONVERSATIONS)
    const id = this.signOf(conversation, value)
    // A copy of its own, because a piece of a text keeps the whole text in memory.
    remember(values, id, Buffer.from(value).toString(), MAX_VALUES)
    return `{{hidden:${id}}}`
  }

  /** Hide the keys in a text that this conversation gets to read. */
  hide(sessionId: string, text: string): string {
    return hideSecrets(this.hideUsed(sessionId, text), (value, isShape) => this.refer(sessionId, value, isShape))
  }

  /** Hide the values that a tool got back, wherever they turn up again. */
  hideUsed(sessionId: string, text: string): string {
    let out = text
    const conversation = conversationOf(sessionId)
    for (const [value, of] of this.used) {
      if (!out.includes(value)) continue
      const isHere = of.has(conversation) && this.seen.get(conversation)?.get(this.signOf(conversation, value)) === value
      const instead = `${HIDDEN}${value.length} characters${isHere ? `; write {{hidden:${this.signOf(conversation, value)}}} in a command or a file to use it` : ''}]`
      if (value.length >= SHORT_VALUE) out = out.replaceAll(value, instead)
      // A short password is often an ordinary word as well.
      else if (isHere) out = out.replace(new RegExp(`(?<![A-Za-z0-9_])${value.replace(/[^A-Za-z0-9]/g, '\\$&')}(?![A-Za-z0-9_])`, 'g'), () => instead)
    }
    return out
  }

  /**
   * Put the values back into the arguments of a step in the workspace.
   * @throws when one can't be put back, because a file would lose it otherwise.
   */
  giveBack(sessionId: string, args: Record<string, unknown>): Record<string, unknown> {
    const conversation = conversationOf(sessionId)
    const valueOf = (id: string | undefined): string => {
      const value = id === undefined ? undefined : this.seen.get(conversation)?.get(id)
      if (value === undefined) throw new Error('This text holds a hidden key that can\'t be put back now, so nothing was done. Read it again where it stands, or change only the lines around it.')
      const sessions = this.used.get(value) ?? new Set<string>()
      for (const known of sessions) if (!this.seen.has(known)) sessions.delete(known)
      sessions.add(conversation)
      remember(this.used, value, sessions, MAX_USED)
      return value
    }
    /** What stands in front of a sign can be the beginning of the key, which was shown, or a word that has nothing to do with it. */
    const whole = (_all: string, before: string, id: string | undefined): string => {
      const value = valueOf(id)
      let shown = before.length
      while (shown > 0 && !value.startsWith(before.slice(before.length - shown))) shown -= 1
      return before.slice(0, before.length - shown) + value
    }
    const visit = (value: unknown): unknown => {
      if (typeof value === 'string') return value.includes('{{hidden:') || value.includes(HIDDEN) ? value.replace(WHOLE, whole).replace(SIGN, (_all, id: string) => valueOf(id)) : value
      if (Array.isArray(value)) return value.map(visit)
      if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]))
      return value
    }
    return visit(args) as Record<string, unknown>
  }
}
