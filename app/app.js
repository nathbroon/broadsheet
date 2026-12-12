import { getWeather, findPlace, wxIcon, WX_DEFAULT } from './weather.js';
// Broadsheet — a personal newspaper. Everything it learns stays in this browser (IndexedDB).

const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const main = $('#main');

// ---------------------------------------------------------------- storage
const db = (() => {
  let p;
  const open = () => p ||= new Promise((res, rej) => {
    const r = indexedDB.open('broadsheet', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const tx = async (mode, fn) => { const d = await open(); return new Promise((res, rej) => {
    const t = d.transaction('kv', mode); const req = fn(t.objectStore('kv'));
    t.oncomplete = () => res(req?.result); t.onerror = () => rej(t.error);
  }); };
  return { get: k => tx('readonly', s => s.get(k)), set: (k, v) => tx('readwrite', s => s.put(v, k)), del: k => tx('readwrite', s => s.delete(k)) };
})();

const DEFAULT_PREFS = { theme: 'auto', scale: 1, hiddenSources: [], passphrase: '', look: 'victorian' };
const freshModel = () => ({ weights: {}, signals: 0, lastDecay: Date.now(), history: [] });
function markSeen() { state.lastSeen = Date.now(); try { localStorage.setItem('bs-lastSeen', String(state.lastSeen)); } catch {} }
const state = { edition: null, prefs: { ...DEFAULT_PREFS }, model: freshModel(), keyCache: null, reading: null };

async function loadLocal() {
  state.prefs = { ...DEFAULT_PREFS, ...(await db.get('prefs').catch(() => null) || {}) };
  if (!state.prefs.passphrase) { try { state.prefs.passphrase = localStorage.getItem('bs-pass') || ''; } catch {} }
  try { const lk = localStorage.getItem('bs-look'); if (lk && !(await db.get('prefs').catch(() => null))?.look) state.prefs.look = lk; } catch {}
  state.model = { ...freshModel(), ...(await db.get('model').catch(() => null) || {}) };
  // "New since you last looked": the previous visit's time; this visit is remembered when the app is put away.
  try { state.lastSeen = +localStorage.getItem('bs-lastSeen') || 0; } catch { state.lastSeen = 0; }
  // Interests fade slowly (about 3% a day) so the paper follows what you read now.
  const days = (Date.now() - state.model.lastDecay) / 864e5;
  if (days >= 1) {
    const f = Math.pow(0.97, Math.floor(days));
    for (const k in state.model.weights) {
      state.model.weights[k] *= f;
      if (Math.abs(state.model.weights[k]) < 0.02) delete state.model.weights[k];
    }
    state.model.lastDecay = Date.now();
    saveModel();
  }
  applyPrefs();
}
const saveModel = () => db.set('model', state.model).catch(() => {});
const savePrefs = () => { try { localStorage.setItem('bs-pass', state.prefs.passphrase || ''); } catch {} return db.set('prefs', state.prefs).catch(() => {}); };

// Browser chrome (Safari tab bar, desktop app title bar) takes the colour of the current format and theme.
function syncThemeColor() {
  const bg = getComputedStyle(document.documentElement).backgroundColor;
  if (bg && bg !== 'rgba(0, 0, 0, 0)') document.querySelectorAll('meta[name="theme-color"]').forEach(m => m.setAttribute('content', bg));
}
function applyPrefs() {
  applyLook();
  requestAnimationFrame(syncThemeColor);
  document.querySelectorAll('link[data-look-css]').forEach(l => l.addEventListener('load', syncThemeColor, { once: true }));
  const root = document.documentElement;
  root.dataset.theme = state.prefs.theme;
  root.style.setProperty('--scale', state.prefs.scale);
}

// ---------------------------------------------------------------- learning
const FACTOR = { src: 0.5, sec: 0.7, kw: 0.35 };
const features = a => [`src:${a.source}`, `sec:${a.section}`, ...(a.keywords || []).map(k => `kw:${k}`)];
const isNew = () => state.model.signals < 5;

function affinity(a) {
  const w = state.model.weights; let s = 0;
  for (const f of features(a)) s += (w[f] || 0) * (f.startsWith('kw:') ? 0.6 : 1);
  return Math.tanh(s / 6); // -1 … 1
}
function learn(a, amount, kind) {
  const w = state.model.weights;
  for (const f of features(a)) {
    const k = FACTOR[f.split(':')[0]];
    w[f] = Math.max(-20, Math.min(20, (w[f] || 0) + amount * k));
  }
  state.model.signals++;
  const h = state.model.history;
  const last = h.find(x => x.id === a.id);
  if (last) { last.at = Date.now(); last.kind = kind; last.amount = +(last.amount + amount).toFixed(2); }
  else h.unshift({ id: a.id, title: a.title, source: a.sourceName, section: a.section, at: Date.now(), kind, amount: +amount.toFixed(2) });
  h.splice(300);
  saveModel();
}
const readIds = () => new Set(state.model.history.filter(h => h.kind !== 'less').map(h => h.id));

function score(a, read) {
  const ageH = Math.max(0, (Date.now() - Date.parse(a.published)) / 36e5);
  let s = 0.45 * a.importance + 0.4 * affinity(a) + 0.15 * Math.exp(-ageH / 18);
  if (read.has(a.id)) s -= 0.5;
  return s;
}

function reasons(a, broaden) {
  const out = [];
  const w = state.model.weights;
  if (broaden) out.push(isNew() ? 'One of the most important stories today' : 'Important today, and outside your usual reading — included to keep the paper broad');
  const sec = w[`sec:${a.section}`] || 0, src = w[`src:${a.source}`] || 0;
  if (sec > 1) out.push(`You often read ${a.section}`);
  if (src > 1) out.push(`You read a lot from ${a.sourceName}`);
  const kws = (a.keywords || []).filter(k => (w[`kw:${k}`] || 0) > 0.6).slice(0, 3);
  if (kws.length) out.push(`Matches topics you read about: ${kws.join(', ')}`);
  if (a.outlets > 2) out.push(`Covered by ${a.outlets} outlets`);
  else if (a.importance > 0.6) out.push('Prominent in its section today');
  if (sec < -1) out.push(`You tend to skip ${a.section}, but it ranked highly today`);
  if (!out.length) out.push(isNew() ? 'Ranked by importance and freshness while Broadsheet learns what you like' : 'Fresh and prominent in its section');
  return out;
}

// ---------------------------------------------------------------- data
// The edition you are reading stays put. A newer one is offered with a bar ("New edition · tap to read") and only
// replaces the pages when you tap it, refresh, or come back after a long break. The one in use is kept on the device,
// so a reload (or iOS closing the app while you read elsewhere) brings back exactly the same paper.
const CURRENT = 'bs-current', SAVED = 'bs-saved', AWAY = 45 * 6e4;
async function fetchEdition({ bust = false } = {}) {
  const res = await fetch(`data/edition.json${bust ? `?t=${Date.now()}` : ''}`, { cache: bust ? 'no-store' : 'no-cache' });
  if (!res.ok) throw new Error(`edition ${res.status}`);
  return { ed: await res.json(), offline: +res.headers.get('X-Broadsheet-Saved') || 0 };
}
async function loadEdition(opts) { const { ed, offline } = await fetchEdition(opts); adoptEdition(ed, offline); }
async function loadCurrent() {
  try { const r = await (await caches.open(CURRENT)).match('current-edition'); return r ? await r.json() : null; } catch { return null; }
}
const newer = (x, y) => Date.parse(x.generated) > Date.parse(y.generated);
async function checkForNewEdition() {
  try {
    const { ed, offline } = await fetchEdition();
    if (state.edition && newer(ed, state.edition)) { state.pending = { ed, offline }; edBar(); }
  } catch {}
}
function edBar() {
  let bar = $('#edbar');
  const show = !!state.pending && !routeNow().startsWith('#/a/');
  if (!show) { if (bar) bar.hidden = true; return; }
  if (!bar) { document.body.insertAdjacentHTML('beforeend', '<div id="edbar" class="edbar" role="status"><button data-adopt></button><button data-edbar-later aria-label="Not now">×</button></div>'); bar = $('#edbar'); }
  bar.querySelector('[data-adopt]').textContent = `New edition · ${fmtTime(new Date(state.pending.ed.generated))} · tap to read`;
  bar.hidden = false;
}
function adoptEdition(ed, offline = 0) {
  state.edition = ed;
  state.offlineSaved = offline;
  state.pending = null; edBar();
  caches.open(CURRENT).then(c => c.put('current-edition', new Response(JSON.stringify(ed), { headers: { 'Content-Type': 'application/json' } }))).catch(() => {});
  state.byId = Object.fromEntries(state.edition.articles.map(a => [a.id, a]));
  if (state.edition.extras && !state.edition.sections.includes('Miscellany')) state.edition.sections.push('Miscellany');
  syncSavedSection();
  state.tt = null; // teletext page numbers are per edition
  if (state.edition.crypto?.salt !== state.keyCache?.salt) state.keyCache = null;
  // Prefetch article text in the background so the whole edition is readable offline.
  setTimeout(prefetchEdition, 2500);
}
async function prefetchEdition() {
  const ids = state.edition.articles.filter(a => a.hasBody).map(a => a.id);
  navigator.serviceWorker?.controller?.postMessage({ type: 'prune', ids: [...ids, ...savedList().map(x => x.id)] });
  let i = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (i < ids.length) { const id = ids[i++]; try { await fetch(`data/a/${id}.json`); } catch {} }
  }));
}
// ---------------------------------------------------------------- saved for later
// Saved stories keep their place (newest saved first) until you remove them, whatever new editions bring,
// and their text and picture are stored on the device so they can be read offline.
const savedList = () => state.saved || (state.saved = (() => { try { return JSON.parse(localStorage.getItem('bs-saved') || '[]'); } catch { return []; } })());
const isSaved = id => savedList().some(x => x.id === id);
const bookmark = on => `<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M6.5 3.5h11v17l-5.5-4-5.5 4z" fill="${on ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>`;
const saveBtn = (a, cls = 'save') => `<button class="${cls}" data-save="${a.id}" aria-pressed="${isSaved(a.id)}" aria-label="${isSaved(a.id) ? 'Remove from Saved' : 'Save to read later'}" title="${isSaved(a.id) ? 'Saved · tap to remove' : 'Save to read later'}">${bookmark(isSaved(a.id))}${cls === 'save' ? '' : `<span>${isSaved(a.id) ? 'Saved' : 'Save'}</span>`}</button>`;
function syncSavedSection() {
  const s = state.edition?.sections; if (!s) return;
  const k = s.indexOf('Saved');
  if (savedList().length && k < 0) s.unshift('Saved'); else if (!savedList().length && k >= 0) s.splice(k, 1);
}
async function toggleSave(id) {
  const list = savedList(), k = list.findIndex(x => x.id === id);
  if (k >= 0) {
    list.splice(k, 1); toast('Removed from Saved');
    caches.open(SAVED).then(c => c.delete(`data/a/${id}.json`)).catch(() => {});
  } else {
    const a = state.byId[id]; if (!a) return;
    list.unshift({ ...a, savedAt: Date.now() }); toast('Saved · find it under Saved, even after new editions');
  }
  try { localStorage.setItem('bs-saved', JSON.stringify(list)); } catch {}
  syncSavedSection();
  document.querySelectorAll(`[data-save="${id}"]`).forEach(b => { b.outerHTML = saveBtn(state.byId[id] || { id }, b.className); });
  renderChrome();
  if (routeNow() === '#/s/Saved' && k >= 0) document.querySelector(`.saved-list [data-id="${id}"]`)?.remove();
  if (k < 0) try {
    const a = state.byId[id], c = await caches.open(SAVED);
    const r = await fetch(`data/a/${id}.json`); if (r.ok) await c.put(`data/a/${id}.json`, r);
    if (a.image) await c.put(a.image, await fetch(a.image, { mode: 'no-cors' }));
  } catch {}
}
function savedPage() {
  const list = savedList(), read = readIds(), look = L();
  main.innerHTML = `<div class="saved-page"><h2 class="page-head">${esc(look.label('Saved'))}</h2>
    <p class="saved-note">${list.length ? 'Saved stories stay here, newest first, until you remove them, and they can be read offline.' : 'Nothing saved yet. Tap the bookmark on any story to keep it here for later.'}</p>
    <div class="saved-list">${list.map((a, n) => { try { return look.card(state.byId[a.id] || a, { read, n: n + 1, size: 'normal' }); }
      catch { return `<article class="item" data-id="${a.id}"><h3 class="headline"><a href="#/a/${a.id}">${esc(a.title)}</a></h3>${actions(a)}</article>`; } }).join('')}</div></div>`;
}

const visible = () => state.edition.articles.filter(a => !state.prefs.hiddenSources.includes(a.source));

// ---------------------------------------------------------------- decryption (extracted text)
const b64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
async function deriveKey(pass) {
  const c = state.edition.crypto;
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: b64(c.salt), iterations: c.iter, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
}
async function decrypt(key, enc) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64(enc.iv) }, key, b64(enc.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}
async function getKey() {
  const c = state.edition.crypto;
  if (!c || !state.prefs.passphrase) return null;
  if (state.keyCache?.salt === c.salt) return state.keyCache.key;
  const key = await deriveKey(state.prefs.passphrase);
  try { await decrypt(key, c.check); } catch { return null; }
  state.keyCache = { salt: c.salt, key };
  return key;
}

// ---------------------------------------------------------------- offline reading
// Saves the whole current edition (text and pictures) into a cache the service worker keeps until it is replaced.
const OFFLINE_CACHE = 'bs-offline';
const offlineMeta = () => { try { return JSON.parse(localStorage.getItem('bs-offline') || 'null'); } catch { return null; } };
async function saveOffline(onProgress, { pictures = true } = {}) {
  if (!('caches' in window)) throw new Error('This browser can’t store pages for offline reading.');
  navigator.storage?.persist?.().catch(() => {});
  const ed = state.edition;
  const arts = ed.articles.filter(a => a.hasBody && !state.prefs.hiddenSources.includes(a.source));
  await caches.delete(OFFLINE_CACHE);
  const cache = await caches.open(OFFLINE_CACHE);
  const key = await getKey().catch(() => null);
  const imgs = new Set(arts.map(a => a.image).filter(Boolean));
  [ed.extras?.picture?.src, ed.extras?.featured?.thumb].filter(Boolean).forEach(u => imgs.add(u)); // the Miscellany's pictures too
  let done = 0, failed = 0;
  const total = arts.length;
  let i = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (i < arts.length) {
      const a = arts[i++];
      try {
        const url = new URL(`data/a/${a.id}.json`, location.href).href;
        const res = await fetch(url, { cache: 'no-cache' });
        if (!res.ok) throw new Error(res.status);
        await cache.put(url, res.clone());
        if (pictures) {
          const data = await res.json();
          let body = data.body;
          if (data.enc && key) body = (await decrypt(key, data.enc).catch(() => ({}))).body;
          (body || '').replace(/<img[^>]+src="([^"]+)"/g, (_, src) => imgs.add(src.replace(/&amp;/g, '&')));
        }
      } catch { failed++; }
      onProgress?.(++done, total, 'stories');
    }
  }));
  if (pictures) {
    const list = [...imgs]; let k = 0, n = 0; imgs.saved = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (k < list.length) {
        const src = list[k++];
        try { const r = await fetch(src, { mode: 'no-cors' }); await cache.put(src, r); imgs.saved++; } catch {}
        onProgress?.(++n, list.length, 'pictures');
      }
    }));
  }
  // The edition itself goes in last, so it is only used offline once everything it points to is stored.
  const savedAt = Date.now();
  await cache.put(new URL('data/edition.json', location.href).href,
    new Response(JSON.stringify(ed), { headers: { 'Content-Type': 'application/json', 'X-Broadsheet-Saved': String(savedAt) } }));
  const est = await navigator.storage?.estimate?.().catch(() => null);
  const meta = { at: savedAt, edition: ed.generated, stories: total - failed, failed, pictures: pictures ? imgs.saved || 0 : 0, mb: est?.usage ? +(est.usage / 1048576).toFixed(1) : null };
  try { localStorage.setItem('bs-offline', JSON.stringify(meta)); } catch {}
  return meta;
}
async function removeOffline() { await caches.delete(OFFLINE_CACHE); try { localStorage.removeItem('bs-offline'); } catch {} }

