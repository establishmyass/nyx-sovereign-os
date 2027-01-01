// The cache name and every ?v= below are content hashes written by scripts/bundle-web.mjs.
const CACHE_NAME = 'nyx-shell-92c72df73439';
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/css/app.css?v=bd3a6550c2e4',
  '/js/theme.js?v=a3e7223c3290',
  '/dist/app.js?v=8501d1135174',
  '/manifest.webmanifest'
];

// All or nothing: if one file cannot be fetched, the previous worker and its cache stay in charge
// and the browser tries again later.
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(
        SHELL_ASSETS.map(async (url) => {
          const resp = await fetch(new Request(url, { cache: 'reload' }));
          if (!resp || !resp.ok) throw new Error(`${url}: HTTP ${resp && resp.status}`);
          await cache.put(url, resp);
        })
      )
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SIGNOUT') {
    event.waitUntil(
      caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
    );
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/downloads/') || url.pathname.startsWith('/webdav') || url.pathname.startsWith('/s/')) {
    return;
  }

  // Immutable Cache-First for versioned (?v=) static bundles & styles (0ms reload!)
  if (url.searchParams.has('v')) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const net = await fetch(req);
        if (net && net.ok) cache.put(req, net.clone()).catch(() => {});
        return net;
      })
    );
    return;
  }

  // Network-First with offline fallback for HTML navigation & manifest
  event.respondWith(
    (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const netResp = await fetch(req, { cache: 'no-cache', signal: controller.signal });
        if (netResp && netResp.ok) {
          const clone = netResp.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, clone)).catch(() => {});
        }
        return netResp;
      } catch {
        const cached = await caches.match(req, { ignoreSearch: true });
        if (cached) return cached;
        return new Response('Offline', { status: 503 });
      } finally {
        clearTimeout(timer);
      }
    })()
  );
});
