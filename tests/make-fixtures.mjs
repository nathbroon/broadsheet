// Generates offline fixtures that mimic each source, so the pipeline can be tested
// without network access. Run: node tests/make-fixtures.mjs && FIXTURES=tests/fixtures/map.json EXTRACT_KEY=test node pipeline/build.mjs
import fs from 'node:fs/promises';
import path from 'node:path';

const dir = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'fixtures');
await fs.mkdir(dir, { recursive: true });
const cfg = JSON.parse(await fs.readFile(path.resolve(dir, '../../sources.json'), 'utf8'));
const now = Date.now();
const d = h => new Date(now - h * 3600e3);
const lorem = n => Array.from({ length: n }, (_, i) =>
  `<p>Paragraph ${i + 1}. Officials said the measures would be reviewed in the coming weeks, while independent experts cautioned that the evidence base remained thin and that further data would be needed before firm conclusions could be drawn about the longer-term effects.</p>`).join('');

const stories = {
  World: ['Ceasefire talks resume in Geneva as envoys meet', 'Earthquake strikes off coast of Chile', 'Spain conservative party wins general election'],
  UK: ['NHS waiting lists fall for third month', 'Bank holiday rail strikes called off'],
  Science: ['Brain area role in speech decoded at last', 'Life-saving cancer drug pumped out by a plant', 'Glaciers in Greenland melting faster than expected'],
  Technology: ['European regulators open inquiry into AI chatbots', 'Quantum computer breaks error-correction record'],
  Business: ['Inflation in eurozone eases to 2.1 percent', 'Shipping giant Maersk raises profit outlook'],
  Culture: ['Booker prize winner announced in London', 'Museum returns looted bronzes to Nigeria'],
  Denmark: ['Regeringen præsenterer ny klimaplan', 'Aarhus får ny letbanestrækning'],
};

const map = {};
const page = (title, url) => `<!doctype html><html><head><title>${title}</title></head><body>
<header class="site-header"><nav>Home News Sport</nav></header>
<main><article>
<h1>${title}</h1>
<div class="byline">By Jane Reporter</div>
<figure><img src="/img/lead-${encodeURIComponent(title.slice(0, 8))}.jpg" width="976"><figcaption>Delegates arrive for the opening session on Monday morning</figcaption></figure>
${lorem(4)}
<img src="/img/inline-uncaptioned.jpg" width="800">
<div class="author-headshot"><figure><img src="/img/author.jpg" width="100"><figcaption>Jane Reporter is our correspondent</figcaption></figure></div>
${lorem(3)}
<div class="related-stories"><h3>Related</h3><ul><li><a href="/x">Other story</a></li></ul></div>
<figure><img srcset="/img/chart-480.png 480w, /img/chart-976.png 976w, /img/chart-2000.png 2000w" src="/img/chart-480.png"><figcaption>Chart showing the change in figures since 2019</figcaption></figure>
${lorem(2)}
<div class="newsletter-signup"><p>Sign up for our daily briefing</p></div>
</article></main>
<aside class="promo">Most read</aside><footer>© Publisher</footer></body></html>`;

function rss(items, { mediaThumb = false, content = false } = {}) {
  return `<?xml version="1.0"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>t</title><link>https://x</link><description>d</description>
${items.map(i => `<item><title><![CDATA[${i.title}]]></title><link>${i.url}</link><description><![CDATA[${i.summary}]]></description><pubDate>${i.date.toUTCString()}</pubDate>
${mediaThumb ? `<media:thumbnail width="240" height="135" url="${i.url.replace(/\/[^/]*$/, '')}/thumb.jpg"/>` : ''}
${content ? `<content:encoded><![CDATA[${i.content}]]></content:encoded><dc:creator>${i.author || 'Staff'}</dc:creator>` : ''}</item>`).join('\n')}
</channel></rss>`;
}