// ---------------------------------------------------------------- formatting
const fmtDate = d => d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const fmtTime = d => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
function ago(iso) {
  const m = Math.round((Date.now() - Date.parse(iso)) / 6e4);
  if (!Number.isFinite(m)) return '';
  if (m < 60) return `${Math.max(1, m)} min ago`;
  if (m < 60 * 24) return `${Math.round(m / 60)} h ago`;
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

// Longreads is a section of its own made from every long piece, whatever its home section.
const inSection = (a, s) => s === 'Longreads' ? !!a.long : a.section === s;
// Comment pieces are labelled as such, with the writer's name, so they're never mistaken for reporting.
const secTag = a => a.tone === 'leader' ? 'Leader' : a.tone === 'letters' ? 'Letters' : a.tone === 'obituary' ? 'Obituary'
  : a.tone === 'comment' ? `Opinion${a.byline ? ` · ${a.byline}` : ''}` : a.section;
const SEC_KEY = s => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
const VICTORIAN = { World: 'Foreign Intelligence', UK: 'Home News', Denmark: 'Danish Affairs', Science: 'Science & Discovery',
  Technology: 'Invention & Industry', Business: 'Commerce & Finance', Culture: 'Arts & Letters', Longreads: 'The Long Read', Scotland: 'Scottish Affairs', Comics: 'Cartoons & Comic Cuts', Kitchen: 'Household Management',
  Opinion: 'Leaders & Opinion', Obituaries: 'Obituaries', Miscellany: 'The Miscellany', Saved: 'Kept for Later' };
const darkNow = () => state.prefs.theme === 'dark' || (state.prefs.theme === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
const ORD = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve'];
const dayOfYear = d => Math.floor((d - new Date(d.getFullYear(), 0, 0)) / 864e5);
const ICON_SUN = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
const ICON_MOON = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>';
const themeIcon = () => darkNow() ? ICON_SUN : ICON_MOON;
const editionName = d => { const h = d.getHours(); return h < 12 ? 'Morning' : h < 17 ? 'Afternoon' : 'Evening'; };
const whyAttr = (a, broaden) => encodeURIComponent(JSON.stringify(reasons(a, broaden)));
const actions = (a, broaden) => `<span class="card-actions">${saveBtn(a)}
  <button class="why" data-why="${whyAttr(a, broaden)}" aria-label="Why this story?" title="Why this story?">?</button>
  <button class="less" data-less="${a.id}" aria-label="Show less like this" title="Less like this">−</button></span>`;
const routeNow = () => location.hash || '#/';
const chipsNav = (front = 'For you') => { const r = routeNow(); return `<nav class="chips" aria-label="Sections"><a href="#/" class="chip" ${r === '#/' ? 'aria-current="page"' : ''}>${front}</a>${
  state.edition.sections.map(s => `<a href="#/s/${s}" class="chip" ${r === `#/s/${s}` ? 'aria-current="page"' : ''}>${s}</a>`).join('')}</nav>`; };
const linkOut = a => `<a href="${esc(a.url)}" target="_blank" rel="noopener" lang="${a.lang}">${esc(a.title)}</a>`;
const initials = name => name.replace(/^The /, '').split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase();

// Ranked stories, split into those readable in the app and headline-only "wires".
// Each edition's order is worked out once and then kept: opening a story, reading it or the paper learning from it
// never reshuffles the pages. Stories you've read stay where they were (shown as read); only "Less like this" removes one.
// A new order is worked out when you take a new edition or change which sources you hide.
function ranked() {
  const read = readIds();
  const key = `${state.edition.id}|${state.prefs.hiddenSources.join(',')}`;
  let f = state.frozen?.key === key ? state.frozen : null;
  if (!f) { try { f = JSON.parse(localStorage.getItem('bs-frozen') || 'null'); } catch {} if (f?.key !== key) f = null; }
  if (!f) {
    const all = visible().map(a => ({ id: a.id, s: score(a, read), aff: affinity(a) })).sort((x, y) => y.s - x.s);
    f = { key, order: all.map(x => x.id), aff: Object.fromEntries(all.map(x => [x.id, +x.aff.toFixed(3)])), read: [...read].filter(id => state.byId[id]) };
    try { localStorage.setItem('bs-frozen', JSON.stringify(f)); } catch {}
  }
  state.frozen = f;
  const less = new Set(state.model.history.filter(h => h.kind === 'less').map(h => h.id));
  const all = f.order.map(id => state.byId[id]).filter(a => a && !less.has(a.id)).map(a => ({ a, aff: f.aff[a.id] ?? 0 }));
  return { read, layoutRead: new Set(f.read), arts: all.filter(x => x.a.hasBody), wires: all.filter(x => !x.a.hasBody).map(x => x.a) };
}
// A front-page plan shared by every format: lead, top stories, ~20% broadening, per-section picks.
function plan({ top: nTop = 4, broaden: nB = 4, perSection = 4 } = {}) {
  const r = ranked(); const used = new Set(), twins = new Set();
  // A story almost identical to one already on the page is left off (it's linked from that story instead).
  const take = (list, n) => { const out = []; for (const x of list) { if (out.length >= n) break; if (!used.has(x.a.id) && !twins.has(x.a.id)) { used.add(x.a.id); (x.a.near || []).forEach(id => twins.add(id)); out.push(x.a); } } return out; };
  const news = r.arts.filter(x => !x.a.kind && !x.a.tone); // comics, recipes, comment and obituaries never lead the paper
  const unread = news.filter(x => !r.layoutRead.has(x.a.id)); // as it was when the edition was laid out
  const lead = take(unread, 1)[0] || take(news, 1)[0];
  state.leadId = lead?.id;
  const brief = unread.filter(x => x.a !== lead).slice(0, 5).map(x => x.a);
  const comics = r.arts.filter(x => x.a.kind === 'comic');
  const comic = take(comics.filter(x => x.a.source === 'punch'), 1)[0] || take(comics, 1)[0] || null;
  const recipe = take(r.arts.filter(x => x.a.kind === 'recipe'), 1)[0] || null;
  const top = take(news, nTop);
  const broaden = take([...news].filter(x => x.aff <= 0.05).sort((x, y) => y.a.importance - x.a.importance), nB);
  const picked = {};
  for (const s of [...state.edition.sections].sort((x, y) => (y === 'Longreads') - (x === 'Longreads')))
    picked[s] = take(r.arts.filter(x => inSection(x.a, s)), s === 'Longreads' ? Math.max(3, perSection) : perSection);
  const sections = state.edition.sections.map(s => ({ s, items: picked[s] })).filter(x => x.items.length);
  return { ...r, brief, lead, top, broaden, sections, comic, recipe };
}

// ---------------------------------------------------------------- weather glue
const wxLoc = () => state.prefs.weatherLoc || WX_DEFAULT;
const wxSlot = () => state.prefs.weatherOff ? '' : `<div id="wx" class="wx-slot">${state.wx ? L().weather(state.wx) : ''}</div>`;
async function refreshWeather(force = false) {
  if (state.prefs.weatherOff) return;
  const wx = await getWeather(wxLoc(), { force });
  if (!wx) return;
  state.wx = wx;
  const el = document.getElementById('wx');
  if (el) el.innerHTML = L().weather(wx);
  document.querySelectorAll('.misc-box.mb-almanac').forEach(b => { b.innerHTML = `<h3 class="misc-h">${esc(ML('almanac'))}</h3>${MISC_PARTS.almanac()}`; });
}
const hoursStrip = wx => `<div class="wx-hours" aria-label="Next hours">${wx.hours.map(h => `<span><small>${h.time}</small>${wxIcon(h.kind, 18)}<b>${h.temp}°</b>${h.p >= 30 ? `<em>${h.p}%</em>` : '<em></em>'}</span>`).join('')}</div>`;
const refreshBtn = (text, cls = 'refresh') => `<button class="${cls}" data-refresh title="Check for a newer edition">${text}</button>`;


// Teletext page numbers: stories 101–189 in front-page order; sections on fixed pages.
const TT_SECTIONS = { World: 210, UK: 220, Scotland: 225, Denmark: 230, Science: 240, Technology: 250, Business: 260, Culture: 270, Saved: 190, Opinion: 275, Longreads: 280, Obituaries: 285, Comics: 290, Kitchen: 300, Miscellany: 500 };
function ttAssign(list) {
  state.tt ||= { byId: {}, byNum: {}, next: 101 };
  for (const a of list) {
    if (state.tt.byId[a.id]) continue;
    if (state.tt.next > 189) break;
    state.tt.byId[a.id] = state.tt.next; state.tt.byNum[state.tt.next] = a.id; state.tt.next++;
  }
}
const ttNum = id => state.tt?.byId[id];
function ttGo(n) {
  n = parseInt(n, 10);
  if (state.tt?.byNum[n]) location.hash = `#/a/${state.tt.byNum[n]}`;
  else { const s = Object.entries(TT_SECTIONS).find(([, v]) => v === n); if (s) location.hash = `#/s/${s[0]}`;
    else if (n === 199) location.hash = '#/sections'; else if (n === 800) location.hash = '#/settings';
    else { location.hash = '#/'; if (n === 400) setTimeout(() => document.getElementById('wx')?.scrollIntoView({ block: 'center' }), 50); else if (n !== 100) toast(`P${n} NOT IN TRANSMISSION`); } }
}
setInterval(() => { const c = document.getElementById('ttClock'); if (c) c.textContent = new Date().toLocaleTimeString('en-GB'); }, 1000);
document.addEventListener('submit', ev => {
  if (!ev.target.matches('[data-ttgo]')) return;
  ev.preventDefault(); const inp = ev.target.querySelector('input'); ttGo(inp.value); inp.value = ''; inp.blur();
});
// Wire service helpers
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const wireStamp = d => `${String(d.getDate()).padStart(2, '0')}-${MONTHS[d.getMonth()]}-${String(d.getFullYear()).slice(2)} ${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
const wireTime = d => d.toDateString() === new Date().toDateString() ? `${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}` : wireStamp(d);
const wireSlug = a => `BC-${a.section.toUpperCase()}-${(a.keywords || []).slice(0, 2).join('-').toUpperCase() || 'NEWS'}`;

// Comics show the picture itself on the page; every format uses this card, styled by its own stylesheet.
function comicCard(a, read, small = false) {
  return `<article class="item comic-card${small ? ' comic-small' : ''}${read?.has(a.id) ? ' is-read' : ''}" data-id="${a.id}" data-sec="comics">
    <div class="kicker">${esc(a.sourceName)}${a.byline ? ` · ${esc(a.byline)}` : ''}</div>
    <h3 class="headline"><a href="#/a/${a.id}">${esc(a.title.replace(/^xkcd: /, ''))}</a></h3>
    <a class="comic-link" href="#/a/${a.id}" aria-label="Open the cartoon: ${esc(a.title)}"><img class="comic-img" src="${esc(a.image)}" alt="${esc(a.standfirst || a.title)}" loading="lazy"></a>
    <div class="meta"><span>${esc(small ? 'Tap to see it full size' : a.standfirst ? 'Tap for the caption' : a.sourceName)}</span>${actions(a)}</div></article>`;
}


// ---------------------------------------------------------------- the Miscellany (back-page ephemera)
// Quotations, top tens, anniversaries, deaths, the almanac, the exchanges and a picture: built from edition.extras
// (Wikipedia, Wikiquote, ECB rates) plus things worked out here (most-covered stories, moon, sun, calendar).
const MISC_LABELS = {
  default: { quotes: 'Three quotes for today', top: 'Top 10 stories', read: 'Most read on Wikipedia', otd: 'On this day', born: 'Born today', died: 'Died on this day',
    deaths: 'Recent deaths', almanac: 'Almanac', fx: 'Currencies', picture: 'Picture of the day', featured: 'Featured article', news: 'In the news', more: 'More in the Miscellany', band: 'Miscellany' },
  victorian: { quotes: 'Sayings of the Day', top: 'The Ten Most Reported', read: 'Most Consulted in the Encyclopaedia', otd: 'On This Day in Former Years', born: 'Born This Day',
    died: 'Died This Day', deaths: 'Deaths Lately Announced', almanac: 'The Almanack', fx: 'The Exchanges', picture: 'Picture of the Day', featured: 'From the Encyclopaedia',
    news: 'Intelligence in Brief', more: 'Further miscellany within', band: 'The Miscellany' },
  briefing: { quotes: 'Three quotes', more: 'Open the Miscellany', band: 'Miscellany' },
  signal: { quotes: 'Quotes', top: 'Top 10 · most covered', read: 'Top 10 · Wikipedia', fx: 'DKK rates', band: 'Data & miscellany' },
  river: { quotes: 'Quotes', band: 'Miscellany' },
  deco: { quotes: 'Wise Words', top: 'The Top Ten', read: 'What the World Is Reading', otd: 'Yesteryear', deaths: 'Passed Away', almanac: 'Almanac', fx: 'Money Markets', band: 'Odds & Ends' },
  teletext: { band: 'MISCELLANY P500' },
  wire: { band: 'BC-MISCELLANY' },
  sunday: { quotes: 'Quotes of the day', top: 'The top ten', read: 'What everyone is reading', otd: 'This day in history', deaths: 'Lives remembered', fx: 'Money', band: 'Bits & pieces' },
};
const ML = k => { const look = state.prefs.look; const v = MISC_LABELS[look]?.[k] || MISC_LABELS.default[k];
  return look === 'teletext' || look === 'wire' ? v.toUpperCase() : v; };
const extLink = (url, text) => url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${text}</a>` : text;

// The moon, worked out from a known new moon (6 Jan 2000, 18:14 UTC) and the mean synodic month.
function moonPhase(d = new Date()) {
  const syn = 29.530588853, days = (d - Date.UTC(2000, 0, 6, 18, 14)) / 864e5;
  const p = ((days / syn) % 1 + 1) % 1;
  const names = ['New moon', 'Waxing crescent', 'First quarter', 'Waxing gibbous', 'Full moon', 'Waning gibbous', 'Last quarter', 'Waning crescent'];
  const toFull = ((0.5 - p + 1) % 1) * syn, toNew = ((1 - p) % 1) * syn;
  return { p, name: names[Math.round(p * 8) % 8], lit: Math.round((1 - Math.cos(2 * Math.PI * p)) / 2 * 100),
    nextFull: new Date(d.getTime() + toFull * 864e5), nextNew: new Date(d.getTime() + toNew * 864e5) };
}
function moonSvg(phase, size = 34) {
  // On paper the shadowed part is inked; on a dark screen the lit part glows.
  const p = darkNow() ? phase : (phase + 0.5) % 1;
  const r = 10, k = Math.cos(2 * Math.PI * p), wax = p < 0.5;
  const lit = p < 0.02 || p > 0.98 ? '' : p > 0.48 && p < 0.52 ? `<circle r="${r}" fill="currentColor"/>`
    : `<path fill="currentColor" d="M0,${-r} A${r},${r} 0 0 ${wax ? 1 : 0} 0,${r} A${(Math.abs(k) * r).toFixed(2)},${r} 0 0 ${wax ? (k > 0 ? 0 : 1) : (k > 0 ? 1 : 0)} 0,${-r} Z"/>`;
  return `<svg class="moon" width="${size}" height="${size}" viewBox="-11 -11 22 22" aria-hidden="true"><circle r="${r}" fill="none" stroke="currentColor" stroke-width=".8" opacity=".55"/>${lit}</svg>`;
}
const isoWeek = d => { const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())); const day = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - day);
  return Math.ceil(((t - Date.UTC(t.getUTCFullYear(), 0, 1)) / 864e5 + 1) / 7); };
