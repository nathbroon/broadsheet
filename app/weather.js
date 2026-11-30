// Weather for the front page, from Open-Meteo (free, no key). Cached for 30 minutes and kept for offline use.
export const WX_DEFAULT = { name: 'Aarhus', lat: 56.1567, lon: 10.2108 };

const CODES = {
  0: ['Clear', 'clear'], 1: ['Mainly clear', 'clear'], 2: ['Partly cloudy', 'partly'], 3: ['Overcast', 'cloud'],
  45: ['Fog', 'fog'], 48: ['Freezing fog', 'fog'],
  51: ['Light drizzle', 'drizzle'], 53: ['Drizzle', 'drizzle'], 55: ['Heavy drizzle', 'drizzle'], 56: ['Freezing drizzle', 'drizzle'], 57: ['Freezing drizzle', 'drizzle'],
  61: ['Light rain', 'rain'], 63: ['Rain', 'rain'], 65: ['Heavy rain', 'rain'], 66: ['Freezing rain', 'rain'], 67: ['Freezing rain', 'rain'],
  71: ['Light snow', 'snow'], 73: ['Snow', 'snow'], 75: ['Heavy snow', 'snow'], 77: ['Snow grains', 'snow'],
  80: ['Light showers', 'rain'], 81: ['Showers', 'rain'], 82: ['Heavy showers', 'rain'], 85: ['Snow showers', 'snow'], 86: ['Heavy snow showers', 'snow'],
  95: ['Thunderstorm', 'storm'], 96: ['Thunderstorm with hail', 'storm'], 99: ['Thunderstorm with hail', 'storm'],
};
const describe = c => CODES[c] || ['Unsettled', 'cloud'];

const P = 'fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"';
const CLOUD = 'M7 18h10a4 4 0 0 0 .5-7.97A6 6 0 0 0 6.2 11.1 3.5 3.5 0 0 0 7 18z';
const ICONS = {
  clear: `<circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4L6 18M18 6l1.4-1.4"/>`,
  moon: `<path d="M19.5 14.5A7.5 7.5 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10z"/>`,
  partly: `<path d="M8 3.5v1.5M3.5 8H5M4.8 4.8l1 1M12 6.2A3.6 3.6 0 0 0 5.6 9.4"/><path d="M8.5 19h9a3.5 3.5 0 0 0 .4-6.98 5.2 5.2 0 0 0-10-.7A3.4 3.4 0 0 0 8.5 19z"/>`,
  cloud: `<path d="${CLOUD}"/>`,
  fog: `<path d="M4 9h16M3 13h18M5 17h14"/>`,
  drizzle: `<path d="M7 15h10a4 4 0 0 0 .5-7.97A6 6 0 0 0 6.2 8.1 3.5 3.5 0 0 0 7 15z"/><path d="M9 18.5v.5M13 18.5v.5M17 18.5v.5"/>`,
  rain: `<path d="M7 14h10a4 4 0 0 0 .5-7.97A6 6 0 0 0 6.2 7.1 3.5 3.5 0 0 0 7 14z"/><path d="M8.5 17l-1 3M12.5 17l-1 3M16.5 17l-1 3"/>`,
  snow: `<path d="M7 14h10a4 4 0 0 0 .5-7.97A6 6 0 0 0 6.2 7.1 3.5 3.5 0 0 0 7 14z"/><path d="M8 18h.01M12 20h.01M16 18h.01M10 22h.01M14 22h.01"/>`,
  storm: `<path d="M7 14h10a4 4 0 0 0 .5-7.97A6 6 0 0 0 6.2 7.1 3.5 3.5 0 0 0 7 14z"/><path d="M12.5 14l-2 4h3l-2 4"/>`,
};
export const wxIcon = (kind, size = 22) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" ${P} aria-hidden="true">${ICONS[kind] || ICONS.cloud}</svg>`;

