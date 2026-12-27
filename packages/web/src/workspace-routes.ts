/**
 * What keeps her programs away from the owner's files and from Nyx herself, and which folders the owner opens for them.
 * @module @nyx-os/web/workspace-routes
 */

import { realpathSync } from 'node:fs'
import type { CredentialsVault, Disposer, NyxHttpServer, NyxKernel, SettingsStore } from '@nyx-os/kernel'
import { WalledWorkspace, keepFolders, readFolders, whyNotFolder, type AllowedFolder, type Workspace } from '@nyx-os/workspace'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

const MOST = 20

export function registerWorkspaceRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const settings = (): SettingsStore => kernel.require<SettingsStore>('settings')
  const show = (): object => {
    const workspace = kernel.get<Workspace>('workspace')
    if (workspace === undefined) return { kind: 'open', problem: '', root: '', folders: [] }
    return { ...workspace.describe(), root: workspace.root, folders: readFolders(settings()) }
  }
  const post = (path: string, run: (body: JsonBody) => Promise<object>): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => { await sendJson(res, async () => run(await readJson(req, 16_384))) },
  })
  const change = async (folders: readonly AllowedFolder[]): Promise<object> => {
    const workspace = kernel.get<Workspace>('workspace')
    if (!(workspace instanceof WalledWorkspace)) throw new RequestError('This counts only where walls keep her programs apart on this computer.', 409)
    const before = readFolders(settings())
    keepFolders(settings(), folders)
    try {
      await workspace.rebuild()
    } catch (error) {
      keepFolders(settings(), before)
      throw new RequestError(error instanceof Error ? error.message : String(error), 409)
    }
    return show()
  }

  return [
    http.register({ kind: 'exact', method: 'GET', path: '/api/workspace', auth: 'required', handler: async (_req, res) => { await sendJson(res, show) } }),
    post('/api/workspace/folder', async (body) => {
      const [asked, mayChange] = [text(body.path).replace(/(?<=.)\/+$/, ''), body.mayChange === true]
      const why = whyNotFolder(asked, kernel.require<CredentialsVault>('vault').homeDir, { mayChange })
      if (why !== undefined) throw new RequestError(why)
      const path = realpathSync(asked)
      const others = readFolders(settings()).filter(folder => folder.path !== path)
      if (others.length >= MOST) throw new RequestError('These are enough folders. Take one away that she doesn\'t need.')
      return change([...others, { path, mayChange }])
    }),
    post('/api/workspace/folder/remove', async body => change(readFolders(settings()).filter(({ path }) => path !== text(body.path)))),
  ]
}
