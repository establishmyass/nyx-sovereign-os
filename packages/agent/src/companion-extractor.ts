/**
 * Keeps what the owner plainly asks to be remembered, also when the model forgets to. Plans and promises are left
 * to her tools: a second note about every reminder only got in the way.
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

export function extractCompanionSignals(message: string): ExtractedMemorySignal[] {
  const text = message.trim()
  if (text.length < 6 || text.length > 1500) {
    return []
  }
  if (SKIP_PREFIXES.some(prefix => text.startsWith(prefix))) {
    return []
  }
  if (detectEmbeddedSecret(text) !== undefined || detectMemoryPoisoning(text) !== undefined) {
    return []
  }

  const memories: ExtractedMemorySignal[] = []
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

  const prefZh = /(我(?:平时|一直|最|非常|很)?(?:偏好|习惯|对[^，,。]{1,20}过敏).{2,120})/u.exec(text)
  if (prefZh?.[1] !== undefined) {
    pushMemory('preference', prefZh[1], 7)
  }
  const prefEn = /\b(i\s+(?:really\s+)?(?:prefer|am\s+allergic\s+to|always\s+use)\s+.{3,160})/i.exec(text)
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

  return memories
}
