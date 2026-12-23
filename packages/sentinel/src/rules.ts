/**
 * Catastrophic guard rules, declarative policy matching, secret redaction,
 * and rolling-window rate circuit breaker for Sentinel.
 * @module @nyx-os/sentinel/rules
 */

import { NyxError } from '@nyx-os/kernel'
import type { SentinelAction, SentinelRule } from './types.ts'

interface PatternCheck {
  readonly label: string
  readonly regex: RegExp
}

const CATASTROPHIC_ARG_PATTERNS: readonly PatternCheck[] = [
  { label: 'recursive deletion of root or critical system path', regex: /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*)\s+(\/(\*|\s|["';|&]|$)|\/(?:etc|usr|bin|sbin|lib|var|boot|root|home)(\/|\s|["';|&]|$))/ },
  { label: 'filesystem formatting command (mkfs)', regex: /\bmkfs(?:\.[a-z0-9]+)?\b/ },
  { label: 'raw disk overwrite via dd', regex: /\bdd\b[^\n]*\bof=\/dev\// },
  { label: 'access to /etc/shadow password database', regex: /\/etc\/shadow\b/ },
  { label: 'direct access to Nyx OS encrypted vault or master key', regex: /(?:\$NYX_HOME|~\/\.nyx-os|\/data\/sovereign)\/(?:vault\.enc\.json|\.master\.key|credentials)\b/ },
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
  /((?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*["']?)[^\s"',}]+/gi,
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
  readonly action: SentinelAction
  readonly reason: string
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
  return out
}

/**
 * Check non-bypassable catastrophic patterns before any user policy rule runs.
 * @param toolName - invoked tool name.
 * @param argsText - serialized tool arguments.
 * @returns denial reason string if blocked, or `undefined`.
 */
export function matchCatastrophicBlock(toolName: string, argsText: string): string | undefined {
  void toolName
  for (const check of CATASTROPHIC_ARG_PATTERNS) {
    if (check.regex.test(argsText)) {
      return `Sentinel blocked catastrophic operation: ${check.label}.`
    }
  }
  return undefined
}

/**
 * Evaluate ordered declarative rules and return the first matching action.
 * @param rules - compiled policy rules.
 * @param toolName - invoked tool name.
 * @param argsText - serialized tool arguments.
 * @returns matched action and reason, or `undefined` when no rule matches.
 */
export function evaluatePolicyRules(
  rules: readonly CompiledSentinelRule[],
  toolName: string,
  argsText: string,
): { action: SentinelAction; reason: string } | undefined {
  for (const rule of rules) {
    if (!rule.toolRegex.test(toolName)) continue
    if (rule.argRegex !== undefined && !rule.argRegex.test(argsText)) continue
    return { action: rule.action, reason: rule.reason }
  }
  return undefined
}

/** Rolling-window call-rate circuit breaker preventing runaway tool loops. */
export class RateCircuitBreaker {
  private readonly timestamps: number[] = []
  private trips = 0

  /**
   * @param maxCallsPerWindow - maximum allowed tool calls per rolling window.
   * @param windowMs - rolling window length in milliseconds.
   */
  constructor(
    private readonly maxCallsPerWindow: number,
    private readonly windowMs: number,
  ) {}

  /**
   * Record one invocation attempt and decide whether the circuit breaker allows it.
   * @param now - current epoch milliseconds.
   * @returns `true` if allowed, `false` if tripped.
   */
  allow(now: number = Date.now()): boolean {
    const cutoff = now - this.windowMs
    while (this.timestamps.length > 0 && (this.timestamps[0] ?? 0) <= cutoff) {
      this.timestamps.shift()
    }
    if (this.timestamps.length >= this.maxCallsPerWindow) {
      this.trips += 1
      return false
    }
    this.timestamps.push(now)
    return true
  }

  /**
   * Read current rolling-window utilization and cumulative trip count.
   * @param now - current epoch milliseconds.
   * @returns health counters.
   */
  snapshot(now: number = Date.now()): {
    callsInWindow: number
    maxCallsPerWindow: number
    windowMs: number
    trips: number
  } {
    const cutoff = now - this.windowMs
    while (this.timestamps.length > 0 && (this.timestamps[0] ?? 0) <= cutoff) {
      this.timestamps.shift()
    }
    return {
      callsInWindow: this.timestamps.length,
      maxCallsPerWindow: this.maxCallsPerWindow,
      windowMs: this.windowMs,
      trips: this.trips,
    }
  }
}
