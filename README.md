# Soulseek Wrapped

A year-in-review recap for your [slskd](https://github.com/slskd/slskd) transfer history, built entirely in your browser with nothing uploaded anywhere.

Live at [soulseek-wrapped.nymori.com](https://soulseek-wrapped.nymori.com).

Drop in your slskd `transfers.db` (or a `wrapped-data.json` export) to generate:
- Upload & download totals, share ratio, active days, streak, byte-weighted average speed, and success rate
- Unique-share counting (one per person + file pair, so a repeat-download loop counts once) for headline totals and the timeline, plus a most-repeated-request highlight
- 7x24 activity heatmap (UTC) and auto-bucketed timeline chart
- Top 10 crowd-pleasers (uploads ranked by unique peers) and top 10 largest unique files fetched (downloads)
- Deduplicated top peers by unique files and data, file formats, top folders, and transfer outcomes
- Interactive Wrapped Story slides, compressed `#s=...` share links, and a 9:16 phone-ready PNG share card

## How it works

```
transfers.db  ->  sql.js in your browser  ->  Wrapped recap
                     (SQLite -> WASM)         (static, no backend)

Wrapped recap ->  "Copy share link"       ->  URL with gzipped aggregates in #s=...
              ->  "Download PNG"          ->  2160x3840 phone share card via <canvas>
```

- **slskd-only.** Only slskd keeps a complete, timestamped transfer history. Nicotine+ has no timestamps per transfer and SoulseekQt keeps nothing exportable. The internal data model is a plain transfer list, so another importer can be added later without touching the UI.
- **Client-side only.** The database is parsed with [sql.js](https://github.com/sql-js/sql.js) (SQLite compiled to WebAssembly) entirely in your browser. The file never leaves your machine.
- **Share links carry aggregates, not raw data.** A link holds only the computed stats (totals, top lists, daily counts, 7x24 heatmap, outcomes) gzipped into the URL fragment. No server stores anything. Toggle **Hide peer handles** or **Hide folder paths** before copying a link to mask/omit them.

## Run it locally

```bash
python3 -m http.server --directory web 8000
# open http://localhost:8000, drop in transfers.db (or try the sample data)
```

## Getting your transfers.db

On your slskd host it lives in the slskd data directory:
- Docker: `/app/data/transfers.db` (copy it out with `docker cp`)
- Bare install (Linux/macOS): `~/.local/share/slskd/data/transfers.db`

One catch: a running slskd keeps recent transfers in a WAL sidecar (`transfers.db-wal`), so a copy of the `.db` alone can be slightly stale. The page detects WAL mode from the SQLite header and warns you if it's active. For the freshest data, copy it while slskd is stopped, or checkpoint it first (`PRAGMA wal_checkpoint(TRUNCATE)`).

## Deploy

Deployed on Cloudflare Workers via Git Integration (`wrangler.jsonc`). Every push to `main` runs:

```bash
node scripts/build-worker.js   # embeds web/, robots.txt, and sitemap.xml into worker.js
npx wrangler deploy
```

## Privacy

- Peer handles are other people's Soulseek usernames. The page never uploads anything, and this repo contains only synthetic sample data (`data/` is gitignored).
- Share links are opt-in per click, with **Hide peer handles** and **Hide folder paths** toggles available before sharing.

## Repo layout

- `web/` — static app (`index.html`, `app.js`, and synthetic `sample-wrapped-data.json`)
- `schema/` — JSON Schema for the `wrapped-data.json` contract
- `exporters/slskd/` — optional Python exporter from `transfers.db` to `wrapped-data.json`
- `scripts/` — Worker bundler (`build-worker.js`)
- `docs/` — architecture notes and per-client research
