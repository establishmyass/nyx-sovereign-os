/**
 * Catastrophic guard rules, declarative policy matching, secret redaction,
 * and rolling-window rate circuit breaker for Sentinel.
 * @module @nyx-os/sentinel/rules
 */

import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { NyxError, hideSecrets } from '@nyx-os/kernel'
import { isLookOnlyCommand } from './look-only.ts'
import { sendsOut } from './way-out.ts'
import type { SentinelAction, SentinelRule } from './types.ts'

interface PatternCheck {
  readonly label: string
  readonly regex: RegExp
}

const CATASTROPHIC_ARG_PATTERNS: readonly PatternCheck[] = [
  { label: 'recursive deletion of root or critical system path', regex: /\brm\s+-(?=[a-zA-Z]*r)(?=[a-zA-Z]*f)[a-zA-Z]+\s+(\/(\*|\s|["';|&]|$)|\/(?:etc|usr|bin|sbin|lib|var|boot|root|home)(\/|\s|["';|&]|$))/ },
  { label: 'filesystem formatting command (mkfs)', regex: /\bmkfs(?:\.[a-z0-9]+)?\b/ },
  { label: 'raw disk overwrite via dd', regex: /\bdd\b[^\n]*\bof=\/dev\// },
  { label: 'access to /etc/shadow password database', regex: /\/etc\/shadow\b/ },
  { label: 'direct access to Nyx OS encrypted vault or master key', regex: /(?:\$NYX_HOME|~\/\.nyx-os|\/data\/sovereign)\/(?:vault\.enc\.json|\.master\.(?:key|salt)|\.old-keys|credentials)\b/ },
  { label: 'shell fork bomb pattern', regex: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/ },
  { label: 'raw /dev/tcp reverse-shell redirect', regex: /\/dev\/tcp\/[^\s]+/ },
]

const REDACT_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/g,
  /((?<!\{\{)(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*["']?)(?!\{\{)[^\s"',}]+/gi,
]

/** Raised when a declarative Sentinel rule contains an invalid regular expression. */
export class SentinelConfigError extends NyxError {
  constructor(message: string) {
    super(message, 'SENTINEL_INVALID_CONFIG')
  }
}

/** Pre-compiled declarative rule for fast evaluation and eager load-time validation. */
export interface CompiledSentinelRule {
  readonly toolRegex: RegExp
  readonly argRegex?: RegExp
  readonly argEquals?: Readonly<Record<string, readonly (string | number | boolean)[]>>
  readonly argPresent?: readonly string[]
  readonly pathInsideWorkspace?: string
  readonly pathOutsideWorkspace?: string
  readonly gitMetadata?: string
  readonly readsOutside?: string
  readonly looksOnly?: string
  readonly runsCommands?: true
  readonly sendsOut?: string
  readonly group?: string
  readonly action: SentinelAction
  readonly reason: string
}

/** Facts about a call that a rule can use next to the tool name. */
export interface PolicyCallFacts {
  readonly args?: Readonly<Record<string, unknown>>
  readonly runsCommands?: boolean
  readonly workspaceRoot?: string
  /** Nothing outside the workspace can be reached from there. */
  readonly isSeparate?: boolean
}

/**
 * Compile and validate user-supplied Sentinel policy rules eagerly at startup.
 * @param rules - raw policy rules from plugin config.
 * @returns compiled regex rules.
 */
export function compileSentinelRules(rules: readonly SentinelRule[]): CompiledSentinelRule[] {
  return rules.map((rule, index) => {
    let toolRegex: RegExp
    try {
      toolRegex = new RegExp(rule.toolPattern)
    } catch (error) {
      throw new SentinelConfigError(
        `Invalid toolPattern in sentinel rule[${index}]: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    let argRegex: RegExp | undefined
    if (rule.argPattern !== undefined) {
      try {
        argRegex = new RegExp(rule.argPattern)
      } catch (error) {
        throw new SentinelConfigError(
          `Invalid argPattern in sentinel rule[${index}]: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    return {
      toolRegex,
      ...(argRegex === undefined ? {} : { argRegex }),
      ...(rule.argEquals === undefined ? {} : { argEquals: rule.argEquals }),
      ...(rule.argPresent === undefined ? {} : { argPresent: rule.argPresent }),
      ...(rule.pathInsideWorkspace === undefined ? {} : { pathInsideWorkspace: rule.pathInsideWorkspace }),
      ...(rule.pathOutsideWorkspace === undefined ? {} : { pathOutsideWorkspace: rule.pathOutsideWorkspace }),
      ...(rule.gitMetadata === undefined ? {} : { gitMetadata: rule.gitMetadata }),
      ...(rule.readsOutside === undefined ? {} : { readsOutside: rule.readsOutside }),
      ...(rule.looksOnly === undefined ? {} : { looksOnly: rule.looksOnly }),
      ...(rule.sendsOut === undefined ? {} : { sendsOut: rule.sendsOut }),
      ...(rule.group === undefined ? {} : { group: rule.group }),
      ...(rule.runsCommands === undefined ? {} : { runsCommands: rule.runsCommands }),
      action: rule.action,
      reason: rule.reason,
    }
  })
}

/**
 * Safely serialize tool arguments to a bounded string without throwing on circular data.
 * @param args - parsed tool arguments.
 * @param maxChars - optional truncation cap.
 * @returns serialized representation.
 */
export function serializeArgs(args: unknown, maxChars: number = 4096): string {
  try {
    const raw = JSON.stringify(args) ?? ''
    return raw.length > maxChars ? `${raw.slice(0, maxChars)}...` : raw
  } catch (error) {
    void error
    return '[unserializable-arguments]'
  }
}

/**
 * Mask embedded secrets, tokens, keys, and passwords before writing to audit logs or IM messages.
 * @param text - raw text that may contain secrets.
 * @returns redacted text.
 */
export function redactSecrets(text: string): string {
  let out = text
  for (const pattern of REDACT_PATTERNS) {
    out = out.replace(pattern, (match, group1?: string) => {
      if (typeof group1 === 'string' && match.startsWith(group1) && group1.length < match.length) {
        return `${group1}[REDACTED]`
      }
      return '[REDACTED]'
    })
  }
  // The kernel knows more shapes of keys. What it leaves alone, such as links, stays readable here too.
  return hideSecrets(out)
}

/** Every string inside the arguments, whole and unescaped, so that nothing hides behind length or JSON quoting. */
export function collectArgumentText(args: unknown): string {
  const parts: string[] = []
  const seen = new Set<object>()
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      parts.push(value)
    } else if (typeof value === 'object' && value !== null && !seen.has(value)) {
      seen.add(value)
      for (const [key, item] of Object.entries(value)) {
        parts.push(key)
        visit(item)
      }
    }
  }
  visit(args)
  return parts.join('\n')
}

const DETAIL_MAX_CHARS = 4000
/** Signs that show nothing, or turn the words behind them around, so that a command reads like another one. Signs that belong to a script or an emoji stay. */
const UNSEEN = /[\u202a-\u202e\u2066-\u2069\u200b\u2060-\u2064\ufeff]|(?![\n\t])\p{Cc}|(?<!\u{1f3f4}[\u{e0020}-\u{e007f}]{0,8})[\u{e0000}-\u{e007f}]/gu
const showUnseen = (text: string): string => text.replaceAll('\r\n', '\n').replace(UNSEEN, char => `\\u${(char.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`)

/** Describe the exact action for the person who approves it. Known secrets are masked, and a cut is always stated. */
export function describeAction(args: Readonly<Record<string, unknown>>): string {
  const lines = Object.entries(args)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : serializeArgs(value, 100_000)}`)
  const text = showUnseen(redactSecrets(lines.join('\n')))
  if (text.length <= DETAIL_MAX_CHARS) return text
  const half = Math.floor(DETAIL_MAX_CHARS / 2)
  return `${text.slice(0, half)}\n[... ${text.length - half * 2} characters not shown ...]\n${text.slice(-half)}`
}

export function isPathOutsideWorkspace(rawPath: unknown, workspaceRoot: string | undefined, isRead = false): boolean {
  if (typeof rawPath !== 'string' || workspaceRoot === undefined) return true
  const root = existsSync(workspaceRoot) ? realpathSync(workspaceRoot) : resolve(workspaceRoot)
  // Follow links in the part of the path that exists, so a link can't lead out of the workspace.
  let existing = resolve(root, rawPath.trim())
  const rest: string[] = []
  while (!existsSync(existing) && dirname(existing) !== existing) {
    // A link to something that doesn't exist yet would be created at the far end.
    if (lstatSync(existing, { throwIfNoEntry: false }) !== undefined) return true
    rest.unshift(basename(existing))
    existing = dirname(existing)
  }
  const inside = relative(root, join(realpathSync(existing), ...rest))
  if (inside === '..' || inside.startsWith(`..${sep}`) || resolve(inside) === inside) return true
  // Git runs programs that its own folder names.
  return !isRead && isGitMetadata(inside)
}

function isGitMetadata(path: unknown): boolean {
  return typeof path === 'string' && /(?:^|[\\/])\.git(?:[\\/]|$)/i.test(path.trim())
}

/** Only the unconfined shell sees paths on this computer. Check each operand, even a relative name. */
function onlyLooks(args: Readonly<Record<string, unknown>>, command: string, facts: PolicyCallFacts): boolean {
  const root = facts.workspaceRoot
  if (facts.isSeparate === true || (facts.isSeparate === undefined && root === undefined)) return isLookOnlyCommand(args[command])
  const cwd = typeof args.cwd === 'string' && args.cwd.trim() !== '' ? args.cwd.trim() : '.'
  try {
    if (root === undefined || isPathOutsideWorkspace(cwd, root, true)) return false
    // The shell follows links before '..', whereas path.resolve removes '..' before following links.
    return isLookOnlyCommand(args[command], path => !path.startsWith('~') && !path.split('/').includes('..')
      && !isPathOutsideWorkspace(resolve(root, cwd, path), root, true))
  } catch {
    return false
  }
}

/**
 * Whether a command names the place where Nyx keeps memory, keys and the owner's sign-in, or her own program with
 * which the owner lets themselves in. A program can hide that, so where no walls stand each command waits for a yes as
 * well. This only keeps a plain one from being asked about.
 */
export function reachesHerHome(text: string, homes: readonly string[], workspaceRoot: string | undefined): boolean {
  const plain = workspaceRoot === undefined ? text : text.replaceAll(workspaceRoot, '')
  if (workspaceRoot && /(?:^|[\s=:\x60"'(])(?:[^\s"';&|]*\/)?\.\.\/[^\s"';&|]*(?:\.master\.(?:key|salt)|\.old-keys|vault\.enc\.json|settings\.json|\.env|state\/|memory\/)/.test(text)) return true
  const names = homes.flatMap((home) => {
    const own = relative(homedir(), home)
    return own.startsWith('..') || own === '' || resolve(own) === own ? [home] : [home, `~/${own}`, `$HOME/${own}`, `${'$'}{HOME}/${own}`]
  })
  return names.some(name => plain.includes(name))
    || /\$\{?(?:NYX_HOME|SOVEREIGN_HOME)\b|\/cli\/dist\/bin\.js\b|(?:^|[\s;&|(`/])nyx\s+(?:-\S+\s+\S+\s+)*(?:auth|vault|setup|restore|backup)\b/.test(plain)
}

/**
 * Check non-bypassable catastrophic patterns before any user policy rule runs.
 * @param toolName - invoked tool name.
 * @param argsText - serialized tool arguments.
 * @returns denial reason string if blocked, or `undefined`.
 */
export function matchCatastrophicBlock(toolName: string, argsText: string): string | undefined {
  void toolName
  for (const match of argsText.matchAll(/\brm((?:[ \t]+--?[A-Za-z-]+)+)[ \t]+["']?\/(?:\*|(?:etc|usr|bin|sbin|lib|var|boot|root|home)\b|(?=[\s"';|&]|$))/g)) {
    const flags = (match[1] ?? '').split(/\s+/)
    if (flags.some(flag => /^-[a-z]*r/i.test(flag) || flag === '--recursive') && flags.some(flag => /^-[a-zA-Z]*f/.test(flag) || flag === '--force')) {
      return 'Sentinel blocked catastrophic operation: recursive deletion of root or critical system path.'
    }
  }
  for (const check of CATASTROPHIC_ARG_PATTERNS) {
    if (check.regex.test(argsText)) {
      return `Sentinel blocked catastrophic operation: ${check.label}.`
    }
  }
  return undefined
}

const STRICTNESS: Readonly<Record<SentinelAction, number>> = { allow: 0, ask: 1, deny: 2 }

/**
 * Find out what the rules say about a step. Within a group the first rule that matches counts, and of several groups
 * the strictest one.
 * @param rules - compiled policy rules.
 * @param toolName - invoked tool name.
 * @param argsText - serialized tool arguments.
 * @param facts - the arguments themselves and what is known about the tool.
 * @returns matched action and reason, or `undefined` when no rule matches.
 */
export function evaluatePolicyRules(
  rules: readonly CompiledSentinelRule[],
  toolName: string,
  argsText: string,
  facts: PolicyCallFacts = {},
): { action: SentinelAction; reason: string } | undefined {
  const args = facts.args ?? {}
  const done = new Set<string | undefined>()
  let found: { action: SentinelAction; reason: string } | undefined
  for (const rule of rules) {
    if (done.has(rule.group)) continue
    if (!rule.toolRegex.test(toolName)) continue
    if (rule.argRegex !== undefined && !rule.argRegex.test(argsText)) continue
    if (rule.runsCommands === true && facts.runsCommands !== true) continue
    if (rule.argEquals !== undefined
      && !Object.entries(rule.argEquals).every(([key, allowed]) => allowed.some(value => value === args[key]))) continue
    if (rule.argPresent !== undefined
      && !rule.argPresent.every(key => args[key] !== undefined && args[key] !== null && String(args[key]).trim() !== '')) continue
    if (rule.looksOnly !== undefined && !onlyLooks(args, rule.looksOnly, facts)) continue
    if (rule.gitMetadata !== undefined && !isGitMetadata(args[rule.gitMetadata])) continue
    if (rule.sendsOut !== undefined && !sendsOut(String(args[rule.sendsOut] ?? ''))) continue
    if (rule.readsOutside !== undefined && !isPathOutsideWorkspace(args[rule.readsOutside] ?? '.', facts.workspaceRoot, true)) continue
    if (rule.pathInsideWorkspace !== undefined && isPathOutsideWorkspace(args[rule.pathInsideWorkspace], facts.workspaceRoot)) continue
    if (rule.pathOutsideWorkspace !== undefined
      && !isPathOutsideWorkspace(args[rule.pathOutsideWorkspace], facts.workspaceRoot)) continue
    done.add(rule.group)
    if (found === undefined || STRICTNESS[rule.action] > STRICTNESS[found.action]) found = { action: rule.action, reason: rule.reason }
  }
  return found
}

/**
 * Slows down a loop that makes one call after the other. Each piece of work is counted for itself, because several go on
 * side by side, and one that runs away must not stop the others or the chat.
 */
export class RateCircuitBreaker {
  /** For each piece of work, when its last calls ran or will run. */
  private readonly works = new Map<string, number[]>()
  private trips = 0

  /**
   * @param maxCallsPerWindow - so many calls of one piece of work run per rolling window.
   * @param windowMs - rolling window length in milliseconds.
   */
  constructor(
    private readonly maxCallsPerWindow: number,
    private readonly windowMs: number,
  ) {}

  /**
   * Give a call its place.
   * @returns how long it has to wait, or `undefined` when a whole window full of calls waits already.
   */
  place(work: string, now: number = Date.now()): number | undefined {
    this.forgetOld(now)
    const calls = this.works.get(work) ?? []
    const before = calls.at(-this.maxCallsPerWindow)
    const at = Math.max(now, before === undefined ? now : before + this.windowMs)
    if (at > now) this.trips += 1
    if (at - now > this.windowMs) return undefined
    this.works.set(work, [...calls, at])
    return at - now
  }

  private forgetOld(now: number): void {
    for (const [work, calls] of this.works) {
      const recent = calls.filter(at => at > now - this.windowMs)
      if (recent.length === 0) this.works.delete(work)
      else if (recent.length < calls.length) this.works.set(work, recent)
    }
  }

  /** How it stands for the piece of work with the most calls, and how often a call had to wait or was refused. */
  snapshot(now: number = Date.now()): {
    callsInWindow: number
    maxCallsPerWindow: number
    windowMs: number
    trips: number
  } {
    this.forgetOld(now)
    return {
      callsInWindow: Math.max(0, ...[...this.works.values()].map(calls => calls.length)),
      maxCallsPerWindow: this.maxCallsPerWindow,
      windowMs: this.windowMs,
      trips: this.trips,
    }
  }
}
