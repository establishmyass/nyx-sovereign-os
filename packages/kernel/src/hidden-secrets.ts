/**
 * Hides keys, tokens and passwords in what the tools bring back, before a model, the database or a log gets to see them.
 *
 * What she saved herself is in the vault, and `CredentialsVault.redact` knows those values. This finds the ones that
 * nobody saved: a token in a config file that she opens, or a key that a program prints. It looks only for shapes that
 * are keys and nothing else, and for values whose name says so, because hiding ordinary text makes every answer worse.
 *
 * She can still work with a hidden value. In its place stands a sign such as `{{secret:1a2b3c4d5e}}`. A tool that works in
 * her own workspace puts the value back just before it runs, after the shield has judged the step. So it reaches the
 * program, and never the conversation.
 *
 * Parts adapted from Alma, MIT, Copyright (c) 2025-2026 yetone. See NOTICE.
 * @module @nyx-os/kernel/hidden-secrets
 */

import { createHash } from 'node:crypto'

interface SecretShape {
  readonly label: string
  readonly pattern: RegExp
  /** So many characters stay, to say which key it was. */
  readonly keep: number
  /** Links in mails carry these too, and a link must stay whole. */
  readonly isInLinks?: boolean
}

/** Text of one of these shapes is a key. That isn't a guess. */
const SHAPES: readonly SecretShape[] = [
  { label: 'private key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, keep: 0 },
  { label: 'GitHub token', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, keep: 11 },
  { label: 'GitHub token', pattern: /\bgh[pousr]_[A-Za-z0-9]{16,}/g, keep: 4 },
  { label: 'GitLab token', pattern: /\bglpat-[A-Za-z0-9_-]{16,}/g, keep: 6 },
  { label: 'API secret key', pattern: /\bsk-(?:ant|proj|or|svcacct|admin)-[A-Za-z0-9_-]{16,}/g, keep: 7 },
  { label: 'API secret key', pattern: /\bsk-(?=[A-Za-z0-9_-]{0,60}\d)[A-Za-z0-9_-]{20,}/g, keep: 3 },
  { label: 'API secret key', pattern: /\b(?:gsk_|xai-|tvly-|pplx-|hf_|r8_|fc-|nvapi-|dop_v1_)[A-Za-z0-9_-]{20,}/g, keep: 4 },
  { label: 'payment key', pattern: /\b(?:[sr]k_(?:live|test)|whsec)_[A-Za-z0-9]{16,}/g, keep: 8 },
  { label: 'Slack token', pattern: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g, keep: 5 },
  { label: 'Slack token', pattern: /\bxapp-[A-Za-z0-9-]{20,}/g, keep: 5 },
  { label: 'Google key', pattern: /\bAIza[A-Za-z0-9_-]{30,}/g, keep: 4 },
  { label: 'Google token', pattern: /\bya29\.[A-Za-z0-9_-]{20,}/g, keep: 5 },
  { label: 'Brave key', pattern: /\bBSA[A-Za-z0-9_-]{20,}/g, keep: 3 },
  { label: 'npm token', pattern: /\bnpm_[A-Za-z0-9]{30,}/g, keep: 4 },
  { label: 'SendGrid key', pattern: /(?<![A-Za-z0-9_-])SG\.[A-Za-z0-9_-]{16,100}\.[A-Za-z0-9_-]{16,}/g, keep: 3 },
  { label: 'AWS key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, keep: 4 },
  { label: 'Telegram bot token', pattern: /(?<![A-Za-z0-9_-])\d{8,12}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g, keep: 0 },
  { label: 'sign-in token', pattern: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,4000}\.[A-Za-z0-9_-]{10,8000}\.[A-Za-z0-9_-]{10,}/g, keep: 0, isInLinks: true },
]

/**
 * No pattern here may take long on any text, because the text can come from anyone. So every name has a longest length.
 * `"api_key": "…"` and `ACCESS_TOKEN=…`: the name says that it is a key. Quotes can stand behind a backslash, inside JSON.
 */
const NAMED = /((?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{0,60}?(?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|client[_-]?secret|token|secret)(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)([^\s"',;}\\]{16,})/gi
/** A password in a settings file. In plain words, such as "the wifi password: …", it is something that the owner may ask for. */
const NAMED_PASSWORD = /\b((?:[A-Z][A-Z0-9]*_)*(?:PASSWORD|PASSWD|PASSPHRASE|PASS)(?:_[A-Z0-9]+)*(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)([^\s"',;}\\]{6,})/g
const BEARER = /\b(authorization(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?(?:bearer|token|basic)\s+)([^\s"',}\\]{8,})/gi
/** The password in an address such as `postgres://user:password@host`. */
const IN_ADDRESS = /\b([a-z][a-z0-9+.-]{0,20}:\/\/[^\s:/@"'\\]{0,100}:)([^\s/@"'\\]{3,200})(?=@)/gi
/** Names that hold the word "token" and mean a place in a list, or nothing secret. */
const NO_KEY = /(?:page|next|prev|previous|cursor|continue|continuation|sync|start|end|max|min|stop|bos|eos|pad|unk|mask)[_-]?token/i

/** Pictures and files as text. The patterns above match inside them, and a changed sign would break them. */
const BLOB = /[A-Za-z0-9+/]{200,}={0,2}/g
const LINK = /\bhttps?:\/\/[^\s"'<>\\`]+/gi

/** Behind `token =` in a program stands a variable, mostly. Hiding it would make programs unreadable. */
function looksLikeKey(value: string): boolean {
  if (!/\d/.test(value) || !/[A-Za-z]/.test(value)) return false
  if (/^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+$/.test(value)) return false
  if (/^[A-Z][A-Z0-9_]*$/.test(value) && value.includes('_')) return false
  if (/^(?:your[_-]|xxx|\.{3}|<|\$|\{\{|%|process\.|env\.|os\.)/i.test(value) || /[()[\]]/.test(value)) return false
  return !value.includes(HIDDEN)
}

const HIDDEN = '…[hidden, '
/** The longest names of the shapes, for a first quick look. */
const WORTH_A_LOOK = /key|token|secret|pass|authorization|:\/\/|sk-|gh[pousr]_|github_pat|glpat|xox|xapp|AIza|ya29|BSA|npm_|SG\.|AKIA|ASIA|\d:[A-Za-z0-9_-]{35}|eyJ|gsk_|xai-|tvly-|pplx-|hf_|r8_|fc-|nvapi-|dop_v1_|whsec_|[sr]k_/i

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

/** Which kind of key a text holds, by its shape alone. */
export function findSecret(text: string): string | undefined {
  return SHAPES.find(({ pattern }) => text.search(pattern) !== -1)?.label
}

/**
 * Hide every key in a text. `refer` names the sign with which she can use the value again, or says that there is none.
 */
export function hideSecrets(text: string, refer: (value: string) => string | undefined = () => undefined): string {
  if (!WORTH_A_LOOK.test(text)) return text
  const hide = (value: string, keep: number): string => {
    const sign = refer(value)
    return `${value.slice(0, keep)}${HIDDEN}${value.length} characters${sign === undefined ? '' : `; write ${sign} in a command or a file to use it`}]`
  }
  const hideShapes = (part: string, isLink: boolean): string => SHAPES.reduce((out, { pattern, keep, isInLinks }) => isLink && isInLinks === true ? out : out.replace(pattern, value => hide(value, keep)), part)
  const hideNamed = (part: string): string => part
    .replace(BEARER, (all: string, name: string, value: string) => value.includes(HIDDEN) || /^[<$]/.test(value) ? all : `${name}${hide(value, 0)}`)
    .replace(NAMED, (all: string, name: string, value: string) => NO_KEY.test(name) || !looksLikeKey(value) ? all : `${name}${hide(value, 0)}`)
    .replace(NAMED_PASSWORD, (all: string, name: string, value: string) => value.includes(HIDDEN) || /^(?:<|\$|\{\{|%|your[_-])|[()]/i.test(value) ? all : `${name}${hide(value, 0)}`)
  const hideInAddress = (part: string): string => part.replace(IN_ADDRESS, (all: string, start: string, value: string) => value.includes(HIDDEN) || /^(?:<|\$|\{|\*+$|x+$)/i.test(value) ? all : `${start}${hide(value, 0)}`)
  return around(text, BLOB, part => around(part, LINK,
    words => hideInAddress(hideNamed(hideShapes(words, false))),
    link => hideInAddress(hideShapes(link, true))))
}

const SIGN = /\{\{secret:([0-9a-f]{10})\}\}/g
/** All of what stands in the place of a value, for when she copies a line as she sees it. */
const WHOLE = /[A-Za-z0-9_.-]{0,11}…\[hidden, \d+ characters(?:; write \{\{secret:([0-9a-f]{10})\}\} in a command or a file to use it)?\]/g
const MAX_KEPT = 500

/** The conversation that a helper works for may use what the helper found, and the other way round. */
const conversationOf = (sessionId: string): string => sessionId.split(':sub:')[0] ?? sessionId

/** The hidden values of this process, for the conversation that saw them. Nothing of it is ever written down. */
export class HiddenSecrets {
  private readonly values = new Map<string, string>()

  private refer(sessionId: string, value: string): string | undefined {
    // The shield judged the step without the value. So it must not be able to change what the step does.
    if (!/^[A-Za-z0-9_][A-Za-z0-9_+/=.:@%-]*$/.test(value)) return undefined
    const id = createHash('sha256').update(`${conversationOf(sessionId)}\0${value}`).digest('hex').slice(0, 10)
    const key = `${conversationOf(sessionId)}\0${id}`
    this.values.delete(key)
    this.values.set(key, value)
    if (this.values.size > MAX_KEPT) for (const oldest of this.values.keys()) { this.values.delete(oldest); break }
    return `{{secret:${id}}}`
  }

  hide(sessionId: string, text: string, mayUse: boolean = true): string {
    return hideSecrets(text, mayUse ? value => this.refer(sessionId, value) : undefined)
  }

  /**
   * Put the values back into the arguments of a step in her workspace.
   * @throws when one can't be put back, because a file would lose it otherwise.
   */
  giveBack(sessionId: string, args: Record<string, unknown>): Record<string, unknown> {
    const restore = (_all: string, id: string | undefined): string => {
      const value = id === undefined ? undefined : this.values.get(`${conversationOf(sessionId)}\0${id}`)
      if (value === undefined) throw new Error('This text holds a hidden key that can\'t be put back now, so nothing was done. Read it again where it stands, or change only the lines around it.')
      return value
    }
    const visit = (value: unknown): unknown => {
      if (typeof value === 'string') return value.includes('{{secret:') || value.includes(HIDDEN) ? value.replace(WHOLE, restore).replace(SIGN, restore) : value
      if (Array.isArray(value)) return value.map(visit)
      if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]))
      return value
    }
    return visit(args) as Record<string, unknown>
  }
}
