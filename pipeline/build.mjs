// Broadsheet edition builder.
// Fetches every source in sources.json, extracts clean article text, filters images,
// de-duplicates stories across outlets and writes site/data/edition.json plus one
// JSON file per article under site/data/a/.
//
// Environment:
//   GUARDIAN_API_KEY  Guardian Open Platform key (source skipped if missing)
//   EXTRACT_KEY       passphrase used to encrypt text extracted from publisher pages.
//                     Without it, "extract" sources fall back to headline + summary,
//                     so no publisher text is ever published in the clear.
//   FIXTURES          optional path to a JSON map of url -> local file (for tests)
//   OUT_DIR           output directory (default: site)

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import Parser from 'rss-parser';
import { JSDOM, VirtualConsole } from 'jsdom';
import { Readability } from '@mozilla/readability';
import sanitizeHtml from 'sanitize-html';
import { beetonItems } from './kitchen.mjs';
import { buildExtras } from './extras.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const OUT = path.resolve(ROOT, process.env.OUT_DIR || 'site');
const CACHE_FILE = path.join(ROOT, '.cache', 'articles.json');
const config = JSON.parse(await fs.readFile(path.join(ROOT, 'sources.json'), 'utf8'));
const S = config.settings;
const SECTIONS = ['World', 'UK', 'Scotland', 'Denmark', 'Science', 'Technology', 'Business', 'Culture', 'Opinion', 'Longreads', 'Obituaries', 'Comics', 'Kitchen'];

const fixtures = process.env.FIXTURES
  ? JSON.parse(await fs.readFile(process.env.FIXTURES, 'utf8')) : null;
const virtualConsole = new VirtualConsole(); // silence jsdom CSS noise

// ---------- fetching ----------
async function fetchText(url, { accept = '*/*' } = {}) {
  if (fixtures) {
    const f = fixtures[url] || Object.entries(fixtures).find(([k]) => k.endsWith('*') && url.startsWith(k.slice(0, -1)))?.[1]
      || (url.startsWith('https://content.guardianapis.com/') && fixtures.__guardian);
    if (!f) throw new Error('no fixture');
    return fs.readFile(path.resolve(path.dirname(process.env.FIXTURES), f), 'utf8');
  }
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': S.userAgent, Accept: accept },
        signal: AbortSignal.timeout(20000),
        redirect: 'follow',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (e) { lastErr = e; await sleep(1500); }
  }
  throw lastErr;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

// ---------- text helpers ----------
const STOP = new Set(('a an and are as at be been but by for from has have he her his how i in into is it its ' +
  'new not of on or over our says said she that the their them they this to up us was we were what when where which ' +
  'who why will with after amid about more than could would should may can just year years first last out off back ' +
  'live latest news update updates video watch analysis opinion' +
  ' og i en et at er det den de som på af til med for har var ikke fra om men så kan skal vil efter').split(' '));

