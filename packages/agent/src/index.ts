/**
 * @nyx-os/agent — her turns, her conversations, her plans, her helpers, her skills and her library.
 *
 * Where to look:
 * - `service.ts` puts everything together and is what the rest of Nyx talks to.
 * - `turn/` is what happens between a message and its answer, in five phases.
 * - `live-runs.ts` decides which turn is next, and goes on after a restart.
 * - `plans.ts`, `helpers.ts` and `idle.ts` start turns of their own.
 * - `weapons/` holds the tools that she brings along.
 * @module @nyx-os/agent
 */

export { NyxAgentService } from './service.ts'
export type { AgentChatEvent, AgentChatRequest, AgentChatResult, FinishedAnswer, NyxAgentOptions, OpenRun } from './types.ts'
export type { RunRecord, RunStatus, RunStreamEvent } from './runs.ts'

export { AREAS, areaOf } from './abilities.ts'
export { AudienceMismatchError, toolsForAudience, type ChatAudience } from './audience.ts'
export { extractCompanionSignals, type ExtractedMemorySignal } from './companion-extractor.ts'
export { computeNextCronRunMs, parseCronExpression, type ParsedCron } from './cron.ts'
export { KNOWN_VAULT_SECRET_KEYS } from './known-keys.ts'
export { LibraryStore, LostCellsError, signShareToken, verifyShareToken, type ArtifactKind, type ArtifactRecord, type CellValue, type SavedRow, type TrackerColumn, type TrackerRecord } from './library.ts'
export { isBareZone, isTimeZone, ownerTime, readClock, readOwnerTime, zoneName, zoneOfClock } from './owner-time.ts'
export { ReceivedFiles } from './received-files.ts'
export { AgentSessionStore, repairToolTranscript, type PlanTrigger, type ScheduleKind, type ScheduledTaskRecord, type SessionRecord, type StoredMessageRecord } from './session-store.ts'
export { SkillStore, parseSkillMd, type PendingSkillDiff, type SkillEntry } from './skills.ts'
export { TeammateStore, type TeammateRecord, type UpsertTeammateInput } from './teammates.ts'
export { searchToolSchemas, selectToolsForTurn } from './tool-router.ts'
export { createCoreWeapons } from './weapons/core-weapons.ts'
export { SERVER_CARE_OFF, askServerCare, createServerCareTools } from './weapons/server-care.ts'
export { assertSafeExternalUrl, trySearch, type SearchTrial } from './weapons/web.ts'

// What other packages used to find here.
export { extractReadableHtml } from '@nyx-os/kernel'
export {
  assertReadOnlySql,
  assertSafeFilePath,
  buildSanitizedChildEnv,
  extractDocumentText,
  isBinaryDocument,
  parseCsvRows,
  readZipEntries,
  wrapSandboxedCommand,
  type ExtractedDocument,
  type PathConfinementMode,
  type SandboxMode,
  type WorkspaceFile,
} from '@nyx-os/workspace'
