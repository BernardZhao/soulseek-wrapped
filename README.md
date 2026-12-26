# Soulseek Wrapped

A year-in-review style page for your slskd activity — built from your own
transfer history, in your browser, with nothing uploaded anywhere.

Drop in your slskd `transfers.db` and it builds the page: totals, top files,
top peers, file types, top folders, busiest days. Then **Copy share link**
gives you a link to send to others — the stats travel inside the link
itself, compressed into the URL, so there's still no server involved.

Counting is unique per person: a file counts once per peer who completed it,
so one client re-downloading the same track 900 times is one share, not 900.
The repeat count gets its own "most repeated request" stat instead. Raw
numbers (bytes transferred, attempted/outcome breakdown) stay raw.

## How it works

```
transfers.db  →  sql.js in your browser  →  Wrapped page
                     (SQLite → WASM)         (static, no backend)

Wrapped page  →  "Copy share link"  →  link with gzipped stats in the #hash
```

- **slskd-only in v1.** Only slskd keeps a complete, timestamped transfer
  history. Nicotine+ has no timestamps per transfer and SoulseekQt keeps
  nothing exportable, so a multi-client version would only ever do a subset
  of the stats. The internal data model is still a plain transfer list, so
  another importer could be added later without touching the page.
- **Client-side only.** The database is parsed with
  [sql.js](https://github.com/sql-js/sql.js) (SQLite compiled to
  WebAssembly) entirely in your browser. The file never leaves your machine.
- **Share links carry aggregates, not raw data.** A link holds the computed
  stats (top lists, totals, daily counts) gzipped into the URL fragment —
  on real data that came to ~1.9 KB total. No transfer list, no filenames
  beyond the top lists, no server storing anything. Peer names in a link
  are shared exactly as displayed; tick "Hide peer usernames" first to
  mask them.

## Run it locally

```bash
python3 -m http.server --directory web 8000
# open http://localhost:8000, drop in transfers.db (or try the sample data)
```

Node test: verified with a throwaway Node harness (not in the repo) that
parses a real `transfers.db` copy through the page's own code — 786
uploads / 1,471 downloads, top file and top peer all matching the Python
exporter — plus a share-link encode/decode round-trip (1,868-char URL on
real data).

## Getting your transfers.db

On your slskd host it's in the slskd data directory — in Docker,
`/app/data/transfers.db` (copy it out with `docker cp`). One catch: a
running slskd keeps recent transfers in a WAL sidecar
(`transfers.db-wal`), so a copy of the `.db` alone can be slightly stale.
The page warns you if the file is in WAL mode; for the freshest data,
copy it while slskd is stopped, or checkpoint it first.

## Deploy

Live at [soulseek-wrapped.nymori.com](https://soulseek-wrapped.nymori.com) — a
Cloudflare Worker (`worker.js`, service-worker syntax) serving the files in
`web/` inline, with a route on the nymori.com zone. Regenerate and re-upload
after changing `web/`:

```bash
node scripts/build-worker.js   # regenerates worker.js from web/
# then upload worker.js as a raw application/javascript body to the
# soulseek-wrapped Worker (PUT /accounts/{id}/workers/scripts/soulseek-wrapped)
```

Why a Worker and not Pages: the Cloudflare MCP connector can't complete a
Pages Direct Upload — the asset-store endpoints require a short-lived JWT
that the connector's sandbox can't present (403 on check-missing/upload),
and its multipart uploads get re-serialized, so a Pages deployment ends up
with a manifest but no file contents (verified: stage "success", every path
404). The Worker path uploads as one raw JS body and serves byte-identical
files. A wrangler-based Pages deploy from a machine with a real API token
would also work; the repo keeps `wrangler.jsonc` for that.

## Privacy

- Real usernames are other people's handles. The page never uploads
  anything, and the repo contains only synthetic sample data — never commit
  a real `transfers.db` or `wrapped-data.json` (`data/` is gitignored).
- Share links are opt-in per click, and the hide-usernames toggle masks
  peer names before a link is built.

## Repo layout

- `web/` — the product: `index.html` + `app.js` (sql.js from CDN) +
  synthetic `sample-wrapped-data.json`
- `schema/` — the `wrapped-data.json` contract (accepted as an alternate
  input to the page, and the exporter's output)
- `exporters/slskd/` — dev tool: Python exporter from `transfers.db` to
  `wrapped-data.json`, used for validation/automation, not the product path
- `docs/` — architecture notes and per-client research

## Decisions

- **Not reusing arairon/slskd-stats.** Its output is aggregate-only with
  no timestamps, so it can't power the time-based stats, and it has no
  visible license. Its WAL-sidecar awareness informed the stale-data
  warning instead. It remains a useful validation oracle for totals.
