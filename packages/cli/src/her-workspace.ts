/**
 * Opens her workspace the safest way that this computer has: the container that the environment names, or walls around
 * her folder, or only the folder. In the last case she asks before each command, and the app says why.
 * @module @nyx-os/cli/her-workspace
 */

import { mkdirSync } from 'node:fs'
import type { SettingsStore } from '@nyx-os/kernel'
import { DoorWorkspace, SplitDoorWorkspace, LocalWorkspace, NoWallsError, WalledWorkspace, readFolders, type Workspace } from '@nyx-os/workspace'

export interface WorkspacePlace {
  readonly root: string
  /** The folder with the sockets of the container. */
  readonly door?: string | undefined
  readonly offlineDoor?: string | undefined
  readonly homeDir: string
  readonly settings: SettingsStore
  /** Build walls where there is no container. */
  readonly walls: boolean
  /** Names under which the owner reaches Nyx from outside. */
  readonly ownHosts: () => readonly string[]
}

export async function openHerWorkspace({ root, door, offlineDoor, homeDir, settings, walls, ownHosts }: WorkspacePlace): Promise<Workspace> {
  // Nothing of hers ever runs in here then, also when the container is away.
  if (door !== undefined) return offlineDoor ? new SplitDoorWorkspace({ root, door }, offlineDoor) : new DoorWorkspace({ root, door })
  mkdirSync(root, { recursive: true })
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  if (!walls) return new LocalWorkspace({ root, hidden: [homeDir], problem: 'Workspace isolation is off (NYX_WALLS=off).' })
  try {
    return await WalledWorkspace.open({ root, homeDir, ownHosts, folders: () => readFolders(settings) })
  } catch (error) {
    return new LocalWorkspace({ root, hidden: [homeDir], problem: error instanceof NoWallsError ? error.message : `Workspace isolation could not be built: ${error instanceof Error ? error.message : String(error)}` })
  }
}
