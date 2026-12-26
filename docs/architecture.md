# Architecture

## Design decisions

- **Static web app, slskd-only.** The user drops `transfers.db` into the page; `sql.js` (SQLite compiled to WebAssembly, MIT) parses it locally in the browser. No backend, no upload, no accounts, no storage.
- **Share links carry aggregates in the URL hash.** `buildSharePayload` keeps only computed stats (totals, top-10 files, top-5 peers/folders, file formats, daily counts, 7x24 heatmap, outcomes) per direction, gzips the JSON with `CompressionStream`, and base64url-encodes it after a `g.` prefix. `decodeShare` sanitizes all fields on load.
- **Deduplicated leaderboards.** Looping Soulseek clients can re-download the same file dozens of times, so uploads rank top files by unique peers, downloads rank top files by largest unique file size, and top peers deduplicate `(peer, filename)` pairs.
- **File-type agnostic.** No artist/title/genre parsing. Extension (from the *last* dot) and folder path are the only content classifications.
- **Read-only, tolerant parsing.** The app selects only columns present in the DB (`PRAGMA table_info`), uses `StateDescription` when present and falls back to `State` otherwise, and skips rows with unrecognized directions.
- **WAL staleness warning.** A running slskd keeps recent transfers in `transfers.db-wal`, which `sql.js` cannot apply when only the main `.db` file is loaded. The app checks SQLite header bytes 18–19 (`=== 2`) and displays a warning banner in the recap view when WAL mode is detected.

## Verified data source: slskd 0.26.2

Schema verified against a live slskd 0.26.2 `transfers.db`:

- Table `Transfers`.
- Columns: `Direction` (`'Upload'`/`'Download'`), `Username`, `Filename` (backslash path), `Size`, `BytesTransferred`, `State`, `StateDescription`, `RequestedAt`, `StartedAt`, `EndedAt`, `AverageSpeed`, `Attempts`, `Removed`.
- `Removed` flag: rows pruned from the UI are flagged removed but remain in the DB, so transfer history is retained.
- `Batches` table is empty for standalone transfers; transfers are self-contained.

## Other clients

Headline: **only slskd keeps a complete, timestamped history.** The transfer-list model stays generic so another importer can be added later.

- **Nicotine+ (3.3.x)** — `downloads.json` / `uploads.json`, no timestamp, no bytes-transferred, no speed per transfer. Cumulative-until-cleared.
- **SoulseekQt (official, closed source)** — no documented history file; transfers tab is session-scoped.
- **Museek+, Seeker, slsk-reborn, Soulseek.NET** — live-state or resume caches only, or libraries with no storage.

## Prior art

`arairon/slskd-stats` (Python) is not reused: its output is aggregate-only with no timestamps, and no license was visible. Its WAL-sidecar awareness informed the staleness warning.
