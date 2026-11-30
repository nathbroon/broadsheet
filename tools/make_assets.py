"""Generate Broadsheet's icons, iOS launch screens, install screenshots and link-preview image.

Usage (from the repo root):  python3 tools/make_assets.py
Needs: Python 3 with playwright (chromium), Pillow, fontTools and brotli.
Everything is written into app/ so it ships with the site.
"""
import json, os, shutil, subprocess, sys, time, datetime, http.server, threading, functools
from pathlib import Path
from fontTools.ttLib import TTFont
from fontTools.pens.svgPathPen import SVGPathPen
from PIL import Image
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
APP = ROOT / 'app'
ICONS, SPLASH, SHOTS = APP / 'icons', APP / 'splash', APP / 'screenshots'
PAPER, PAPER_DARK, INK, INK_DARK, RED = '#EFE7D4', '#17130E', '#1E1A14', '#E9DFC8', '#7A1F12'

# ---------------------------------------------------------------- the mark: a blackletter B over a double rule
font = TTFont(APP / 'fonts/unifrakturmaguntia-latin-400-normal.woff2')
gs = font.getGlyphSet(); pen = SVGPathPen(gs); gs[font.getBestCmap()[ord('B')]].draw(pen)
B_PATH = pen.getCommands()
GX0, GY0, GX1, GY1 = 28.2, -24.5, 1777, 1482.5          # glyph bounds in font units


def mark(size, glyph_h, cy, ink, rule=RED, rules=True):
    """SVG elements for the B centred in a size×size box, glyph glyph_h tall, its centre at cy."""
    s = glyph_h / (GY1 - GY0)
    w = (GX1 - GX0) * s
    tx = (size - w) / 2 - GX0 * s
    top = cy - glyph_h / 2
    out = f'<path d="{B_PATH}" fill="{ink}" transform="translate({tx:.2f} {top + GY1 * s:.2f}) scale({s:.5f} {-s:.5f})"/>'
    if rules:
        y = top + glyph_h + size * 0.05; x0, x1 = size * 0.27, size * 0.73
        out += f'<rect x="{x0:.1f}" y="{y:.1f}" width="{x1 - x0:.1f}" height="{size * 0.014:.1f}" fill="{rule}"/>'
        out += f'<rect x="{x0:.1f}" y="{y + size * 0.026:.1f}" width="{x1 - x0:.1f}" height="{size * 0.007:.1f}" fill="{rule}"/>'
    return out


def svg(size, body, bg=None, radius=0):
    rect = f'<rect width="{size}" height="{size}" rx="{radius}" fill="{bg}"/>' if bg else ''
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" width="{size}" height="{size}">{rect}{body}</svg>'


ICON_ANY = svg(512, mark(512, 300, 236, INK), PAPER)                    # full-bleed: iOS/Android round the corners
ICON_MASKABLE = svg(512, mark(512, 226, 240, INK), PAPER)               # inside the 80% safe zone
ICON_MONO = svg(512, mark(512, 226, 240, '#FFFFFF', '#FFFFFF'))         # Android themed icons
ICON_SMALL = svg(512, mark(512, 400, 256, INK, rules=False), PAPER, 96) # favicons: bigger glyph, no rules
FAVICON_SVG = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><style>.bg{fill:%s}.ink{fill:%s}'
               '@media (prefers-color-scheme: dark){.bg{fill:%s}.ink{fill:%s}}</style>'
               '<rect class="bg" width="512" height="512" rx="96"/>%s</svg>') % (
    PAPER, INK, PAPER_DARK, INK_DARK, mark(512, 400, 256, 'x', rules=False).replace('fill="x"', 'class="ink"'))
MASK_SVG = svg(512, mark(512, 400, 256, '#000', rules=False))           # Safari pinned tab

GLYPHS = {  # shortcut icons, drawn as simple strokes
    'sections': '<path d="M150 170h212M150 256h212M150 342h212" stroke="%s" stroke-width="28" stroke-linecap="round"/>',
    'settings': '<circle cx="256" cy="256" r="58" fill="none" stroke="%s" stroke-width="26"/><path d="M256 120v50M256 342v50M120 256h50M342 256h50M160 160l35 35M317 317l35 35M160 352l35-35M317 195l35-35" stroke="%s" stroke-width="26" stroke-linecap="round"/>',
}