const mins = s => { const [h, m] = String(s || '').split(':').map(Number); return h * 60 + m; };
function almanac(now = new Date()) {
  const y = now.getFullYear(), leap = (y % 4 === 0 && y % 100) || y % 400 === 0;
  const xmas = new Date(y, 11, 25), toXmas = Math.ceil((xmas - new Date(y, now.getMonth(), now.getDate())) / 864e5);
  const moon = moonPhase(now); const wx = state.wx;
  const len = wx?.sunrise && wx?.sunset ? mins(wx.sunset) - mins(wx.sunrise) : null;
  return { day: dayOfYear(now), of: leap ? 366 : 365, week: isoWeek(now), toXmas: toXmas >= 0 ? toXmas : null, moon,
    sunrise: wx?.sunrise, sunset: wx?.sunset, place: wx?.name, daylen: len > 0 ? `${Math.floor(len / 60)} h ${len % 60} min` : null };
}
function sparkSvg(vals, w = 64, h = 18) {
  if (!vals?.length) return '';
  const lo = Math.min(...vals), hi = Math.max(...vals), span = hi - lo || 1;
  const pts = vals.map((v, k) => `${(k / (vals.length - 1) * w).toFixed(1)},${(h - 1 - (v - lo) / span * (h - 2)).toFixed(1)}`).join(' ');
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>`;
}
const shortDate = iso => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
// The most widely covered stories in this edition (news only).
const topTen = () => visible().filter(a => a.hasBody && !a.kind && !a.tone)
  .sort((a, b) => (b.outlets - a.outlets) || (b.importance - a.importance)).slice(0, 10);

const MISC_PARTS = {
  quotes: x => x.quotes?.length && `<ul class="misc-quotes">${x.quotes.map(q => `<li><blockquote>${esc(q.text)}</blockquote>
      <cite>${extLink(q.url, esc(q.by))}${q.source ? `, <span>${esc(q.source)}</span>` : ''}</cite></li>`).join('')}</ul>`,
  top: () => { const t = topTen(); return t.length && `<ol class="misc-list misc-top">${t.map(a => `<li><a href="#/a/${a.id}" lang="${a.lang}">${esc(a.title)}</a>${a.outlets > 1 ? ` <span>${a.outlets} outlets</span>` : ''}</li>`).join('')}</ol>`; },
  read: x => x.mostread?.length && `<ol class="misc-list misc-read">${x.mostread.map(a => `<li>${extLink(a.url, esc(a.title))}${a.desc ? ` <span>${esc(a.desc)}</span>` : ''}</li>`).join('')}</ol>`,
  otd: (x, full) => x.onthisday?.length && `<ul class="misc-years">${x.onthisday.slice(0, full ? 8 : 4).map(e => `<li><b>${e.year}</b> ${extLink(e.url, esc(e.text))}</li>`).join('')}</ul>`,
  born: x => x.born?.length && `<ul class="misc-years">${x.born.map(e => `<li><b>${e.year}</b> ${extLink(e.url, esc(e.text))}</li>`).join('')}</ul>`,
  died: x => x.died?.length && `<ul class="misc-years">${x.died.map(e => `<li><b>${e.year}</b> ${extLink(e.url, esc(e.text))}</li>`).join('')}</ul>`,
  deaths: (x, full) => {
    const obits = visible().filter(a => a.tone === 'obituary' && a.hasBody).slice(0, full ? 6 : 2);
    const list = (x.deaths || []).slice(0, full ? 14 : 6);
    if (!list.length && !obits.length) return '';
    return `${obits.length ? `<ul class="misc-obits">${obits.map(a => `<li><a href="#/a/${a.id}">${esc(a.title.replace(/ obituary$/i, ''))}</a> <span>${esc(a.standfirst)}</span></li>`).join('')}</ul>` : ''}
      <ul class="misc-deaths">${list.map(p => `<li>${extLink(p.url, `<b>${esc(p.name)}</b>`)}${p.age ? `, ${p.age}` : ''}, ${esc(p.who)} <span>${shortDate(p.date)}</span></li>`).join('')}</ul>
      ${visible().some(a => a.tone === 'obituary') ? `<a class="misc-more" href="#/s/Obituaries">${esc(L().label('Obituaries'))} →</a>` : ''}`;
  },
  almanac: () => { const a = almanac(); const m = a.moon; const nf = m.nextFull.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
    return `<div class="misc-almanac">${moonSvg(m.p)}<dl>
      <div><dt>Day</dt><dd>${a.day} of ${a.of} · week ${a.week}</dd></div>
      ${a.sunrise ? `<div><dt>Sun${a.place ? ` · ${esc(a.place)}` : ''}</dt><dd>rises ${a.sunrise}, sets ${a.sunset}${a.daylen ? ` · ${a.daylen} of daylight` : ''}</dd></div>` : ''}
      <div><dt>Moon</dt><dd>${m.name}, ${m.lit}% lit · ${m.name === 'Full moon' ? 'new moon' : 'full moon'} ${m.name === 'Full moon' ? m.nextNew.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }) : nf}</dd></div>
      ${a.toXmas ? `<div><dt>Christmas</dt><dd>${a.toXmas} day${a.toXmas === 1 ? '' : 's'} to go</dd></div>` : a.toXmas === 0 ? '<div><dt>Today</dt><dd>Merry Christmas</dd></div>' : ''}
    </dl></div>`; },
  fx: x => x.markets?.rates?.length && `<table class="misc-fx"><caption>Kroner per unit · ECB, ${shortDate(x.markets.date)}</caption><tbody>${x.markets.rates.map(r => `<tr>
      <th scope="row">${r.unit > 1 ? r.unit + ' ' : ''}${r.code}</th><td class="fx-rate">${r.rate.toFixed(r.rate < 1 ? 4 : 3)}</td>
      <td class="fx-ch ${r.change > 0 ? 'up' : r.change < 0 ? 'down' : ''}">${r.change > 0 ? '▲' : r.change < 0 ? '▼' : '='} ${Math.abs(r.change).toFixed(2)}%</td>
      <td class="fx-spark" title="Last 30 working days">${sparkSvg(r.spark)}</td></tr>`).join('')}</tbody></table>`,
  picture: x => x.picture?.src && `<figure class="misc-picture">${extLink(x.picture.url, `<img src="${esc(x.picture.src)}" alt="${esc(x.picture.desc || x.picture.title)}" loading="lazy"${x.picture.w ? ` width="${x.picture.w}" height="${x.picture.h}"` : ''}>`)}
      <figcaption>${esc(x.picture.desc || x.picture.title)} <span>${esc([x.picture.artist, x.picture.licence].filter(Boolean).join(' · '))}</span></figcaption></figure>`,
  featured: x => x.featured && `<div class="misc-featured">${x.featured.thumb ? `<img src="${esc(x.featured.thumb)}" alt="" loading="lazy">` : ''}
      <h4>${extLink(x.featured.url, esc(x.featured.title))}</h4><p>${esc(x.featured.extract)}</p></div>`,
  news: x => x.inthenews?.length && `<ul class="misc-list misc-news">${x.inthenews.map(n => `<li>${extLink(n.url, esc(n.text))}</li>`).join('')}</ul>`,
};
const MISC_FRONT = ['quotes', 'top', 'almanac', 'otd', 'fx', 'deaths', 'read'];
const MISC_FULL = ['quotes', 'top', 'read', 'almanac', 'picture', 'otd', 'born', 'died', 'deaths', 'fx', 'featured', 'news'];
function miscBoxes(keys, full) {
  const x = state.edition.extras || {};
  return keys.map(k => { const html = MISC_PARTS[k](x, full); return html ? `<section class="misc-box mb-${k}"><h3 class="misc-h">${esc(ML(k))}</h3>${html}</section>` : ''; }).join('');
}
const miscCredits = () => (state.edition.extras?.credits || []).length ? `<p class="misc-credits">${state.edition.extras.credits.map(esc).join(' · ')}. Top 10 stories and the almanac are worked out from this edition.</p>` : '';
// A band for the bottom of each front page, and a whole page of it.
function miscBand() {
  if (!state.edition.extras && !topTen().length) return '';
  return `<section class="misc-band" data-sec="miscellany" aria-label="${esc(ML('band'))}"><h2 class="misc-band-h"><a href="#/s/Miscellany">${esc(ML('band'))}</a></h2>
    <div class="misc-grid">${miscBoxes(MISC_FRONT, false)}</div><a class="misc-more misc-all" href="#/s/Miscellany">${esc(ML('more'))} →</a></section>`;
}
function miscPage() {
  const look = state.prefs.look;
  const head = look === 'teletext' ? `<h2 class="page-head">MISCELLANY <span>P500</span></h2>` : look === 'wire' ? `<div class="slug desk">DESK: MISCELLANY</div>` : `<h2 class="page-head">${esc(L().label('Miscellany'))}</h2>`;
  return `<div class="${look === 'wire' ? 'paper ' : ''}misc-page" data-sec="miscellany">${head}<div class="misc-grid misc-full">${miscBoxes(MISC_FULL, true)}</div>${miscCredits()}</div>`;
}


// ---------------------------------------------------------------- world newspaper formats
// Six formats modelled on newspaper traditions rather than on any one title, so each keeps The Broadsheet's own name.
// They share one structure (masthead with ears, puffs, a lead zone, ruled sections) and differ in type, colour and grid.
function paperLook(o) {
  const lab = s => o.labels?.[s] || s;
  const imgFor = size => (o.images || ['lead']).includes(size);
  return {
    name: o.name, blurb: o.blurb, css: ['looks/modern.css', 'looks/papers.css', `looks/${o.id}.css`],
    back: o.back || '← Front page', dock: o.dock || ['Front page', 'Sections', 'You'],
    label: lab, empty: o.empty || 'No stories in this edition yet.',
    header(e) {
      const now = new Date(), gen = new Date(e.generated), r = routeNow();
      const date = now.toLocaleDateString(o.locale || 'en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
      const n = visible().filter(a => a.hasBody).length;
      const ears = o.ears ? o.ears(now, n, e) : [`No. ${dayOfYear(now) + 365 * (now.getFullYear() - 2026)}`, `${n} stories · free`];
      return `<header class="wp-head">
        <div class="wp-mast"><div class="wp-ear wp-ear-l">${ears[0]}</div>
          <h1 class="wp-title"><a href="#/">${o.title || 'The Broadsheet'}</a></h1>
          <div class="wp-ear wp-ear-r">${ears[1]}</div></div>
        ${o.motto ? `<p class="wp-motto">${o.motto}</p>` : ''}
        <div class="wp-dateline"><span class="wp-date">${esc(date)}</span>${refreshBtn(`${o.updated || 'Updated'} ${fmtTime(gen)} ↻`, 'wp-upd')}
          <button class="wp-theme" data-theme-toggle aria-label="Switch between day and night">${themeIcon()}</button></div>
        <nav class="wp-nav" aria-label="Sections">${[['#/', o.frontLabel || 'Front page'], ...e.sections.map(s => [`#/s/${s}`, lab(s)])]
          .map(([h, t]) => `<a href="${h}" ${r === h ? 'aria-current="page"' : ''}>${esc(t)}</a>`).join('')}</nav>
      </header>`;
    },
    colophon: live => `<p>${o.colophonLead || 'Compiled from'} ${live}. Every article links to its original; the text belongs to its publisher.</p><p>The Broadsheet · ${esc(o.name)} format · Nathan Brown, Croftware</p>`,
    weather: wx => `<div class="wp-wx"><span class="wp-wx-ico">${wxIcon(wx.kind, 30)}</span><span class="wp-wx-t">${wx.temp}°</span>
      <span class="wp-wx-x"><b>${esc(o.weatherTitle || 'Weather')} · ${esc(wx.name)}</b> ${esc(wx.text)}, high ${wx.hi}°, low ${wx.lo}°. ${esc(wx.outlook)}.</span></div>`,
    card(a, { size = 'normal', broaden = false, read } = {}) {
      if (a.kind === 'comic') return comicCard(a, read, size === 'small');
      const img = a.image && imgFor(size) ? `<img class="wp-img" src="${esc(a.image)}" alt="" loading="lazy">` : '';
      const meta = [a.tone && a.byline ? '' : a.sourceName, a.readingMinutes ? `${a.readingMinutes} min` : '', ago(a.published), a.outlets > 1 ? `${a.outlets} outlets` : ''].filter(Boolean).join(' · ');
      const kick = (o.kicker ? o.kicker(a, size) : esc(secTag(a)))
        + (broaden ? ` <b class="wp-new">${esc(o.newLabel || 'Beyond your usual')}</b>` : '');
      return `<article class="item wp-card wp-${size}${img ? ' has-img' : ''}${read?.has(a.id) ? ' is-read' : ''}" data-id="${a.id}" data-sec="${SEC_KEY(a.section)}">${img}
        <div class="wp-body"><div class="kicker">${kick}</div>
        <h3 class="headline"><a href="#/a/${a.id}" lang="${a.lang}">${esc(a.title)}</a></h3>
        ${a.standfirst && size !== 'small' && !(o.noDeck || []).includes(size) ? `<p class="standfirst" lang="${a.lang}">${esc(a.standfirst)}</p>` : ''}
        <div class="meta"><span>${esc(meta)}</span>${actions(a, broaden)}</div></div></article>`;
    },
    telegraph(list, n = 10) {
      if (!list.length) return '';
      return `<section class="telegraph wp-wires" aria-label="Headlines elsewhere"><h2 class="wp-sh">${esc(o.wiresTitle || 'Elsewhere')}</h2>
        <p class="tg-note">Headline and summary only; each opens on the outlet’s own site.</p>
        <ul>${list.slice(0, n).map(a => `<li>${linkOut(a)} <span>${esc(a.sourceName)}, ${ago(a.published)}</span></li>`).join('')}</ul></section>`;
    },
    front() {
      const p = plan({ top: o.top || 5, broaden: 4, perSection: o.perSection || 4 }); const L = this; const read = p.read;
      if (!p.lead) return `<p class="empty">${L.empty}</p>`;
      const longread = p.sections.find(x => x.s === 'Longreads')?.items[0];
      const leader = o.leader && visible().find(a => a.tone === 'leader');
      const puff = (a, k) => a ? `<a class="wp-puff" href="#/a/${a.id}" data-sec="${SEC_KEY(a.section)}">${a.kind === 'comic' && a.image ? `<img src="${esc(a.image)}" alt="" loading="lazy">` : ''}
        <span class="wp-puff-k">${esc(k)}</span><span class="wp-puff-t">${esc(a.title)}</span></a>` : '';
      const puffs = o.puffs ? `<nav class="wp-puffs" aria-label="Also today">${puff(longread, lab('Longreads'))}${puff(p.recipe, lab('Kitchen'))}${puff(p.comic, lab('Comics'))}</nav>` : '';
      const [second, rest] = [p.top.slice(0, o.second ?? 2), p.top.slice(o.second ?? 2)];
      return `${puffs}
        <section class="wp-top">
          <div class="wp-lead-zone">${L.card(p.lead, { size: 'lead', read })}</div>
          ${second.length ? `<div class="wp-second-zone">${second.map(a => L.card(a, { size: 'second', read })).join('')}</div>` : ''}
          <aside class="wp-rail">${wxSlot()}
            ${leader ? `<div class="wp-leader"><h2 class="wp-sh">${esc(o.leaderTitle || 'The leader')}</h2>${L.card(leader, { size: 'normal', read })}</div>` : ''}
            <div class="wp-brief"><h2 class="wp-sh">${esc(o.briefTitle || 'In brief')}</h2>
            <ol>${p.brief.map(a => `<li data-sec="${SEC_KEY(a.section)}"><a href="#/a/${a.id}" lang="${a.lang}">${esc(a.title)}</a> <span>${esc(a.sourceName)}</span></li>`).join('')}</ol></div></aside>
        </section>
        ${rest.length ? `<section class="wp-row">${rest.map(a => L.card(a, { size: 'normal', read })).join('')}</section>` : ''}
        ${p.broaden.length ? `<section class="wp-sec wp-broaden"><h2 class="wp-sh">${esc(isNew() ? (o.alsoTitle || 'Also important today') : (o.broadenTitle || 'Beyond your usual reading'))}</h2>
          <div class="wp-grid">${p.broaden.map(a => L.card(a, { size: 'small', broaden: true, read })).join('')}</div></section>` : ''}
        ${p.sections.map(({ s, items }) => `<section class="wp-sec" data-sec="${SEC_KEY(s)}"><h2 class="wp-sh"><a href="#/s/${s}">${esc(lab(s))}</a></h2>
          <div class="wp-grid">${items.map((a, k) => L.card(a, { size: k === 0 ? 'feature' : 'small', read })).join('')}</div></section>`).join('')}
        ${miscBand()}${L.telegraph(p.wires)}`;
    },
    section(name) {
      const { read, arts, wires } = ranked(); const L = this;
      const list = arts.filter(x => inSection(x.a, name)); const sw = wires.filter(a => inSection(a, name));
      return `<h2 class="page-head wp-page-head">${esc(lab(name))}</h2>
        ${list.length ? `<section class="wp-top wp-top-solo"><div class="wp-lead-zone">${L.card(list[0].a, { size: 'lead', read })}</div></section>
          <div class="wp-grid wp-grid-page">${list.slice(1).map(x => L.card(x.a, { size: 'normal', read })).join('')}</div>` : ''}
        ${L.telegraph(sw, 20)}${!list.length && !sw.length ? '<p class="empty">Nothing in this section in the current edition.</p>' : ''}`;
    },
    index(counts) {
      return `<h2 class="page-head wp-page-head">${esc(o.indexTitle || 'Sections')}</h2><ol class="wp-index">${state.edition.sections.map(s =>
        `<li data-sec="${SEC_KEY(s)}"><a href="#/s/${s}"><span>${esc(lab(s))}</span><span class="wp-count">${counts[s] || 0}</span></a></li>`).join('')}</ol>`;
    },
  };
}
const upper = s => esc(String(s).toUpperCase());
const WORLD = {
  british: paperLook({
    id: 'british', name: 'British broadsheet', puffs: true, images: ['lead', 'second', 'feature'], noDeck: ['second'],
    blurb: 'A London quality broadsheet: puffs above a centred serif masthead with ears, a picture-led front page, small-caps section heads and fine column rules.',
    ears: (now, n) => [`<b>${now.toLocaleDateString('en-GB', { weekday: 'long' })}</b><span>No. ${dayOfYear(now) + 365 * (now.getFullYear() - 2026)}</span>`, `<b>Free</b><span>${n} stories today</span>`],
    briefTitle: 'News in brief', wiresTitle: 'Elsewhere in the papers', updated: 'Latest edition', indexTitle: 'Inside today',
    labels: { UK: 'Home news', World: 'World news', Opinion: 'Leaders & comment', Culture: 'Arts', Longreads: 'The long read', Kitchen: 'Cookery', Comics: 'Cartoons', Miscellany: 'Miscellany' },
  }),
  berliner: paperLook({
    id: 'berliner', name: 'Berliner', puffs: true, images: ['lead', 'second', 'feature'], second: 2,
    blurb: 'The mid-size European format: a bold left-aligned masthead, a colour for every section, picture-led stories on a crisp modern grid.',
    ears: (now, n) => ['', `${n} stories`], briefTitle: 'The briefing', wiresTitle: 'Also reported', updated: 'Updated', indexTitle: 'Sections',
    kicker: a => `<span class="wp-kdot"></span>${esc(secTag(a))}`,
  }),
  nordic: paperLook({
    id: 'nordic', name: 'Nordic daily', locale: 'da-DK', images: ['lead', 'second', 'feature', 'normal'], top: 5, second: 2,
    blurb: 'A Scandinavian daily: a red masthead bar, heavy sans-serif headlines, big pictures and plain, uncluttered columns. The date is in Danish.',
    title: 'Broadsheet', ears: (now, n) => [`Uge ${isoWeek(now)}`, `${n} artikler`], frontLabel: 'Forside', back: '← Forside', dock: ['Forside', 'Sektioner', 'Dig'],
    briefTitle: 'Kort nyt · In brief', wiresTitle: 'Andre medier · Elsewhere', updated: 'Opdateret', weatherTitle: 'Vejret', indexTitle: 'Sektioner',
    kicker: (a, size) => size === 'lead' ? `<span class="wp-flag">${esc(secTag(a))}</span>` : esc(secTag(a)),
  }),
  fraktur: paperLook({
    id: 'fraktur', name: 'German daily', locale: 'de-DE', images: [], leader: true, top: 4, second: 2, perSection: 5,
    blurb: 'A German quality daily of the old school: Fraktur masthead, a text-led front page without pictures, the leader in the first column and ruled columns. The date is in German.',
    title: 'The Broadsheet', motto: 'Zeitung für Deutschland, Dänemark und die Welt', ears: (now, n) => [`Nr. ${dayOfYear(now)}`, `${n} Beiträge`],
    leaderTitle: 'Leitartikel · The leader', briefTitle: 'Kurz gemeldet · In brief', wiresTitle: 'Agenturmeldungen · Wires', updated: 'Stand', weatherTitle: 'Wetter',
    labels: { Culture: 'Feuilleton', Opinion: 'Meinung · Opinion', Business: 'Wirtschaft · Business', Miscellany: 'Vermischtes · Miscellany' }, indexTitle: 'Inhalt · Contents',
  }),
  redtop: paperLook({
    id: 'redtop', name: 'Red-top tabloid', puffs: true, images: ['lead', 'second', 'feature', 'normal'], second: 2, noDeck: ['second', 'normal', 'feature'],
    blurb: 'A British tabloid: a red masthead block, a giant splash headline over the picture, reversed banners, puffs above and punchy short reads.',
    title: 'Broadsheet', ears: (now, n) => [`<b>${now.toLocaleDateString('en-GB', { weekday: 'long' }).toUpperCase()}</b>FREE`, `<b>${n}</b>STORIES`],
    frontLabel: 'News', briefTitle: 'In 60 seconds', wiresTitle: 'From the wires', updated: 'Updated', newLabel: 'NEW TO YOU', indexTitle: 'What’s inside',
    kicker: (a, size) => size === 'lead' ? `<span class="wp-flash">${a.outlets > 2 ? 'Big story' : 'Top story'}</span>` : upper(secTag(a)),
    labels: { Culture: 'Showbiz & arts', Opinion: 'Comment', Longreads: 'Big read', Kitchen: 'Food', Comics: 'Funnies' },
  }),
  compact: paperLook({
    id: 'compact', name: 'Compact', puffs: true, images: ['lead', 'feature'], second: 3, noDeck: [],
    blurb: 'A compact quality daily: one strong picture-led cover story, elegant serif headlines with italic decks, puffs and a tidy two-column inside.',
    ears: (now, n) => [now.toLocaleDateString('en-GB', { weekday: 'long' }), `${n} stories`], briefTitle: 'Today in brief', wiresTitle: 'Also reported', indexTitle: 'Inside',
    labels: { Longreads: 'The long read', Opinion: 'Comment' },
  }),
};

// ---------------------------------------------------------------- formats
const LOOKS = {
  victorian: {
    name: 'Victorian', blurb: 'A Victorian broadsheet, tidied for a phone: blackletter masthead, ruled columns, gaslight at night.',
    css: ['looks/victorian.css'], back: '← Front Page', dock: ['Front Page', 'Sections', 'The Reader'],
    label: s => VICTORIAN[s] || s, empty: 'No intelligence has arrived for this edition.',
    header(e) {
      const now = new Date(); const gen = new Date(e.generated); const r = routeNow();
      const date = now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
      return `<header class="masthead">
        <div class="ears">
          <div class="ear"><span>No. ${dayOfYear(now)} · Vol. ${ORD[now.getFullYear() - 2025] || 'I'}</span><span>Price: Gratis</span></div>
          <h1 class="title"><a href="#/">The Broadsheet</a></h1>
          <div class="ear ear-right"><span>${visible().filter(a => a.hasBody).length} Articles</span><span>${e.sources.filter(s => s.count).length} Papers</span></div>
        </div>
        <div class="dateline">${refreshBtn(`<span class="dl-wide">${editionName(gen)} Ed. · </span>${fmtTime(gen)} ↻`, 'dl-btn')}<span class="dl-date">${esc(date)}</span>
          <button class="lamp" data-theme-toggle aria-label="Switch between day and night">${darkNow() ? 'Daylight' : 'Gaslight'}</button></div>
        <nav class="sections" aria-label="Sections">${[`<a href="#/" ${r === '#/' ? 'aria-current="page"' : ''}>Front Page</a>`,
          ...e.sections.map(s => `<a href="#/s/${s}" ${r === `#/s/${s}` ? 'aria-current="page"' : ''}>${s}</a>`)].join('')}</nav>
      </header>`;
    },
    colophon: live => `<p>Intelligence gathered from ${live}. Every article links to its original; the text belongs to its publisher.</p><p>Printed and published by Nathan Brown, Croftware.</p>`,
    weather: wx => `<p class="wx-line"><span class="wx-label">The Weather.</span>—${esc(wx.name)}: ${esc(wx.text.toLowerCase())}, ${wx.temp}°${wx.feels !== wx.temp ? ` (feels ${wx.feels}°)` : ''}; high ${wx.hi}°, low ${wx.lo}°. Wind ${wx.windWord}, ${wx.windForce}. ${esc(wx.outlookOld.charAt(0).toUpperCase() + wx.outlookOld.slice(1))}. Sun sets ${wx.sunset}.${wx.stale ? ' <em>(earlier report)</em>' : ''}</p>`,
    card(a, { size = 'normal', broaden = false, read } = {}) {
      if (a.kind === 'comic') return comicCard(a, read);
      const img = size === 'lead' && a.image ? `<img class="engraving" src="${esc(a.image)}" alt="" loading="lazy">` : '';
      const meta = [a.readingMinutes ? `${a.readingMinutes} min.` : '', ago(a.published), a.outlets > 1 ? `${a.outlets} papers` : ''].filter(Boolean).join(' · ');
      return `<article class="item item-${size}${read?.has(a.id) ? ' is-read' : ''}" data-id="${a.id}">${img}
        <div class="kicker">${broaden ? '<b>Beyond your usual</b> · ' : ''}${a.tone === 'leader' ? '<b>Leading Article</b> · ' : a.tone === 'comment' && a.byline ? `<b>${esc(a.byline)}</b> · ` : a.tone === 'obituary' ? '<b>Obituary</b> · ' : ''}${esc(a.sourceName)}</div>
        <h3 class="headline"><a href="#/a/${a.id}" lang="${a.lang}">${esc(a.title)}</a></h3>
        ${a.standfirst && size !== 'small' ? `<p class="deck" lang="${a.lang}">${esc(a.standfirst)}</p>` : ''}
        <div class="meta"><span>${esc(meta)}</span>${actions(a, broaden)}</div></article>`;
    },
    telegraph(list, n = 12) {
      if (!list.length) return '';
      return `<section class="col-section telegraph" aria-label="Headlines from other papers"><h2 class="section-head">By Electric Telegraph</h2>
        <p class="tg-note">Headlines only; each opens at the source.</p>
        <ul>${list.slice(0, n).map(a => `<li>${linkOut(a)} <span>${esc(a.sourceName)}, ${ago(a.published)}</span></li>`).join('')}</ul></section>`;
    },
    front() {
      const p = plan({ top: 4, broaden: 4, perSection: 4 }); const L = this; const read = p.read;
      if (!p.lead) return `<p class="empty">${L.empty}</p>`;
      return `${wxSlot()}
        <div class="front">
          <div class="lead-col">${L.card(p.lead, { size: 'lead', read })}</div>
          <aside class="summary" aria-labelledby="sumHead"><h2 id="sumHead">Summary of the News</h2>
            <ol>${p.brief.map(a => `<li><a href="#/a/${a.id}" lang="${a.lang}">${esc(a.title)}</a> <span>${esc(a.sourceName)}</span></li>`).join('')}</ol>
            ${p.comic ? `<div class="cartoon-box"><h2 class="section-head">Today’s Cartoon</h2>${comicCard(p.comic, read, true)}</div>` : ''}
            ${p.recipe ? `<div class="receipt-box"><h2 class="section-head">Receipt of the Day</h2>${L.card(p.recipe, { read })}</div>` : ''}</aside>
        </div>
        <div class="columns">
          <section class="col-section">${p.top.map(a => L.card(a, { read })).join('')}</section>
          ${p.broaden.length ? `<section class="col-section" aria-label="Beyond your usual reading"><h2 class="section-head">${isNew() ? 'Also of Note' : 'Miscellaneous Intelligence'}</h2>
            ${p.broaden.map(a => L.card(a, { size: 'small', broaden: true, read })).join('')}</section>` : ''}
          ${p.sections.map(({ s, items }) => `<section class="col-section"><h2 class="section-head"><a href="#/s/${s}">${esc(L.label(s))}</a></h2>${items.map(a => L.card(a, { size: 'small', read })).join('')}</section>`).join('')}
          ${L.telegraph(p.wires)}
        </div>${miscBand()}`;
    },
    section(name) {
      const { read, arts, wires } = ranked(); const L = this;
      const list = arts.filter(x => inSection(x.a, name)); const sw = wires.filter(a => inSection(a, name));
      return `<h2 class="page-head">${esc(L.label(name))}</h2>
        ${list.length ? `<div class="lead-col solo">${L.card(list[0].a, { size: 'lead', read })}</div>
          <div class="columns">${list.slice(1).map(x => L.card(x.a, { read })).join('')}${L.telegraph(sw, 20)}</div>`
          : sw.length ? `<div class="columns">${L.telegraph(sw, 20)}</div>` : '<p class="empty">Nothing in this department in the present edition.</p>'}`;
    },
    index(counts) {
      return `<h2 class="page-head">Contents</h2><ol class="contents">${state.edition.sections.map(s => `<li><a href="#/s/${s}"><span>${esc(this.label(s))}</span><span class="leader" aria-hidden="true"></span><span>${counts[s] || 0} articles</span></a></li>`).join('')}</ol>`;
    },
  },

  briefing: {
    name: 'Briefing', blurb: 'Calm magazine cards with a colour per section, today’s weather and a five-minute summary.',
    css: ['looks/modern.css', 'looks/briefing.css'], back: '‹ Back', dock: ['Today', 'Sections', 'You'],
    label: s => s, empty: 'No stories in this edition yet.',
    header(e) {
      const now = new Date(); const h = now.getHours();
      return `<header class="top"><div class="top-row"><div class="greet">
          <span class="dateline">${fmtDate(now)} · ${refreshBtn(`updated ${fmtTime(new Date(e.generated))}`)}</span>
          <span class="hello">${h < 5 ? 'Good night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'}</span></div>
          <button class="icon-btn" data-theme-toggle aria-label="Switch between day and night">${themeIcon()}</button></div>
        ${chipsNav()}</header>`;
    },
    colophon: live => `<p>Stories from ${live}. Every article links to its original; text belongs to its publisher.</p><p>Broadsheet · Nathan Brown, Croftware</p>`,
    weather: wx => `<div class="wx"><span class="wx-ico">${wxIcon(wx.kind, 40)}</span>
        <div class="wx-main"><span class="wx-temp">${wx.temp}°</span><span class="wx-text">${esc(wx.text)} · ${esc(wx.name)}</span></div>
        <div class="wx-side"><span>H ${wx.hi}° · L ${wx.lo}°</span><span>${esc(wx.outlook)}</span></div></div>${hoursStrip(wx)}`,
    card(a, { size = 'normal', broaden = false, read } = {}) {
      if (a.kind === 'comic') return comicCard(a, read);
      const img = size === 'lead' && a.image ? `<img class="card-img" src="${esc(a.image)}" alt="" loading="lazy">` : '';
      const meta = [a.sourceName, a.readingMinutes ? `${a.readingMinutes} min` : '', ago(a.published)].filter(Boolean).join(' · ');
      return `<article class="item card card-${size}${read?.has(a.id) ? ' is-read' : ''}" data-id="${a.id}" data-sec="${SEC_KEY(a.section)}">${img}
        <div class="card-top"><span class="tag">${esc(secTag(a))}</span>${broaden ? '<span class="tag tag-quiet">Beyond your usual</span>' : ''}${a.outlets > 1 ? `<span class="outlets">${a.outlets} outlets</span>` : ''}</div>
        <h3 class="headline"><a href="#/a/${a.id}" lang="${a.lang}">${esc(a.title)}</a></h3>
        ${a.standfirst && size !== 'small' ? `<p class="standfirst" lang="${a.lang}">${esc(a.standfirst)}</p>` : ''}
        <div class="meta"><span>${esc(meta)}</span>${actions(a, broaden)}</div></article>`;
    },
    telegraph(list, n = 10) {
      if (!list.length) return '';
      return `<section class="telegraph" aria-label="Headlines elsewhere"><h2 class="tg-head">Headlines elsewhere</h2>
        <p class="tg-note">These outlets don’t share full text, so each opens on their site.</p>
        <ul>${list.slice(0, n).map(a => `<li>${linkOut(a)} <span>· ${esc(a.sourceName)}, ${ago(a.published)}</span></li>`).join('')}</ul></section>`;
    },
    front() {
      const p = plan({ top: 4, broaden: 6, perSection: 6 }); const L = this; const read = p.read;
      if (!p.lead) return `<p class="empty">${L.empty}</p>`;
      const row = list => `<div class="swipe">${list.map(a => L.card(a, { size: 'small', read, broaden: p.broaden.includes(a) })).join('')}</div>`;
      return `<section class="today" aria-label="Today">${wxSlot()}
          <div class="brief"><div class="brief-head"><h2>In five minutes</h2><span>${visible().filter(a => a.hasBody).length} stories</span></div>
          <ol>${p.brief.map(a => `<li data-sec="${SEC_KEY(a.section)}"><a href="#/a/${a.id}" lang="${a.lang}">${esc(a.title)}</a></li>`).join('')}</ol></div></section>
        <div class="lead-row">${L.card(p.lead, { size: 'lead', read })}<div class="pair">${p.top.map(a => L.card(a, { size: 'small', read })).join('')}</div></div>
        ${p.broaden.length ? `<section class="block"><h2 class="block-head">${isNew() ? 'Also important today' : 'Beyond your usual reading'}</h2>${row(p.broaden)}</section>` : ''}
        ${p.sections.map(({ s, items }) => `<section class="block"><h2 class="block-head"><a href="#/s/${s}">${s}<span aria-hidden="true"> ›</span></a></h2>${row(items)}</section>`).join('')}
        ${miscBand()}${L.telegraph(p.wires)}`;
    },
    section(name) {
      const { read, arts, wires } = ranked(); const L = this;
      const list = arts.filter(x => inSection(x.a, name)); const sw = wires.filter(a => inSection(a, name));
      return `<h2 class="page-head">${esc(name)}</h2>
        ${list.length ? `${L.card(list[0].a, { size: 'lead', read })}<div class="pair">${list.slice(1).map(x => L.card(x.a, { size: 'small', read })).join('')}</div>` : ''}
        ${L.telegraph(sw, 20)}${!list.length && !sw.length ? '<p class="empty">Nothing in this section in the current edition.</p>' : ''}`;
    },
    index(counts) {
      return `<h2 class="page-head">Sections</h2><div class="tiles">${state.edition.sections.map(s => `<a class="section-tile" data-sec="${SEC_KEY(s)}" href="#/s/${s}"><span class="tile-name">${s}</span><span class="tile-count">${counts[s] || 0} stories</span></a>`).join('')}</div>`;
    },
  },

  signal: {
    name: 'Signal', blurb: 'Crisp Swiss grid: the day ranked and numbered, with the weather as one line of data.',
    css: ['looks/modern.css', 'looks/signal.css'], back: '← Back', dock: ['Today', 'Sections', 'You'],
    label: s => s, empty: 'No stories in this edition yet.',
    header(e) {
      const gen = new Date(e.generated);
      const d = new Date().toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
      return `<header class="sig-head"><div class="sig-top"><span>${d} · ${refreshBtn(`${editionName(gen)} edition ${fmtTime(gen)}`)}</span>
          <button class="icon-btn" data-theme-toggle aria-label="Switch between day and night">${themeIcon()}</button></div>
        <h1 class="sig-title"><a href="#/">Broadsheet<span>.</span></a></h1>${chipsNav()}</header>`;
    },
    colophon: live => `<p>Sources: ${live}. Every article links to its original; text belongs to its publisher.</p><p>Broadsheet · Nathan Brown, Croftware</p>`,
    weather: wx => `<div class="wx-strip">${wxIcon(wx.kind, 22)}<b>${wx.temp}°</b><span>${esc(wx.text)}, ${esc(wx.name)}</span><span>H ${wx.hi}° L ${wx.lo}°</span><span>${esc(wx.outlook)}</span><span>Wind ${wx.wind} km/h ${wx.windDir}</span></div>`,
    card(a, { n, lead = false, broaden = false, read, standfirst = false } = {}) {
      if (a.kind === 'comic') return comicCard(a, read);
      const meta = [a.sourceName, a.readingMinutes ? `${a.readingMinutes} min` : '', ago(a.published), a.outlets > 1 ? `${a.outlets} outlets` : ''].filter(Boolean).join(' · ');
      const num = String(n).padStart(2, '0');
      const kicker = `<div class="kicker">${esc(secTag(a))}${broaden ? ' · beyond your usual' : ''}</div>`;
      const rest = `<h3 class="headline"><a href="#/a/${a.id}" lang="${a.lang}">${esc(a.title)}</a></h3>
        ${a.standfirst && (lead || standfirst) ? `<p class="standfirst" lang="${a.lang}">${esc(a.standfirst)}</p>` : ''}
        <div class="meta"><span>${esc(meta)}</span>${actions(a, broaden)}</div>`;
      const cls = `item rank${lead ? ' rank-lead' : ''}${read?.has(a.id) ? ' is-read' : ''}`;
      return lead
        ? `<article class="${cls}" data-id="${a.id}"><div class="lead-top"><span class="num">${num}</span>${kicker}</div>${rest}</article>`
        : `<article class="${cls}" data-id="${a.id}"><span class="num">${num}</span><div>${kicker}${rest}</div></article>`;
    },
    telegraph(list, n = 10) { return LOOKS.briefing.telegraph(list, n); },
    front() {
      const p = plan({ top: 7, broaden: 3, perSection: 3 }); const L = this; const read = p.read;
      if (!p.lead) return `<p class="empty">${L.empty}</p>`;
      let i = 1;
      return `${wxSlot()}<div class="sig-grid"><div>
          ${L.card(p.lead, { n: i++, lead: true, read })}
          ${p.top.map(a => L.card(a, { n: i++, read, standfirst: i <= 4 })).join('')}
        </div><div class="sig-side">
          ${p.broaden.length ? `<section class="beyond" aria-labelledby="bh"><h2 id="bh">${isNew() ? 'Also important today' : 'Beyond your usual'}</h2>
            ${p.broaden.map(a => L.card(a, { n: i++, broaden: true, read })).join('')}</section>` : ''}
          ${L.telegraph(p.wires, 8)}
        </div></div>
        <div class="sig-sections">${p.sections.map(({ s, items }) => `<section class="sig-section"><h2><a href="#/s/${s}">${s} →</a></h2>
          ${items.map(a => L.card(a, { n: i++, read })).join('')}</section>`).join('')}</div>${miscBand()}`;
    },
    section(name) {
      const { read, arts, wires } = ranked(); const L = this;
      const list = arts.filter(x => inSection(x.a, name)); const sw = wires.filter(a => inSection(a, name));
      return `<h2 class="page-head">${esc(name)}</h2><div class="sig-grid"><div>
        ${list.map((x, k) => L.card(x.a, { n: k + 1, lead: k === 0, read, standfirst: k < 4 })).join('')}
        ${!list.length && !sw.length ? '<p class="empty">Nothing in this section in the current edition.</p>' : ''}</div>
        <div class="sig-side">${L.telegraph(sw, 20)}</div></div>`;
    },
    index(counts) { return LOOKS.briefing.index.call(this, counts); },
  },

  river: {
    name: 'River', blurb: 'The day as a live timeline, newest first, starting with the weather right now.',
    css: ['looks/modern.css', 'looks/river.css'], back: '← River', dock: ['River', 'Topics', 'You'],
    label: s => s, empty: 'Nothing has come down the river yet.',
    header(e) {
      return `<header class="riv-head"><div class="riv-top"><div>
          <h1 class="riv-title"><a href="#/">Broadsheet</a></h1>
          <span class="riv-live"><i aria-hidden="true"></i>${refreshBtn(`Updated ${fmtTime(new Date(e.generated))}`)} · ${visible().filter(a => a.hasBody).length} stories</span></div>
          <button class="icon-btn" data-theme-toggle aria-label="Switch between day and night">${themeIcon()}</button></div>
        ${chipsNav('All')}</header>`;
    },
    colophon: live => `<p>Flowing in from ${live}. Every article links to its original; text belongs to its publisher.</p><p>Broadsheet · Nathan Brown, Croftware</p>`,
    weather: wx => `<div class="flow now"><span class="time">Now</span><span class="rail" aria-hidden="true"><span class="dot"></span><span class="line"></span></span>
      <div class="body"><div class="kicker">Weather · ${esc(wx.name)}</div>
        <p class="wx-head">${wxIcon(wx.kind, 24)}<span>${wx.temp}° and ${esc(wx.text.toLowerCase())}</span></p>
        <p class="standfirst">${esc(wx.outlook)}. High ${wx.hi}°, low ${wx.lo}°. Wind ${wx.wind} km/h ${wx.windDir}. Sunset ${wx.sunset}.</p>${hoursStrip(wx)}</div></div>`,
    entry(a, { read, since, broaden = false } = {}) {
      if (a.kind === 'comic') return comicCard(a, read);
      const t = new Date(a.published);
      const big = a.importance >= 0.6 || a.outlets >= 3;
      const names = [a.sourceName, ...a.alsoIn.map(x => x.name)].filter((v, k, arr) => arr.indexOf(v) === k);
      const fresh = since && Date.parse(a.published) > since;
      return `<article class="item flow${big ? ' big' : ''}${fresh ? ' new' : ''}${read?.has(a.id) ? ' is-read' : ''}" data-id="${a.id}" data-sec="${SEC_KEY(a.section)}">
        <span class="time">${fmtTime(t)}</span>
        <span class="rail" aria-hidden="true"><span class="dot"></span><span class="line"></span></span>
        <div class="body">
          <div class="kicker">${esc(secTag(a))}${broaden ? ' · <b>beyond your usual</b>' : ''}${fresh ? ' · <b>new</b>' : ''}</div>
          <h3 class="headline"><a href="#/a/${a.id}" lang="${a.lang}">${esc(a.title)}</a></h3>
          ${big && a.standfirst ? `<p class="standfirst" lang="${a.lang}">${esc(a.standfirst)}</p>` : ''}
          <div class="meta"><span class="who"><span class="badges" aria-hidden="true">${names.slice(0, 4).map(n => `<span class="badge">${esc(initials(n))}</span>`).join('')}</span>
            <span>${names.length > 1 ? `${names.length} outlets` : esc(a.sourceName)}${a.readingMinutes ? ` · ${a.readingMinutes} min` : ''}</span></span>${actions(a, broaden)}</div>
        </div></article>`;
    },
    stream(items, { read, since, broadenIds = new Set() }) {
      const today = new Date().toDateString(); const yest = new Date(Date.now() - 864e5).toDateString();
      let last = new Date().toDateString();
      return items.map(a => {
        const d = new Date(a.published).toDateString();
        const sep = d !== last ? `<div class="day-sep">${d === today ? 'Today' : d === yest ? 'Yesterday' : new Date(a.published).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' })}</div>` : '';
        last = d;
        return sep + this.entry(a, { read, since, broaden: broadenIds.has(a.id) });
      }).join('');
    },
    telegraph(list, n = 10) { return LOOKS.briefing.telegraph(list, n); },
    front() {
      const p = plan({ top: 30, broaden: 6, perSection: 3 }); const L = this;
      if (!p.lead) return `<p class="empty">${L.empty}</p>`;
      const pick = [p.lead, ...p.top, ...p.broaden, ...p.sections.flatMap(x => x.items)];
      pick.sort((x, y) => Date.parse(y.published) - Date.parse(x.published));
      const since = state.lastSeen || 0;
      const fresh = since ? visible().filter(a => a.hasBody && Date.parse(a.published) > since).length : 0;
      return `<div class="riv-layout"><div class="stream">
        ${since && fresh ? `<div class="catchup"><span><strong>${fresh} new</strong> since ${fmtTime(new Date(since))}</span><button data-caught-up>Mark caught up</button></div>` : ''}
        <div class="day-sep">Today</div>${wxSlot()}
        ${L.stream(pick, { read: p.read, since, broadenIds: new Set(p.broaden.map(a => a.id)) })}</div>
        <aside class="riv-side">${L.telegraph(p.wires)}</aside></div>${miscBand()}`;
    },
    section(name) {
      const { read, arts, wires } = ranked(); const L = this;
      const list = arts.filter(x => inSection(x.a, name)).map(x => x.a).sort((x, y) => Date.parse(y.published) - Date.parse(x.published));
      const sw = wires.filter(a => inSection(a, name));
      return `<h2 class="page-head">${esc(name)}</h2><div class="stream">${L.stream(list, { read, since: state.lastSeen })}${L.telegraph(sw, 20)}
        ${!list.length && !sw.length ? '<p class="empty">Nothing in this topic in the current edition.</p>' : ''}</div>`;
    },
    index(counts) { return LOOKS.briefing.index.call(this, counts).replace('>Sections<', '>Topics<'); },
  },
  deco: {
    name: 'Art Deco', blurb: 'A 1920s–30s tabloid: tall condensed headlines, black and red ink, sunburst ornaments. Gold on black at night.',
    css: ['looks/modern.css', 'looks/deco.css'], back: '◂ Front Page', dock: ['Front Page', 'Sections', 'Reader'],
    label: s => s, empty: 'No news has come in for this edition.',
    header(e) {
      const now = new Date(); const gen = new Date(e.generated);
      const date = now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).toUpperCase();
      return `<header class="deco-head">
        <div class="deco-bar"><span>${refreshBtn(`${editionName(gen).toUpperCase()} EDITION · ${fmtTime(gen)}`)}</span><span>${esc(date)}</span>
          <button class="deco-lamp" data-theme-toggle aria-label="Switch between day and night">${darkNow() ? 'DAY' : 'NIGHT'}</button></div>
        <div class="deco-mast"><span class="sunburst" aria-hidden="true"></span><h1><a href="#/">The Broadsheet</a></h1><p>Late Extra · All the news worth reading</p></div>
        ${chipsNav('Front Page')}</header>`;
    },
    colophon: live => `<p>News gathered from ${live}. Every article links to its original; text belongs to its publisher.</p><p>Published by Nathan Brown, Croftware.</p>`,
    weather: wx => `<div class="deco-wx"><span class="dw-ico">${wxIcon(wx.kind, 34)}</span><div><span class="dw-label">Weather · ${esc(wx.name)}</span>
      <span class="dw-big">${wx.temp}° ${esc(wx.text.toUpperCase())}</span><span class="dw-small">High ${wx.hi}° · Low ${wx.lo}° · ${esc(wx.outlook)} · Wind ${wx.wind} km/h ${wx.windDir}</span></div></div>`,
    card(a, { size = 'normal', broaden = false, read } = {}) {
      if (a.kind === 'comic') return comicCard(a, read);
      const img = size === 'lead' && a.image ? `<img class="card-img" src="${esc(a.image)}" alt="" loading="lazy">` : '';
      const meta = [a.sourceName, a.readingMinutes ? `${a.readingMinutes} min` : '', ago(a.published)].filter(Boolean).join(' · ');
      return `<article class="item deco-item dsize-${size}${read?.has(a.id) ? ' is-read' : ''}" data-id="${a.id}">${size === 'lead' ? '<span class="late-extra">Late Extra</span>' : ''}${img}
        <div class="kicker">${esc(secTag(a))}${broaden ? ' · <b>Something different</b>' : ''}${a.outlets > 2 ? ` · ${a.outlets} papers` : ''}</div>
        <h3 class="headline"><a href="#/a/${a.id}" lang="${a.lang}">${esc(a.title)}</a></h3>
        ${a.standfirst && size !== 'small' ? `<p class="standfirst" lang="${a.lang}">${esc(a.standfirst)}</p>` : ''}
        <div class="meta"><span>${esc(meta)}</span>${actions(a, broaden)}</div></article>`;
    },
    telegraph(list, n = 10) {
      if (!list.length) return '';
      return `<section class="telegraph" aria-label="Cables"><h2 class="tg-head">Cables Received</h2><p class="tg-note">Headlines only; each opens at the source.</p>
        <ul>${list.slice(0, n).map(a => `<li>${linkOut(a)} <span>· ${esc(a.sourceName)}, ${ago(a.published)}</span></li>`).join('')}</ul></section>`;
    },
    front() {
      const p = plan({ top: 3, broaden: 3, perSection: 3 }); const L = this; const read = p.read;
      if (!p.lead) return `<p class="empty">${L.empty}</p>`;
      return `${wxSlot()}
        <div class="deco-lead">${L.card(p.lead, { size: 'lead', read })}
          <aside class="deco-brief"><h2>In Brief</h2><ol>${p.brief.map(a => `<li><a href="#/a/${a.id}" lang="${a.lang}">${esc(a.title)}</a></li>`).join('')}</ol></aside></div>
        <div class="chevrons" aria-hidden="true"></div>
        <div class="deco-grid">${p.top.map(a => L.card(a, { read })).join('')}</div>
        ${p.broaden.length ? `<section class="deco-block"><h2 class="deco-sec">${isNew() ? 'Also Today' : 'Something Different'}</h2><div class="deco-grid">${p.broaden.map(a => L.card(a, { size: 'small', broaden: true, read })).join('')}</div></section>` : ''}
        ${p.sections.map(({ s, items }) => `<section class="deco-block"><h2 class="deco-sec"><a href="#/s/${s}">${esc(s)}</a></h2><div class="deco-grid">${items.map(a => L.card(a, { size: 'small', read })).join('')}</div></section>`).join('')}
        ${miscBand()}${L.telegraph(p.wires)}`;
    },
    section(name) {
      const { read, arts, wires } = ranked(); const L = this;
      const list = arts.filter(x => inSection(x.a, name)); const sw = wires.filter(a => inSection(a, name));
      return `<h2 class="page-head">${esc(name)}</h2>${list.length ? L.card(list[0].a, { size: 'lead', read }) : ''}
        <div class="deco-grid">${list.slice(1).map(x => L.card(x.a, { read })).join('')}</div>${L.telegraph(sw, 20)}
        ${!list.length && !sw.length ? '<p class="empty">Nothing in this section today.</p>' : ''}`;
    },
    index(counts) { return LOOKS.briefing.index.call(this, counts); },
  },

  teletext: {
    name: 'Teletext', blurb: 'Ceefax-style pages: blocky colour text, page numbers to jump between stories, weather on P400.',
    css: ['looks/modern.css', 'looks/teletext.css'], back: '◂ P100 INDEX', dock: ['INDEX', 'SECTIONS', 'SETUP'],
    label: s => s.toUpperCase(), empty: 'PAGE NOT IN TRANSMISSION',
    header(e) {
      const r = routeNow();
      const num = r.startsWith('#/a/') ? (ttNum(r.slice(4)) || 100) : r.startsWith('#/s/') ? TT_SECTIONS[decodeURIComponent(r.slice(4))] || 200 : r === '#/sections' ? 199 : r === '#/settings' ? 800 : 100;
      return `<header class="tt-head">
        <div class="tt-row"><span class="tt-p">P${num}</span><span class="tt-name">BROADSHEET</span>
          <span class="tt-date">${new Date().toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short' }).replace(',', '')}</span><span class="tt-clock" id="ttClock">${new Date().toLocaleTimeString('en-GB')}</span></div>
        <div class="tt-banner"><a href="#/">NEWS</a><span>${refreshBtn(`<span class="tt-wide">UPDATED </span>${fmtTime(new Date(e.generated))}`)}</span>
          <form class="tt-go" data-ttgo><label>PAGE <input inputmode="numeric" pattern="[0-9]*" maxlength="3" aria-label="Go to page number"></label></form>
          <button class="tt-btn" data-theme-toggle aria-label="Switch between day and night">${darkNow() ? 'PRINT' : 'SCREEN'}</button></div>
      </header>`;
    },
    colophon: live => `<p>SOURCES: ${live.toUpperCase()}</p><p>BROADSHEET · NATHAN BROWN, CROFTWARE</p>`,
    weather: wx => `<section class="tt-wx" aria-label="Weather"><div class="tt-sec"><span>WEATHER</span><span>P400</span></div>
      <div class="tt-wx-body"><span class="tt-wx-ico">${wxIcon(wx.kind, 44)}</span><div>
        <p><span class="y">${esc(wx.name.toUpperCase())}</span> <span class="w">${wx.temp}C</span> <span class="c">${esc(wx.text.toUpperCase())}</span></p>
        <p><span class="g">MAX ${wx.hi}C MIN ${wx.lo}C</span> <span class="m">WIND ${wx.windDir} ${wx.wind}KMH</span></p>
        <p class="y">${esc(wx.outlook.toUpperCase())}</p></div></div>
      <div class="tt-hours">${wx.hours.map(h => `<span><small>${h.time}</small><b>${h.temp}</b>${h.p >= 30 ? `<em>${h.p}%</em>` : '<em></em>'}</span>`).join('')}</div></section>`,
    card(a, { read, num } = {}) {
      if (a.kind === 'comic') return comicCard(a, read);
      return `<article class="item tt-item${read?.has(a.id) ? ' is-read' : ''}" data-id="${a.id}">
        <h3 class="headline"><a href="#/a/${a.id}" lang="${a.lang}">${esc(a.title)}</a></h3><span class="tt-num">${num}</span>
        <div class="meta"><span>${esc(a.sourceName.toUpperCase())}${a.readingMinutes ? ` ${a.readingMinutes}MIN` : ''}</span>${actions(a)}</div></article>`;
    },
    telegraph(list, n = 10) {
      if (!list.length) return '';
      return `<section class="telegraph" aria-label="Other headlines"><div class="tt-sec"><span>OTHER HEADLINES</span><span>P190</span></div>
        <ul>${list.slice(0, n).map(a => `<li>${linkOut(a)} <span>${esc(a.sourceName.toUpperCase())}</span></li>`).join('')}</ul></section>`;
    },
    front() {
      const p = plan({ top: 5, broaden: 3, perSection: 4 }); const L = this; const read = p.read;
      if (!p.lead) return `<p class="empty">${L.empty}</p>`;
      const order = [p.lead, ...p.top, ...p.broaden, ...p.sections.flatMap(x => x.items)];
      ttAssign(order);
      const block = (title, num, list, colour) => `<section class="tt-block ${colour}"><div class="tt-sec"><span>${title}</span><span>${num}</span></div>${list.map(a => L.card(a, { read, num: ttNum(a.id) })).join('')}</section>`;
      return `<div class="tt-lead"><a href="#/a/${p.lead.id}" lang="${p.lead.lang}">${esc(p.lead.title)}</a>
          ${p.lead.standfirst ? `<p>${esc(p.lead.standfirst)}</p>` : ''}<span class="tt-num">${ttNum(p.lead.id)}</span></div>
        <div class="tt-grid">
          ${block('HEADLINES', 'P101', p.top, 'c-cyan')}
          ${wxSlot()}
          ${p.broaden.length ? block(isNew() ? 'ALSO TODAY' : 'SOMETHING DIFFERENT', 'P150', p.broaden, 'c-magenta') : ''}
          ${p.sections.map(({ s, items }, k) => block(`<a href="#/s/${s}">${esc(s.toUpperCase())}</a>`, `P${TT_SECTIONS[s] || 200}`, items, ['c-green', 'c-yellow', 'c-red', 'c-cyan', 'c-magenta', 'c-green', 'c-yellow'][k % 7])).join('')}
          ${L.telegraph(p.wires)}
        </div>${miscBand()}
        <p class="tt-hint">Type a page number in PAGE to jump straight to a story.</p>`;
    },
    section(name) {
      const { read, arts, wires } = ranked(); const L = this;
      const list = arts.filter(x => inSection(x.a, name)).map(x => x.a); ttAssign(list);
      return `<h2 class="page-head">${esc(name.toUpperCase())} <span>P${TT_SECTIONS[name] || 200}</span></h2>
        <section class="tt-block c-cyan">${list.map(a => L.card(a, { read, num: ttNum(a.id) })).join('')}</section>${L.telegraph(wires.filter(a => inSection(a, name)), 20)}
        ${!list.length ? `<p class="empty">${L.empty}</p>` : ''}`;
    },
    index(counts) {
      return `<h2 class="page-head">SECTIONS <span>P199</span></h2><section class="tt-block c-yellow">${state.edition.sections.map(s => `<a class="tt-index" href="#/s/${s}"><span>${esc(s.toUpperCase())}</span><span>${counts[s] || 0} STORIES</span><span class="tt-num">${TT_SECTIONS[s] || 200}</span></a>`).join('')}</section>`;
    },
  },

  wire: {
    name: 'Wire printout', blurb: 'The newsroom wire: tractor-feed green-bar paper, slug lines and priorities. Green phosphor terminal at night.',
    css: ['looks/modern.css', 'looks/wire.css'], back: '<< RETURN TO FEED', dock: ['FEED', 'DESKS', 'SETUP'],
    label: s => s.toUpperCase(), empty: 'NO TRAFFIC ON THE WIRE.',
    header(e) {
      const gen = new Date(e.generated);
      return `<header class="wire-head"><pre class="wire-banner"><b>BROADSHEET NEWS WIRE</b> ${refreshBtn(`TX ${wireStamp(gen)}`)} · ${visible().filter(a => a.hasBody).length} ITEMS <button class="wire-btn" data-theme-toggle aria-label="Switch between day and night">${darkNow() ? '[PAPER]' : '[TERMINAL]'}</button></pre>
        ${chipsNav('ALL DESKS').replace(/>([A-Za-z]+)<\/a>/g, (m, w) => `>${w.toUpperCase()}</a>`)}</header>`;
    },
    colophon: live => `<p>-- FEEDS: ${live.toUpperCase()} --</p><p>-- BROADSHEET / NATHAN BROWN, CROFTWARE -- END OF TRANSMISSION --</p>`,
    weather: wx => `<article class="wire-item wire-wx"><div class="slug">BC-WEATHER-${esc(wx.name.toUpperCase().replace(/\s+/g, '-'))}  ROUTINE  ${wireTime(new Date(wx.at))}</div>
      <p><b>^${esc(wx.name.toUpperCase())}: ${wx.temp}C, ${esc(wx.text.toUpperCase())}</b></p>
      <p>HIGH ${wx.hi}C LOW ${wx.lo}C · WIND ${wx.windDir} ${wx.wind} KM/H · ${esc(wx.outlook.toUpperCase())}</p>
      <p class="wire-hours">${wx.hours.slice(0, 6).map(h => `${h.time}H ${h.temp}C${h.p >= 30 ? `/${h.p}%` : ''}`).join(' · ')}</p></article>`,
    card(a, { read, priority = 'ROUTINE' } = {}) {
      if (a.kind === 'comic') return comicCard(a, read);
      return `<article class="item wire-item${read?.has(a.id) ? ' is-read' : ''}" data-id="${a.id}">
        <div class="slug">${esc(wireSlug(a))}  <span class="prio">${priority}</span>  ${wireTime(new Date(a.published))}</div>
        <h3 class="headline"><a href="#/a/${a.id}" lang="${a.lang}">^${esc(a.title.toUpperCase())}</a></h3>
        ${a.standfirst ? `<p class="standfirst" lang="${a.lang}">(${esc(a.sourceName.toUpperCase())}) -- ${esc(a.standfirst)}</p>` : ''}
        <div class="meta"><span>${a.readingMinutes ? `${a.readingMinutes} MIN` : ''}${a.outlets > 1 ? ` · ALSO ${a.outlets - 1} OTHER FEED${a.outlets > 2 ? 'S' : ''}` : ''} · MORE</span>${actions(a)}</div></article>`;
    },
    telegraph(list, n = 12) {
      if (!list.length) return '';
      return `<section class="telegraph" aria-label="Headline-only traffic"><div class="slug">BC-ADVISORY  HEADLINES ONLY -- FULL COPY AT SOURCE</div>
        <ul>${list.slice(0, n).map(a => `<li>${linkOut(a)} <span>(${esc(a.sourceName.toUpperCase())}) ${wireTime(new Date(a.published))}</span></li>`).join('')}</ul><div class="endmark">-30-</div></section>`;
    },
    front() {
      const p = plan({ top: 30, broaden: 5, perSection: 3 }); const L = this;
      if (!p.lead) return `<p class="empty">${L.empty}</p>`;
      const broaden = new Set(p.broaden.map(a => a.id));
      const rest = [...p.top, ...p.broaden, ...p.sections.flatMap(x => x.items)].sort((x, y) => Date.parse(y.published) - Date.parse(x.published));
      const prio = a => broaden.has(a.id) ? 'ADVISORY' : a.importance >= 0.75 ? 'URGENT' : 'ROUTINE';
      return `<div class="paper">${wxSlot()}
        ${L.card(p.lead, { read: p.read, priority: 'BULLETIN' })}
        ${rest.map(a => L.card(a, { read: p.read, priority: prio(a) })).join('')}
        ${L.telegraph(p.wires)}${miscBand()}</div>`;
    },
    section(name) {
      const { read, arts, wires } = ranked(); const L = this;
      const list = arts.filter(x => inSection(x.a, name)).map(x => x.a).sort((x, y) => Date.parse(y.published) - Date.parse(x.published));
      return `<div class="paper"><div class="slug desk">DESK: ${esc(name.toUpperCase())}  ·  ${list.length} ITEMS</div>${list.map(a => L.card(a, { read })).join('')}${L.telegraph(wires.filter(a => inSection(a, name)), 20)}
        ${!list.length ? `<p class="empty">${L.empty}</p>` : ''}</div>`;
    },
    index(counts) {
      return `<div class="paper"><div class="slug desk">DESKS</div><pre class="wire-index">${state.edition.sections.map(s => `<a href="#/s/${s}">${s.toUpperCase().padEnd(14, '.')}${String(counts[s] || 0).padStart(4)} ITEMS</a>`).join('\n')}</pre></div>`;
    },
  },

  sunday: {
    name: 'Sunday magazine', blurb: 'A 1960s colour supplement: bold modernist type, colour blocks per section, room to breathe.',
    css: ['looks/modern.css', 'looks/sunday.css'], back: '← Contents', dock: ['Cover', 'Contents', 'You'],
    label: s => s, empty: 'This issue is still at the printers.',
    header(e) {
      const now = new Date();
      return `<header class="sun-head"><div class="sun-top"><span>${refreshBtn(`Issue ${dayOfYear(now)} · ${now.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}`)}</span>
          <button class="icon-btn" data-theme-toggle aria-label="Switch between day and night">${themeIcon()}</button></div>
        <h1 class="sun-title"><a href="#/">Broadsheet<span>magazine</span></a></h1>${chipsNav('Cover')}</header>`;
    },
    colophon: live => `<p>In this issue: ${live}. Every article links to its original; text belongs to its publisher.</p><p>Broadsheet Magazine · Nathan Brown, Croftware</p>`,
    weather: wx => `<div class="sun-wx"><span class="sw-temp">${wx.temp}°</span><div><span class="sw-label">The outlook · ${esc(wx.name)}</span>
      <span class="sw-text">${esc(wx.text)}. ${esc(wx.outlook)}.</span><span class="sw-small">High ${wx.hi}° · Low ${wx.lo}° · Sunset ${wx.sunset}</span></div><span class="sw-ico">${wxIcon(wx.kind, 40)}</span></div>`,
    card(a, { size = 'normal', broaden = false, read } = {}) {
      if (a.kind === 'comic') return comicCard(a, read);
      const img = (size === 'lead' || size === 'feature') && a.image ? `<img class="card-img" src="${esc(a.image)}" alt="" loading="lazy">` : '';
      const meta = [a.byline || a.sourceName, a.readingMinutes ? `${a.readingMinutes} min read` : ''].filter(Boolean).join(' · ');
      return `<article class="item sun-item sun-${size}${read?.has(a.id) ? ' is-read' : ''}" data-id="${a.id}" data-sec="${SEC_KEY(a.section)}">${img}
        <div class="kicker">${esc(secTag(a))}${broaden ? ' · Something new' : ''}</div>
        <h3 class="headline"><a href="#/a/${a.id}" lang="${a.lang}">${esc(a.title)}</a></h3>
        ${a.standfirst && size !== 'small' ? `<p class="standfirst" lang="${a.lang}">${esc(a.standfirst)}</p>` : ''}
        <div class="meta"><span>${esc(meta)}</span>${actions(a, broaden)}</div></article>`;
    },
    telegraph(list, n = 10) { return LOOKS.briefing.telegraph(list, n); },
    front() {
      const p = plan({ top: 4, broaden: 3, perSection: 3 }); const L = this; const read = p.read;
      if (!p.lead) return `<p class="empty">${L.empty}</p>`;
      return `<section class="sun-cover" data-sec="${SEC_KEY(p.lead.section)}">${L.card(p.lead, { size: 'lead', read })}</section>
        ${wxSlot()}
        <section class="sun-inside"><h2 class="sun-h">Inside this issue</h2><ol>${p.brief.map((a, k) => `<li><span>${String(k + 1).padStart(2, '0')}</span><a href="#/a/${a.id}" lang="${a.lang}">${esc(a.title)}</a></li>`).join('')}</ol></section>
        <div class="sun-features">${p.top.map((a, k) => L.card(a, { size: k === 0 ? 'feature' : 'normal', read })).join('')}</div>
        ${p.broaden.length ? `<section class="sun-band"><h2 class="sun-h">${isNew() ? 'Also in this issue' : 'Something new'}</h2><div class="sun-row">${p.broaden.map(a => L.card(a, { size: 'small', broaden: true, read })).join('')}</div></section>` : ''}
        ${p.sections.map(({ s, items }) => `<section class="sun-band" data-sec="${SEC_KEY(s)}"><h2 class="sun-h"><a href="#/s/${s}">${esc(s)}</a></h2><div class="sun-row">${items.map(a => L.card(a, { size: 'small', read })).join('')}</div></section>`).join('')}
        ${miscBand()}${L.telegraph(p.wires)}`;
    },
    section(name) {
      const { read, arts, wires } = ranked(); const L = this;
      const list = arts.filter(x => inSection(x.a, name)); const sw = wires.filter(a => inSection(a, name));
      return `<h2 class="page-head">${esc(name)}</h2>${list.length ? `<section class="sun-cover" data-sec="${SEC_KEY(name)}">${L.card(list[0].a, { size: 'lead', read })}</section>` : ''}
        <div class="sun-features">${list.slice(1).map(x => L.card(x.a, { read })).join('')}</div>${L.telegraph(sw, 20)}
        ${!list.length && !sw.length ? `<p class="empty">${L.empty}</p>` : ''}`;
    },
    index(counts) { return LOOKS.briefing.index.call(this, counts).replace('>Sections<', '>Contents<'); },
  },

  ...WORLD,
};
const L = () => LOOKS[state.prefs.look] || LOOKS.victorian;

