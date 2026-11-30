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

const DEFAULT_PREFS = { theme: 'auto', scale: 1, hiddenSources: [], passphrase: '' };
const freshModel = () => ({ weights: {}, signals: 0, lastDecay: Date.now(), history: [] });
const state = { edition: null, prefs: { ...DEFAULT_PREFS }, model: freshModel(), keyCache: null, reading: null };

async function loadLocal() {
  state.prefs = { ...DEFAULT_PREFS, ...(await db.get('prefs').catch(() => null) || {}) };
  state.model = { ...freshModel(), ...(await db.get('model').catch(() => null) || {}) };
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
const savePrefs = () => db.set('prefs', state.prefs).catch(() => {});

function applyPrefs() {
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
async function loadEdition() {
  const res = await fetch('data/edition.json', { cache: 'no-cache' });
  if (!res.ok) throw new Error(`edition ${res.status}`);
  state.edition = await res.json();
  state.byId = Object.fromEntries(state.edition.articles.map(a => [a.id, a]));
  if (state.edition.crypto?.salt !== state.keyCache?.salt) state.keyCache = null;
  // Prefetch article text in the background so the whole edition is readable offline.
  setTimeout(prefetchEdition, 2500);
}
async function prefetchEdition() {
  const ids = state.edition.articles.filter(a => a.hasBody).map(a => a.id);
  navigator.serviceWorker?.controller?.postMessage({ type: 'prune', ids });
  let i = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (i < ids.length) { const id = ids[i++]; try { await fetch(`data/a/${id}.json`); } catch {} }
  }));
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

const SEC_KEY = s => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
const VICTORIAN = { World: 'Foreign Intelligence', UK: 'Home News', Denmark: 'Danish Affairs', Science: 'Science & Discovery',
  Technology: 'Invention & Industry', Business: 'Commerce & Finance', Culture: 'Arts & Letters' };
