/**
 * @nyx-os/workspace — where Nyx keeps files and runs programs.
 * @module @nyx-os/workspace
 */

import { LocalWorkspace } from './local.ts'
import { DoorWorkspace } from './remote.ts'
import type { Workspace, WorkspaceAddress } from './types.ts'

export type * from './types.ts'
export { JOBS } from './types.ts'
export { changeIntent, changePath } from './change.ts'
export { LocalWorkspace } from './local.ts'
export { DoorWorkspace, SplitDoorWorkspace, WorkspaceAwayError } from './remote.ts'
export { startBesideHer } from './programs.ts'
export { privateGit, type PrivateGit } from './private-git.ts'
export { around, editAnswer, hitsIn, readAnswer, writeAnswer, type Hit } from './answers.ts'
export type { JobOptions } from './jobs.ts'
export { extractDocumentText, isBinaryDocument, readZipEntries, type ExtractedDocument } from './doc-extract.ts'
export { assertReadOnlySql, parseCsvRows } from './data-query.ts'
export { assertSafeFilePath, buildSanitizedChildEnv, type PathLimits } from './sandbox.ts'
export { keepFolders, readFolders } from './walls/folders.ts'
export { NoWallsError, WalledWorkspace, whyNotFolder, type WallOptions } from './walls/index.ts'

/** Open the workspace that an address names. With a door it is always the container, and never a folder of this one. */
export function openWorkspace(address: WorkspaceAddress, options: { readonly watches?: boolean } = {}): Workspace {
  return address.door === undefined ? new LocalWorkspace(address) : new DoorWorkspace({ root: address.root, door: address.door }, options)
}
