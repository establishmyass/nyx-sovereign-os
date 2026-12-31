/**
 * The library in the app: her pages, the trackers, and the files in the workspace.
 * @module @nyx-os/web/library-routes
 */

import { createHash } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { basename, extname } from 'node:path'
import { pipeline } from 'node:stream'
import { LostCellsError, type ArtifactRecord, type NyxAgentService, type TrackerRecord } from '@nyx-os/agent'
import { writeJson, writeText, type Disposer, type NyxHttpServer, type NyxKernel } from '@nyx-os/kernel'
import type { NyxSentinelService } from '@nyx-os/sentinel'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

/** Whatever she wrote runs in a box of its own: no sign-in, nothing from the internet, nothing out. */
const PAGE_CSP = "sandbox allow-scripts; default-src 'none'; img-src data: blob:; media-src data: blob:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; webrtc 'block'; form-action 'none'; base-uri 'none'"

export function writePage(res: ServerResponse, html: string): void {
  writeText(res, 200, 'text/html; charset=utf-8', html, { 'content-security-policy': PAGE_CSP })
}

/** These open in the browser. Everything else is only for saving, so that no file can act as a page of this server. */
const SHOWN: Readonly<Record<string, string>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.csv': 'text/plain; charset=utf-8', '.json': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.mp4': 'video/mp4',
}