const vlabel = s => VICTORIAN[s] || s;
const darkNow = () => state.prefs.theme === 'dark' || (state.prefs.theme === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
const ORD = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve'];
function dayOfYear(d) { return Math.floor((d - new Date(d.getFullYear(), 0, 0)) / 864e5); }

function renderChrome() {
  const e = state.edition; const now = new Date(); const gen = new Date(e.generated);
  const h = gen.getHours();
  const edition = h < 12 ? 'Morning' : h < 17 ? 'Afternoon' : 'Evening';
  $('#earLeft').innerHTML = `<span>${edition} Edition</span><span>Printed at ${fmtTime(gen)}</span>`;
  $('#earRight').innerHTML = `<span>Price: Gratis</span><span>${visible().length} Articles</span>`;
  const date = now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  $('#dateline').innerHTML = `<span>No. ${dayOfYear(now)}</span><span>${esc(date)}</span><span>Vol. ${ORD[now.getFullYear() - 2025] || 'I'}</span>`;
  $('#themeBtn').textContent = darkNow() ? 'Daylight' : 'Gaslight';
  const route = location.hash || '#/';
  $('#sectionNav').innerHTML = [`<a href="#/" ${route === '#/' ? 'aria-current="page"' : ''}>Front Page</a>`,
    ...e.sections.map(s => `<a href="#/s/${s}" ${route === `#/s/${s}` ? 'aria-current="page"' : ''}>${s}</a>`)].join('<span aria-hidden="true">·</span>');
  const tab = route.startsWith('#/settings') ? 'you' : route.startsWith('#/s') ? 'sections' : route === '#/' ? 'today' : '';
  document.querySelectorAll('.dock a').forEach(a => a.toggleAttribute('aria-current', a.dataset.tab === tab));
  document.body.classList.toggle('reading', route.startsWith('#/a/'));
  const live = e.sources.filter(s => s.count);
  $('#colophon').innerHTML = `<p>Intelligence gathered from ${live.map(s => esc(s.name)).join(', ')}. Every article links to its original; the text belongs to its publisher.</p>
    <p>Printed and published by Nathan Brown, Croftware.</p>`;
}

// ---------------------------------------------------------------- items
function card(a, { size = 'normal', broaden = false, read } = {}) {
  const img = size === 'lead' && a.image ? `<img class="engraving" src="${esc(a.image)}" alt="" loading="lazy">` : '';
  const why = encodeURIComponent(JSON.stringify(reasons(a, broaden)));
  const meta = [a.readingMinutes ? `${a.readingMinutes} min.` : a.hasBody ? '' : 'Headline only', ago(a.published), a.outlets > 1 ? `${a.outlets} papers report` : ''].filter(Boolean).join(' · ');
  return `<article class="item item-${size}${read?.has(a.id) ? ' is-read' : ''}" data-id="${a.id}">
    ${img}
    <div class="kicker">${broaden ? 'Beyond your usual · ' : ''}From ${esc(a.sourceName)}</div>
    <h3 class="headline"><a href="#/a/${a.id}" lang="${a.lang}">${esc(a.title)}</a></h3>
    ${a.standfirst && size !== 'small' ? `<p class="deck" lang="${a.lang}">${esc(a.standfirst)}</p>` : ''}
    <div class="meta">
      <span>${esc(meta)}</span>
      <span class="card-actions">
        <button class="why" data-why="${why}" aria-label="Why this story?">Why?</button>
        <button class="less" data-less="${a.id}" aria-label="Show less like this">Less</button>
      </span>
    </div>
  </article>`;
}

// ---------------------------------------------------------------- views
function ranked() {
  const read = readIds();
  const all = visible().map(a => ({ a, s: score(a, read), aff: affinity(a) }));
  all.sort((x, y) => y.s - x.s);
  // Stories with no text in the app (Reuters, AP, failed extractions) go to the telegraph box, not the columns.
  return { read, arts: all.filter(x => x.a.hasBody), wires: all.filter(x => !x.a.hasBody).map(x => x.a) };
}
function telegraph(list, n = 12) {
  if (!list.length) return '';
  return `<section class="col-section telegraph" aria-labelledby="tgHead"><h2 class="section-head" id="tgHead">By Electric Telegraph</h2>
    <p class="tg-note">Headlines only — these papers do not furnish their full text. Each opens at the source.</p>
    <ul>${list.slice(0, n).map(a => `<li><a href="${esc(a.url)}" target="_blank" rel="noopener" lang="${a.lang}">${esc(a.title)}</a> <span>— ${esc(a.sourceName)}, ${ago(a.published)}</span></li>`).join('')}</ul></section>`;
}
const sectionHead = (s, link = true) => `<h2 class="section-head">${link ? `<a href="#/s/${s}">${esc(vlabel(s))}</a>` : esc(vlabel(s))}</h2>`;

function frontPage() {
  const { read, arts, wires } = ranked();
  const used = new Set();
  const take = (list, n) => { const out = []; for (const x of list) { if (out.length >= n) break; if (!used.has(x.a.id)) { used.add(x.a.id); out.push(x.a); } } return out; };

  const unread = arts.filter(x => !read.has(x.a.id));
  const brief = unread.slice(0, 5).map(x => x.a);
  const lead = take(unread, 1)[0] || take(arts, 1)[0];
  const top = take(arts, 4);
  // About 20% of the page: important stories you would not normally pick.
  const broadenPool = [...arts].filter(x => x.aff <= 0.05).sort((x, y) => y.a.importance - x.a.importance);
  const broaden = take(broadenPool, 4);
  const sections = state.edition.sections.map(s => ({ s, items: take(arts.filter(x => x.a.section === s), 4) })).filter(x => x.items.length);

  if (!lead) { main.innerHTML = '<p class="empty">No intelligence has arrived for this edition.</p>'; return; }
  main.innerHTML = `
    <div class="front">
      <div class="lead-col">${card(lead, { size: 'lead', read })}</div>
      <aside class="summary" aria-labelledby="sumHead">
        <h2 id="sumHead">Summary of the News</h2>
        <ol>${brief.map(a => `<li><a href="#/a/${a.id}" lang="${a.lang}">${esc(a.title)}</a> <span>— ${esc(a.sourceName)}</span></li>`).join('')}</ol>
      </aside>
    </div>
    <div class="ornament" aria-hidden="true">❧</div>
    <div class="columns">
      <section class="col-section">${top.map(a => card(a, { size: 'normal', read })).join('<hr>')}</section>
      ${broaden.length ? `<section class="col-section" aria-label="Beyond your usual reading"><h2 class="section-head">${isNew() ? 'Also of Note' : 'Miscellaneous Intelligence'}</h2>
        ${broaden.map(a => card(a, { size: 'small', broaden: true, read })).join('<hr>')}</section>` : ''}
      ${telegraph(wires)}
      ${sections.map(({ s, items }) => `<section class="col-section">${sectionHead(s)}${items.map(a => card(a, { size: 'small', read })).join('<hr>')}</section>`).join('')}
    </div>`;
}

function sectionPage(name) {
  const { read, arts, wires } = ranked();
  const list = arts.filter(x => x.a.section === name);
  const sw = wires.filter(a => a.section === name);
  main.innerHTML = `<h2 class="page-head">${esc(vlabel(name))}</h2>
    ${list.length ? `<div class="lead-col solo">${card(list[0].a, { size: 'lead', read })}</div><div class="ornament" aria-hidden="true">❧</div>
      <div class="columns">${list.slice(1).map(x => `<section class="col-section">${card(x.a, { size: 'normal', read })}</section>`).join('')}${telegraph(sw, 20)}</div>`
      : sw.length ? `<div class="columns">${telegraph(sw, 20)}</div>` : '<p class="empty">Nothing in this department in the present edition.</p>'}`;
}

function sectionsIndex() {
  const counts = {};
  visible().filter(a => a.hasBody).forEach(a => { counts[a.section] = (counts[a.section] || 0) + 1; });
  main.innerHTML = `<h2 class="page-head">Contents</h2>
    <ol class="contents">${state.edition.sections.map(s => `<li><a href="#/s/${s}"><span>${esc(vlabel(s))}</span><span class="leader" aria-hidden="true"></span><span>${counts[s] || 0} articles</span></a></li>`).join('')}</ol>`;
}

async function articlePage(id) {
  const a = state.byId[id];
  if (!a) { main.innerHTML = '<p class="empty">That story is no longer in the current edition. <a href="#/">Back to the front page</a></p>'; return; }
  learn(a, 1, 'open');
  const why = reasons(a, affinity(a) <= 0.05 && a.importance > 0.5);
  main.innerHTML = `<a class="back" href="#/" data-back>← Return to the Front Page</a><article class="story" lang="${a.lang}">
    <div class="kicker">${esc(vlabel(a.section))} · From ${esc(a.sourceName)}</div>
    <h2 class="story-title">${esc(a.title)}</h2>
    ${a.standfirst ? `<p class="story-standfirst">${esc(a.standfirst)}</p>` : ''}
    <div class="story-meta">${a.byline ? `<span>${esc(a.byline)}</span>` : ''}<span>${new Date(a.published).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}</span>${a.readingMinutes ? `<span>${a.readingMinutes} min read</span>` : ''}</div>
    <div class="story-body" id="storyBody"><p class="loading">Loading…</p></div>
    <p class="original"><a href="${esc(a.url)}" target="_blank" rel="noopener">Read the original at ${esc(a.sourceName)} ↗</a></p>
    ${a.alsoIn.length ? `<div class="also"><h3>Also covered by</h3><ul>${a.alsoIn.map(x => `<li><a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.name)}: ${esc(x.title)}</a></li>`).join('')}</ul></div>` : ''}
    <aside class="why-box"><h3>Why this story</h3><ul>${why.map(r => `<li>${esc(r)}</li>`).join('')}</ul></aside>
    <div class="feedback" role="group" aria-label="Tune your paper">
      <button class="btn" data-more="${a.id}">More like this</button>
      <button class="btn" data-less="${a.id}">Less like this</button>
    </div>
  </article>`;
  window.scrollTo(0, 0);
  startReading(a);

  const bodyEl = $('#storyBody');
  if (!a.hasBody) {
    bodyEl.innerHTML = `<p class="notice">${esc(a.sourceName)} only provides a headline and summary. The full story is on their site.</p>`;
    return;
  }
  try {
    const res = await fetch(`data/a/${id}.json`);
    if (!res.ok) throw new Error(res.status);
    const data = await res.json();
    let body = data.body;
    if (data.enc) {
      const key = await getKey();
      if (!key) {
        bodyEl.innerHTML = `<p class="notice">The full text of this story is locked. Add your reading passphrase in <a href="#/settings">Settings</a> to read it here, or read it at the source below.</p>`;
        return;
      }
      body = (await decrypt(key, data.enc)).body;
    }
    if (location.hash !== `#/a/${id}`) return;
    bodyEl.innerHTML = body; // already sanitised by the pipeline
    bodyEl.querySelectorAll('a').forEach(l => { l.target = '_blank'; l.rel = 'noopener'; });
    bodyEl.querySelectorAll('img').forEach(img => img.addEventListener('error', () => img.closest('figure')?.remove()));
  } catch {
    bodyEl.innerHTML = `<p class="notice">Couldn’t load the text (you may be offline). It will be available once this edition has been saved.</p>`;
  }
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
addEventListener('pagehide', finishReading);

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
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2400); }

document.addEventListener('click', ev => {
  const back = ev.target.closest('[data-back]');
  if (back) { ev.preventDefault(); history.length > 1 ? history.back() : (location.hash = '#/'); return; }
  const b = ev.target.closest('button'); if (!b) return;
  if (b.dataset.why) {
    const open = b.closest('.item').querySelector('.why-pop');
    if (open) { open.remove(); return; }
    const list = JSON.parse(decodeURIComponent(b.dataset.why));
    b.closest('.item').insertAdjacentHTML('beforeend', `<ul class="why-pop">${list.map(r => `<li>${esc(r)}</li>`).join('')}</ul>`);
  } else if (b.dataset.less) {
    const a = state.byId[b.dataset.less]; if (!a) return;
    learn(a, -4, 'less'); toast(`Fewer stories like this`);
    const c = b.closest('.item'); if (c) { c.classList.add('dismissed'); setTimeout(() => c.remove(), 250); }
  } else if (b.dataset.more) {
    const a = state.byId[b.dataset.more]; if (!a) return;
    learn(a, 4, 'more'); toast('More stories like this');
  }
});

$('#themeBtn').addEventListener('click', () => {
  state.prefs.theme = darkNow() ? 'light' : 'dark';
  applyPrefs(); savePrefs(); if (state.edition) renderChrome();
});
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => state.edition && renderChrome());

// Card pictures that fail to load are simply left out.
document.addEventListener('error', ev => { if (ev.target.matches?.('img.engraving')) ev.target.remove(); }, true);

// ---------------------------------------------------------------- routing
async function route() {
  if (!location.hash.startsWith('#/a/')) finishReading();
  const h = location.hash || '#/';
  renderChrome();
  if (h.startsWith('#/a/')) await articlePage(h.slice(4));
  else if (h.startsWith('#/s/')) sectionPage(decodeURIComponent(h.slice(4)));
  else if (h === '#/settings') settingsPage();
  else if (h === '#/sections') sectionsIndex();
  else frontPage();
  if (!h.startsWith('#/a/')) main.focus({ preventScroll: true });
}
addEventListener('hashchange', route);

// Refresh when the app comes back to the foreground with a newer edition.
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !state.edition || location.hash.startsWith('#/a/')) return;
  if (Date.now() - Date.parse(state.edition.generated) < 25 * 6e4) return;
  const before = state.edition.generated;
  try { await loadEdition(); if (state.edition.generated !== before) { route(); toast('New edition'); } } catch {}
});

(async () => {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  await loadLocal();
  try { await loadEdition(); }
  catch { main.innerHTML = '<p class="empty">Couldn’t load the edition. Check your connection and try again.</p>'; return; }
  route();
})();
