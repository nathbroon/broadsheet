# Broadsheet

A personal newspaper: reputable, free-to-read sources laid out like a front page, with clean article text, only the images that belong to the story, and a front page that learns from what you read. It's a Progressive Web App, so it installs on iPhone, iPad and desktop.

© Nathan Brown, Croftware

## How it works

- **`sources.json`**: every source, its feeds, and how much text it gives:
  - `full`: the publisher supplies full text (Guardian API, The Conversation, ProPublica)
  - `extract`: the page is fetched and the article extracted (BBC, NPR, DR, Al Jazeera, Nature). This text is **encrypted** with your `EXTRACT_KEY` passphrase, so it isn't republished openly on the public site. Without the key, these sources show headline + summary only.
  - `summary`: headline and link only (Reuters, AP, via Google News feeds)
- **`pipeline/build.mjs`** runs in a GitHub Action every 30 minutes. It fetches the feeds, de-duplicates stories that several outlets cover ("Also covered by…"), extracts the text, keeps only in-body images that have a caption, and writes `data/edition.json` plus one file per article.
- **`app/`** is the reader: a newspaper layout, an article view, settings, and offline reading through a service worker.
- **Learning** happens only in your browser (IndexedDB). It uses opens, time spent reading, scroll depth, and the More/Less buttons, weighted by section, source and topic keywords. About 20% of the front page is kept for important stories outside your usual reading. Settings shows everything it has learned and can reset it.

## Formats and extras

- Fourteen formats, chosen in Settings, each with day and night modes.
  - Through the eras: **Victorian**, **Art Deco**, **Teletext** (jump to stories by page number), **Wire printout**, **Sunday magazine**, **Briefing**, **Signal** and **River**.
  - Around the world, modelled on newspaper traditions rather than on any one title: **British broadsheet**, **Berliner**, **Nordic daily** (Danish dateline), **German daily** (Fraktur masthead, text-led front page, leader in the first column), **Red-top tabloid** and **Compact**. They share one structure (`paperLook()` in `app.js`, `looks/papers.css`) and each has its own stylesheet.
