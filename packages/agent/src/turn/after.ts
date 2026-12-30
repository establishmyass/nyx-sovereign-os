/**
 * The fifth phase of a turn: what follows once the answer stands. It keeps what the owner said about themselves and how
 * they want things done, unless she wrote that down herself. Nothing here can make the answer fail.
 * @module @nyx-os/agent/turn/after
 */

import { isCleanStyleLesson, privateTo } from '@nyx-os/memory'
import { extractCompanionSignals } from '../companion-extractor.ts'
import { wishesIn } from '../learning.ts'
import type { AgentParts } from '../parts.ts'
import type { Turn } from './turn.ts'

export function followUp({ memory, options }: AgentParts, { req, session, reader, isOwners, hasRemembered, hasLearned }: Turn): void {
  if (!isOwners || memory === undefined) return
  if (!hasRemembered && options.autoCaptureMemory !== false) {
    for (const item of extractCompanionSignals(req.message)) {
      try { memory.remember({ ...item, scope: privateTo(reader), trustTier: 'owner-verified', source: 'companion-autocapture', tags: ['auto', 'companion'] }) } catch { /* It is too long, or holds a password. */ }
    }
  }
  if (!hasLearned && options.autoCaptureMemory !== false) {
    for (const wish of wishesIn(req.message)) {
      if (!isCleanStyleLesson(wish, 'owner preferences')) continue
      try { memory.learned.keep({ rule: wish, scope: privateTo(reader), from: 'said', quote: wish, sessionId: session.id }) } catch { /* It holds a password, or it is no rule. */ }
    }
  }
}