const COMPASS = ['north', 'north-easterly', 'easterly', 'south-easterly', 'southerly', 'south-westerly', 'westerly', 'north-westerly'];
const SHORT = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const beaufort = k => k < 2 ? 'calm' : k < 12 ? 'a light air' : k < 20 ? 'a light breeze' : k < 29 ? 'a gentle breeze' : k < 39 ? 'a moderate breeze' : k < 50 ? 'a fresh breeze' : k < 62 ? 'a strong breeze' : k < 75 ? 'a near gale' : 'a gale';
const hhmm = d => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const oclock = d => { const h = d.getHours(); return h === 0 ? 'midnight' : h === 12 ? 'noon' : `${h % 12} ${h < 12 ? 'a.m.' : 'p.m.'}`; };

function summarise(j, loc) {
  const cur = j.current, d = j.daily, h = j.hourly;
  const now = Date.now();
  const hours = h.time.map((t, i) => ({ t: new Date(t), temp: Math.round(h.temperature_2m[i]), p: h.precipitation_probability?.[i] ?? 0, code: h.weather_code[i] }))
    .filter(x => x.t.getTime() >= now - 36e5).slice(0, 12);
  const [text, kind0] = describe(cur.weather_code);
  const kind = kind0 === 'clear' && !cur.is_day ? 'moon' : kind0;
  const wet = hours.find(x => x.p >= 50);
  const snowy = wet && describe(wet.code)[1] === 'snow';
  const maxP = Math.max(0, ...hours.map(x => x.p));
  let outlook, outlookOld;
  if (wet && wet.t.getTime() <= now + 36e5) { outlook = `${snowy ? 'Snow' : 'Rain'} likely now`; outlookOld = `${snowy ? 'Snow' : 'Rain'} at present`; }
  else if (wet) { outlook = `${snowy ? 'Snow' : 'Rain'} likely from ${hhmm(wet.t)}`; outlookOld = `${snowy ? 'snow' : 'rain'} likely after ${oclock(wet.t)}`; }
  else if (maxP >= 30) { outlook = 'A chance of showers later'; outlookOld = 'a chance of showers later'; }
  else { outlook = 'Dry for the next 12 hours'; outlookOld = 'fair for the remainder of the day'; }
  const dir = Math.round(((cur.wind_direction_10m % 360) / 45)) % 8;
  return {
    name: loc.name, at: now, temp: Math.round(cur.temperature_2m), feels: Math.round(cur.apparent_temperature), text, kind,
    wind: Math.round(cur.wind_speed_10m), windDir: SHORT[dir], windWord: COMPASS[dir], windForce: beaufort(cur.wind_speed_10m),
    hi: Math.round(d.temperature_2m_max[0]), lo: Math.round(d.temperature_2m_min[0]), rain: d.precipitation_probability_max?.[0] ?? maxP,
    sunrise: hhmm(new Date(d.sunrise[0])), sunset: hhmm(new Date(d.sunset[0])),
    outlook, outlookOld, windy: cur.wind_speed_10m >= 40,
    hours: hours.slice(0, 8).map(x => ({ time: hhmm(x.t).slice(0, 2), temp: x.temp, p: x.p, kind: describe(x.code)[1] })),
  };
}

export async function getWeather(loc, { force = false } = {}) {
  loc = loc || WX_DEFAULT;
  const key = `${loc.lat.toFixed(2)},${loc.lon.toFixed(2)}`;
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem('bs-wx') || 'null'); } catch {}
  if (!force && cached?.key === key && Date.now() - cached.wx.at < 30 * 6e4) return cached.wx;
  const q = new URLSearchParams({
    latitude: loc.lat, longitude: loc.lon, timezone: 'auto', forecast_days: '2', wind_speed_unit: 'kmh',
    current: 'temperature_2m,apparent_temperature,weather_code,wind_speed_10m,wind_direction_10m,is_day',
    hourly: 'temperature_2m,precipitation_probability,weather_code',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset',
  });
  try {
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?${q}`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(r.status);
    const wx = summarise(await r.json(), loc);
    try { localStorage.setItem('bs-wx', JSON.stringify({ key, wx })); } catch {}
    return wx;
  } catch {
    return cached?.key === key ? { ...cached.wx, stale: true } : null;
  }
}

export async function findPlace(name) {
  const r = await fetch(`https://geocoding-api.open-meteo.com/v1/search?${new URLSearchParams({ name, count: '1', language: 'en' })}`);
  const j = await r.json();
  const p = j.results?.[0];
  return p ? { name: p.name, country: p.country, lat: p.latitude, lon: p.longitude } : null;
}
