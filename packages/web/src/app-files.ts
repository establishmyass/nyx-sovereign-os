/**
 * Serves the app: plain HTML, CSS and JavaScript files from `packages/web/app`, with no build step.
 * @module @nyx-os/web/app-files
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeText, type Disposer, type NyxHttpServer } from '@nyx-os/kernel'

// The same place from `src` and from `dist`.
const APP_DIR = fileURLToPath(new URL('../app', import.meta.url))
const SOLID_DIST_DIR = fileURLToPath(new URL('../solid-app/dist', import.meta.url))

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml; charset=utf-8',
}

// Her face for the icon. The drawing is the app's own file, so that both look the same.
const { renderBotFaceSvg } = await import(new URL('../app/js/face-drawing.js', import.meta.url).href) as { renderBotFaceSvg: (look: object, size: number) => string }

const APP_CSP = [
  'default-src \'none\'',
  'script-src \'self\'',
  'style-src \'self\'',
  'img-src \'self\' data: blob:',
  'media-src \'self\' data: blob:',
  'connect-src \'self\'',
  // Pages from the library. A frame can't go anywhere else.
  'frame-src \'self\'',
  'worker-src \'self\'',
  'manifest-src \'self\'',
  'form-action \'self\'',
  'frame-ancestors \'none\'',
  'base-uri \'none\'',
].join('; ')

/** The addresses of the app's own screens. All of them open the same page. */
export const APP_SCREENS = ['/', '/activity', '/plans', '/memory', '/playbooks', '/library', '/helpers', '/connections', '/settings', '/what-works', '/nyx', '/devices'] as const

interface AppFile {
  readonly type: string
  readonly body: Buffer
  readonly etag: string
}

/** Read every file once. A change to any of them changes the version, which makes phones fetch the new app. */
export function loadAppFiles(dir: string = APP_DIR): { readonly files: ReadonlyMap<string, AppFile>, readonly version: string } {
  const files = new Map<string, AppFile>()
  const add = (path: string, body: Buffer): void => {
    const hash = createHash('sha256').update(body).digest('hex').slice(0, 16)
    files.set(path, { type: TYPES[extname(path)] ?? 'application/octet-stream', body, etag: `"${hash}"` })
  }
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const full = join(entry.parentPath, entry.name)
    add(full.slice(dir.length).replaceAll('\\', '/'), readFileSync(full))
  }
  const version = createHash('sha256')
    .update([...files].map(([path, file]) => `${path} ${file.etag}`).sort().join('\n'))
    .digest('hex').slice(0, 12)
  return { files, version }
}

export function registerAppFiles(http: NyxHttpServer): Disposer[] {
  const { files, version } = loadAppFiles()
  const page = files.get('/index.html')
  const worker = files.get('/sw.js')
  const manifest = files.get('/manifest.webmanifest')
  if (page === undefined || worker === undefined || manifest === undefined) throw new Error('The app files are missing.')

  const headers = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' }
  const ROOT_ONLY = new Set(['/index.html', '/sw.js', '/manifest.webmanifest'])
  const offline = [...files.keys()].filter(path => !ROOT_ONLY.has(path)).map(path => `/app${path}`)
  const workerBody = Buffer.from(`const VERSION = '${version}'\nconst FILES = ${JSON.stringify(offline)}\nconst SCREENS = ${JSON.stringify(APP_SCREENS)}\n${worker.body.toString('utf8')}`)

  const solidRoutes: Disposer[] = []
  if (existsSync(join(SOLID_DIST_DIR, 'index.html'))) {
    const solid = loadAppFiles(SOLID_DIST_DIR)
    const solidIndex = solid.files.get('/index.html')
    if (solidIndex !== undefined) {
      for (const path of ['/next', '/next/'] as const) {
        solidRoutes.push(http.register({
          kind: 'exact',
          method: 'GET',
          path,
          auth: 'required',
          handler: (_req, res) => {
            res.writeHead(200, { ...headers, 'content-type': solidIndex.type, 'content-length': solidIndex.body.length, 'cache-control': 'no-cache', 'content-security-policy': APP_CSP })
            res.end(solidIndex.body)
          },
        }))
      }
      solidRoutes.push(http.register({
        kind: 'prefix',
        method: 'GET',
        path: '/next/',
        auth: 'anonymous',
        handler: (req, res, url) => {
          const rel = url.pathname.slice('/next'.length)
          const file = rel === '/index.html' ? undefined : solid.files.get(rel)
          if (file === undefined) {
            res.writeHead(404, headers)
            res.end()
            return
          }
          const common = { ...headers, etag: file.etag, 'cache-control': 'no-cache' }
          if (req.headers['if-none-match'] === file.etag) {
            res.writeHead(304, common)
            res.end()
            return
          }
          res.writeHead(200, { ...common, 'content-type': file.type, 'content-length': file.body.length })
          res.end(file.body)
        },
      }))
    }
  }

  return [
    http.register({
      kind: 'exact',
      method: 'GET',
      path: '/icon.svg',
      auth: 'anonymous',
      handler: (_req, res) => { writeText(res, 200, 'image/svg+xml; charset=utf-8', renderBotFaceSvg({}, 48)) },
    }),
    ...APP_SCREENS.map(path => http.register({
      kind: 'exact',
      method: 'GET',
      path,
      // The page holds nothing private, but a visit without a sign-in should lead to the sign-in.
      auth: 'required',
      handler: (_req, res) => {
        res.writeHead(200, { ...headers, 'content-type': page.type, 'content-length': page.body.length, 'cache-control': 'no-cache', 'content-security-policy': APP_CSP })
        res.end(page.body)
      },
    })),
    ...([['/sw.js', worker.type, workerBody], ['/manifest.webmanifest', manifest.type, manifest.body]] as const).map(([path, type, body]) => http.register({
      kind: 'exact',
      method: 'GET',
      path,
      auth: 'anonymous',
      handler: (_req, res) => {
        res.writeHead(200, { ...headers, 'content-type': type, 'content-length': body.length, 'cache-control': 'no-cache' })
        res.end(body)
      },
    })),
    http.register({
      kind: 'prefix',
      method: 'GET',
      path: '/app/',
      auth: 'anonymous',
      handler: (req, res, url) => {
        // Only names from the list that was read at the start can match, so no path leads anywhere else.
        const rel = url.pathname.slice('/app'.length)
        const file = ROOT_ONLY.has(rel) ? undefined : files.get(rel)
        if (file === undefined) {
          res.writeHead(404, headers)
          res.end()
          return
        }
        const common = { ...headers, etag: file.etag, 'cache-control': 'no-cache' }
        if (req.headers['if-none-match'] === file.etag) {
          res.writeHead(304, common)
          res.end()
          return
        }
        res.writeHead(200, { ...common, 'content-type': file.type, 'content-length': file.body.length })
        res.end(file.body)
      },
    }),
    ...solidRoutes,
  ]
}