# ---------------------------------------------------------------- iOS / iPadOS launch screens (CSS px, pixel ratio)
IPHONES = [(440, 956, 3), (420, 912, 3), (402, 874, 3), (430, 932, 3), (393, 852, 3), (428, 926, 3), (390, 844, 3), (375, 812, 3),
           (414, 896, 3), (414, 896, 2), (414, 736, 3), (375, 667, 2), (320, 568, 2)]
IPADS = [(1032, 1376, 2), (1024, 1366, 2), (834, 1210, 2), (834, 1194, 2), (820, 1180, 2), (834, 1112, 2), (810, 1080, 2), (768, 1024, 2), (744, 1133, 2)]


def splash_html_stretchable(dark):
    """iPadOS ignores landscape launch images and stretches the portrait one sideways (WebKit bug 241799),
    so iPad launch screens hold only things that survive stretching: paper colour and a horizontal double rule."""
    bg, ink = (PAPER_DARK, INK_DARK) if dark else (PAPER, INK)
    return f'''<!doctype html><html><head><style>
html,body {{ margin:0; height:100%; background:{bg}; }}
body {{ display:flex; align-items:center; justify-content:center; }}
div {{ width:34%; border-top:6px solid {ink}; border-bottom:3px solid {ink}; height:6px; opacity:.55; }}
</style></head><body><div></div></body></html>'''


def splash_html(dark):
    bg, ink = (PAPER_DARK, INK_DARK) if dark else (PAPER, INK)
    rule = '#D9A35B' if dark else RED
    return f'''<!doctype html><html><head><style>
@font-face {{ font-family: U; src: url("fonts/unifrakturmaguntia-latin-400-normal.woff2"); }}
@font-face {{ font-family: S; src: url("fonts/im-fell-english-sc-latin-400-normal.woff2"); }}
html,body {{ margin:0; height:100%; background:{bg}; color:{ink}; }}
body {{ display:flex; flex-direction:column; align-items:center; justify-content:center; gap:2.2vmin; }}
svg {{ width:22vmin; height:22vmin; }}
h1 {{ margin:0; font:400 9.5vmin/1 U, serif; }}
p {{ margin:0; font:400 2.6vmin/1 S, serif; letter-spacing:.12em; opacity:.75; border-top:3px double {ink}; padding-top:1.4vmin; }}
</style></head><body>{svg(512, mark(512, 330, 230, ink, rule))}<h1>The Broadsheet</h1><p>Your personal newspaper</p></body></html>'''


# ---------------------------------------------------------------- a sample edition for the store-style previews
SAMPLE = [  # (section, title, standfirst, minutes) — illustrative stories for the screenshots only
    ('World', 'Coastal cities agree a shared plan to cope with rising seas', 'Forty port cities sign a framework on flood defences, insurance and early warnings.', 6),
    ('Science', 'How a deep-sea microbe lives without sunlight or oxygen', 'Researchers map an unusual metabolic pathway that could guide the search for life elsewhere.', 7),
    ('Denmark', 'Aarhus light rail to reach the harbour front by 2030', 'The city council approves an extension linking the waterfront with the centre.', 4),
    ('Technology', 'Regulators open consultation on AI tools in hospitals', 'Views are sought on how diagnostic software should be tested before it reaches patients.', 5),
    ('Business', 'Eurozone inflation eases for a third month', 'Lower energy prices offset firmer services costs in a preliminary estimate.', 3),
    ('UK', 'Rail operators trial a single ticket across the north', 'Passengers on twelve routes can switch trains without buying a new ticket.', 4),
    ('Culture', 'Why the boglands of northern Europe keep inspiring writers', 'Peat preserves bodies, butter and stories. A literary scholar explains the pull.', 6),
    ('Science', 'Plants engineered to make a scarce cancer medicine', 'A tobacco relative has been coaxed into producing the compound at scale.', 5),
    ('World', 'Drought forces a major canal to limit daily crossings', 'Shipping firms reroute some vessels as reservoir levels fall.', 5),
    ('Technology', 'Quantum computer sets an error-correction record', 'A logical qubit outlived its physical parts for the first time in a sustained run.', 6),
    ('Business', 'Wind turbine makers return to profit after two lean years', 'Cheaper steel and new offshore orders lift results.', 5),
    ('Culture', 'Debut novel set on an island ferry wins a major prize', 'Judges praised a book about weather, grief and timetables.', 4),
    ('Denmark', 'West coast beaches losing more sand than expected', 'The coastal authority recommends more replenishment along the North Sea.', 3),
    ('UK', 'Hospital waiting lists fall for a third month in a row', 'The overall backlog remains well above pre-pandemic levels.', 4),
    ('Science', 'Greenland ice loss accelerated this summer, satellites show', 'A warm spell in July drove melting far inland.', 5),
    ('World', 'Earthquake off the coast prompts a brief tsunami alert', 'No major damage was reported and the alert was lifted within hours.', 3),
    ('Culture', 'Museum returns looted bronzes in a ceremony at home', 'The objects had been held in a European collection for over a century.', 4),
    ('Technology', 'How billing algorithms decide what patients pay', 'An investigation into the software behind surprise medical bills.', 9),
    ('Business', 'Shipping firm raises outlook as routes reopen', 'Shorter journeys and steadier freight rates lift the forecast.', 4),
    ('World', 'Ceasefire talks resume as envoys meet in Geneva', 'Negotiators return to the table after a two-week pause.', 5),
]
OUTLETS = ['The Example Times', 'Sample Herald', 'Demo Courier', 'Placeholder Post']
BODY = ''.join(f'<p>{t}</p>' for t in [
    'Delegates from forty port cities signed a joint framework on Monday that commits them to sharing flood forecasts, pooling the cost of sea defences and agreeing common standards for early-warning systems.',
    'The agreement, reached after two days of talks, stops short of binding targets but sets up a permanent secretariat to track progress and publish an annual report on how each city is preparing.',
    'Engineers welcomed the move. Many smaller ports, they said, lack the money to commission detailed surveys on their own, and a shared data platform should help them plan defences that will last decades rather than years.',
    'Critics pointed out that the framework relies on national governments for most of its funding. The next meeting, scheduled for the spring, is expected to focus on how insurance markets can be brought into the scheme.',
    'Residents in low-lying districts have been told to expect consultations on new barriers and drainage over the coming year.'])


