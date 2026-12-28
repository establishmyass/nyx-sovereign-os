/**
 * A document has a stable id, independent of the file's display name. Only an intact document
 * with that name is eligible for replacement. A hand-edited or older unlabelled set stays separate.
 * @module @nyx-os/memory/documents
 */

import { MemoryValidationError } from './errors.ts'
import type { MemoryRecord } from './types.ts'

const PART_SIZE = 1500
const MOST_PARTS = 256

export interface DocumentImport {
  readonly filename: string
  readonly text: string
  readonly preview?: boolean
  readonly replaceId?: string
  readonly allowSharedReplacement?: boolean
}

export interface DocumentResult {
  readonly chars: number
  readonly coverage: number
  readonly chunks: number
  readonly chunksStored: number
  readonly documentId?: string
  readonly previous?: readonly { readonly documentId: string, readonly shared: boolean, readonly chunks: number, readonly beginning: string, readonly updatedAt: number }[]
}

export function splitDocument({ filename, text }: DocumentImport): { chars: number, chunks: string[] } {
  if (!filename || filename.length > 255 || /[\r\n\0]/.test(filename)) throw new MemoryValidationError('Choose a short filename with no line breaks.')
  if (text.includes('\0')) throw new MemoryValidationError('This file contains unreadable text. Nothing was saved (0%).')
  const clean = text.replace(/\r\n?/g, '\n').trim()
  if (clean === '') throw new MemoryValidationError('No readable text found. Nothing was saved (0%).')
  const over = 'This document exceeds 384,000 characters or 256 parts. Nothing was saved (0%).'
  if (clean.length > 2 * PART_SIZE * MOST_PARTS) throw new MemoryValidationError(over)
  const chars = [...clean]
  const chunks: string[] = []
  for (let from = 0; from < chars.length;) {
    let to = Math.min(from + PART_SIZE, chars.length)
    // Memory pages trim trailing whitespace. Carry it under the next part's heading instead.
    while (to > from && !chars[to - 1]?.trim()) to -= 1
    if (from === to || chunks.length === MOST_PARTS) throw new MemoryValidationError(over)
    chunks.push(chars.slice(from, to).join(''))
    from = to
  }
  return { chars: chars.length, chunks }
}

export function versionsOfDocument(filename: string, records: MemoryRecord[]): Map<string, MemoryRecord[]> {
  const groups = new Map<string, MemoryRecord[]>()
  for (const item of records) {
    const id = /^kb:doc:([a-f0-9]{24}):\d+$/.exec(item.key ?? '')?.[1]
    if (id === undefined) continue
    const group = groups.get(id) ?? []
    group.push(item)
    groups.set(id, group)
  }
  for (const [id, group] of groups) {
    const number = (item: MemoryRecord): number => Number(item.key?.split(':').at(-1))
    group.sort((a, b) => number(a) - number(b))
    if (group.some((item, i) => number(item) !== i + 1 || !item.content.startsWith(`[KB ${filename} #${i + 1}/${group.length}]\n`))) groups.delete(id)
  }
  return groups
}
