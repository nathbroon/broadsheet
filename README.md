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

- Eight formats, chosen in Settings, each with day and night modes: **Victorian**, **Art Deco**, **Teletext** (jump to stories by page number), **Wire printout**, **Sunday magazine**, **Briefing**, **Signal** and **River**.
- Front-page weather from [Open-Meteo](https://open-meteo.com) (no key needed). It defaults to Aarhus, and you can pick a town or use your location in Settings.
- Articles have a reading-progress bar, quick text-size buttons, the story's lead picture, and an "Up next" suggestion. Tap the update time in the header to check for a newer edition.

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
