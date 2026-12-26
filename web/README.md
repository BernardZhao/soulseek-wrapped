# web/

Static web app: vanilla HTML, CSS, and JS with zero build dependencies. `sql.js` loads from jsDelivr with an SRI integrity hash.

- `index.html` — layout, styles, upload dropzone, recap view, and Story Mode modal
- `app.js` — SQLite parsing (`sql.js`), stats aggregation, rendering, share-link encode/decode, and PNG card export
- `sample-wrapped-data.json` — synthetic sample data for "Try with sample data"

Run locally: `python3 -m http.server --directory web 8000`