def build_preview_site(dest):
    if dest.exists(): shutil.rmtree(dest)
    shutil.copytree(APP, dest)
    (dest / 'sw.js').write_text('self.addEventListener("fetch",()=>{});')   # no caching while screenshotting
    now = time.time()
    arts = []
    for i, (sec, title, sf, mins) in enumerate(SAMPLE):
        arts.append({'id': f'p{i:02d}', 'title': title, 'standfirst': sf, 'source': f'o{i % 4}', 'sourceName': OUTLETS[i % 4],
                     'section': sec, 'byline': 'Staff reporter', 'published': datetime.datetime.fromtimestamp(now - (i * 47 + 20) * 60).isoformat(),
                     'url': '#', 'image': None, 'lang': 'en', 'outlets': max(1, 5 - i // 3), 'importance': round(1 - i * 0.04, 2),
                     'readingMinutes': mins, 'hasBody': True, 'encrypted': False,
                     'keywords': [w.lower() for w in title.split() if len(w) > 4][:6], 'alsoIn': []})
    ed = {'generated': datetime.datetime.fromtimestamp(now - 600).isoformat(), 'id': 'preview',
          'sections': ['World', 'UK', 'Denmark', 'Science', 'Technology', 'Business', 'Culture'],
          'sources': [{'id': f'o{k}', 'name': n, 'count': 5, 'mode': 'full', 'errors': []} for k, n in enumerate(OUTLETS)],
          'crypto': None, 'articles': arts}
    (dest / 'data/a').mkdir(parents=True, exist_ok=True)
    (dest / 'data/edition.json').write_text(json.dumps(ed))
    for a in arts:
        (dest / f'data/a/{a["id"]}.json').write_text(json.dumps({'id': a['id'], 'body': BODY}))


def weather_mock():
    now = datetime.datetime.now().replace(minute=0, second=0, microsecond=0)
    t = [(now + datetime.timedelta(hours=h - 1)).strftime('%Y-%m-%dT%H:%M') for h in range(48)]
    return {'current': {'temperature_2m': 7.4, 'apparent_temperature': 4.6, 'weather_code': 2, 'wind_speed_10m': 18, 'wind_direction_10m': 250, 'is_day': 1},
            'hourly': {'time': t, 'temperature_2m': [7, 8, 8, 9, 9, 8, 7, 6] + [6] * 40, 'precipitation_probability': [5, 5, 10, 20, 45, 60, 40, 20] + [10] * 40,
                       'weather_code': [2, 2, 3, 3, 61, 61, 3, 2] + [2] * 40},
            'daily': {'temperature_2m_max': [9.2, 8], 'temperature_2m_min': [3.1, 2], 'precipitation_probability_max': [60, 20],
                      'sunrise': [now.strftime('%Y-%m-%dT08:12'), ''], 'sunset': [now.strftime('%Y-%m-%dT15:41'), ''], 'weather_code': [61, 2]}}


def serve(directory, port):
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(directory))
    handler.log_message = lambda *a: None
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', port), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def main():
    for d in (ICONS, SPLASH, SHOTS): d.mkdir(parents=True, exist_ok=True)
    for f in SPLASH.glob('*.png'): f.unlink()
    (ICONS / 'icon.svg').write_text(FAVICON_SVG)
    (ICONS / 'safari-pinned-tab.svg').write_text(MASK_SVG)
    (ICONS / 'icon-master.svg').write_text(ICON_ANY)

    with sync_playwright() as p:
        b = p.chromium.launch()

        def raster(svg_text, size, out, transparent=False):
            pg = b.new_page(viewport={'width': size, 'height': size})
            pg.set_content(f'<html><body style="margin:0;background:transparent">{svg_text.replace("width=\"512\" height=\"512\"", f"width=\"{size}\" height=\"{size}\"", 1)}</body></html>')
            pg.screenshot(path=str(out), omit_background=transparent, clip={'x': 0, 'y': 0, 'width': size, 'height': size}); pg.close()

        # icons
        for size, name in [(180, 'apple-touch-icon.png'), (167, 'apple-touch-icon-167.png'), (152, 'apple-touch-icon-152.png'),
                           (192, 'icon-192.png'), (512, 'icon-512.png'), (1024, 'icon-1024.png')]:
            raster(ICON_ANY, size, ICONS / name)
        for size in (192, 512): raster(ICON_MASKABLE, size, ICONS / f'icon-maskable-{size}.png')
        raster(ICON_MONO, 512, ICONS / 'icon-monochrome-512.png', transparent=True)
        for size in (16, 32, 48): raster(ICON_SMALL, size, ICONS / f'favicon-{size}.png', transparent=True)
        for k, g in GLYPHS.items(): raster(svg(512, g.replace('%s', INK), PAPER), 96, ICONS / f'shortcut-{k}.png')
        raster(ICON_ANY, 96, ICONS / 'shortcut-front.png')
        Image.open(ICONS / 'favicon-48.png').save(APP / 'favicon.ico', sizes=[(16, 16), (32, 32), (48, 48)])

        # launch screens
        (APP / '_splash.html').write_text(splash_html(False)); (APP / '_splash-dark.html').write_text(splash_html(True))
        (APP / '_splash-ipad.html').write_text(splash_html_stretchable(False)); (APP / '_splash-ipad-dark.html').write_text(splash_html_stretchable(True))
        links = []
        # Portrait only: iPadOS shows the portrait image in landscape too (stretched), so landscape files are never used.
        devices = [(w, h, r, 'portrait', False) for w, h, r in IPHONES] + [(w, h, r, 'portrait', True) for w, h, r in IPADS]
        for w, h, r, orient, ipad in devices:
            vw, vh = (w, h) if orient == 'portrait' else (h, w)
            for dark in (False, True):
                name = f'splash-{vw * r}x{vh * r}{"-dark" if dark else ""}.png'
                ctx = b.new_context(viewport={'width': vw, 'height': vh}, device_scale_factor=r)
                page_file = f'_splash{"-ipad" if ipad else ""}{"-dark" if dark else ""}.html'
                pg = ctx.new_page(); pg.goto((APP / page_file).as_uri()); pg.wait_for_timeout(150)
                pg.screenshot(path=str(SPLASH / name)); ctx.close()
                Image.open(SPLASH / name).convert('P', palette=Image.ADAPTIVE, colors=64).save(SPLASH / name, optimize=True)
                media = f'(device-width: {w}px) and (device-height: {h}px) and (-webkit-device-pixel-ratio: {r})'
                links.append(f'  <link rel="apple-touch-startup-image" media="{media}{" and (prefers-color-scheme: dark)" if dark else ""}" href="splash/{name}">')
        for f in ('_splash.html', '_splash-dark.html', '_splash-ipad.html', '_splash-ipad-dark.html'): (APP / f).unlink()
        # light first, dark last: devices that understand the dark query use it, others keep the light one
        links.sort(key=lambda l: 'dark' in l)
        index = (APP / 'index.html').read_text()
        start, end = '  <!-- splash:start -->', '  <!-- splash:end -->'
        block = start + '\n' + '\n'.join(links) + '\n' + end
        index = index[:index.index(start)] + block + index[index.index(end) + len(end):] if start in index else index.replace('</head>', block + '\n</head>')
        (APP / 'index.html').write_text(index)

        # install previews from a sample edition
        site = ROOT / '.preview-site'; build_preview_site(site); srv = serve(site, 8765)
        wx = json.dumps(weather_mock())
        shots = [('narrow', 'victorian', 'light', '#/', 'Victorian: the front page'),
                 ('narrow', 'briefing', 'light', '#/', 'Briefing: weather and a five-minute summary'),
                 ('narrow', 'teletext', 'dark', '#/', 'Teletext: jump to any story by page number'),
                 ('narrow', 'sunday', 'light', '#/a/p00', 'Reading an article'),
                 ('wide', 'victorian', 'light', '#/', 'Victorian on a laptop'),
                 ('wide', 'sunday', 'light', '#/', 'Sunday magazine on a laptop')]
        manifest_shots = []
        for i, (form, look, theme, route, label) in enumerate(shots):
            vp, dpr = ({'width': 390, 'height': 844}, 3) if form == 'narrow' else ({'width': 1280, 'height': 800}, 1.5)
            ctx = b.new_context(viewport=vp, device_scale_factor=dpr, color_scheme=theme, is_mobile=form == 'narrow')
            ctx.route('https://api.open-meteo.com/**', lambda r: r.fulfill(status=200, content_type='application/json', body=wx))
            pg = ctx.new_page()
            pg.add_init_script(f"localStorage.setItem('bs-look','{look}');")
            pg.goto(f'http://127.0.0.1:8765/{route}'); pg.wait_for_selector('.item, .story-body p'); pg.wait_for_timeout(900)
            name = f'{i + 1}-{look}-{form}.webp'; tmp = SHOTS / 'tmp.png'
            pg.screenshot(path=str(tmp)); ctx.close()
            Image.open(tmp).save(SHOTS / name, 'WEBP', quality=82); tmp.unlink()
            w, h = Image.open(SHOTS / name).size
            manifest_shots.append({'src': f'screenshots/{name}', 'sizes': f'{w}x{h}', 'type': 'image/webp', 'form_factor': form, 'label': label})
        srv.shutdown()

        # link preview (Open Graph): masthead on the left, three phones on the right
        phones = ''.join(f'<img src="screenshots/{s["src"].split("/")[1]}" style="height:520px;border-radius:28px;box-shadow:0 18px 40px rgba(0,0,0,.25);margin-left:-40px">'
                         for s in manifest_shots[:3])
        (APP / '_og.html').write_text(f'''<!doctype html><html><head><style>
@font-face {{ font-family: U; src: url("fonts/unifrakturmaguntia-latin-400-normal.woff2"); }}
@font-face {{ font-family: S; src: url("fonts/im-fell-english-sc-latin-400-normal.woff2"); }}
@font-face {{ font-family: O; src: url("fonts/old-standard-tt-latin-400-italic.woff2"); }}
body {{ margin:0; width:1200px; height:630px; background:{PAPER}; color:{INK}; display:flex; align-items:center; overflow:hidden; }}
.l {{ padding:0 0 0 70px; width:520px; flex:none; }}
h1 {{ font:400 84px/1 U; margin:0 0 18px; }} .r {{ border-top:5px double {INK}; width:420px; margin-bottom:22px; }}
p {{ font:400 30px/1.3 O; margin:0 0 16px; }} small {{ font:400 22px/1.4 S; letter-spacing:.08em; color:#5E5445; }}
.ph {{ display:flex; padding-left:60px; }}
</style></head><body><div class="l"><h1>The Broadsheet</h1><div class="r"></div><p>Your personal newspaper, from reputable free sources, that learns what you read.</p>
<small>Victorian · Art Deco · Teletext · Wire · Sunday magazine · and more</small></div><div class="ph">{phones}</div></body></html>''')
        pg = b.new_page(viewport={'width': 1200, 'height': 630}); pg.goto((APP / '_og.html').as_uri()); pg.wait_for_timeout(500)
        pg.screenshot(path=str(APP / 'og-image.png')); pg.close(); (APP / '_og.html').unlink()
        b.close()

    m = json.loads((APP / 'manifest.webmanifest').read_text())
    m['screenshots'] = manifest_shots
    (APP / 'manifest.webmanifest').write_text(json.dumps(m, indent=2, ensure_ascii=False) + '\n')
    shutil.rmtree(ROOT / '.preview-site', ignore_errors=True)
    print('icons:', len(list(ICONS.glob('*'))), '| launch screens:', len(list(SPLASH.glob('*.png'))), '| screenshots:', len(manifest_shots))


if __name__ == '__main__':
    main()
