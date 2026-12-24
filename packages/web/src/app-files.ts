/**
 * Serves the app: plain HTML, CSS and JavaScript files from `packages/web/app`, with no build step.
 * @module @nyx-os/web/app-files
 */

import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Disposer, NyxHttpServer } from '@nyx-os/kernel'
import { AVATAR_DRAWING_SCRIPT } from './avatar-engine.ts'

// The same place from `src` and from `dist`.
const APP_DIR = fileURLToPath(new URL('../app', import.meta.url))

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml; charset=utf-8',
}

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
export const APP_SCREENS = ['/', '/activity', '/library', '/nyx', '/devices'] as const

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
  // The app draws the same faces as the cockpit.
  add('/js/face-drawing.js', Buffer.from(
    'const esc = value => String(value).replace(/[&<>"\']/g, char => `&#${char.charCodeAt(0)};`)\n'
    + AVATAR_DRAWING_SCRIPT
    + '\nexport { AV_SHAPES, AV_EXPRS, AV_PALETTES, AV_ACCS, DEFAULT_NYX_AVATAR, renderBotFaceSvg }\n',
  ))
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

  const headers = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }
  const offline = [...files.keys()].filter(path => !['/index.html', '/sw.js', '/manifest.webmanifest'].includes(path)).map(path => `/app${path}`)
  const workerBody = Buffer.from(`const VERSION = '${version}'\nconst FILES = ${JSON.stringify(offline)}\n${worker.body.toString('utf8')}`)

  return [
    ...APP_SCREENS.map(path => http.register({
      kind: 'exact',
      method: 'GET',
      path,
      // The page holds nothing private, but a visit without a sign-in should lead to the sign-in.
      auth: 'required',
      handler: (_req, res) => {
        res.writeHead(200, { ...headers, 'content-type': page.type, 'content-length': page.body.length, 'cache-control': 'no-cache', 'content-security-policy': APP_CSP, 'x-frame-options': 'DENY' })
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
        const file = files.get(url.pathname.slice('/app'.length))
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
  ]
}