let n = 0;
const BANK = 'harbour orchard violin glacier lantern meadow copper falcon tundra ribbon saffron quarry beacon thimble walnut prairie compass ember lagoon marble cobalt willow anchor pepper summit basalt heron canyon velvet granite cedar moth ferry pebble'.split(' ');
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const uniqueTitle = () => { const w = []; while (w.length < 5) { const x = BANK[Math.floor(rnd() * BANK.length)]; if (!w.includes(x)) w.push(x); } return w.join(' ').replace(/^./, c => c.toUpperCase()) + ' report'; };
for (const src of cfg.sources) {
  if (src.type === 'guardian') {
    const results = [];
    for (const [sec, titles] of Object.entries(stories)) {
      if (sec === 'Denmark') continue;
      const secId = { World: 'world', UK: 'uk-news', Science: 'science', Technology: 'technology', Business: 'business', Culture: 'books' }[sec];
      titles.slice(0, 2).forEach((t, i) => results.push({
        type: 'article', sectionId: secId, webTitle: t, webUrl: `https://www.theguardian.com/${secId}/2026/nov/30/g-${n++}`,
        webPublicationDate: d(i + 1).toISOString(),
        fields: { headline: t + (i ? '' : ' – report'), standfirst: `<p>The Guardian's account of ${t.toLowerCase()}.</p>`, byline: 'Guardian staff',
          body: `<figure class="element-image"><img src="https://i.guim.co.uk/x.jpg"><figcaption>A captioned Guardian image that must be dropped</figcaption></figure>${lorem(6)}<aside class="element-rich-link"><p>Related: something</p></aside>` },
      }));
    }
    const f = 'guardian.json';
    await fs.writeFile(path.join(dir, f), JSON.stringify({ response: { results } }));
    // Guardian URL includes the query string; map by prefix in the test harness instead.
    map.__guardian = f;
    continue;
  }
  if (src.type === 'beeton') continue;
  if (src.type === 'xkcd') {
    const latest = 3100;
    for (let k = 0; k < 3; k++) {
      const n = latest - k, f = `xkcd-${n}.json`;
      await fs.writeFile(path.join(dir, f), JSON.stringify({ num: n, safe_title: `Sample strip ${n}`, title: `Sample strip ${n}`, alt: `Hover text for strip ${n}.`,
        img: `https://imgs.example/comics/strip_${n}.png`, year: '2026', month: '11', day: String(30 - k) }));
      map[k === 0 ? 'https://xkcd.com/info.0.json' : `https://xkcd.com/${n}/info.0.json`] = f;
    }
    continue;
  }
  if (src.type === 'punch') {
    const pages = {};
    for (let k = 0; k < 4; k++) pages[k] = { title: `File:Sample cartoon ${k} Wellcome V00${k}.jpg`, imageinfo: [{ url: `https://upload.example/punch-${k}.jpg`, thumburl: `https://upload.example/punch-${k}-1400.jpg`,
      descriptionurl: `https://commons.example/wiki/File:Sample_${k}`, extmetadata: { LicenseShortName: { value: k === 3 ? 'CC BY-NC 4.0' : 'Public domain' },
      ImageDescription: { value: `<p>A gentleman remarks upon the weather, number ${k}.</p>` }, Artist: { value: 'John Leech' } } }] };
    await fs.writeFile(path.join(dir, 'commons.json'), JSON.stringify({ query: { pages } }));
    map['https://commons.wikimedia.org/w/api.php*'] = 'commons.json';
    continue;
  }
  for (const feed of src.feeds) {
    const sec = feed.section;
    let titles = stories[sec] || stories.World;
    if (src.id === 'dr' && sec === 'World') titles = ['Krig i Mellemøsten: nye forhandlinger'];
    const items = titles.map((t0, i) => {
      const t = i === 0 ? t0 : uniqueTitle();
      const slug = `${src.id}-${sec}-${i}`.toLowerCase();
      let url = `https://news.example/${src.id}/${slug}`;
      if (src.id === 'nature') url = `https://www.nature.com/articles/${i === 1 ? 's41586-026-0000' : 'd41586-026-0'}${i}`;
      if (src.id === 'aljazeera' && i === 2) url = `https://www.aljazeera.com/video/newsfeed/${slug}`;
      map[url] = `page-${slug}.html`;
      return {
        title: src.stripTitleSuffix ? t + src.stripTitleSuffix : (src.id === 'nature' && i === 1 ? 'Author Correction: ' + t : t),
        url, date: d(i * 3 + 0.5), summary: src.id === 'reuters' || src.id === 'ap' ? `<a href="${url}">${t}</a>` : `Summary from ${src.name}: ${t}. ${sec === 'World' && i === 0 ? 'Danish officials attended.' : ''}`,
        content: `<p>Lead paragraph for ${t}.</p>${lorem(5)}<img src="https://pixel.example/1x1.gif" width="1" height="1"><p>The post ${t} appeared first on ProPublica.</p>`,
      };
    });
    for (const it of items) await fs.writeFile(path.join(dir, map[it.url]), page(it.title, it.url));
    const f = `feed-${n++}.xml`;
    await fs.writeFile(path.join(dir, f), rss(items, { mediaThumb: src.id === 'bbc', content: src.text === 'full' }));
    map[feed.url] = f;
  }
}
// One page that fails extraction (too short)