const asFile = (name: string, how: 'inline' | 'attachment'): string => `${how}; filename="${name.replace(/[^\x20-\x7e]|["\\%]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16)}`)}`

export function registerLibraryRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const agent = (): NyxAgentService => kernel.require<NyxAgentService>('agent')
  const post = (path: string, run: (body: JsonBody) => object): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => {
      await sendJson(res, async () => {
        const body = await readJson(req, 1_048_576)
        try {
          return run(body)
        } catch (error) {
          throw error instanceof RequestError ? error : new RequestError(error instanceof Error ? error.message : String(error))
        }
      })
    },
  })
  const get = (path: string, handler: (url: URL, res: ServerResponse) => Promise<void> | void): Disposer => http.register({ kind: 'exact', method: 'GET', path, auth: 'required', handler: (_req, res, url) => handler(url, res) })
  const sharedUntil = (id: string): number => { const { until } = agent().library.shareOf(id); return until * 1000 > Date.now() ? until * 1000 : 0 }
  const page = ({ id, title, kind, updatedAt, uses, ownerBot }: ArtifactRecord): object => ({ id, title, kind, updatedAt, uses, ownerBot, sharedUntil: sharedUntil(id) })
  const tracker = ({ id, title, columns, updatedAt, rowCount, ownerBot }: TrackerRecord): object => ({ id, title, kind: 'tracker', columns, updatedAt, rowCount, ownerBot, sharedUntil: sharedUntil(id) })
  const known = (body: JsonBody): string => {
    const id = text(body.id)
    if (agent().library.getPage(id) === undefined && agent().library.getTracker(id) === undefined) throw new RequestError('This is gone.', 404)
    return id
  }
  const list = (value: unknown): { readonly [name: string]: readonly unknown[] } | undefined => Array.isArray(value) ? { value } : undefined

  return [
    get('/api/library', async (_url, res) => {
      const { library } = agent()
      // The workspace can be starting. The rest is here all the same.
      const files = await agent().listFiles(60).catch(() => [])
      writeJson(res, 200, { ok: true, deliveries:library.deliveries(), items: [...library.listTrackers().map(tracker), ...library.listPages().map(page)], files })
    }),
    get('/api/library/item', (url, res) => {
      const { library } = agent()
      const id = url.searchParams.get('id') ?? ''
      const [foundTracker, foundPage] = [library.getTracker(id), library.getPage(id)]
      if (foundTracker !== undefined) writeJson(res, 200, { ok: true, item: tracker(foundTracker), rows: library.rowsOf(id) })
      else if (foundPage !== undefined) writeJson(res, 200, { ok: true, item: page(foundPage), shownAt: Math.max(foundPage.updatedAt, ...foundPage.uses.map(used => library.getTracker(used)?.updatedAt ?? 0)), hasOlder: library.hasOlder(foundPage), uses: foundPage.uses.map(used => library.getTracker(used)?.title).filter(Boolean) })
      else writeJson(res, 404, { ok: false, error: 'This is gone.' })
    }),
    get('/api/library/view', (url, res) => {
      const shown = agent().library.render(url.searchParams.get('id') ?? '')
      if (shown === undefined) writeJson(res, 404, { ok: false, error: 'This is gone.' })
      else writePage(res, shown.html)
    }),
    get('/api/library/download', (url, res) => {
      const file = agent().library.file(url.searchParams.get('id') ?? '')
      if (file === undefined) { writeJson(res, 404, { ok: false, error: 'This is gone.' }); return }
      writeText(res, 200, file.type, file.content, { 'content-disposition': asFile(file.name, 'attachment'), 'content-security-policy': PAGE_CSP })
    }),
    post('/api/library/remove-delivery', body => ({removed:agent().library.removeDelivery(text(body.id))})),
    get('/api/library/file', async (url, res) => {
      const path=url.searchParams.get('path') ?? ''
      const id=url.searchParams.get('delivery')
      const bytes=id===null ? undefined : agent().library.delivery(id,path)
      const file = id===null ? await agent().openFile(path).catch(() => undefined)
        : bytes ? {name:basename(path),size:bytes.length,content:Readable.from([bytes])} : undefined
      if (file === undefined) { writeJson(res, 404, { ok: false, error: 'This file is gone.' }); return }
      // Serve the bytes we checked, even if the workspace changes during this request.
      const expected = url.searchParams.get('sha256')
      let checked: Buffer | undefined
      if (expected !== null) {
        try {
          const chunks: Buffer[] = []
          let size = 0
          if (file.size <= 0 || file.size > 32 * 1024 * 1024) throw new Error('File size changed.')
          for await (const chunk of file.content as AsyncIterable<Buffer>) {
            size += chunk.length
            if (size > file.size) throw new Error('File grew during read.')
            chunks.push(chunk)
          }
          checked = Buffer.concat(chunks)
          if (size !== file.size || createHash('sha256').update(checked).digest('hex') !== expected) throw new Error('File changed.')
        } catch {
          writeJson(res, 409, { ok: false, error: 'This file changed since the check. Open the current copy in the Library.' })
          return
        } finally { file.content.destroy() }
      }
      const type = SHOWN[extname(file.name).toLowerCase()]
      res.writeHead(200, {
        'content-type': type ?? 'application/octet-stream', 'content-length': file.size, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'SAMEORIGIN',
        'content-disposition': asFile(file.name, type === undefined || url.searchParams.has('save') ? 'attachment' : 'inline'),
        // A browser's own viewer for PDF doesn't work in a sandbox. It runs nothing with the sign-in of this server.
        'content-security-policy': type === 'application/pdf' ? "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'" : PAGE_CSP,
      })
      if (checked !== undefined) res.end(checked)
      else pipeline(file.content, res, () => undefined)
    }),
    post('/api/library/tracker', (body) => {
      const id = text(body.id)
      const { library } = agent()
      if (id === '') {
        const made = library.addTracker({ title: text(body.title), columns: list(body.columns)?.value ?? [], rows: list(body.rows)?.value ?? [] })
        agent().noteLibraryChange(made.id)
        return { item: tracker(made) }
      }
      const [columns, add, change, remove] = [body.columns, body.add, body.change, body.remove].map(value => list(value)?.value)
      let next: TrackerRecord
      try {
        ({ tracker: next } = library.changeTracker(id, { title: text(body.title), ...(columns === undefined ? {} : { columns }), ...(add === undefined ? {} : { add }), ...(change === undefined ? {} : { change }), ...(remove === undefined ? {} : { remove }), ...(body.loseCells === true ? { loseCells: true } : {}) }))
      } catch (error) {
        // The app asks the owner, and comes back with their yes.
        if (error instanceof LostCellsError) return { losesCells: error.cells }
        throw error
      }
      if (columns !== undefined) kernel.get<NyxSentinelService>('sentinel')?.trustItem(id)
      kernel.get<NyxSentinelService>('sentinel')?.trustAddresses(JSON.stringify([add, change]))
      agent().noteLibraryChange(id)
      return { item: tracker(next), rows: library.rowsOf(id) }
    }),
    post('/api/library/rename', (body) => {
      const id = known(body)
      if (text(body.title) === '') throw new RequestError('Write a name.')
      if (agent().library.getPage(id) === undefined) agent().library.changeTracker(id, { title: text(body.title) })
      else agent().library.changePage(id, { title: text(body.title) })
      agent().noteLibraryChange(id)
      return {}
    }),
    post('/api/library/undo', (body) => {
      const id = known(body)
      agent().library.undoPage(id)
      agent().noteLibraryChange(id)
      return {}
    }),
    post('/api/library/share', (body) => {
      const id = known(body)
      const { path, until } = agent().shareItem(id, Number(body.hours))
      const address = agent().addressForOthers()
      return { path, link: `${address ?? http.baseUrl}${path}`, until: until * 1000, worksForOthers: address !== undefined }
    }),
    post('/api/library/stop-sharing', (body) => {
      const id = known(body)
      agent().library.stopSharing(id)
      agent().noteLibraryChange(id)
      return {}
    }),
    post('/api/library/delete', (body) => {
      const id = known(body)
      agent().library.remove(id)
      agent().noteLibraryChange(id)
      return {}
    }),
  ]
}
