/**
 * The files that come with a message: what the model reads of them, and where the files themselves stay.
 * @module @nyx-os/agent/turn/files
 */

import type { LlmAttachment } from '@nyx-os/llm'
import { extractDocumentText } from '@nyx-os/workspace'
import { showReceived, type ReceivedFiles } from '../received-files.ts'

/** Where the text of a file begins in a message. */
export const DOCUMENT_START = '\n\n[Attached Document: '
const MAX_DOCUMENT_CHARS = 24_000

/** The words of a message, without the text of its files. */
export function ownPart(content: string): string {
  const at = content.indexOf(DOCUMENT_START)
  return at === -1 ? content : content.slice(0, at)
}

/** The text of its files, or nothing. */
export const filePart = (content: string): string => content.slice(ownPart(content).length)

/** The message as the model gets it: documents as text, and as a file too where the provider reads them itself. */
export function readFiles(message: string, attachments: readonly LlmAttachment[], route: string, hideKeys: (text: string) => string): { content: string, attachments: LlmAttachment[] } {
  const provider = route.includes('/') ? route.slice(0, route.indexOf('/')).toLowerCase() : 'deepseek'
  const readsDocuments = provider === 'anthropic' || provider === 'google'
  let content = message
  const kept: LlmAttachment[] = []
  for (const file of attachments) {
    if (file.kind !== 'document') {
      kept.push(file)
      continue
    }
    try {
      const { text, kind } = extractDocumentText(Buffer.from(file.dataBase64 ?? '', 'base64'), file.filename ?? file.mimeType)
      if ((file.dataBase64 ?? '') !== '' && text.trim() !== '') content += `${DOCUMENT_START}${file.filename ?? 'document'} (${kind})]\n${hideKeys(text.slice(0, MAX_DOCUMENT_CHARS))}`
    } catch {
      // A broken file is no reason to leave the message without an answer.
    }
    if (readsDocuments) kept.push(file)
  }
  return { content, attachments: kept }
}

/** Keep the files of a message as they are, and say in a line each how she gets at them. */
export function keepFiles(received: ReceivedFiles | undefined, sessionId: string, attachments: readonly LlmAttachment[]): string[] {
  if (received === undefined) return []
  return attachments.filter(file => file.kind !== 'audio' && (file.dataBase64 ?? '') !== '').flatMap((file, index) => {
    const { filename, label } = file as { readonly filename?: string, readonly label?: string }
    const name = filename ?? label ?? `${file.kind === 'image' ? 'picture' : 'file'}-${index + 1}.${/^image\/(\w+)/.exec(file.mimeType)?.[1]?.replace('jpeg', 'jpg') ?? 'bin'}`
    try {
      return [showReceived(received.keep(sessionId, name, Buffer.from(file.dataBase64 ?? '', 'base64')))]
    } catch {
      // A full disk isn't one either.
      return []
    }
  })
}

/** Pictures and files that a tool brings back beside its text. */
export function filesOf(raw: unknown): LlmAttachment[] {
  const files = typeof raw === 'object' && raw !== null ? (raw as { readonly __nyxAttachments?: unknown }).__nyxAttachments : undefined
  if (!Array.isArray(files)) return []
  return files.filter((item): item is LlmAttachment => typeof item === 'object' && item !== null && 'kind' in item && 'mimeType' in item)
}