// Guardian tag queries: comment, leaders, letters, obituaries (and an empty Scotland list).
const gTag = (kind, list) => list.map((t, i) => ({ type: 'article', sectionId: kind === 'obituary' ? 'books' : 'commentisfree', webTitle: t,
  webUrl: `https://www.theguardian.com/${kind}/2026/nov/30/t-${n++}`, webPublicationDate: d(i + 2).toISOString(),
  fields: { headline: t, standfirst: `<p>${kind === 'obituary' ? 'A life remembered' : 'An argument'}: ${t.toLowerCase()}.</p>`, byline: kind === 'leader' ? '' : 'Guardian writer', body: lorem(7) } }));
for (const [tag, kind, list] of [
  ['uk%2Fscotland', 'x', []],
  ['tone%2Fcomment', 'comment', ['The case for slower news is stronger than ever', 'Cities should be built for walking, not parking', 'Why we must protect public libraries']],
  ['tone%2Feditorials', 'leader', ['The Guardian view on winter energy bills: help must reach the poorest', 'The Guardian view on science funding: a budget for the long term']],
  ['tone%2Fletters', 'letters', ['The joy of handwritten letters in a digital age']],
  ['tone%2Fobituaries', 'obituary', ['Margaret Hale obituary', 'Thomas Ferrars obituary', 'Ada Lovell obituary']]]) {
  const f = `g-${tag.replace('%2F', '-')}.json`;
  await fs.writeFile(path.join(dir, f), JSON.stringify({ response: { results: gTag(kind, list) } }));
  map[`https://content.guardianapis.com/search?tag=${tag}*`] = f;
}
// The back pages (Wikipedia, Wikiquote, ECB rates), in the shapes those services return.
const today = new Date(); const pd = x => String(x).padStart(2, '0');
const ymd = `${today.getUTCFullYear()}/${pd(today.getUTCMonth() + 1)}/${pd(today.getUTCDate())}`, md = ymd.slice(5);
const wp = (title, desc, thumb = true) => ({ title: title.replace(/ /g, '_'), titles: { normalized: title }, description: desc, extract: `${title} is ${desc}. `.repeat(6),
  content_urls: { desktop: { page: `https://en.wikipedia.org/wiki/${title.replace(/ /g, '_')}` } }, thumbnail: thumb ? { source: 'https://upload.example/thumb.jpg', width: 320, height: 240 } : undefined });
