/* The server puts VERSION, FILES and SCREENS above this line. */
importScripts('/app/js/db.js')

const CACHE = `nyx-${VERSION}`
const SHELL = '/'

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE)
    await cache.addAll([...FILES, '/icon.svg'].map(path => new Request(path, { cache: 'reload' })))
    const page = await fetch(SHELL, { cache: 'reload' })
    // Signed out, the server answers with the sign-in page. That is not the app.
    if (page.ok && !page.redirected) await cache.put(SHELL, page)
    await self.skipWaiting()
  })())
})

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('nyx-') && name !== CACHE) await caches.delete(name)
    }
    await self.clients.claim()
  })())
})

const withTimeout = (promise, ms) => Promise.race([promise, new Promise((_, reject) => { setTimeout(() => reject(new Error('slow')), ms) })])

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (url.origin !== location.origin) return
  if (event.request.method === 'POST' && url.pathname === '/share-target') {
    event.respondWith(takeShare(event.request))
    return
  }
  if (event.request.method !== 'GET') return
  if (event.request.mode === 'navigate' && SCREENS.includes(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE)
      try {
        const page = await withTimeout(fetch(event.request), 4000)
        if (page.ok && !page.redirected) await cache.put(SHELL, page.clone())
        if (page.status < 500) return page
      } catch {
        // No connection. Open the copy below.
      }
      return await cache.match(SHELL) ?? Response.error()
    })())
    return
  }
  if (url.pathname.startsWith('/app/') || url.pathname === '/icon.svg') {
    event.respondWith(caches.open(CACHE).then(async cache => await cache.match(url.pathname) ?? fetch(event.request)))
  }
})

async function takeShare(request) {
  const form = await request.formData()
  const words = ['title', 'text', 'url'].map(name => form.get(name)).filter(value => typeof value === 'string' && value !== '')
  await NyxDb.addShared({ text: words.join('\n'), files: form.getAll('files').filter(file => file instanceof File) })
  return Response.redirect('/?shared=1', 303)
}

/* Messages that were written without a connection. Android wakes this up when the connection is back. */
self.addEventListener('sync', (event) => {
  if (event.tag === 'nyx-outbox') event.waitUntil(sendOutbox())
})

async function sendOutbox() {
  for (const message of await NyxDb.outbox()) {
    if (message.problem !== undefined) continue
    const response = await post(message.background ? '/api/tasks' : '/api/messages', message)
    if (response.status === 401) {
      const pages = await self.clients.matchAll({ type: 'window' })
      for (const page of pages) page.postMessage({ type: 'signed-out' })
      await NyxDb.wipe()
      return
    }
    if (response.status >= 500) throw new Error('Try again later.')
    if (!response.ok) return
    await NyxDb.dropFromOutbox(message.clientKey)
  }
}

const post = (path, body) => fetch(path, {
  method: 'POST',
  credentials: 'same-origin',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

// Older senders included private text, chat identifiers and actionable approval codes.
// Keep only a fixed destination. Decisions always happen inside the authenticated app.
const destination = message => {
  if (message?.url === '/settings?page=browser') return '/settings?page=browser'
  if (message?.approvalCode || message?.url !== '/') return '/activity'
  return '/'
}

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let url
    try { url = destination(event.data.json()) } catch { url = '/' }
    const pages = await self.clients.matchAll({ type: 'window' })
    // With the app in view, the question or answer is on the screen already.
    if (pages.some(page => page.visibilityState === 'visible' && page.focused)) return
    await self.registration.showNotification('Nyx', {
      body: 'Open Nyx to see the update.',
      tag: 'nyx-' + url,
      icon: '/app/icons/icon-192.png',
      badge: '/app/icons/badge-96.png',
      data: { url },
    })
  })())
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil((async () => {
    const target = new URL(destination(event.notification.data), location.origin)
    const [page] = await self.clients.matchAll({ type: 'window' })
    if (page === undefined) {
      await self.clients.openWindow(target)
      return
    }
    await page.focus()
    page.postMessage({ type: 'open', url: target.pathname + target.search })
  })())
})
