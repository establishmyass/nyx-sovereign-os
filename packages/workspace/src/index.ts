/**
 * @nyx-os/workspace — where Nyx keeps files and runs programs.
 * @module @nyx-os/workspace
 */

import { LocalWorkspace } from './local.ts'
import { DoorWorkspace } from './remote.ts'
import type { Workspace, WorkspaceAddress } from './types.ts'

export type * from './types.ts'
export { JOBS } from './types.ts'
export { LocalWorkspace } from './local.ts'
export { DoorWorkspace, WorkspaceAwayError } from './remote.ts'
export { startBesideHer } from './programs.ts'
export { privateGit, type PrivateGit } from './private-git.ts'
export { around, editAnswer, hitsIn, readAnswer, writeAnswer, type Hit } from './answers.ts'
export type { JobOptions } from './jobs.ts'
export { extractDocumentText, isBinaryDocument, readZipEntries, type ExtractedDocument } from './doc-extract.ts'
export { assertReadOnlySql, parseCsvRows } from './data-query.ts'
export { assertSafeFilePath, buildSanitizedChildEnv, wrapSandboxedCommand, type PathConfinementMode, type SandboxMode } from './sandbox.ts'

/** Open the workspace that an address names. With a door it is always the container, and never a folder of this one. `memory` is the folder that her file tools keep out of. */
export function openWorkspace(address: WorkspaceAddress, { memory, ...options }: { readonly watches?: boolean, readonly memory?: string } = {}): Workspace {
  return address.door === undefined ? new LocalWorkspace({ ...address, ...(memory === undefined ? {} : { memory }) }) : new DoorWorkspace({ root: address.root, door: address.door }, options)
}
