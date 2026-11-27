# web/

The product: a static page. Vanilla JS, no build step. sql.js loads from
the jsDelivr CDN (it is ~1.5 MB of WASM; vendoring it would break the
GitHub snapshot push, which only accepts UTF-8 text).

- `index.html` — file picker, tabs, share button, help
- `app.js` — DB parsing (sql.js), stats, rendering, share-link
  encode/decode. Pure functions are exported for the Node test.
- `sample-wrapped-data.json` — synthetic sample data for the "Try with
  sample data" button. Never put a real export here.

Run locally: `python3 -m http.server --directory web 8000`

Deploy: static site, target `soulseek-wrapped.nymori.com` (Cloudflare).
