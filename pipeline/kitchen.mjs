// Mrs Beeton's Book of Household Management (1861; public domain, Project Gutenberg #10136).
// Picks recipes in season this month and presents each with modern measures, a step-by-step cookstrip,
// her original method and her note. Data: pipeline/data/beeton.json (built by tools/parse_beeton.py).
import fs from 'node:fs/promises';

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const SEASONS = { spring: [2, 3, 4], summer: [5, 6, 7], autumn: [8, 9, 10], winter: [11, 0, 1] };
const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function inSeason(text, month) {
  const t = (text || '').toLowerCase();
  if (!t || /all the year|any time|always/.test(t)) return true;
  const range = t.match(/from (\w+) to (\w+)/);
  if (range) {
    const a = MONTHS.indexOf(range[1]), b = MONTHS.indexOf(range[2]);
    if (a >= 0 && b >= 0) return a <= b ? month >= a && month <= b : month >= a || month <= b;
  }
  for (const [name, months] of Object.entries(SEASONS)) if (t.includes(name) && months.includes(month)) return true;
  return MONTHS.some((m, i) => i === month && t.includes(m));
}

// ---- modern measures: weights in g/kg, liquids in ml/litres; spoons are left as they are
const UNITS = [
  [/lbs?\.?|pounds?/, 453.6, 'g'], [/oz\.?|ounces?/, 28.35, 'g'],
  [/gills?/, 142, 'ml'], [/pints?|pts?\.?/, 568, 'ml'], [/quarts?/, 1136, 'ml'], [/gallons?/, 4546, 'ml'],
];
const NUM = '(\\d+(?:-\\d+/\\d+)?|\\d+/\\d+)';
function toNumber(s) {
  const [whole, frac] = s.includes('-') ? s.split('-') : s.includes('/') ? ['0', s] : [s, null];
  let n = parseFloat(whole) || 0;
  if (frac) { const [a, b] = frac.split('/').map(Number); n += a / b; }
  return n;
}
function metric(v, unit) {
  if (unit === 'g') return v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1).replace(/\.0$/, '')} kg` : `${v < 20 ? Math.round(v) : Math.round(v / 5) * 5} g`;
  return v >= 1000 ? `${(v / 1000).toFixed(1).replace(/\.0$/, '')} litre${v >= 1500 ? 's' : ''}` : `${v < 20 ? Math.round(v) : Math.round(v / 5) * 5} ml`;
}
export function modernise(text) {
  return esc(text).replace(new RegExp(`${NUM}\\s*(lbs?\\.?|pounds?|oz\\.?|ounces?|gills?|pints?|pts?\\.?|quarts?|gallons?)(?![a-z])`, 'gi'), (m, num, unit) => {
    const u = UNITS.find(([re]) => new RegExp(`^(?:${re.source})$`, 'i').test(unit));
    if (!u) return m;
    return `${m} <span class="metric">(${metric(toNumber(num) * u[1], u[2])})</span>`;
  });
}
const OVENS = [[/very (quick|hot|brisk) oven/i, '230 °C / gas 8'], [/(quick|hot|brisk|good) oven/i, '220 °C / gas 7'], [/moderate(ly)?(?:-| )?(heated )?oven/i, '180 °C / gas 4'], [/(slow|cool) oven/i, '150 °C / gas 2']];

// ---- cookstrip: the method as numbered panels, each with a little drawing
const ICONS = {
  pot: '<path d="M4 10h16v7a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3z"/><path d="M2 10h20M9 6c0-1 1-1 1-2M14 6c0-1 1-1 1-2"/>',
  pan: '<circle cx="10" cy="13" r="6"/><path d="M16 13h6"/>',
  oven: '<rect x="3" y="4" width="18" height="16" rx="2"/><rect x="6" y="9" width="12" height="8"/><path d="M7 6.5h.01M10 6.5h.01"/>',
  knife: '<path d="M3 21 15 9l3 3-12 9z"/><path d="M15 9l4-6 2 2-3 7"/>',
  bowl: '<path d="M3 11h18a9 9 0 0 1-18 0z"/><path d="M15 3l-4 8"/>',
  sieve: '<circle cx="11" cy="11" r="7"/><path d="M16 16l5 5M8 9h6M8 12h6"/>',
  plate: '<ellipse cx="12" cy="15" rx="9" ry="4"/><path d="M8 13c1-3 7-3 8 0"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  spoon: '<ellipse cx="8" cy="8" rx="4" ry="5"/><path d="M11 12l9 9"/>',
};
const PICK = [[/\b(bake|oven|roast)/i, 'oven'], [/\b(boil|simmer|stew|scald|steam)/i, 'pot'], [/\b(fry|brown|saut|toss)/i, 'pan'],
  [/\b(strain|sieve|rub .* through|tammy)/i, 'sieve'], [/\b(cut|chop|slice|mince|pound|pare|peel|bone|trim|carve)/i, 'knife'],
  [/\b(serve|dish|garnish|send to table)/i, 'plate'], [/\b(mix|beat|stir|whisk|add|knead|blend)/i, 'bowl'], [/\b(minutes|hours|till|until)\b/i, 'clock']];
const icon = s => `<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[(PICK.find(([re]) => re.test(s)) || [0, 'spoon'])[1]]}</svg>`;
function steps(mode) {
  const protect = t => t.replace(/\b(No|oz|lbs?|pt|qt|Fig|viz|i\.e|e\.g)\./gi, '$1§');
  const sentences = mode.flatMap(p => protect(p).split(/(?<=\.)\s+(?=[A-Z])/)).map(s => s.replace(/§/g, '.').trim()).filter(Boolean);
  const out = [];
  for (const s of sentences) {
    if (out.length && (s.length < 70 || out.length >= 8)) out[out.length - 1] += ' ' + s; else out.push(s);
  }
  return out;
}

export async function beetonItems({ count = 3, plain, trimSummary }) {
  const all = JSON.parse(await fs.readFile(new URL('./data/beeton.json', import.meta.url), 'utf8'));
  const now = new Date(); const month = now.getMonth(); const day = Math.floor(now.getTime() / 864e5);
  // Prefer recipes that name a season (they feel of the moment); fall back to any in season.
  const seasonal = all.filter(r => r.seasonable && !/all the year|any time/i.test(r.seasonable) && inSeason(r.seasonable, month));
  const anytime = all.filter(r => inSeason(r.seasonable, month));
  const pool = seasonal.length >= count * 4 ? seasonal : anytime;
  const picks = [];
  for (let k = 0; picks.length < count && k < pool.length; k++) {
    const r = pool[(day * 37 + k * 101) % pool.length];
    if (!picks.includes(r)) picks.push(r);
  }
  return picks.map((r, k) => {
    const ingredients = r.ingredients.replace(/\.$/, '').split(/[,;]\s*(?![^()]*\))/).map(s => s.trim().replace(/^and\s+/i, '')).filter(Boolean);
    const method = r.mode.join(' ');
    const oven = OVENS.find(([re]) => re.test(method));
    const facts = [r.time && `<span><b>Time</b> ${esc(r.time)}</span>`, r.sufficient && `<span><b>${esc(r.sufficient.replace(/^Sufficient\s*/i, 'Serves '))}</b></span>`,
      r.seasonable && `<span>${esc(r.seasonable)}</span>`, oven && `<span><b>Oven</b> ${oven[1]}</span>`, r.cost && `<span>Cost in 1861: ${esc(r.cost)}</span>`].filter(Boolean);
    const body = `<div class="recipe">
