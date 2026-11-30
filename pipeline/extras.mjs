// The back pages: quotations, on this day, deaths, Wikipedia's most-read, the picture of the day and the markets.
// Every part is optional: whatever can't be fetched is simply left out of the edition.
//   Wikipedia / Wikiquote text: CC BY-SA 4.0 (credited and linked in the app)
//   Exchange rates: European Central Bank reference rates via Frankfurter (api.frankfurter.dev)
import fs from 'node:fs/promises';
import path from 'node:path';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const WIKI = 'https://en.wikipedia.org';
const pad = n => String(n).padStart(2, '0');
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const wikiUrl = t => `${WIKI}/wiki/${encodeURIComponent(String(t).replace(/ /g, '_')).replace(/%2F/g, '/')}`;
const clip = (s, n) => (s = String(s || '').replace(/\s+/g, ' ').trim()).length > n ? s.slice(0, n - 1).replace(/\s+\S*$/, '') + '…' : s;
// A stable shuffle for the day, so every build on the same day picks the same items.
const dayNo = d => Math.floor(d.getTime() / 864e5);
function pickSpread(list, n, seed) {
  if (list.length <= n) return list.slice();
  const out = []; const step = list.length / n;
  for (let k = 0; k < n; k++) out.push(list[Math.floor(k * step + (seed % Math.max(1, Math.floor(step))))]);
  return out;
}

