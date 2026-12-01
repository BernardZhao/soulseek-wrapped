# Architecture

## Design decisions

- **The product is a static web app, slskd-only in v1.** The user drops
  `transfers.db` into the page; sql.js (SQLite → WebAssembly, MIT) parses
  it in the browser; the page renders the stats. No backend, no upload,
  no accounts, no storage.
- **Share links carry aggregates in the URL hash.** `buildSharePayload`
  keeps only computed stats (totals, top-5 lists, file types, folders,
  daily counts, outcomes) per direction, gzips the JSON with
  `CompressionStream`, base64url-encodes it after a `g.` prefix, and the
  page renders from `#s=...` on load. No server ever sees the data, and a
  link can be re-shared as-is.
- **File-type agnostic.** No artist/title/genre parsing. Extension (from
  the *last* dot) and folder path are the only content classifications.
- **Read-only, tolerant parsing.** The app selects only the columns the
  DB actually has (`PRAGMA table_info`), uses `StateDescription` when
  present and falls back to `State` otherwise, and skips rows whose
  direction it doesn't recognise instead of guessing.
- **WAL staleness is warned about, not hidden.** A running slskd keeps
  recent transfers in `transfers.db-wal`, which sql.js cannot apply (it
  loads the main file only). The app reads header bytes 18–19 to detect
  WAL mode and tells the user the data may be slightly stale, with how to
  get a fresh copy.

## Verified data source: slskd 0.26.2

Schema verified against a live slskd 0.26.2 `transfers.db`:

- Table `Transfers`.
- Columns: Direction (TEXT 'Upload'/'Download'), Username, Filename
  (backslash path), Size, BytesTransferred, State, StateDescription,
  RequestedAt, StartedAt, EndedAt, AverageSpeed, Attempts, Removed.
- `Removed` flag: rows pruned from the UI are flagged removed but remain
  in the DB, so transfer history is retained.
- `Batches` table is empty for standalone transfers; transfers are
  self-contained.
- No genre/artist/geo anywhere. Don't promise those stats.

## Other clients (researched 2026-11-27)

Headline: **only slskd keeps a complete, timestamped history.** That is
why v1 is slskd-only; the transfer-list model stays generic so another
importer can be added later.

- **Nicotine+ (3.3.x)** — `downloads.json` / `uploads.json`, no timestamp,
  no bytes-transferred, no speed per transfer. Cumulative-until-cleared.
- **SoulseekQt (official, closed source)** — no documented history file;
  transfers tab is session-scoped. Not a v1 source.
- **Museek+, Seeker, slsk-reborn, Soulseek.NET** — live-state or resume
  caches only, or libraries with no storage.

## Prior art decision

arairon/slskd-stats (Python, parses `transfers.db` to totals/top
users/files/folders/formats/errors as text/JSON) is **not reused**: its
output is aggregate-only with no timestamps, and no license was visible.
Its WAL-sidecar awareness informed the staleness warning. It remains a
validation oracle for totals.