function applyLook() {
  const look = L();
  document.documentElement.dataset.look = state.prefs.look in LOOKS ? state.prefs.look : 'victorian';
  const want = look.css;
  const links = [...document.querySelectorAll('link[data-look-css]')];
  if (links.map(l => l.getAttribute('href')).join() !== want.join()) {
    links.forEach(l => l.remove());
    for (const href of want) {
      const l = document.createElement('link');
      l.rel = 'stylesheet'; l.href = href; l.setAttribute('data-look-css', '');
      document.head.appendChild(l);
    }
  }
  try { localStorage.setItem('bs-look', state.prefs.look); } catch {}
}

function renderChrome() {
  const e = state.edition; const look = L();
  $('#top').outerHTML = look.header(e).replace(/^<header class="/, '<header id="top" class="');
  const r = routeNow();
  const tab = r.startsWith('#/settings') ? 'you' : r.startsWith('#/s') ? 'sections' : r === '#/' ? 'today' : '';
  $('#dock').innerHTML = [['#/', 'today'], ['#/sections', 'sections'], ['#/settings', 'you']]
    .map(([href, t], k) => `<a href="${href}" data-tab="${t}" ${t === tab ? 'aria-current="page"' : ''}>${look.dock[k]}</a>`).join('');
  document.body.classList.toggle('reading', r.startsWith('#/a/'));
  const live = e.sources.filter(s => s.count).map(s => esc(s.name)).join(', ');
  $('#colophon').innerHTML = look.colophon(live);
}

const offlineNote = () => state.offlineSaved
  ? `<p class="offline-note">You’re offline. Reading the edition you saved ${new Date(state.offlineSaved).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' })}.</p>` : '';
function frontPage() {
  main.innerHTML = offlineNote() + L().front();
  // The lead story carries links to related coverage, whatever the format.
  const lead = state.byId[state.leadId], card = lead && main.querySelector(`.item[data-id="${lead.id}"]`);
  const rel = lead ? relatedOf(lead).slice(0, 3) : [];
  if (card && rel.length) {
    const html = `<div class="rel-links"><span class="rel-h">${esc(RELATED_LABEL())}</span><ul>${rel.map(x => `<li>${relLink(x)}</li>`).join('')}</ul></div>`;
    const meta = card.querySelector('.meta, .byline, .tt-meta, .slug-end'); meta ? meta.insertAdjacentHTML('beforebegin', html) : card.insertAdjacentHTML('beforeend', html);
  }
}
// ---------------------------------------------------------------- related coverage
const RELATED_LABEL = () => state.prefs.look === 'victorian' ? 'Related Intelligence' : state.prefs.look === 'teletext' || state.prefs.look === 'wire' ? 'RELATED' : 'Related';
const relatedOf = a => (a.related || []).map(id => state.byId[id]).filter(x => x && !state.prefs.hiddenSources.includes(x.source));
const relLink = x => x.hasBody ? `<a href="#/a/${x.id}" lang="${x.lang}">${esc(x.title)}</a> <span>${esc(x.sourceName)}</span>`
  : `<a href="${esc(x.url)}" target="_blank" rel="noopener" lang="${x.lang}">${esc(x.title)} ↗</a> <span>${esc(x.sourceName)}</span>`;
function relatedBlock(a) {
  const rel = relatedOf(a); if (!rel.length) return '';
  const read = readIds();
  const title = state.prefs.look === 'victorian' ? 'Related Intelligence' : state.prefs.look === 'teletext' || state.prefs.look === 'wire' ? 'MORE ON THIS STORY' : 'More on this story';
  return `<div class="also related"><h3>${title}</h3><ul>${rel.map(x => `<li class="${read.has(x.id) ? 'is-read' : ''}">${x.hasBody
    ? `<a href="#/a/${x.id}" lang="${x.lang}">${esc(x.title)}</a>` : `<a href="${esc(x.url)}" target="_blank" rel="noopener" lang="${x.lang}">${esc(x.title)} ↗</a>`}
    <span class="rel-meta">${esc([x.tone ? secTag(x) : x.sourceName, L().label(x.section), ago(x.published), read.has(x.id) ? 'read' : ''].filter(Boolean).join(' · '))}</span></li>`).join('')}</ul></div>`;
}
function sectionPage(name) { if (name === 'Saved') return savedPage(); main.innerHTML = name === 'Miscellany' ? miscPage() : L().section(name); }
function sectionsIndex() {
  const counts = {};
  visible().filter(a => a.hasBody).forEach(a => { counts[a.section] = (counts[a.section] || 0) + 1; if (a.long) counts.Longreads = (counts.Longreads || 0) + 1; });
  counts.Saved = savedList().length;
  if (state.edition.extras) counts.Miscellany = MISC_FULL.filter(k => MISC_PARTS[k](state.edition.extras, true)).length;
  main.innerHTML = L().index(counts);
}

async function articlePage(id) {
  const a = state.byId[id] || savedList().find(x => x.id === id);
  if (!a) { main.innerHTML = '<p class="empty">That story is no longer in the current edition. <a href="#/">Back to the front page</a></p>'; return; }
  learn(a, 1, 'open');
  const why = reasons(a, affinity(a) <= 0.05 && a.importance > 0.5);
  main.innerHTML = `<div class="art-bar"><a class="back" href="#/" data-back>${esc(L().back)}</a>
    <span class="tools" role="group" aria-label="Text size">${saveBtn(a, 'save save-art')}<button data-size="-1" aria-label="Smaller text">A−</button><button data-size="1" aria-label="Larger text">A+</button></span></div><article class="story" lang="${a.lang}" data-sec="${SEC_KEY(a.section)}">
    <div class="kicker">${esc(L().label(a.section))} · ${esc(a.sourceName)}</div>
    <h2 class="story-title">${esc(a.title)}</h2>
    ${a.standfirst ? `<p class="story-standfirst">${esc(a.standfirst)}</p>` : ''}
    <div class="story-meta">${a.byline ? `<span>${esc(a.byline)}</span>` : ''}<span>${new Date(a.published).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}</span>${a.readingMinutes ? `<span>${a.readingMinutes} min read</span>` : ''}</div>
    <div class="story-body" id="storyBody"><p class="loading">Loading…</p></div>
    <p class="original"><a href="${esc(a.url)}" target="_blank" rel="noopener">Read the original at ${esc(a.sourceName)} ↗</a></p>
    ${relatedBlock(a)}
    ${a.alsoIn.length ? `<div class="also"><h3>Also covered by</h3><ul>${a.alsoIn.map(x => `<li><a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.name)}: ${esc(x.title)}</a></li>`).join('')}</ul></div>` : ''}
    <aside class="why-box"><h3>Why this story</h3><ul>${why.map(r => `<li>${esc(r)}</li>`).join('')}</ul></aside>
    <div class="feedback" role="group" aria-label="Tune your paper">
      <button class="btn" data-more="${a.id}">More like this</button>
      <button class="btn" data-less="${a.id}">Less like this</button>
    </div>
    ${upNext(a)}
  </article><div class="progress" aria-hidden="true"><i id="progressBar"></i></div>`;
  window.scrollTo(0, 0);
  startReading(a);

  const bodyEl = $('#storyBody');
  if (!a.hasBody) {
    bodyEl.innerHTML = `<p class="notice">${esc(a.sourceName)} only provides a headline and summary. The full story is on their site.</p>`;
    return;
  }
  try {
    const load = async fresh => { const r = await fetch(`data/a/${id}.json${fresh ? `?v=${state.edition.id}` : ''}`, fresh ? { cache: 'reload' } : {}); if (!r.ok) throw new Error(r.status); return r.json(); };
    let data = await load(false);
    let body = data.body;
    if (data.enc) {
      const key = await getKey();
      if (!key) {
        bodyEl.innerHTML = `<p class="notice">The full text of this story is locked. Add your reading passphrase in <a href="#/settings">Settings</a> to read it here, or read it at the source below.</p>`;
        return;
      }
      try { body = (await decrypt(key, data.enc)).body; }
      catch {
        // A copy saved from an older build: fetch a fresh one and try again.
        data = await load(true);
        try { body = (await decrypt(key, data.enc)).body; }
        catch { bodyEl.innerHTML = `<p class="notice">This story couldn’t be unlocked. Pull down to refresh, or read it at the source below.</p>`; return; }
      }
    }
    if (location.hash !== `#/a/${id}`) return;
    bodyEl.innerHTML = body; // already sanitised by the pipeline
    bodyEl.querySelectorAll('a').forEach(l => { l.target = '_blank'; l.rel = 'noopener'; });
    bodyEl.querySelectorAll('img').forEach(img => { const drop = () => img.closest('figure')?.remove(); img.addEventListener('error', drop); if (img.complete && !img.naturalWidth) drop(); });
    // The story's own lead picture, when the extracted text has none of its own.
    if (a.image && !bodyEl.querySelector('figure')) {
      bodyEl.insertAdjacentHTML('afterbegin', `<figure class="hero"><img src="${esc(a.image)}" alt="" loading="lazy"></figure>`);
      bodyEl.querySelector('.hero img').addEventListener('error', e => e.target.closest('figure').remove());
    }
  } catch {
    bodyEl.innerHTML = `<p class="notice">Couldn’t load the text (you may be offline). It will be available once this edition has been saved.</p>`;
  }
}

// The next story worth reading: unread, preferably in the same section.
function upNext(a) {
  const { read, arts } = ranked();
  const pool = arts.filter(x => x.a.id !== a.id && !read.has(x.a.id));
  const next = (pool.find(x => x.a.section === a.section) || pool[0])?.a;
  if (!next) return '';
  return `<a class="up-next" href="#/a/${next.id}"><span class="un-label">Up next · ${esc(L().label(next.section))}</span>
    <strong lang="${next.lang}">${esc(next.title)}</strong><span class="un-meta">${esc(next.sourceName)}${next.readingMinutes ? ` · ${next.readingMinutes} min` : ''}</span></a>`;
}

// Reading time and scroll depth, used to learn how much a story was actually read.
function startReading(a) {
  finishReading();
  state.reading = { a, visibleMs: 0, since: document.visibilityState === 'visible' ? performance.now() : null, depth: 0 };
}
function trackDepth() {
  const r = state.reading; if (!r) return;
  const el = $('.story'); if (!el) return;
  const rect = el.getBoundingClientRect();
  const d = Math.min(1, Math.max(0, (innerHeight - rect.top) / rect.height));
  if (d > r.depth) r.depth = d;
  const bar = document.getElementById('progressBar');
  if (bar) bar.style.width = `${Math.min(100, Math.max(0, (-rect.top) / Math.max(1, rect.height - innerHeight) * 100)).toFixed(1)}%`;
}
function finishReading() {
  const r = state.reading; if (!r) return;
  state.reading = null;
  if (r.since != null) r.visibleMs += performance.now() - r.since;
  const secs = r.visibleMs / 1000;
  const expected = (r.a.readingMinutes || 1) * 60;
  const engagement = Math.min(1, secs / expected) * 0.6 + r.depth * 0.4;
  const amount = secs < 8 && r.depth < 0.25 ? -0.5 : 2 * engagement - 0.3;
  learn(r.a, amount, 'read');
}
addEventListener('scroll', trackDepth, { passive: true });
document.addEventListener('visibilitychange', () => {
  const r = state.reading; if (!r) return;
  if (document.visibilityState === 'hidden') { if (r.since != null) { r.visibleMs += performance.now() - r.since; r.since = null; } saveModel(); }
  else r.since = performance.now();
});
addEventListener('pagehide', () => { finishReading(); markSeen(); });

// ---------------------------------------------------------------- settings
const label = f => {
  const [t, v] = [f.slice(0, f.indexOf(':')), f.slice(f.indexOf(':') + 1)];
  if (t === 'src') return state.edition?.sources.find(s => s.id === v)?.name || v;
  if (t === 'sec') return `${v} section`;
  return `“${v}”`;
};
function settingsPage() {
  const p = state.prefs, m = state.model, e = state.edition;
  const ws = Object.entries(m.weights).filter(([, v]) => Math.abs(v) > 0.3);
  const pos = ws.filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 15);
  const neg = ws.filter(([, v]) => v < 0).sort((a, b) => a[1] - b[1]).slice(0, 8);
  const max = Math.max(1, ...ws.map(([, v]) => Math.abs(v)));
  const bars = list => list.map(([f, v]) => `<li><span class="w-label">${esc(label(f))}</span><span class="bar ${v < 0 ? 'neg' : ''}" style="--w:${(Math.abs(v) / max * 100).toFixed(0)}%"></span></li>`).join('');
  const needsPass = e.sources.some(s => s.mode === 'extract');
  main.innerHTML = `<div class="settings">
    <h2 class="page-head">Settings</h2>
    <section><h3>Format</h3>
      ${[['Through the eras', Object.keys(LOOKS).filter(k => !(k in WORLD))], ['Around the world', Object.keys(WORLD)]].map(([title, keys]) => `<h4 class="formats-h">${title}</h4>
      <div class="formats" role="radiogroup" aria-label="${title}">${keys.map(k => [k, LOOKS[k]]).map(([k, v]) => `<button class="format${k === (p.look in LOOKS ? p.look : 'victorian') ? ' on' : ''}" role="radio" aria-checked="${k === p.look}" data-look="${k}">
        <span class="format-name">${v.name}</span><span class="format-blurb">${v.blurb}</span></button>`).join('')}</div>`).join('')}
    </section>
    <section><h3>Fetch latest news</h3>
      <p class="hint">New editions are built about every 30 minutes. With a GitHub token, tapping the update time at the top asks GitHub to build one straight away (about two minutes). The token stays on this device and is only sent to GitHub.</p>
      <details><summary>How to make the token</summary><ol class="hint">
        <li>On github.com, open <strong>Settings → Developer settings → Personal access tokens → Fine-grained tokens</strong> and choose <strong>Generate new token</strong>.</li>
        <li>Name it “Broadsheet”, pick an expiry, and under <strong>Repository access</strong> choose <strong>Only select repositories → ${esc(GH.owner)}/${esc(GH.repo)}</strong>.</li>
        <li>Under <strong>Permissions → Repository permissions</strong>, set <strong>Actions</strong> to <strong>Read and write</strong>. Leave everything else as it is.</li>
        <li>Generate it, copy it and paste it below.</li></ol></details>
      <div class="row"><input type="password" id="ghTok" autocomplete="off" placeholder="github_pat_…" aria-label="GitHub token" value="${esc(ghToken())}"><button class="btn" id="ghSave">Save</button></div>
      <div class="row"><button class="btn" id="ghRun">Fetch latest news now</button><button class="btn" id="ghClear">Forget token</button></div>
      <p class="hint" id="ghStatus">${ghToken() ? 'Token saved on this device.' : 'No token yet: tapping the time only checks for an edition GitHub has already built.'}</p>
    </section>
    <section><h3>Offline reading</h3>
      <p class="hint">Before a flight or anywhere without signal, save this edition. Every story’s full text and pictures are stored on this device, and Broadsheet opens them automatically when there’s no connection.</p>
      <label class="row"><input type="checkbox" id="offPics" checked> Include pictures</label>
      <div class="row"><button class="btn" id="offSave">Save this edition for offline</button><button class="btn" id="offRemove">Remove saved copy</button></div>
      <div class="offline-progress" hidden><i id="offBar"></i></div>
      <p class="hint" id="offStatus"></p>
    </section>
    <section><h3>Weather</h3>
      <label class="row"><input type="checkbox" id="wxOn" ${p.weatherOff ? '' : 'checked'}> Show the weather on the front page</label>
      <p class="hint">Forecast for <strong id="wxName">${esc(wxLoc().name)}</strong> from Open-Meteo.</p>
      <div class="row"><input type="text" id="wxCity" placeholder="Another town or city" aria-label="Town or city" autocomplete="off"><button class="btn" id="wxFind">Set</button><button class="btn" id="wxHere">Use my location</button></div>
      <p class="hint" id="wxStatus"></p>
    </section>
    <section><h3>Reading</h3>
      <label class="row">Theme
        <select id="theme"><option value="auto">Match device</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
      <label class="row">Text size <input type="range" id="scale" min="0.85" max="1.45" step="0.05" value="${p.scale}" aria-describedby="scaleOut"><output id="scaleOut">${Math.round(p.scale * 100)}%</output></label>
    </section>
    ${needsPass ? `<section><h3>Full-text passphrase</h3>
      <p class="hint">Text from BBC, NPR, DR, Al Jazeera and Nature is stored encrypted so it isn’t republished openly. Enter the passphrase you set as <code>EXTRACT_KEY</code> in GitHub. It stays on this device.</p>
      <div class="row"><input type="password" id="pass" autocomplete="current-password" value="${esc(p.passphrase)}" aria-label="Passphrase"><button class="btn" id="savePass">Save</button></div>
      <p class="hint" id="passStatus"></p></section>` : ''}
    <section><h3>Sources</h3>
      <ul class="sources">${e.sources.map(s => `<li><label><input type="checkbox" data-src="${s.id}" ${p.hiddenSources.includes(s.id) ? '' : 'checked'}> ${esc(s.name)}</label>
        <span class="hint">${s.count} items · ${s.mode === 'full' ? 'full text' : s.mode === 'extract' ? 'full text (encrypted)' : 'headline &amp; summary'}${s.errors?.length ? ` · <span class="warn">feed problem</span>` : ''}</span></li>`).join('')}</ul>
    </section>
    <section><h3>What Broadsheet has learned</h3>
      <p class="hint">From ${m.signals} reading signals on this device. Nothing is sent anywhere.</p>
      ${pos.length ? `<h4>You read more of</h4><ul class="weights">${bars(pos)}</ul>` : '<p>Nothing yet — read a few stories and this will fill in.</p>'}
      ${neg.length ? `<h4>You read less of</h4><ul class="weights">${bars(neg)}</ul>` : ''}
      ${m.history.length ? `<details><summary>Recent reading (${m.history.length})</summary><ul class="history">${m.history.slice(0, 40).map(h => `<li>${esc(h.title)} <span class="hint">${esc(h.source)} · ${h.kind}</span></li>`).join('')}</ul></details>` : ''}
      <div class="row"><button class="btn" id="export">Export</button><button class="btn danger" id="reset">Reset what it has learned</button></div>
    </section>
    <p class="hint">Edition built ${new Date(e.generated).toLocaleString('en-GB')}. </p>
  </div>`;
  main.querySelectorAll('[data-look]').forEach(b => b.onclick = () => {
    p.look = b.dataset.look; savePrefs(); applyPrefs(); renderChrome(); settingsPage(); toast(`${LOOKS[p.look].name} format`);
  });
  const ghStatus = $('#ghStatus');
  $('#ghSave').onclick = async () => {
    const t = $('#ghTok').value.trim();
    try { t ? localStorage.setItem('bs-gh', t) : localStorage.removeItem('bs-gh'); } catch {}
    if (!t) { ghStatus.textContent = 'No token saved.'; return; }
    ghStatus.textContent = 'Checking the token…';
    const r = await ghFetch(`/workflows/${GH.workflow}`).catch(() => null);
    ghStatus.textContent = r?.ok ? '✓ Token works. Tap the update time at the top, or the button here, to fetch the latest news.'
      : r?.status === 401 ? 'GitHub didn’t accept that token.' : r ? `The token can’t see this repository’s builds (GitHub replied ${r.status}).` : 'Couldn’t reach GitHub just now.';
  };
  $('#ghRun').onclick = () => { if (!ghToken()) { ghStatus.textContent = 'Save a token first.'; return; } fetchLatest(msg => { ghStatus.textContent = msg; toast(msg, 8000); }); };
  $('#ghClear').onclick = () => { try { localStorage.removeItem('bs-gh'); } catch {} $('#ghTok').value = ''; ghStatus.textContent = 'Token removed from this device.'; };
  const offStatus = $('#offStatus'), offBar = $('#offBar');
  const showOffline = () => {
    const m = offlineMeta();
    offStatus.textContent = m ? `✓ Saved ${new Date(m.at).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}: ${m.stories} stories${m.pictures ? `, ${m.pictures} pictures` : ''}${m.failed ? ` (${m.failed} couldn’t be saved)` : ''}${m.mb ? ` · about ${m.mb} MB on this device` : ''}.` : 'Nothing saved yet.';
    $('#offRemove').disabled = !m;
  };
  showOffline();
  $('#offSave').onclick = async ev => {
    const btn = ev.target; btn.disabled = true; offBar.parentElement.hidden = false;
    try {
      await saveOffline((n, t, what) => { offBar.style.width = `${Math.round(n / Math.max(1, t) * 100)}%`; offStatus.textContent = `Saving ${what}… ${n} of ${t}`; }, { pictures: $('#offPics').checked });
      showOffline(); toast('Saved for offline reading');
    } catch (e) { offStatus.textContent = `Couldn’t save: ${e.message || 'no connection'}`; }
    btn.disabled = false; offBar.parentElement.hidden = true; offBar.style.width = '0';
  };
  $('#offRemove').onclick = async () => { await removeOffline(); showOffline(); toast('Saved copy removed'); };
  const wxStatus = $('#wxStatus');
  const setLoc = async loc => { p.weatherLoc = loc; savePrefs(); $('#wxName').textContent = loc.name; state.wx = null; wxStatus.textContent = 'Fetching the forecast…';
    await refreshWeather(true); wxStatus.textContent = state.wx ? `✓ ${state.wx.temp}° and ${state.wx.text.toLowerCase()} in ${loc.name}` : 'Couldn’t reach the forecast service just now.'; };
  $('#wxOn').onchange = ev => { p.weatherOff = !ev.target.checked; savePrefs(); };
  $('#wxFind').onclick = async () => {
    const q = $('#wxCity').value.trim(); if (!q) return;
    wxStatus.textContent = 'Looking it up…';
    try { const loc = await findPlace(q); if (!loc) { wxStatus.textContent = `Couldn’t find “${q}”.`; return; } await setLoc({ name: loc.name, lat: loc.lat, lon: loc.lon }); }
    catch { wxStatus.textContent = 'Couldn’t reach the place search just now.'; }
  };
  $('#wxHere').onclick = () => {
    if (!navigator.geolocation) { wxStatus.textContent = 'This device can’t share its location.'; return; }
    wxStatus.textContent = 'Asking for your location…';
    navigator.geolocation.getCurrentPosition(pos => setLoc({ name: 'Your location', lat: pos.coords.latitude, lon: pos.coords.longitude }),
      () => { wxStatus.textContent = 'Location not shared. You can type a town instead.'; }, { timeout: 10000, maximumAge: 36e5 });
  };
  $('#theme').value = p.theme;
  $('#theme').onchange = ev => { p.theme = ev.target.value; applyPrefs(); savePrefs(); };
  $('#scale').oninput = ev => { p.scale = +ev.target.value; $('#scaleOut').textContent = `${Math.round(p.scale * 100)}%`; applyPrefs(); savePrefs(); };
  main.querySelectorAll('[data-src]').forEach(cb => cb.onchange = () => {
    const id = cb.dataset.src; p.hiddenSources = p.hiddenSources.filter(x => x !== id);
    if (!cb.checked) p.hiddenSources.push(id); savePrefs();
  });
  if (needsPass) {
    const status = $('#passStatus');
    const check = async () => {
      if (!p.passphrase) { status.textContent = 'No passphrase saved.'; return; }
      status.textContent = 'Checking…';
      state.keyCache = null;
      status.textContent = (await getKey()) ? '✓ Passphrase works for this edition.' : '✗ That passphrase doesn’t unlock this edition.';
    };
    $('#savePass').onclick = () => { p.passphrase = $('#pass').value; savePrefs(); check(); };
    check();
  }
  $('#export').onclick = () => {
    const blob = new Blob([JSON.stringify({ prefs: { ...p, passphrase: undefined }, model: m }, null, 2)], { type: 'application/json' });
    const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: 'broadsheet-learning.json' });
    link.click(); URL.revokeObjectURL(link.href);
  };
  $('#reset').onclick = () => {
    if (!confirm('Forget everything Broadsheet has learned on this device?')) return;
    state.model = freshModel(); saveModel(); settingsPage(); toast('Learning reset');
  };
}