await fs.writeFile(path.join(dir, 'wp-featured.json'), JSON.stringify({
  tfa: wp('Hedgehog', 'a small spiny mammal'),
  mostread: { articles: ['Winter solstice', 'Main Page', 'Aurora', 'Danish krone', 'Saint Andrew', 'Advent calendar', 'Mince pie', 'Ada Lovelace', 'Halley\'s Comet', 'Glasgow', 'Tycho Brahe', 'Fjord']
    .map((t, k) => ({ ...wp(t, 'a subject people read about today', k % 2 === 0), views: 400000 - k * 23000, rank: k + 1, namespace: { id: 0 } })) },
  image: { title: 'File:Sample harbour at dawn.jpg', thumbnail: { source: 'https://upload.example/potd.jpg', width: 640, height: 427 }, image: { source: 'https://upload.example/potd-full.jpg' },
    file_page: 'https://commons.wikimedia.org/wiki/File:Sample_harbour_at_dawn.jpg', artist: { text: 'A. Photographer' }, license: { type: 'CC BY-SA 4.0' },
    description: { text: 'Fishing boats in a small harbour at dawn, with frost on the quay.' } },
  onthisday: [[1872, 'The first international football match is played, between Scotland and England in Glasgow.'], [1934, 'The Flying Scotsman becomes the first steam locomotive officially recorded at 100 mph.'],
    [1966, 'Barbados gains independence from the United Kingdom.'], [2004, 'A sample event happens for the test edition.'], [1803, 'An older sample event.']]
    .map(([year, text]) => ({ year, text, pages: [wp(text.split(' ').slice(1, 3).join(' '), 'an event')] })),
  news: [{ story: '<!--Nov 29--> A <b><a href="./X">sample news story</a></b> appears in the Wikipedia news box.', links: [wp('Sample news', 'news')] }],
}));
map[`https://en.wikipedia.org/api/rest_v1/feed/featured/${ymd}`] = 'wp-featured.json';
for (const kind of ['births', 'deaths']) {
  const people = [[1667, 'Jonathan Swift, Irish satirist'], [1835, 'Mark Twain, American author'], [1874, 'Winston Churchill, British prime minister'], [1874, 'Lucy Maud Montgomery, Canadian author'],
    [1906, 'Sample Person, chemist'], [1950, 'Another Person, singer'], [1700, 'Old Person, botanist']].map(([year, text]) => ({ year, text, pages: [wp(text.split(',')[0], 'a person', year % 2 === 0)] }));
  await fs.writeFile(path.join(dir, `wp-${kind}.json`), JSON.stringify({ [kind]: people }));
  map[`https://en.wikipedia.org/api/rest_v1/feed/onthisday/${kind}/${md}`] = `wp-${kind}.json`;
}
await fs.writeFile(path.join(dir, 'wp-deaths-month.txt'), `{{Short description|None}}
==${['January','February','March','April','May','June','July','August','September','October','November','December'][today.getUTCMonth()]}==
===1===
*[[Jane Sample]], 91, British novelist (''[[Sample Novel]]''), heart failure.<ref>{{cite news|title=x}}</ref>
*[[John Example (footballer, born 1940)|John Example]], 85, Scottish footballer ([[Celtic F.C.|Celtic]], [[Scotland national football team|national team]]).<ref name="a"/>
===2===
*[[Kirsten Prøve]], 78, Danish architect, cancer.<ref>x</ref>
*[[Lars Eksempel]], 66, Norwegian [[politician]], [[Storting|MP]] (1993–2005).
*[[Ren Test]], 102, Chinese physicist and academic.
`);
map['https://en.wikipedia.org/w/index.php?title=Deaths_in_*'] = 'wp-deaths-month.txt';
await fs.writeFile(path.join(dir, 'wq.json'), JSON.stringify({ parse: { title: 'Wikiquote:Quote of the day', text: '<div class="mw-parser-output"><table><tr><td><b>Simplicity is the ultimate sophistication, said the sample.</b></td></tr><tr><td>~ <a href="/wiki/X">Sample Author</a> ~</td></tr></table></div>' } }));
map['https://en.wikiquote.org/w/api.php*'] = 'wq.json';
const rates = {}; for (let k = 40; k >= 0; k--) { if ([0, 6].includes(new Date(Date.now() - k * 864e5).getUTCDay())) continue;
  const w = 1 + Math.sin(k / 5) * 0.01; rates[new Date(Date.now() - k * 864e5).toISOString().slice(0, 10)] = { EUR: 0.134 * w, GBP: 0.1115 / w, USD: 0.1555 * w, NOK: 1.572 / w, SEK: 1.468 * w, CHF: 0.125, JPY: 23.4 * w }; }
await fs.writeFile(path.join(dir, 'fx.json'), JSON.stringify({ amount: 1, base: 'DKK', rates }));
map['https://api.frankfurter.dev/v1/*'] = 'fx.json';
await fs.writeFile(path.join(dir, 'map.json'), JSON.stringify(map, null, 1));
console.log(`fixtures written: ${Object.keys(map).length}`);
