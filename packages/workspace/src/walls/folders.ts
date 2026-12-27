/**
 * The folders on this computer that the owner lets her programs behind the walls see.
 * @module @nyx-os/workspace/walls/folders
 */

import type { SettingsStore } from '@nyx-os/kernel'
import type { AllowedFolder } from '../types.ts'

const SETTING = 'workspaceFolders'

export function readFolders(settings: SettingsStore): AllowedFolder[] {
  const saved = settings.get(SETTING)
  return (Array.isArray(saved) ? saved : []).flatMap((item) => {
    const { path, mayChange } = (typeof item === 'object' && item !== null ? item : {}) as { path?: unknown, mayChange?: unknown }
    return typeof path === 'string' ? [{ path, mayChange: mayChange === true }] : []
  })
}

export function keepFolders(settings: SettingsStore, folders: readonly AllowedFolder[]): void { settings.set(SETTING, folders) }