// ---------------------------------------------------------------- interactions
function toast(msg, ms = 2400) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), ms); }

document.addEventListener('click', ev => {
  const back = ev.target.closest('[data-back]');
  if (back) { ev.preventDefault(); history.length > 1 ? history.back() : (location.hash = '#/'); return; }
  const b = ev.target.closest('button'); if (!b) return;
  if (b.dataset.save) { toggleSave(b.dataset.save); return; }
  if (b.dataset.adopt !== undefined) {
    if (state.pending) { adoptEdition(state.pending.ed, state.pending.offline); state.scrollPos = {}; location.hash === '#/' ? route() : (location.hash = '#/'); toast('New edition'); }
    return;
  }
  if (b.dataset.edbarLater !== undefined) { $('#edbar').hidden = true; return; }
  if (b.dataset.why) {
    const open = b.closest('.item').querySelector('.why-pop');
    if (open) { open.remove(); return; }
    const list = JSON.parse(decodeURIComponent(b.dataset.why));
    b.closest('.item').insertAdjacentHTML('beforeend', `<ul class="why-pop">${list.map(r => `<li>${esc(r)}</li>`).join('')}</ul>`);
  } else if (b.dataset.less) {
    const a = state.byId[b.dataset.less] || savedList().find(x => x.id === b.dataset.less); if (!a) return;
    learn(a, -4, 'less'); toast(`Fewer stories like this`);
    const c = b.closest('.item'); if (c) { c.classList.add('dismissed'); setTimeout(() => c.remove(), 250); }
  } else if (b.dataset.more) {
    const a = state.byId[b.dataset.more] || savedList().find(x => x.id === b.dataset.more); if (!a) return;
    learn(a, 4, 'more'); toast('More stories like this');
  }
});