- Front-page weather from [Open-Meteo](https://open-meteo.com) (no key needed). It defaults to Aarhus, and you can pick a town or use your location in Settings.
- Articles have a reading-progress bar, quick text-size buttons, the story's lead picture, and an "Up next" suggestion. Tap the update time in the header to check for a newer edition.

## Steady pages and Saved

- **Each edition's layout is fixed once it's worked out.** Reading a story, or the paper learning from what you read, never reshuffles it. Read stories stay where they were, shown as read. Only "Less like this" removes a story. A new order is worked out when you take a new edition or change hidden sources.
- **Back returns you to the same place** on the page you left.
- **Pull down to refresh** from the top of any page except a story: it fetches the newest edition. With a GitHub token saved, and the newest edition more than 15 minutes old, it also asks GitHub to gather a fresh one.
- **New editions wait for you.** When one arrives, a "New edition · tap to read" bar appears, and the pages change only when you tap it or refresh. The edition you're reading is kept on the device, so a reload brings back the same paper. After 45 minutes away, the app opens on the newest edition.
- **Saved:** the bookmark on any story keeps it in a Saved section, newest first, until you remove it. A saved story's text and picture are stored on the device, so it stays readable offline and after it has left the edition.

## Opinion, Obituaries and the Miscellany

- **Opinion** carries the Guardian's leaders, comment pieces and letters (`tone/editorials`, `tone/comment`, `tone/letters`), always labelled as opinion with the writer's name. They never lead the paper or merge with news reports.
- **Obituaries** carries the Guardian's obituaries in full (`tone/obituaries`), kept for five days.
- **The Miscellany** is a band at the foot of every front page and a page of its own (P500 in Teletext):
  - three quotations: Wikiquote's quote of the day plus two from `pipeline/data/quotes.json`, which works through every quote before repeating
  - the ten most widely covered stories in the edition, and Wikipedia's ten most-read articles
  - on this day: events, births and deaths (Wikipedia)
  - recent deaths (Wikipedia's monthly "Deaths in …" list), alongside the latest obituaries
  - an almanac worked out in the app: day and week number, sunrise and sunset for your weather location, moon phase and the countdown to Christmas
  - kroner exchange rates for EUR, GBP, USD, NOK, SEK, CHF and JPY with a 30-day trend (European Central Bank reference rates via Frankfurter)
  - Wikipedia's picture of the day, featured article and "In the news"

Wikipedia and Wikiquote text is CC BY-SA 4.0 and credited on the page. Any part that can't be fetched is simply left out; the build log prints a "Miscellany:" line showing what arrived.

## Kitchen

The Kitchen section serves three recipes a day from **Mrs Beeton's _Book of Household Management_ (1861)**, public domain via Project Gutenberg, chosen from the ones in season this month. Each recipe gives:

- Ingredients with modern measures alongside the originals (grams/kilograms, millilitres/litres; spoons unchanged)
- Old oven descriptions translated to °C and gas marks
- The method as a numbered cookstrip of illustrated steps
- Her original wording and her natural-history notes

The collection is built once by `tools/parse_beeton.py` into `pipeline/data/beeton.json` (about 990 recipes).

## Comics

The Comics section carries the latest **xkcd** strips with their hover text, licensed CC BY-NC 2.5 by Randall Munroe and reprinted non-commercially with credit. It also carries a **Punch cartoon of the day** from Wikimedia Commons, either public domain or CC BY (the Wellcome Collection scans), with a different year from 1845–1914 each day. Only openly licensed comics are included, because the site is public.

## Scotland

The Scotland section draws on BBC Scotland and STV News (extracted and encrypted), the Guardian's Scotland coverage (full text via the API), and any story from other sources that is clearly about Scotland.

## Longreads

A Longreads section in every format gathers the long pieces: the Guardian's Long Read series (full text via the API), Quanta Magazine and Aeon essays (extracted and encrypted, like BBC), plus any story in the edition that runs 8 minutes or more. Long reads stay in the edition for 10 days rather than 36 hours.

## Fetch latest news

Editions build about every 30 minutes: each run waits 25 minutes and then starts the next, because GitHub’s own scheduler often skips runs on quiet repositories (a three-hourly schedule restarts the chain if it ever breaks). To build one on demand from the app, create a **fine-grained personal access token** (github.com → Settings → Developer settings → Fine-grained tokens) with **Repository access: only `nathbroon/broadsheet`** and **Permissions → Actions: Read and write**. Paste it into Settings → **Fetch latest news**. Tapping the update time at the top then starts a build, shows its progress and loads the new edition, about two minutes later. The token is stored only on that device and is only ever sent to `api.github.com`.

## Reading offline

Settings → **Offline reading** → **Save this edition for offline** stores every story's full text and pictures on the device. With no connection, for example on a flight, Broadsheet opens that saved edition automatically, in any format. A newer edition arriving before you lose signal doesn't replace the saved copy. Save again to refresh it, or remove it to free the space.

## Installing it as an app

- **iPhone / iPad (Safari):** Share → **Add to Home Screen**. It opens full-screen with its own icon and a launch screen sized for every current iPhone and iPad, in light or dark.
- **Mac (Safari 17+):** File → **Add to Dock**. **Chrome / Edge on Mac, Windows or Linux:** the install icon in the address bar, or ⋮ → **Install Broadsheet**. The window's title bar takes the colour of the format you're reading.
- **Android (Chrome):** ⋮ → **Install app**. You get the richer install sheet with preview screenshots, adaptive/themed icons, and long-press shortcuts to Front page, Sections and Settings.

### App assets

Everything in `app/icons`, `app/splash`, `app/screenshots`, `app/favicon.ico` and `app/og-image.png` is generated by `python3 tools/make_assets.py` (needs Playwright with Chromium, Pillow, fontTools and brotli). The icon is a blackletter **B** over a double rule, drawn as a vector from the masthead font. The install previews use an illustrative sample edition with placeholder outlets. Re-run it after a design change; it also rewrites the launch-screen links in `index.html` and the `screenshots` list in the manifest.

## Setup (one-off)

1. Repository **Settings → Pages → Source: GitHub Actions**.
2. **Settings → Secrets and variables → Actions → New repository secret**:
   - `GUARDIAN_API_KEY`: a free developer key from https://open-platform.theguardian.com/access
   - `EXTRACT_KEY`: any long passphrase you choose. Enter the same one in the app's Settings on each device.
3. **Actions → Build edition → Run workflow** builds the first edition straight away.
4. On iPhone or iPad, open the site in Safari, tap **Share → Add to Home Screen**, then enter the passphrase in Settings.

## Notes

- GitHub pauses scheduled workflows in repositories with no commits for 60 days. Any commit, or re-enabling the workflow, restarts it.
- The Guardian developer key is for non-commercial use. Guardian images aren't shown, because the free tier doesn't cover them.
- Reuters and AP have no public feeds; their headlines come via Google News and link out.
- Local test without network: `npm test && npm run serve` (fixture data, passphrase `test`).
