/* Service worker: offline app shell for the Strata WebUI (zero deps).
 *
 * Strategy:
 *  - Network-first for the page and static assets (the server sends
 *    no-store, so the network is the source of truth; the cache is only an
 *    offline fallback). First online visit populates the cache.
 *  - Everything else (API calls, the /api/events SSE stream, /qr.svg,
 *    /gen/* images) passes through untouched �?no intercept, no caching.
 *  - Bump VERSION to invalidate the cache after shell-breaking changes.
 */
const VERSION = 'strata-shell-v41';
const SHELL = [
  '/',
  '/index.html',
  '/app.css',
  '/app.js',
  '/host/host.css',
  '/web/tokens.css',
  '/web/components.css',
  '/vendor/katex/katex.min.js',
  '/vendor/katex/katex.min.css',
];
const STATIC_RE = /\.(js|css|svg|png|woff2|webmanifest)$/i;

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches
      .open(VERSION)
      // allSettled tolerantly: one missing asset must not fail the install.
      .then((c) => Promise.allSettled(SHELL.map((u) => c.add(u))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return; // POST /api/* etc: untouched
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // cross-origin: untouched
  const isShell = req.mode === 'navigate' || STATIC_RE.test(url.pathname);
  if (!isShell) return; // /api/*, SSE, /qr.svg, /gen/*: untouched

  e.respondWith(
    (async () => {
      try {
        const fresh = await fetch(req);
        caches.open(VERSION).then((c) => c.put(req, fresh.clone()).catch(() => {}));
        return fresh;
      } catch {
        const cached = await caches.match(req, { ignoreSearch: true });
        if (cached) return cached;
        if (req.mode === 'navigate') {
          // offline fallback: serve the cached chat shell.
          const shell = await caches.match('/index.html');
          if (shell) return shell;
        }
        return new Response('offline', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      }
    })()
  );
});