<p class="recipe-facts">${facts.join('')}</p>
<h3>Ingredients</h3><ul class="ingredients">${ingredients.map(i => `<li>${modernise(i)}</li>`).join('')}</ul>
<h3>Step by step</h3><ol class="cookstrip">${steps(r.mode).map(s => `<li>${icon(s)}<p>${modernise(s)}</p></li>`).join('')}</ol>
<details class="beeton-original"><summary>In Mrs Beeton’s own words</summary>${r.mode.map(p => `<p>${esc(p)}</p>`).join('')}</details>
${r.note ? `<aside class="beeton-note"><h4>${esc(r.noteTitle || 'A note')}</h4><p>${esc(r.note)}</p></aside>` : ''}
<p class="comic-credit">Recipe No. ${r.n} from Isabella Beeton, <em>The Book of Household Management</em> (1861). Public domain, via <a href="https://www.gutenberg.org/ebooks/10136">Project Gutenberg</a>. Modern measures are approximate.</p>
</div>`;
    const lede = r.note ? r.note.split(/(?<=\.)\s/)[0] : `${r.sufficient || ''} ${r.seasonable || ''}`.trim();
    return {
      url: `https://www.gutenberg.org/ebooks/10136#recipe-${r.n}`, title: r.title, standfirst: trimSummary(lede || `Recipe No. ${r.n}, from 1861.`),
      source: 'beeton', section: 'Kitchen', position: 0.5, byline: `Mrs Beeton, No. ${r.n}`,
      published: new Date(now.getTime() - (k + 1) * 3600e3).toISOString(), image: null, fullHtml: null, body, lang: 'en', kind: 'recipe', mode: 'full',
      minutes: Math.max(2, Math.round((r.ingredients.length + method.length) / 1100)),
    };
  });
}