document.addEventListener('click', ev => {
  if (ev.target.closest('[data-theme-toggle]')) {
    state.prefs.theme = darkNow() ? 'light' : 'dark';
    applyPrefs(); savePrefs(); if (state.edition) renderChrome();
  } else if (ev.target.closest('[data-caught-up]')) {
    markSeen(); route();
  } else if (ev.target.closest('[data-refresh]')) {
    refreshAll();
  } else if (ev.target.closest('[data-size]')) {
    const d = +ev.target.closest('[data-size]').dataset.size;
    state.prefs.scale = Math.round(Math.min(1.45, Math.max(0.85, state.prefs.scale + d * 0.05)) * 100) / 100;
    applyPrefs(); savePrefs(); toast(`Text ${Math.round(state.prefs.scale * 100)}%`);
  }
});
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => { syncThemeColor(); if (state.edition) renderChrome(); });

// Card pictures that fail to load are simply left out.
document.addEventListener('error', ev => { if (ev.target.matches?.('img.engraving, img.card-img')) ev.target.remove(); }, true);

// ---------------------------------------------------------------- fetch latest news
// Asks GitHub to run the "Build edition" workflow now, follows it, then loads the new edition.
// The token is a fine-grained GitHub token limited to this repository's Actions; it is kept only in this
// device's storage and sent only to api.github.com.
const GH = (() => {
  const owner = location.hostname.endsWith('.github.io') ? location.hostname.split('.')[0] : 'nathbroon';
  const repo = location.hostname.endsWith('.github.io') && location.pathname.split('/')[1] || 'broadsheet';
  return { owner, repo, workflow: 'edition.yml', api: `https://api.github.com/repos/${owner}/${repo}/actions` };
})();
const ghToken = () => { try { return localStorage.getItem('bs-gh') || ''; } catch { return ''; } };
const ghFetch = (path, opts = {}) => fetch(`${GH.api}${path}`, { ...opts, headers: {
  Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', Authorization: `Bearer ${ghToken()}`, ...(opts.headers || {}) } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fetching = false;

async function fetchLatest(report = msg => toast(msg, 8000)) {
  if (fetching) { report('Already fetching the latest news…'); return; }
  if (!navigator.onLine) { report('You’re offline'); return; }
  fetching = true;
  const before = state.edition?.generated;
  const started = Date.now();
  try {
    report('Asking GitHub for a new edition…');
    const d = await ghFetch(`/workflows/${GH.workflow}/dispatches`, { method: 'POST', body: JSON.stringify({ ref: 'main' }) });
    if (d.status === 401) throw new Error('GitHub didn’t accept the token. It may have expired; add a new one in Settings.');
    if (d.status === 403 || d.status === 404) throw new Error('The token can’t run this build. Check it has Actions: Read and write for the broadsheet repository.');
    if (!d.ok) throw new Error(`GitHub replied ${d.status}.`);
    // follow the run
    let run = null;
    while (Date.now() - started < 8 * 60e3) {
      await sleep(run ? 8000 : 4000);
      const r = await ghFetch('/runs?event=workflow_dispatch&per_page=5').then(x => x.json()).catch(() => null);
      run = r?.workflow_runs?.find(x => Date.parse(x.created_at) >= started - 60e3) || run;
      if (!run) { report('Waiting for GitHub to start the build…'); continue; }
      const secs = Math.round((Date.now() - started) / 1000);
      if (run.status !== 'completed') { report(`${run.status === 'queued' ? 'Queued' : 'Gathering the news'}… ${secs}s`); continue; }
      if (run.conclusion !== 'success') throw new Error(`The build ${run.conclusion}. Try again in a minute.`);
      break;
    }
    if (!run || run.status !== 'completed') throw new Error('The build is taking longer than usual. The new edition will appear when it finishes.');
    // the site updates a few seconds after the build finishes
    report('Printing the new edition…');
    for (let k = 0; k < 12; k++) {
      await loadEdition({ bust: true }).catch(() => {});
      if (state.edition?.generated !== before) break;
      await sleep(5000);
    }
    await refreshWeather(true);
    if (!routeNow().startsWith('#/a/')) route(); else renderChrome();
    report(state.edition?.generated !== before ? `New edition · ${visible().filter(a => a.hasBody).length} stories` : 'Built, but the site hasn’t updated yet. Tap the time again shortly.');
  } catch (e) {
    report(e.message || 'Couldn’t reach GitHub');
  } finally { fetching = false; }
}

async function refreshAll() {
  if (ghToken()) return fetchLatest();
  toast('Checking for news…');
  const before = state.edition?.generated;
  try { await loadEdition(); } catch { toast('You seem to be offline'); return; }
  await refreshWeather(true);
  const fresh = state.edition.generated !== before;
  if (fresh) { state.scrollPos = {}; if (!routeNow().startsWith('#/a/')) { route(); window.scrollTo(0, 0); } else renderChrome(); }
  toast(fresh ? 'New edition' : `Up to date · edition of ${fmtTime(new Date(state.edition.generated))}`);
}

// ---------------------------------------------------------------- pull to refresh
// Pull down from the top of any page (not a story) to take the newest edition. With a GitHub token saved and the
// newest edition more than 15 minutes old, it also asks GitHub to gather a fresh one.
async function pullRefresh() {
  const before = state.edition?.generated;
  try { await loadEdition({ bust: true }); } catch { toast('You seem to be offline'); return; }
  refreshWeather(true);
  const fresh = state.edition.generated !== before;
  if (fresh) { state.scrollPos = {}; route(); window.scrollTo(0, 0); toast('New edition'); }
  if (ghToken() && Date.now() - Date.parse(state.edition.generated) > 15 * 6e4) fetchLatest();
  else if (!fresh) toast(`Up to date · edition of ${fmtTime(new Date(state.edition.generated))}`);
}
(() => {
  const el = document.createElement('div'); el.id = 'ptr'; el.className = 'ptr'; el.setAttribute('aria-hidden', 'true');
  el.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M12 4v13m0 0-5.5-5.5M12 17l5.5-5.5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg><span></span>';
  document.body.append(el);
  const GO = 72, MAX = 120; let y0 = null, x0 = 0, d = 0, pulling = false, busy = false;
  const show = (px, label, cls) => { el.className = `ptr on ${cls || ''}`; el.style.transform = `translate(-50%, ${Math.round(px)}px)`;
    el.querySelector('span').textContent = label; el.querySelector('svg').style.transform = `rotate(${Math.min(1, px / GO) * 180}deg)`; };
  const hide = () => { el.className = 'ptr'; el.style.transform = ''; };
  addEventListener('touchstart', e => {
    y0 = null;
    if (busy || e.touches.length !== 1 || scrollY > 2 || routeNow().startsWith('#/a/') || document.querySelector('dialog[open]')) return;
    y0 = e.touches[0].clientY; x0 = e.touches[0].clientX; d = 0; pulling = false;
  }, { passive: true });
  addEventListener('touchmove', e => {
    if (y0 == null) return;
    const dy = e.touches[0].clientY - y0, dx = e.touches[0].clientX - x0;
    if (!pulling) {
      if (dy < 0 || Math.abs(dx) > Math.abs(dy) || scrollY > 2) { y0 = null; return; } // scrolling or swiping sideways
      if (dy < 10) return;
      pulling = true;
    }
    if (e.cancelable) e.preventDefault();
    d = Math.min(MAX, (dy - 10) * 0.55);
    show(d, d >= GO ? 'Release to refresh' : 'Pull to refresh', d >= GO ? 'ready' : '');
  }, { passive: false });
  const end = async () => {
    if (y0 == null || !pulling) { y0 = null; return; }
    y0 = null; pulling = false;
    if (d < GO) return hide();
    busy = true; show(GO, 'Checking for news…', 'busy');
    try { await pullRefresh(); } finally { busy = false; hide(); }
  };
  addEventListener('touchend', end); addEventListener('touchcancel', () => { y0 = null; pulling = false; hide(); });
})();

// ---------------------------------------------------------------- routing
// Coming back from a story returns you to the same place on the page you left.
let lastRoute = null;
state.scrollPos = (() => { try { return JSON.parse(sessionStorage.getItem('bs-scroll') || '{}'); } catch { return {}; } })();
addEventListener('scroll', () => { if (lastRoute && !lastRoute.startsWith('#/a/')) { state.scrollPos[lastRoute] = scrollY; clearTimeout(route.t); route.t = setTimeout(() => { try { sessionStorage.setItem('bs-scroll', JSON.stringify(state.scrollPos)); } catch {} }, 200); } }, { passive: true });
async function route() {
  if (!location.hash.startsWith('#/a/')) finishReading();
  const h = location.hash || '#/';
  const restore = !h.startsWith('#/a/') && (lastRoute === null || lastRoute.startsWith('#/a/')) ? state.scrollPos[h] : null;
  if (lastRoute !== null && lastRoute !== h && restore == null) window.scrollTo(0, 0); // other pages start at the top
  try { localStorage.setItem('bs-active', Date.now()); } catch {}
  document.body.dataset.page = h.startsWith('#/a/') ? 'article' : h.startsWith('#/s/') ? 'section' : h === '#/' || h === '' ? 'front' : 'other';
  lastRoute = h;
  renderChrome();
  if (h.startsWith('#/a/')) await articlePage(h.slice(4));
  else if (h.startsWith('#/s/')) sectionPage(decodeURIComponent(h.slice(4)));
  else if (h === '#/settings') settingsPage();
  else if (h === '#/sections') sectionsIndex();
  else { frontPage(); refreshWeather(); }
  if (!h.startsWith('#/a/')) main.focus({ preventScroll: true });
  if (restore != null) {
    // pictures and fonts can still be arriving, so settle the position a few times unless you start scrolling first
    let moved = false; const stop = () => { moved = true; };
    addEventListener('touchstart', stop, { once: true, passive: true }); addEventListener('wheel', stop, { once: true, passive: true });
    const go = () => { if (!moved && lastRoute === h) window.scrollTo(0, restore); };
    go(); requestAnimationFrame(go); [120, 350, 800, 1500].forEach(t => setTimeout(go, t));
  }
  edBar();
}
addEventListener('hashchange', route);

// Back in the foreground: after a long break take the newest edition; otherwise just offer it.
const lastActive = () => +localStorage.getItem('bs-active') || 0;
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'hidden') { try { localStorage.setItem('bs-active', Date.now()); } catch {} return; }
  if (!state.edition) return;
  if (Date.now() - lastActive() > AWAY && !location.hash.startsWith('#/a/')) {
    try { const { ed, offline } = await fetchEdition(); if (newer(ed, state.edition)) { adoptEdition(ed, offline); state.scrollPos = {}; route(); toast('New edition'); } } catch {}
  } else checkForNewEdition();
  try { localStorage.setItem('bs-active', Date.now()); } catch {}
});

(async () => {
  if ('serviceWorker' in navigator) {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      // a newer version of Broadsheet has just installed: reload once so it's used now, not next time
      if (hadController && !sessionStorage.getItem('bs-reloaded')) { sessionStorage.setItem('bs-reloaded', '1'); location.reload(); }
    });
    navigator.serviceWorker.register('sw.js').then(r => r.update()).catch(() => {});
  }
  await loadLocal();
  const cur = await loadCurrent();
  if (cur && Date.now() - lastActive() < AWAY) { adoptEdition(cur); route(); checkForNewEdition(); }
  else {
    try { await loadEdition(); }
    catch { if (cur) adoptEdition(cur); else { main.innerHTML = '<p class="empty">Couldn’t load the edition. Check your connection and try again.</p>'; return; } }
    state.scrollPos = {}; route();
  }
})();
