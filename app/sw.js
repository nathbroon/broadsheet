// Offline support: app shell cache-first, edition network-first, article text and images cached as read.
const SHELL = 'bs-shell-v9', DATA = 'bs-data-v2', IMG = 'bs-img-v1';
const SHELL_FILES = ['./', 'index.html', 'app.js', 'weather.js', 'manifest.webmanifest', 'looks/victorian.css', 'looks/modern.css', 'looks/briefing.css', 'looks/signal.css', 'looks/river.css', 'looks/deco.css', 'looks/teletext.css', 'looks/wire.css', 'looks/sunday.css', 'fonts/oswald-latin-wght-normal.woff2', 'fonts/poiret-one-latin-400-normal.woff2', 'fonts/courier-prime-latin-400-normal.woff2', 'fonts/courier-prime-latin-700-normal.woff2', 'fonts/archivo-latin-wdth-normal.woff2', 'fonts/vt323-latin-400-normal.woff2', 'fonts/inter-latin-wght-normal.woff2', 'fonts/newsreader-latin-wght-normal.woff2', 'fonts/space-grotesk-latin-wght-normal.woff2', 'fonts/ibm-plex-mono-latin-500-normal.woff2', 'icons/icon-192.png', 'icons/icon.svg', 'favicon.ico', 'icons/apple-touch-icon.png', 'fonts/unifrakturmaguntia-latin-400-normal.woff2', 'fonts/im-fell-english-latin-400-normal.woff2', 'fonts/im-fell-english-latin-400-italic.woff2', 'fonts/im-fell-english-sc-latin-400-normal.woff2', 'fonts/old-standard-tt-latin-400-normal.woff2', 'fonts/old-standard-tt-latin-400-italic.woff2'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => ![SHELL, DATA, IMG].includes(k)).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

async function networkFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetch(req, { cache: 'no-cache' });
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch {
    return (await cache.match(req)) || new Response('{"error":"offline"}', { status: 503, headers: { 'Content-Type': 'application/json' } });
  }
}
async function cacheFirst(req, cacheName, limit) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok || res.type === 'opaque') {
    await cache.put(req, res.clone());
    if (limit) cache.keys().then(keys => keys.slice(0, Math.max(0, keys.length - limit)).forEach(k => cache.delete(k)));
  }
  return res;
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === location.origin) {
    if (url.pathname.endsWith('/data/edition.json')) return e.respondWith(networkFirst(req, DATA));
    // Article text: fresh copy when online, saved copy when offline.
    if (url.pathname.includes('/data/a/')) return e.respondWith(networkFirst(req, DATA));
    // Shell: serve cached copy straight away, refresh in the background.
    return e.respondWith(caches.open(SHELL).then(async c => {
      const hit = await c.match(req, { ignoreSearch: true });
      const net = fetch(req).then(res => { if (res.ok) c.put(req, res.clone()); return res; }).catch(() => hit);
      return hit || net;
    }));
  }
  if (req.destination === 'image') e.respondWith(cacheFirst(req, IMG, 400).catch(() => Response.error()));
});

// Drop article text that is no longer in the current edition.
self.addEventListener('message', e => {
  if (e.data?.type !== 'prune') return;
  const keep = new Set(e.data.ids);
  e.waitUntil(caches.open(DATA).then(async c => {
    for (const req of await c.keys()) {
      const m = req.url.match(/\/data\/a\/([0-9a-f]+)\.json$/);
      if (m && !keep.has(m[1])) await c.delete(req);
    }
  }));
});
