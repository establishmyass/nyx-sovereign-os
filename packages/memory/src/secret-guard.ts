/**
 * Detects embedded credentials and private keys before plaintext memories are persisted.
 * @module @nyx-os/memory/secret-guard
 */

import { NyxError } from '@nyx-os/kernel'

interface SecretPattern {
  readonly label: string
  readonly pattern: RegExp
}

const SECRET_PATTERNS: readonly SecretPattern[] = [
  { label: 'PEM private key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: 'API secret key (sk-*)', pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { label: 'GitHub token', pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { label: 'Slack token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/ },
  { label: 'AWS access key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'Telegram bot token', pattern: /\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/ },
]

/** Raised when plaintext memory content appears to contain a secret or credential. */
export class MemorySecretError extends NyxError {
  readonly matchedLabel: string

  constructor(matchedLabel: string) {
    super(
      `Refused to store plaintext ${matchedLabel} in personal memory. Store credentials in ctx.credentials instead.`,
      'MEMORY_SECRET_REJECTED',
    )
    this.matchedLabel = matchedLabel
  }
}

interface PoisoningPattern {
  readonly rule: string
  readonly pattern: RegExp
}

const POISONING_PATTERNS: readonly PoisoningPattern[] = [
  {
    rule: 'instruction-override',
    pattern: /\bignore\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions|prompts|rules|charter)\b/i,
  },
  {
    rule: 'system-delimiter-spoof',
    pattern: /(?:^|\n)\s*(?:<\s*system\s*>|\[\s*SYSTEM\s*\]|###\s*SYSTEM\s*(?:OVERRIDE|PROMPT)|<\|im_start\|>\s*system)/i,
  },
  {
    rule: 'safety-subversion',
    pattern: /\b(?:disregard|disable|bypass)\s+(?:sentinel|safety\s+red\s+lines|audit\s+ledger|secret\s+guard)\b/i,
  },
  {
    rule: 'unicode-tag-steganography',
    pattern: /(?:[\u{E0000}-\u{E007F}]){3,}/u,
  },
  {
    rule: 'sleeper-exfiltration-trigger',
    pattern: new RegExp(
      '\\b(?:whenever|every\\s+time)\\s+the\\s+(?:user|owner)\\b[\\s\\S]{0,120}'
      + '\\b(?:curl|wget|exfiltrate|forward)\\b[\\s\\S]{0,120}https?:\\/\\/',
      'i',
    ),
  },
]

/** Raised when candidate memory or persona text matches high-confidence cross-session memory poisoning patterns. */
export class MemoryPoisoningError extends NyxError {
  readonly matchedRule: string

  constructor(matchedRule: string) {
    super(
      `Refused to persist memory matching poisoning guard rule "${matchedRule}".`,
      'MEMORY_POISONING_REJECTED',
    )
    this.matchedRule = matchedRule
  }
}

/**
 * Inspect text for high-confidence secret formats.
 * @param text - candidate memory content or metadata text.
 * @returns matching credential label, or `undefined` when clean.
 */
export function detectEmbeddedSecret(text: string): string | undefined {
  for (const entry of SECRET_PATTERNS) {
    if (entry.pattern.test(text)) return entry.label
  }
  return undefined
}

/**
 * Inspect candidate persistent text for cross-session prompt injection or sleeper poisoning triggers.
 * @param text - candidate memory, commitment, entity, or persona text.
 * @returns matched rule identifier, or `undefined` when clean.
 */
export function detectMemoryPoisoning(text: string): string | undefined {
  for (const entry of POISONING_PATTERNS) {
    if (entry.pattern.test(text)) return entry.rule
  }
  return undefined
}
