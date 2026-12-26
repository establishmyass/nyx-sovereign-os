import { mkdirSync } from 'node:fs'
import { LocalWorkspace } from '@nyx-os/workspace'

/** A workspace that counts as one of its own, as with a container or walls, but is only a folder. */
export class ApartWorkspace extends LocalWorkspace {
  constructor(root: string) {
    mkdirSync(root, { recursive: true })
    super({ root })
  }
  override isSeparate(): boolean { return true }
}
