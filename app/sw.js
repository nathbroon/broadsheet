// Offline support.
// - App shell (pages, styles, fonts): cache-first, refreshed in the background.
// - Edition and article text: network first; with no connection, the edition saved for offline
//   reading (Settings → Offline reading) is used, otherwise the last one seen.
// - Pictures: cache-first.
// The "bs-offline" cache is filled by the app's "Save for offline" button and is never pruned
// here, so a saved edition survives newer editions arriving before a flight.
const SHELL = 'bs-shell-v19', DATA = 'bs-data-v2', IMG = 'bs-img-v1', OFFLINE = 'bs-offline';
const SHELL_FILES = ['./', 'index.html', 'app.js', 'weather.js', 'manifest.webmanifest', 'looks/victorian.css', 'looks/modern.css', 'looks/briefing.css', 'looks/signal.css', 'looks/river.css', 'looks/deco.css', 'looks/teletext.css', 'looks/wire.css', 'looks/sunday.css', 'looks/papers.css', 'looks/british.css', 'looks/berliner.css', 'looks/nordic.css', 'looks/fraktur.css', 'looks/redtop.css', 'looks/compact.css', 'fonts/oswald-latin-wght-normal.woff2', 'fonts/poiret-one-latin-400-normal.woff2', 'fonts/courier-prime-latin-400-normal.woff2', 'fonts/courier-prime-latin-700-normal.woff2', 'fonts/archivo-latin-wdth-normal.woff2', 'fonts/vt323-latin-400-normal.woff2', 'fonts/inter-latin-wght-normal.woff2', 'fonts/newsreader-latin-wght-normal.woff2', 'fonts/space-grotesk-latin-wght-normal.woff2', 'fonts/ibm-plex-mono-latin-500-normal.woff2', 'icons/icon-192.png', 'icons/icon.svg', 'favicon.ico', 'icons/apple-touch-icon.png', 'fonts/unifrakturmaguntia-latin-400-normal.woff2', 'fonts/im-fell-english-latin-400-normal.woff2', 'fonts/im-fell-english-latin-400-italic.woff2', 'fonts/im-fell-english-sc-latin-400-normal.woff2', 'fonts/old-standard-tt-latin-400-normal.woff2', 'fonts/old-standard-tt-latin-400-italic.woff2', 'fonts/old-standard-tt-latin-700-normal.woff2'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => ![SHELL, DATA, IMG, OFFLINE, 'bs-current', 'bs-saved'].includes(k)).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

const offlineJSON = () => new Response('{"error":"offline"}', { status: 503, headers: { 'Content-Type': 'application/json' } });

async function edition(req) {
  const data = await caches.open(DATA);
  try {
    const res = await fetch(req, { cache: 'no-cache' });
    if (res.ok) data.put(new Request(req.url.split('?')[0]), res.clone());
    return res;
  } catch {
    // No connection: prefer the edition the reader deliberately saved; every one of its stories is on the device.
    const saved = await (await caches.open(OFFLINE)).match(req, { ignoreSearch: true });
    if (saved) return saved;
    return (await data.match(req, { ignoreSearch: true })) || offlineJSON();
  }
}

async function article(req) {
  const data = await caches.open(DATA);
  try {
    const res = await fetch(req, { cache: 'no-cache' });
    if (res.ok) { data.put(new Request(req.url.split('?')[0]), res.clone()); return res; }
    // gone from the site (a story that has left the edition): use a saved or cached copy if there is one
    return (await caches.match(req, { ignoreSearch: true })) || res;
  } catch {
    return (await caches.match(req, { ignoreSearch: true })) || offlineJSON();
  }
}

async function picture(req) {
  const hit = await caches.match(req); // saved-for-offline pictures live in their own cache
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok || res.type === 'opaque') {
    const c = await caches.open(IMG);
    await c.put(req, res.clone());
    c.keys().then(keys => keys.slice(0, Math.max(0, keys.length - 400)).forEach(k => c.delete(k)));
  }
  return res;
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === location.origin) {
    if (url.pathname.endsWith('/data/edition.json')) return e.respondWith(edition(req));
    if (url.pathname.includes('/data/a/')) return e.respondWith(article(req));
    return e.respondWith(caches.open(SHELL).then(async c => {
      const hit = await c.match(req, { ignoreSearch: true });
      const net = fetch(req).then(res => { if (res.ok) c.put(req, res.clone()); return res; }).catch(() => hit || caches.match('./'));
      return hit || net;
    }));
  }
  if (req.destination === 'image') e.respondWith(picture(req).catch(() => Response.error()));
});

// Drop everyday article copies that are no longer in the current edition (never the saved-for-offline ones).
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