// ---- Wikitext (for the deaths list) ----
export function wikiPlain(w) {
  return String(w)
    .replace(/<ref[^>]*\/>/g, '').replace(/<ref[^>]*>[\s\S]*?<\/ref>/g, '').replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\{\{(?:ill|interlanguage link)\|([^|}]+)[^}]*\}\}/gi, '$1')
    .replace(/\{\{(?:lang|transl)\|[^|}]+\|([^|}]+)[^}]*\}\}/gi, '$1')
    .replace(/\{\{nowrap\|([^}]+)\}\}/gi, '$1')
    .replace(/\{\{[^{}]*\}\}/g, '')
    .replace(/\[\[(?:[^|\]]*\|)?([^\]]+)\]\]/g, '$1')
    .replace(/\[https?:\/\/\S+ ([^\]]+)\]/g, '$1')
    .replace(/'''?/g, '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}
export function parseDeaths(wikitext, monthName, year) {
  const out = []; let day = null;
  for (const line of wikitext.split('\n')) {
    const h = line.match(/^===\s*(\d{1,2})\s*===/);
    if (h) { day = +h[1]; continue; }
    if (!day || !/^\*\s*\[\[/.test(line)) continue;
    const m = line.match(/^\*\s*\[\[([^|\]]+)(?:\|([^\]]+))?\]\],?\s*(.*)$/);
    if (!m) continue;
    const name = wikiPlain(m[2] || m[1]);
    let rest = wikiPlain(m[3]).replace(/^,\s*/, '').replace(/\.$/, '');
    const age = (rest.match(/^(\d{1,3})(?:\s*[–-]\s*\d+)?,\s*/) || [])[1];
    if (age) rest = rest.replace(/^(\d{1,3})(?:\s*[–-]\s*\d+)?,\s*/, '');
    // Keep who they were; drop the cause of death, which comes after the last comma outside brackets.
    let depth = 0, cut = -1;
    for (let i = 0; i < rest.length; i++) { const c = rest[i]; if (c === '(') depth++; else if (c === ')') depth--; else if (c === ',' && depth === 0) cut = i; }
    const who = cut > 0 && rest.slice(cut + 1).trim().length < 60 ? rest.slice(0, cut) : rest;
    if (name.length < 3 || !who) continue;
    out.push({ name, age: age ? +age : null, who: clip(who, 150), url: wikiUrl(m[1].trim()), date: `${year}-${pad(MONTHS.indexOf(monthName) + 1)}-${pad(day)}` });
  }
  return out;
}

// ---- Wikiquote quote of the day ----
export function parseQotd(html) {
  // Works on the rendered QOTD template: the quote, then an attribution line such as "~ Author ~" or "— Author".
  const lines = String(html).replace(/<style[\s\S]*?<\/style>/g, '').replace(/<br\s*\/?>/g, '\n').replace(/<\/(p|div|td|tr|dd|dl|li|center)>/g, '\n').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;|&#34;/g, '"').replace(/&#39;|&#039;/g, "'").replace(/&#\d+;/g, ' ')
    .split('\n').map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const k = lines.findIndex(s => /^(~|—|–)\s*[^~—–]{2,80}?\s*~?$/.test(s));
  if (k < 1) return { fail: lines.slice(0, 6).join(' ¶ ').slice(0, 300) };
  const by = lines[k].replace(/^(~|—|–)\s*|\s*~$/g, '').trim();
  const quote = lines.slice(Math.max(0, k - 6), k).filter(s => !/quote of the day|^\(?edit|^\d{1,2} \w+ \d{4}$/i.test(s)).join(' ')
    .replace(/^[“"]\s*|\s*[”"]$/g, '').replace(/\s+([.,;:!?])/g, '$1').trim();
  if (quote.length < 8 || quote.length > 700) return { fail: `quote length ${quote.length}` };
  return { text: quote, by, source: '' };
}

export async function buildExtras({ fetchText, now = new Date() }) {
  const get = async url => JSON.parse(await fetchText(url, { accept: 'application/json' }));
  const y = now.getUTCFullYear(), m = now.getUTCMonth(), d = now.getUTCDate();
  const seed = dayNo(now);
  const extras = { date: `${y}-${pad(m + 1)}-${pad(d)}`, credits: [] };
  const log = [];
  const tryPart = async (name, fn) => { try { await fn(); log.push(`${name} ✓`); } catch (e) { log.push(`${name} ✗ ${e.message}`); } };

  // Three quotations: Wikiquote's quote of the day, then two from our own commonplace book.
  await tryPart('quotes', async () => {
    const book = JSON.parse(await fs.readFile(path.join(HERE, 'data', 'quotes.json'), 'utf8'));
    // Stepping by a number coprime to the list length visits every quotation before repeating.
    const step = [97, 89, 83, 79, 73, 71, 67].find(p => book.length % p) || 1;
    const fromBook = [0, 1, 2].map(k => book[((seed * 3 + k) * step) % book.length]).map(([text, by, source]) => ({ text, by, source }));
    let qotd = null;
    const title = `Wikiquote:Quote of the day/${MONTHS[m]} ${d}, ${y}`;
    // The day's own page first, then the main page that shows it.
    for (const page of [title, 'Main Page']) {
      try {
        const j = await get(`https://en.wikiquote.org/w/api.php?action=parse&format=json&prop=text&formatversion=2&page=${encodeURIComponent(page)}`);
        const html = j.parse?.text || '';
        const r = parseQotd(page === 'Main Page' ? (html.split(/Quote of the day/i)[1] || '') : html);
        if (r.text) { qotd = r; break; }
        log.push(`wikiquote "${page}": ${j.error ? j.error.code : r.fail}`);
      } catch (e) { log.push(`wikiquote ${e.message}`); }
    }
    if (qotd) { qotd.url = `https://en.wikiquote.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`; qotd.wq = true; }
    extras.quotes = (qotd ? [qotd, ...fromBook.filter(q => q.by !== qotd.by)] : fromBook).slice(0, 3);
  });

  // Wikipedia's daily feed: featured article, picture of the day, most read, selected anniversaries, in the news.
  await tryPart('wikipedia featured', async () => {
    const f = await get(`${WIKI}/api/rest_v1/feed/featured/${y}/${pad(m + 1)}/${pad(d)}`);
    const pageOf = p => ({ title: p.titles?.normalized || p.normalizedtitle || p.title, desc: p.description || '', url: p.content_urls?.desktop?.page || wikiUrl(p.title),
      thumb: p.thumbnail?.source || null });
    if (f.tfa) extras.featured = { ...pageOf(f.tfa), extract: clip(f.tfa.extract, 900) };
    if (f.image) {
      const im = f.image;
      extras.picture = { title: (im.title || '').replace(/^File:/, '').replace(/\.[a-z]+$/i, ''), desc: clip(im.description?.text || '', 300),
        src: im.thumbnail?.source || im.image?.source, w: im.thumbnail?.width, h: im.thumbnail?.height, url: im.file_page || `https://commons.wikimedia.org/wiki/${encodeURIComponent(im.title || '')}`,
        artist: clip(im.artist?.text || '', 80), licence: im.license?.type || '' };
    }
    if (f.mostread?.articles) extras.mostread = f.mostread.articles
      .filter(a => !/^(Main_Page|Special:|Wikipedia:|Portal:|File:)/.test(a.title || '') && (a.namespace?.id ?? 0) === 0)
      .slice(0, 10).map(a => ({ ...pageOf(a), views: a.views, rank: a.rank }));
    if (f.onthisday) extras.onthisday = f.onthisday.slice().sort((a, b) => b.year - a.year).slice(0, 8)
      .map(e => ({ year: e.year, text: clip(e.text, 240), url: e.pages?.[0] ? pageOf(e.pages[0]).url : null }));
    if (f.news) extras.inthenews = f.news.slice(0, 5).map(n => ({ text: clip(n.story.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '').replace(/&#?\w+;/g, ' '), 260),
      url: n.links?.[0] ? pageOf(n.links[0]).url : null }));
  });

  // Born and died on this day (from Wikipedia's anniversaries feed); notable = has a picture.
  for (const kind of ['births', 'deaths']) {
    await tryPart(`on this day ${kind}`, async () => {
      const j = await get(`${WIKI}/api/rest_v1/feed/onthisday/${kind}/${pad(m + 1)}/${pad(d)}`);
      const list = (j[kind] || []).filter(e => e.pages?.[0]).sort((a, b) => a.year - b.year);
      const notable = list.filter(e => e.pages[0].thumbnail);
      const pick = pickSpread(notable.length >= 6 ? notable : list, kind === 'births' ? 6 : 4, seed);
      extras[kind === 'births' ? 'born' : 'died'] = pick.map(e => ({ year: e.year, text: clip(e.text, 160), url: e.pages[0].content_urls?.desktop?.page || wikiUrl(e.pages[0].title) }));
    });
  }

  // Recent deaths, newest first, from Wikipedia's monthly "Deaths in …" list.
  await tryPart('recent deaths', async () => {
    let list = [];
    for (const back of [0, 1]) {
      const dt = new Date(Date.UTC(y, m - back, 1));
      const t = `Deaths in ${MONTHS[dt.getUTCMonth()]} ${dt.getUTCFullYear()}`;
      const w = await fetchText(`${WIKI}/w/index.php?title=${encodeURIComponent(t.replace(/ /g, '_'))}&action=raw`, { accept: 'text/plain' });
      list = [...parseDeaths(w, MONTHS[dt.getUTCMonth()], dt.getUTCFullYear()), ...list];
      if (list.length >= 14) break;
    }
    if (!list.length) throw new Error('no entries parsed');
    extras.deaths = list.reverse().slice(0, 14);
  });

  // The markets: European Central Bank reference rates, shown as kroner per unit, with a month's trend.
  await tryPart('exchange rates', async () => {
    const from = new Date(now.getTime() - 45 * 864e5).toISOString().slice(0, 10);
    const codes = ['EUR', 'GBP', 'USD', 'NOK', 'SEK', 'CHF', 'JPY'];
    const j = await get(`https://api.frankfurter.dev/v1/${from}..?base=DKK&symbols=${codes.join(',')}`);
    const days = Object.keys(j.rates || {}).sort();
    if (days.length < 2) throw new Error('too few days');
    const rates = codes.map(c => {
      const per = days.map(dd => j.rates[dd][c]).filter(Boolean).map(v => (c === 'JPY' ? 100 : 1) / v);
      if (per.length < 2) return null;
      const last = per[per.length - 1], prev = per[per.length - 2];
      return { code: c, unit: c === 'JPY' ? 100 : 1, rate: +last.toFixed(4), change: +(((last - prev) / prev) * 100).toFixed(2),
        month: +(((last - per[Math.max(0, per.length - 22)]) / per[Math.max(0, per.length - 22)]) * 100).toFixed(2), spark: per.slice(-30).map(v => +v.toFixed(4)) };
    }).filter(Boolean);
    extras.markets = { base: 'DKK', date: days[days.length - 1], rates };
  });

  extras.credits = [
    extras.quotes?.some(q => q.wq) && 'Quote of the day: Wikiquote (CC BY-SA 4.0)',
    (extras.featured || extras.mostread || extras.onthisday || extras.deaths) && 'Wikipedia (CC BY-SA 4.0)',
    extras.picture && `Picture of the day: Wikimedia Commons${extras.picture.artist ? `, ${extras.picture.artist}` : ''}${extras.picture.licence ? ` (${extras.picture.licence})` : ''}`,
    extras.markets && 'Exchange rates: European Central Bank reference rates via Frankfurter',
  ].filter(Boolean);
  return { extras, log };
}