function plain(html = '') {
  return html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"').replace(/&#39;|&#x27;|&rsquo;/g, "'").replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ').trim();
}
function tokens(s) {
  return (s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .match(/[a-z0-9æøå]+/g) || []).filter(w => w.length > 2 && !STOP.has(w));
}
function keywords(title, standfirst) {
  const counts = new Map();
  for (const w of tokens(title)) counts.set(w, (counts.get(w) || 0) + 2);
  for (const w of tokens(standfirst || '')) counts.set(w, (counts.get(w) || 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([w]) => w);
}
const idFor = url => crypto.createHash('sha1').update(url).digest('hex').slice(0, 12);
const trimSummary = s => { s = plain(s); return s.length > 320 ? s.slice(0, 300).replace(/\s+\S*$/, '') + '…' : s; };

// ---------- section classification ----------
const SCOTLAND = /\b(scotland|scottish|scots|edinburgh|glasgow|aberdeen|dundee|inverness|stirling|holyrood|snp|highlands|hebrides|orkney|shetland|moray|fife|lanarkshire|ayrshire|swinney)\b/i;
const DENMARK = /\b(denmark|danish|danes|copenhagen|aarhus|odense|aalborg|frederiksen|greenland|faroe)\b/i;
const CLASSIFY = [
  ['Science', /\b(science|scientist|research|study|climate|species|space|nasa|physics|biology|chemistry|medicine|health|vaccine|disease|fossil|ecology|environment)\b/i],
  ['Technology', /\b(tech|technology|ai|artificial intelligence|software|internet|cyber|apple|google|microsoft|chip|robot|computing|data)\b/i],
  ['Business', /\b(economy|economic|business|market|markets|stocks|inflation|trade|tariff|bank|company|companies|jobs|interest rates?)\b/i],
  ['Culture', /\b(film|music|book|books|art|arts|theatre|museum|novel|album|television|tv|festival|culture)\b/i],
  ['UK', /\b(uk|britain|british|england|scotland|wales|london|westminster|nhs)\b/i],
];
function classify(text, fallback) {
  for (const [sec, re] of CLASSIFY) if (re.test(text)) return sec;
  return fallback;
}

// ---------- body cleaning: keep text + captioned in-body images only ----------
const JUNK = /(^|[\s_-])(related|promo|newsletter|share|sharing|social|advert|advertisement|ad-slot|ads|byline|author|headshot|avatar|subscribe|recommend|more-on|read-more|signup|sign-up|outbrain|taboola|comments?|tags?|breadcrumb|toolbar|disclosure|donate)([\s_-]|$)/i;

function bestSrc(img, base) {
  const cands = [];
  for (const attr of ['srcset', 'data-srcset']) {
    const v = img.getAttribute(attr);
    if (v) for (const part of v.split(',')) {
      const [u, w] = part.trim().split(/\s+/);
      cands.push({ u, w: parseInt(w) || 0 });
    }
  }
  const sized = cands.filter(c => c.w && c.w <= 1300).sort((a, b) => b.w - a.w);
  let src = sized[0]?.u || img.getAttribute('data-src') || img.getAttribute('src') || cands[0]?.u;
  if (!src || src.startsWith('data:')) return null;
  try { return new URL(src, base).href; } catch { return null; }
}

function cleanBody(html, base, allowImages) {
  const dom = new JSDOM(`<body>${html}</body>`, { url: base, virtualConsole });
  const doc = dom.window.document;
  doc.querySelectorAll('script,style,iframe,form,button,nav,aside,footer,header,svg,noscript,video,audio,object,embed,input,select')
    .forEach(n => n.remove());
  doc.querySelectorAll('[class],[id],[data-component]').forEach(n => {
    if (n.tagName === 'FIGCAPTION') return;
    const label = `${n.getAttribute('class') || ''} ${n.id || ''} ${n.getAttribute('data-component') || ''}`;
    // Never drop a large container just because its class mentions e.g. "share".
    if (JUNK.test(label) && n.querySelectorAll('p').length < 4) n.remove();
  });

  // Images: only inside a <figure> that has a real caption.
  doc.querySelectorAll('img').forEach(img => {
    const fig = img.closest('figure');
    const cap = fig?.querySelector('figcaption');
    const capText = cap ? cap.textContent.replace(/\s+/g, ' ').trim() : '';
    const w = parseInt(img.getAttribute('width') || '0');
    const src = bestSrc(img, base);
    if (!allowImages || !fig || capText.length < 12 || !src || (w && w < 240) || /pixel|tracking|1x1|spacer/i.test(src)) {
      (img.closest('picture') || img).remove();
      return;
    }
    const clean = doc.createElement('img');
    clean.setAttribute('src', src);
    clean.setAttribute('alt', img.getAttribute('alt') || '');
    clean.setAttribute('loading', 'lazy');
    (img.closest('picture') || img).replaceWith(clean);
  });
  // Figures that lost their image (or never had one) keep nothing.
  doc.querySelectorAll('figure').forEach(f => { if (!f.querySelector('img')) f.remove(); });

  const out = sanitizeHtml(doc.body.innerHTML, {
    allowedTags: ['p', 'h2', 'h3', 'h4', 'blockquote', 'ul', 'ol', 'li', 'figure', 'img', 'figcaption', 'em', 'strong', 'b', 'i', 'a', 'br', 'sup', 'sub'],
    allowedAttributes: { a: ['href'], img: ['src', 'alt', 'loading'] },
    allowedSchemes: ['https', 'http', 'mailto'],
    transformTags: {
      h1: 'h2',
      a: (tag, attribs) => ({ tagName: 'a', attribs: { href: attribs.href ? new URL(attribs.href, base).href : '' } }),
    },
    exclusiveFilter: f => (f.tag === 'p' || f.tag === 'li' || f.tag === 'h2' || f.tag === 'h3') && !f.text.trim() && !f.mediaChildren?.length,
  });
  // Drop boilerplate lines that add nothing for a reader.
  return out
    .replace(/<p>[^<]*(appeared first on ProPublica|This article is republished from|Read the original article|Sign up for|Subscribe to)[\s\S]*?<\/p>/gi, '')
    .replace(/(<br\s*\/?>\s*){2,}/g, '<br>')
    .trim();
}
const wordCount = html => plain(html).split(' ').filter(Boolean).length;

// ---------- extraction from publisher pages ----------
async function extract(url, allowImages) {
  const html = await fetchText(url, { accept: 'text/html' });
  const dom = new JSDOM(html, { url, virtualConsole });
  const art = new Readability(dom.window.document, { charThreshold: 400, keepClasses: true }).parse();
  if (!art?.content) throw new Error('readability found no article');
  const body = cleanBody(art.content, url, allowImages);
  if (wordCount(body) < 120) throw new Error('too little text');
  return { body, byline: art.byline ? plain(art.byline).slice(0, 120) : '' };
}

// ---------- sources ----------
const parser = new Parser({
  customFields: { item: [['content:encoded', 'contentEncoded'], ['media:content', 'mediaContent', { keepArray: true }],
    ['media:thumbnail', 'mediaThumbnail', { keepArray: true }], ['dc:creator', 'creator'], ['dc:date', 'dcDate']] },
});

function thumbOf(item) {
  const pick = arr => (arr || []).map(m => m?.$?.url).filter(Boolean).pop();
  const u = pick(item.mediaThumbnail) || pick(item.mediaContent) || (item.enclosure?.type?.startsWith('image') ? item.enclosure.url : null) || null;
  // BBC thumbnails are 240px wide; their image service serves larger sizes at the same path.
  return u ? u.replace(/(ichef\.bbci\.co\.uk\/(?:ace|news)\/(?:standard|ws)\/)\d+\//, '$1800/') : null;
}

async function fromRss(src) {
  const items = [];
  const errors = [];
  for (const feed of src.feeds) {
    try {
      const xml = await fetchText(feed.url, { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' });
      const parsed = await parser.parseString(xml);
      let pos = 0;
      for (const it of parsed.items) {
        let url = it.link; let title = plain(it.title || '');
        if (!url || !title) continue;
        if (src.onlyUrlPattern && !new RegExp(src.onlyUrlPattern).test(url)) continue;
        if (src.skipUrlPattern && new RegExp(src.skipUrlPattern).test(url)) continue;
        if (src.skipTitlePattern && new RegExp(src.skipTitlePattern, 'i').test(title)) continue;
        if (src.stripTitleSuffix && title.endsWith(src.stripTitleSuffix)) title = title.slice(0, -src.stripTitleSuffix.length).trim();
        url = url.replace(/[?&]traffic_source=rss$/, '');
        const isGoogle = /news\.google\.com/.test(feed.url);
        const summary = isGoogle ? '' : trimSummary(it.contentSnippet || it.summary || it.description || '');
        const text = `${title} ${summary}`;
        let section = src.classify ? classify(text, feed.section) : feed.section;
        if (section !== 'Denmark' && src.lang !== 'da' && DENMARK.test(text)) section = 'Denmark';
        else if (['UK', 'World', 'Business', 'Culture'].includes(section) && SCOTLAND.test(text)) section = 'Scotland';
        items.push({
          url, title, standfirst: summary, source: src.id, section, position: pos / S.maxItemsPerFeed,
          byline: plain(it.creator || it.author || '').slice(0, 120),
          published: new Date(it.isoDate || it.pubDate || it.dcDate || Date.now()).toISOString(),
          image: src.images ? thumbOf(it) : null,
          fullHtml: src.text === 'full' ? (it.contentEncoded || it.content || '') : null,
          lang: src.lang || 'en', long: !!src.long,
        });
        if (++pos >= S.maxItemsPerFeed) break;
      }
    } catch (e) { errors.push(`${feed.url}: ${e.message}`); }
  }
  return { items, errors };
}

async function fromGuardian(src) {
  // Guardian keys are UUIDs; pick one out even if extra text (e.g. the whole email) was pasted.
  const rawKey = process.env.GUARDIAN_API_KEY || '';
  const key = (rawKey.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i) || [rawKey.trim()])[0];
  if (!key && !fixtures) return { items: [], errors: ['GUARDIAN_API_KEY not set'] };
  if (rawKey) console.log(`Guardian key: ${rawKey.length} characters supplied, using ${key.length}${key.length === 36 ? ' (looks valid)' : ' (expected 36 — check the secret)'}`);
  const q = new URLSearchParams({
    section: src.sections.join('|'), 'order-by': 'newest', 'page-size': '50',
    'show-fields': 'headline,standfirst,trailText,byline,body,wordcount,thumbnail', 'api-key': key || 'test',
  });
  try {
    const json = JSON.parse(await fetchText(`https://content.guardianapis.com/search?${q}`));
    const results = json.response?.results || [];
    const perSection = {};
    const items = results.filter(r => r.type === 'article').map(r => {
      const f = r.fields || {};
      const title = plain(f.headline || r.webTitle);
      const standfirst = trimSummary(f.standfirst || f.trailText || '');
      let section = src.sectionMap[r.sectionId] || classify(`${title} ${standfirst}`, 'World');
      if (DENMARK.test(`${title} ${standfirst}`)) section = 'Denmark';
      else if (['UK', 'World', 'Business', 'Culture'].includes(section) && SCOTLAND.test(`${title} ${standfirst}`)) section = 'Scotland';
      perSection[section] = (perSection[section] || 0) + 1;
      return {
        url: r.webUrl, title, standfirst, source: src.id, section,
        position: Math.min(1, perSection[section] / S.maxItemsPerFeed),
        byline: plain(f.byline || ''), published: r.webPublicationDate,
        image: src.images ? f.thumbnail || null : null,
        fullHtml: f.body || '', lang: 'en',
      };
    });
    for (const extra of src.extraTags || []) {
      if (!fixtures) await sleep(1100); // the Open Platform allows one call a second
      const eq = new URLSearchParams({ tag: extra.tag, 'order-by': 'newest', 'page-size': String(extra.pageSize || 15),
        'show-fields': 'headline,standfirst,trailText,byline,body,wordcount,thumbnail', 'api-key': key || 'test' });
      try {
        const ej = JSON.parse(await fetchText(`https://content.guardianapis.com/search?${eq}`));
        for (const r of ej.response?.results || []) {
          if (r.type !== 'article') continue;
          const f = r.fields || {};
          const have = items.find(x => x.url === r.webUrl);
          if (have) { have.section = extra.section; if (extra.tone) { have.tone = extra.tone; have.keepDays = extra.keepDays; } continue; }
          items.push({ url: r.webUrl, title: plain(f.headline || r.webTitle), standfirst: trimSummary(f.standfirst || f.trailText || ''), source: src.id,
            section: extra.section, position: 0.4, byline: plain(f.byline || ''), published: r.webPublicationDate, image: null, fullHtml: f.body || '', lang: 'en',
            tone: extra.tone, keepDays: extra.keepDays });
        }
      } catch (e) { console.log(`  Guardian ${extra.tag}: ${e.message}`); }
    }
    if (src.longreadTag) {
      if (!fixtures) await sleep(1100);
      const from = new Date(Date.now() - S.longreadMaxAgeDays * 864e5).toISOString().slice(0, 10);
      const lq = new URLSearchParams({ tag: src.longreadTag, 'from-date': from, 'order-by': 'newest', 'page-size': '10',
        'show-fields': 'headline,standfirst,trailText,byline,body,wordcount,thumbnail', 'api-key': key || 'test' });
      try {
        const lj = JSON.parse(await fetchText(`https://content.guardianapis.com/search?${lq}`));
        for (const r of lj.response?.results || []) {
          if (r.type !== 'article' || items.some(x => x.url === r.webUrl)) continue;
          const f = r.fields || {};
          const title = plain(f.headline || r.webTitle), standfirst = trimSummary(f.standfirst || f.trailText || '');
          items.push({ url: r.webUrl, title, standfirst, source: src.id, section: src.sectionMap[r.sectionId] || classify(`${title} ${standfirst}`, 'Culture'),
            position: 0.5, byline: plain(f.byline || ''), published: r.webPublicationDate, image: null, fullHtml: f.body || '', lang: 'en', long: true });
        }
      } catch (e) { /* long reads are a bonus; the edition carries on without them */ }
    }
    return { items, errors: [] };
  } catch (e) { return { items: [], errors: [e.message] }; }
}

// ---------- comics ----------
// xkcd (CC BY-NC 2.5: free to reprint non-commercially with credit) and Punch cartoons from Wikimedia Commons
// (public domain, or CC BY for the Wellcome Collection scans). Each becomes a one-picture "article".
const escHtml = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function comicItem({ src, url, title, caption, img, credit, published, sub }) {
  const body = `<figure class="comic"><img src="${escHtml(img)}" alt="${escHtml(caption || title)}"><figcaption>${escHtml(caption || '')}</figcaption></figure>
    <p class="comic-credit">${credit}</p>`;
  return { url, title, standfirst: trimSummary(caption || ''), source: src.id, section: 'Comics', position: 0.5, byline: sub || '',
    published, image: img, fullHtml: null, body, lang: 'en', kind: 'comic', mode: 'full' };
}
async function fromXkcd(src) {
  try {
    const latest = JSON.parse(await fetchText('https://xkcd.com/info.0.json'));
    const nums = Array.from({ length: src.count || 3 }, (_, k) => latest.num - k).filter(n => n > 0 && n !== 404);
    const items = [];
    for (const n of nums) {
      const j = n === latest.num ? latest : JSON.parse(await fetchText(`https://xkcd.com/${n}/info.0.json`));
      items.push(comicItem({ src, url: `https://xkcd.com/${j.num}/`, title: `xkcd: ${j.safe_title || j.title}`, caption: j.alt, img: j.img,
        published: new Date(Date.UTC(+j.year, +j.month - 1, +j.day, 12)).toISOString(), sub: `#${j.num}`,
        credit: `<a href="https://xkcd.com/${j.num}/">xkcd #${j.num}</a> by Randall Munroe · <a href="https://xkcd.com/license.html">CC BY-NC 2.5</a>` }));
    }
    return { items, errors: [] };
  } catch (e) { return { items: [], errors: [e.message] }; }
}
async function fromPunch(src) {
  // A different Victorian/Edwardian year each day, and different cartoons from it.
  const day = Math.floor(Date.now() / 864e5);
  const errors = []; const items = [];
  for (let attempt = 0; attempt < 4 && items.length < (src.count || 2); attempt++) {
    const year = 1845 + ((day * 7 + attempt * 13) % 70);
    const q = new URLSearchParams({ action: 'query', format: 'json', origin: '*', generator: 'categorymembers', gcmtitle: `Category:Punch, ${year}`,
      gcmtype: 'file', gcmlimit: '50', prop: 'imageinfo', iiprop: 'url|extmetadata', iiurlwidth: '1400' });
    try {
      const j = JSON.parse(await fetchText(`https://commons.wikimedia.org/w/api.php?${q}`));
      const files = Object.values(j.query?.pages || {}).filter(p => {
        const m = p.imageinfo?.[0]?.extmetadata || {};
        const lic = `${m.LicenseShortName?.value || ''} ${m.License?.value || ''}`.toLowerCase();
        return /\.(jpe?g|png|gif)$/i.test(p.title) && /(public domain|pd|cc0|cc by(?!-nc))/.test(lic) && !/cc by-nc/.test(lic);
      }).sort((a, b) => a.title.localeCompare(b.title));
      for (let k = 0; k < files.length && items.length < (src.count || 2); k++) {
        const f = files[(day + k) % files.length];
        if (items.some(x => x.url === f.imageinfo[0].descriptionurl)) continue;
        const ii = f.imageinfo[0], m = ii.extmetadata || {};
        const caption = plain(m.ImageDescription?.value || '').replace(/\s+/g, ' ').slice(0, 400);
        const title = plain(m.ObjectName?.value || f.title.replace(/^File:/, '').replace(/\.[a-z]+$/i, '').replace(/\s*Wellcome\s+[A-Z]\d+$/, ''));
        const artist = plain(m.Artist?.value || '').slice(0, 80);
        items.push(comicItem({ src, url: ii.descriptionurl, title: `Punch, ${year}: ${title}`.slice(0, 160), caption, img: ii.thumburl || ii.url,
          published: new Date(Date.now() - 3600e3 * (k + 1)).toISOString(), sub: `Punch, ${year}`,
          credit: `From <em>Punch</em>, ${year}${artist ? ` · ${escHtml(artist)}` : ''} · <a href="${escHtml(ii.descriptionurl)}">Wikimedia Commons</a> · ${escHtml(plain(m.LicenseShortName?.value || 'Public domain'))}` }));
      }
    } catch (e) { errors.push(`${year}: ${e.message}`); }
  }
  return { items, errors: items.length ? [] : errors };
}

// ---------- de-duplication and related coverage ----------
const stem = w => w.length > 4 && w.endsWith('ies') ? w.slice(0, -3) + 'y' : w.length > 4 && /[^su]s$/.test(w) ? w.slice(0, -1) : w;
// Names: capitalised words that don't open a sentence (people, places, organisations). Headlines Written In Title Case are skipped.
function names(text) {
  const out = new Set();
  for (const part of String(text).split(/\n|(?<=[.!?:;])\s+|\s+[-–—|]\s+/)) {
    const words = part.trim().split(/\s+/);
    const caps = words.filter(w => /^[“"‘'(]?[A-ZÆØÅ]/.test(w)).length;
    if (words.length > 4 && caps / words.length > 0.6) continue;
    words.forEach((w, k) => {
      const m = k > 0 && w.match(/^[“"‘'(]?([A-ZÆØÅ][\p{L}’'-]{2,})/u);
      if (m) { const t = stem(m[1].toLowerCase().replace(/[’']s$/, '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')); if (!STOP.has(t)) out.add(t); }
    });
  }
  return out;
}
// Related coverage: stories that share rare words and names (weighted by how unusual they are in today's edition).
// "near" marks stories so alike that the front page shows only one of them; "related" lists up to five for the story page.
function relate(articles) {
  const pool = articles.filter(a => !a.kind);
  const docs = pool.map(a => ({ a, tok: new Set(tokens(a._text).map(stem)), ttl: new Set(tokens(a._titles.join(' ')).map(stem)), nm: names(a._text) }));
  const df = new Map(); for (const d of docs) for (const t of d.tok) df.set(t, (df.get(t) || 0) + 1);
  const N = docs.length, idf = t => Math.log((N + 1) / ((df.get(t) || 0) + 0.5));
  for (const d of docs) { d.w = 0; for (const t of d.tok) d.w += idf(t) * (d.nm.has(t) ? 1.5 : 1); d.tw = 0; for (const t of d.ttl) d.tw += idf(t); }
  const sim = (x, y) => {
    let s = 0, names = 0; for (const t of x.tok) if (y.tok.has(t)) { const both = x.nm.has(t) && y.nm.has(t); s += idf(t) * (both ? 1.5 : 1); if (both) names++; }
    let st = 0; for (const t of x.ttl) if (y.ttl.has(t)) st += idf(t);
    return { s: s / Math.sqrt(x.w * y.w || 1), t: st / Math.sqrt(x.tw * y.tw || 1), names };
  };
  const rel = new Map(docs.map(d => [d.a.id, []])); const near = new Map(docs.map(d => [d.a.id, []]));
  for (let i = 0; i < docs.length; i++) for (let k = i + 1; k < docs.length; k++) {
    const x = docs[i], y = docs[k], r = sim(x, y);
    if (r.s < 0.2 || (r.names === 0 && r.s < 0.3)) continue;
    rel.get(x.a.id).push([y.a.id, r.s]); rel.get(y.a.id).push([x.a.id, r.s]);
    // The same event reported twice (not comment, not a long read on the same subject).
    if ((r.s >= 0.36 || (r.s >= 0.26 && r.names >= 2 && r.t >= 0.15)) && !x.a.tone && !y.a.tone && !x.a.long && !y.a.long) { near.get(x.a.id).push(y.a.id); near.get(y.a.id).push(x.a.id); }
  }
  let nRel = 0, nNear = 0; const samples = [];
  for (const d of docs) {
    const list = rel.get(d.a.id).sort((p, q) => q[1] - p[1]).slice(0, 5);
    if (list.length) { d.a.related = list.map(([id]) => id); nRel++; if (samples.length < 12 && d.a.importance > 0.3) samples.push(`  ${near.get(d.a.id).length ? '[twin] ' : ''}${d.a.title.slice(0, 60)}  →  ${list.slice(0, 2).map(([id, sc]) => `${byIdArt(articles, id).title.slice(0, 50)} (${sc.toFixed(2)})`).join(' | ')}`); }
    if (near.get(d.a.id).length) { d.a.near = near.get(d.a.id); nNear++; }
  }
  for (const a of articles) { delete a._text; delete a._titles; }
  console.log(`\nRelated coverage: ${nRel} stories with related links, ${nNear} near-duplicates kept off the same front page`);
  samples.forEach(x => console.log(x));
}
const byIdArt = (list, id) => list.find(a => a.id === id);

function jaccard(a, b) {
  const A = new Set(a), B = new Set(b);
  let inter = 0; for (const x of A) if (B.has(x)) inter++;
  return { j: inter / (A.size + B.size - inter || 1), inter };
}
function cluster(items, order) {
  const clusters = [];
  for (const it of items) {
    it._tok = tokens(it.title).map(stem);
    it._full = [...new Set([...it._tok, ...tokens(it.standfirst || '').map(stem)])];
    // Compare with each cluster's first story only, so clusters can't snowball through chains of loose matches.
    // Titles decide most merges; the standfirst settles reports whose headlines are worded differently.
    const hit = clusters.find(c => {
      const o = c[0];
      if (c.some(x => x.source === it.source)) return false;
      const { j, inter } = jaccard(o._tok, it._tok);
      if (j >= 0.5 || (inter >= 4 && j >= 0.35)) return true;
      const f = jaccard(o._full, it._full);
      return inter >= 3 && f.inter >= 6 && f.j >= 0.3;
    });
    hit ? hit.push(it) : clusters.push([it]);
  }
  const rank = { full: 0, extract: 1, summary: 2 };
  return clusters.map(c => {
    c.sort((a, b) => (rank[a.mode] - rank[b.mode]) || (order[a.source] - order[b.source]));
    return c;
  });
}

// ---------- encryption for extracted text ----------
function makeCrypto(pass) {
  // A fixed salt keeps the key the same from build to build, so articles saved on a device stay readable.
  const salt = crypto.createHash('sha256').update('broadsheet-extract-v1').digest().subarray(0, 16);
  const iter = 210000;
  const key = crypto.pbkdf2Sync(pass, salt, iter, 32, 'sha256');
  const enc = obj => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final(), c.getAuthTag()]);
    return { iv: iv.toString('base64'), ct: ct.toString('base64') };
  };
  return { meta: { salt: salt.toString('base64'), iter, check: enc({ ok: 'broadsheet' }) }, enc };
}

// ---------- main ----------
async function main() {
  const started = Date.now();
  let cache = {};
  try { cache = JSON.parse(await fs.readFile(CACHE_FILE, 'utf8')); } catch {}
  const pass = process.env.EXTRACT_KEY || '';
  const cryp = pass ? makeCrypto(pass) : null;

  const order = Object.fromEntries(config.sources.map((s, i) => [s.id, i]));
  const byId = Object.fromEntries(config.sources.map(s => [s.id, s]));
  const status = [];
  let all = [];
  for (const src of config.sources) {
    const { items, errors } = src.type === 'guardian' ? await fromGuardian(src) : src.type === 'xkcd' ? await fromXkcd(src) : src.type === 'punch' ? await fromPunch(src)
      : src.type === 'beeton' ? { items: await beetonItems({ count: src.count, plain, trimSummary }).catch(() => []), errors: [] } : await fromRss(src);
    // A source asked to extract falls back to summary when no passphrase is configured.
    const mode = src.text === 'extract' && !cryp ? 'summary' : src.text;
    items.forEach(it => { it.mode = it.kind ? 'full' : mode; });
    status.push({ id: src.id, name: src.name, licence: src.licence || null, count: items.length, mode, errors });
    all.push(...items);
    console.log(`${src.name.padEnd(20)} ${String(items.length).padStart(3)} items  ${mode}${errors.length ? '  ! ' + errors.join('; ') : ''}`);
  }

  const cutoff = Date.now() - S.maxAgeHours * 3600e3;
  const seen = new Set();
  all = all.filter(it => {
    if (seen.has(it.url)) return false; seen.add(it.url);
    const t = Date.parse(it.published);
    return !!it.kind || !Number.isFinite(t) || t >= (it.long ? Date.now() - S.longreadMaxAgeDays * 864e5 : it.keepDays ? Date.now() - it.keepDays * 864e5 : cutoff);
  });

  // Comics, recipes, comment and obituaries stand alone: they are never merged with news reports.
  const alone = it => it.kind || it.tone;
  const clusters = [...cluster(all.filter(it => !alone(it)), order), ...all.filter(alone).map(it => [it])];

  // Bodies: full-text sources clean the supplied HTML; extract sources fetch the page
  // (only the lead item of each cluster, and cached across runs).
  const leads = clusters.map(c => c[0]);
  let extracted = 0, failed = 0; const failures = {};
  await pool(leads, 4, async it => {
    const src = byId[it.source];
    try {
      if (it.kind) { /* comics and recipes arrive with their body already built */ }
      else if (it.mode === 'full') {
        it.body = cleanBody(it.fullHtml, it.url, src.images);
      } else if (it.mode === 'extract') {
        const hit = cache[it.url];
        if (hit) { it.body = hit.body; it.byline ||= hit.byline; }
        else {
          const r = await extract(it.url, src.images);
          it.body = r.body; it.byline ||= r.byline; extracted++;
          cache[it.url] = { ...r, at: Date.now() };
        }
      }
    } catch (e) { failed++; it.body = null; (failures[it.source] ||= []).push(e.message); }
    delete it.fullHtml;
  });

  // Importance: how many outlets cover it, where it sits in feeds, how recent it is.
  const now = Date.now();
  const articles = clusters.map(c => {
    const it = c[0];
    const outlets = new Set(c.map(x => x.source)).size;
    const ageH = Math.max(0, (now - Date.parse(it.published)) / 3600e3) || 0;
    const raw = (outlets - 1) * 1.0 + (1 - Math.min(...c.map(x => x.position))) * 0.6 + Math.exp(-ageH / 12) * 0.8;
    const words = it.body ? wordCount(it.body) : 0;
    return {
      id: idFor(it.url), title: it.title, standfirst: it.standfirst || c.find(x => x.standfirst)?.standfirst || '',
      source: it.source, sourceName: byId[it.source].name, section: it.section, byline: it.byline || '',
      published: it.published, url: it.url, image: it.image || c.find(x => x.image)?.image || null,
      lang: it.lang, outlets, raw,
      readingMinutes: it.kind === 'comic' ? 1 : it.kind === 'recipe' ? it.minutes : words ? Math.max(1, Math.round(words / 230)) : 0,
      hasBody: !!it.body, encrypted: !!(it.body && it.mode === 'extract'),
      long: !it.kind && !it.tone && !!(it.body && (c.some(x => x.long) || words / 230 >= S.longreadMinutes)),
      kind: it.kind || undefined, tone: it.tone || undefined,
      keywords: keywords(it.title, it.standfirst),
      alsoIn: c.slice(1).map(x => ({ source: x.source, name: byId[x.source].name, url: x.url, title: x.title })),
      _body: it.body, _text: c.map(x => `${x.title}. ${x.standfirst || ''}`).join(' \n '), _titles: c.map(x => x.title),
    };
  });
  const maxRaw = Math.max(...articles.map(a => a.raw), 1);
  articles.forEach(a => { a.importance = +(a.raw / maxRaw).toFixed(3); delete a.raw; });
  articles.sort((a, b) => b.importance - a.importance);
  relate(articles);

  // Write output.
  await fs.mkdir(path.join(OUT, 'data', 'a'), { recursive: true });
  for (const a of articles) {
    if (!a._body) { delete a._body; continue; }
    const payload = a.encrypted ? { id: a.id, enc: cryp.enc({ body: a._body }) } : { id: a.id, body: a._body };
    await fs.writeFile(path.join(OUT, 'data', 'a', `${a.id}.json`), JSON.stringify(payload));
    delete a._body;
  }
  const { extras, log: extrasLog } = await buildExtras({ fetchText }).catch(e => ({ extras: null, log: [`failed: ${e.message}`] }));
  console.log(`\nMiscellany: ${extrasLog.join(' · ')}`);
  if (extras) console.log(`  quotes ${extras.quotes?.length || 0}${extras.quotes?.[0]?.wq ? ' (incl. Wikiquote)' : ''}, most read ${extras.mostread?.length || 0}, on this day ${extras.onthisday?.length || 0}, born ${extras.born?.length || 0}, died ${extras.died?.length || 0}, recent deaths ${extras.deaths?.length || 0}, rates ${extras.markets?.rates.length || 0}, picture ${extras.picture ? 'yes' : 'no'}, featured ${extras.featured ? 'yes' : 'no'}`);
  if (extras?.deaths) console.log(`  latest deaths: ${extras.deaths.slice(0, 3).map(p => `${p.name}${p.age ? ` (${p.age})` : ''}, ${p.who}`).join(' | ')}`);
  if (extras?.quotes) console.log(`  quotes: ${extras.quotes.map(q => `${q.text.slice(0, 50)}… — ${q.by}`).join(' | ')}`);
  console.log(`  Opinion ${articles.filter(a => a.section === 'Opinion').length} (${['leader', 'comment', 'letters'].map(t => `${t} ${articles.filter(a => a.tone === t).length}`).join(', ')}), Obituaries ${articles.filter(a => a.section === 'Obituaries').length}`);
  const edition = {
    generated: new Date().toISOString(), id: idFor(String(Date.now())),
    sections: SECTIONS, sources: status, crypto: cryp ? cryp.meta : null, articles, extras,
  };
  await fs.writeFile(path.join(OUT, 'data', 'edition.json'), JSON.stringify(edition));

  // Prune cache entries older than three days.
  for (const [u, v] of Object.entries(cache)) if (now - (v.at || 0) > 3 * 86400e3) delete cache[u];
  await fs.mkdir(path.dirname(CACHE_FILE), { recursive: true });
  await fs.writeFile(CACHE_FILE, JSON.stringify(cache));

  console.log('\nFull text by source (lead stories only):');
  for (const src of config.sources) {
    const mine = articles.filter(a => a.source === src.id);
    const f = failures[src.id] || [];
    const reasons = [...new Set(f)].slice(0, 3).join(' | ');
    console.log(`  ${src.name.padEnd(20)} ${String(mine.filter(a => a.hasBody).length).padStart(3)}/${String(mine.length).padEnd(3)} with text${f.length ? `  (${f.length} failed: ${reasons})` : ''}`);
  }
  console.log(`\n${articles.length} stories from ${all.length} items; ${extracted} newly extracted, ${failed} failed; ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

main().catch(e => { console.error(e); process.exit(1); });
