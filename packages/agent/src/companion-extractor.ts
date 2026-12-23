/**
 * Zero-LLM-cost, secret-safe bilingual companion memory & commitment auto-capture extractor.
 * @module @nyx-os/agent/companion-extractor
 */

import { createHash } from 'node:crypto'
import { detectEmbeddedSecret, detectMemoryPoisoning, type MemoryCategory } from '@nyx-os/memory'

export interface ExtractedMemorySignal {
  readonly key: string
  readonly category: MemoryCategory
  readonly content: string
  readonly importance: number
}

export interface ExtractedCommitmentSignal {
  readonly title: string
  readonly note: string
}

export interface CompanionExtractionResult {
  readonly memories: ExtractedMemorySignal[]
  readonly commitments: ExtractedCommitmentSignal[]
}

const SKIP_PREFIXES = [
  '[Scheduled Task',
  '[Reactive Webhook',
  '[Handoff hop',
  'Execute mission step',
  'Process inbound A2A',
]

function stableAutoKey(category: MemoryCategory, content: string): string {
  const norm = content.trim().toLowerCase().replace(/\s+/g, ' ')
  const hash = createHash('sha256').update(norm).digest('hex').slice(0, 8)
  return `auto.${category}.${hash}`
}

function cleanSnippet(raw: string): string {
  return raw.trim().replace(/[。！!；;\s]+$/u, '').trim()
}

export function extractCompanionSignals(message: string): CompanionExtractionResult {
  const text = message.trim()
  if (text.length < 6 || text.length > 1500) {
    return { memories: [], commitments: [] }
  }
  if (SKIP_PREFIXES.some(prefix => text.startsWith(prefix))) {
    return { memories: [], commitments: [] }
  }
  if (detectEmbeddedSecret(text) !== undefined || detectMemoryPoisoning(text) !== undefined) {
    return { memories: [], commitments: [] }
  }

  const memories: ExtractedMemorySignal[] = []
  const commitments: ExtractedCommitmentSignal[] = []
  const seenKeys = new Set<string>()

  const pushMemory = (category: MemoryCategory, content: string, importance: number): void => {
    const cleaned = cleanSnippet(content)
    if (cleaned.length < 4) return
    const key = stableAutoKey(category, cleaned)
    if (seenKeys.has(key)) return
    seenKeys.add(key)
    memories.push({ key, category, content: cleaned, importance })
  }

  const rememberZh = /(?:请?记住|你要记住|帮我记一下|别忘了)[：:，,\s]*(.{4,200})/u.exec(text)
  if (rememberZh?.[1] !== undefined) {
    pushMemory('knowledge', rememberZh[1], 8)
  }
  const rememberEn = /\b(?:please\s+)?(?:remember\s+that|keep\s+in\s+mind\s+that|don't\s+forget\s+that)\s+(.{5,220})/i.exec(text)
  if (rememberEn?.[1] !== undefined) {
    pushMemory('knowledge', rememberEn[1], 8)
  }

  const prefZh = /(我(?:平时|一直|最|非常|很)?(?:喜欢|讨厌|偏好|习惯|对[^，,。]{1,20}过敏).{2,120})/u.exec(text)
  if (prefZh?.[1] !== undefined) {
    pushMemory('preference', prefZh[1], 7)
  }
  const prefEn = /\b(i\s+(?:really\s+)?(?:prefer|love|hate|dislike|am\s+allergic\s+to|always\s+use)\s+.{3,160})/i.exec(text)
  if (prefEn?.[1] !== undefined) {
    pushMemory('preference', prefEn[1], 7)
  }

  const idZh = /(我的(?:生日|名字|职业|时区|家乡|目标是|主业)是?\s*.{2,100})/u.exec(text)
  if (idZh?.[1] !== undefined) {
    pushMemory('identity', idZh[1], 8)
  }
  const idEn = /\b(my\s+(?:birthday|timezone|time\s+zone|hometown|job|role|primary\s+goal)\s+is\s+.{2,120})/i.exec(text)
  if (idEn?.[1] !== undefined) {
    pushMemory('identity', idEn[1], 8)
  }

  const commitZh = /(?:记得)?(?:提醒我|督促我)[：:，,\s]*(.{3,140})/u.exec(text)
  if (commitZh?.[1] !== undefined) {
    const title = cleanSnippet(commitZh[1])
    if (title.length >= 3) {
      commitments.push({ title, note: 'Auto-captured from owner conversation' })
    }
  }
  const commitEn = /\b(?:remind\s+me\s+to|follow\s+up\s+with\s+me\s+(?:on|about))\s+(.{4,160})/i.exec(text)
  if (commitEn?.[1] !== undefined) {
    const title = cleanSnippet(commitEn[1])
    if (title.length >= 4) {
      commitments.push({ title, note: 'Auto-captured from owner conversation' })
    }
  }

  return { memories, commitments }
}
