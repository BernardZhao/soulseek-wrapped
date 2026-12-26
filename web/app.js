// Soulseek Wrapped — client-side app.
// Input is either a slskd transfers.db (parsed in-browser with sql.js, never
// uploaded) or a wrapped-data.json export in the repo's common schema.
// Pure functions (no DOM) are exported for Node testing; DOM init runs only
// when `document` exists.

const STATE_MAP = {
  "Completed, Succeeded": "succeeded",
  "Completed, Errored": "errored",
  "Completed, Rejected": "rejected",
  "Completed, TimedOut": "timed_out",
  "Completed, Aborted": "aborted",
};

function basename(filename) {
  return String(filename || "").replace(/\\/g, "/").replace(/\/$/, "").split("/").pop() || "";
}

function folderOf(filename) {
  const parts = String(filename || "").replace(/\\/g, "/").split("/").filter(Boolean);
  parts.pop(); // the file itself
  return parts.join("/") || "(root)";
}

function extension(filename) {
  const base = basename(filename);
  if (!base.includes(".") || (base.startsWith(".") && base.indexOf(".") === base.lastIndexOf("."))) return "";
  return base.split(".").pop().toLowerCase();
}

// slskd stores '2026-11-15 03:19:20.7677248' (7 fractional digits; JS/SQLite
// date parsing takes at most 6). Treat as UTC and normalise to ISO.
function parseTs(value) {
  if (!value) return null;
  const s = String(value).replace(/(\.\d{6})\d+/, "$1").replace(" ", "T");
  const d = new Date(s.endsWith("Z") || s.includes("+") ? s : s + "Z");
  return isNaN(d) ? String(value) : d.toISOString();
}

function outcomeFrom(stateDescription, state) {
  const desc = String(stateDescription || "");
  if (STATE_MAP[desc]) return STATE_MAP[desc];
  const hay = (desc + " " + String(state || "")).toLowerCase();
  if (hay.includes("succeeded")) return "succeeded";
  if (hay.includes("errored") || hay.includes("error")) return "errored";
  if (hay.includes("rejected")) return "rejected";
  if (hay.includes("timed out") || hay.includes("timeout")) return "timed_out";
  if (hay.includes("aborted")) return "aborted";
  return "other";
}

function directionFrom(v) {
  const s = String(v || "").toLowerCase();
  if (s === "upload") return "upload";
  if (s === "download") return "download";
  return null; // unknown encodings are skipped, not guessed
}

// Convert sql.js query output ({columns, values}) into schema transfers.
function rowsToTransfers(result) {
  if (!result || !result.length) return [];
  const { columns, values } = result[0];
  const idx = (name) => columns.indexOf(name);
  const transfers = [];
  for (const row of values) {
    const direction = directionFrom(row[idx("Direction")]);
    if (!direction) continue;
    const filename = row[idx("Filename")] || "";
    transfers.push({
      direction,
      peer: row[idx("Username")] || "",
      filename: basename(filename),
      folder: folderOf(filename),
      extension: extension(filename),
      size_bytes: row[idx("Size")] || 0,
      bytes_transferred: row[idx("BytesTransferred")] || 0,
      outcome: outcomeFrom(
        idx("StateDescription") >= 0 ? row[idx("StateDescription")] : null,
        idx("State") >= 0 ? row[idx("State")] : null
      ),
      requested_at: parseTs(row[idx("RequestedAt")]),
      started_at: parseTs(idx("StartedAt") >= 0 ? row[idx("StartedAt")] : null),
      ended_at: parseTs(idx("EndedAt") >= 0 ? row[idx("EndedAt")] : null),
      average_speed_bps: idx("AverageSpeed") >= 0 ? row[idx("AverageSpeed")] : null,
    });
  }
  return transfers;
}

// The SQL the app runs against a transfers.db. Column list is trimmed at
// runtime to what the DB actually has (older slskd versions differ).
const ALL_COLUMNS = ["Direction", "Username", "Filename", "Size", "BytesTransferred",
  "State", "StateDescription", "RequestedAt", "StartedAt", "EndedAt", "AverageSpeed"];

function buildTransfersQuery(presentColumns) {
  // Always include the core columns when present; State is only needed
  // when StateDescription is absent (pre-0.23 slskd).
  const wanted = ["Direction", "Username", "Filename", "Size", "BytesTransferred",
    "RequestedAt", "StartedAt", "EndedAt", "AverageSpeed"]
    .filter((c) => presentColumns.includes(c));
  if (presentColumns.includes("StateDescription")) wanted.push("StateDescription");
  else if (presentColumns.includes("State")) wanted.push("State");
  return `SELECT ${wanted.join(", ")} FROM Transfers ORDER BY RequestedAt`;
}

function topBy(list, key, n = 5) {
  const m = new Map();
  for (const t of list) m.set(key(t), (m.get(key(t)) || 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

function topBytesByPeer(list, n = 5) {
  const m = new Map();
  for (const t of list) {
    const v = m.get(t.peer) || { n: 0, b: 0 };
    v.n++; v.b += t.bytes_transferred; m.set(t.peer, v);
  }
  return [...m.entries()].sort((a, b) => b[1].b - a[1].b).slice(0, n);
}

function computeStats(transfers, direction) {
  const all = transfers.filter((t) => t.direction === direction);
  const ok = all.filter((t) => t.outcome === "succeeded");
  // Unique shares: one per (peer, file) pair, first completion wins.
  // A peer re-downloading the same file 900 times is one share, not 900 —
  // the repeat count itself becomes its own stat (mostRepeated below).
  // Raw totals (bytes, outcomes, attempted) stay raw: bandwidth is bandwidth.
  const seen = new Set();
  const uniqueOk = [];
  const pairCounts = new Map();
  for (const t of ok) {
    const key = t.peer + "\n" + t.filename;
    pairCounts.set(key, (pairCounts.get(key) || 0) + 1);
    if (!seen.has(key)) { seen.add(key); uniqueOk.push(t); }
  }
  let mostRepeated = null;
  for (const [key, count] of pairCounts) {
    if (!mostRepeated || count > mostRepeated.count) {
      const [peer, file] = key.split("\n");
      mostRepeated = { peer, file, count };
    }
  }
  if (mostRepeated && mostRepeated.count < 2) mostRepeated = null;
  const bytes = ok.reduce((s, t) => s + t.bytes_transferred, 0);
  const byDay = {};
  for (const t of uniqueOk) {
    const d = (t.requested_at || "").slice(0, 10);
    if (d) byDay[d] = (byDay[d] || 0) + 1;
  }
  const days = Object.keys(byDay).sort();
  const busiest = days.length ? days.reduce((a, b) => (byDay[a] >= byDay[b] ? a : b)) : null;
  const speeds = ok.map((t) => t.average_speed_bps).filter((v) => typeof v === "number" && v > 0);
  const outcomes = {};
  for (const t of all) outcomes[t.outcome] = (outcomes[t.outcome] || 0) + 1;
  // Top files rank by distinct people; raw completions ride along as context.
  const rawFileCounts = new Map();
  for (const t of ok) rawFileCounts.set(t.filename, (rawFileCounts.get(t.filename) || 0) + 1);
  return {
    attempted: all.length,
    succeeded: ok.length,
    unique: uniqueOk.length,
    bytes,
    peers: new Set(ok.map((t) => t.peer)).size,
    topFiles: topBy(uniqueOk, (t) => t.filename).map(([f, people]) => [f, people, rawFileCounts.get(f) || people]),
    topPeersCount: topBy(uniqueOk, (t) => t.peer),
    topPeersBytes: topBytesByPeer(ok),
    fileTypes: topBy(uniqueOk, (t) => t.extension || "(none)", 8),
    topFolders: topBy(uniqueOk, (t) => t.folder),
    byDay,
    busiest,
    busiestCount: busiest ? byDay[busiest] : 0,
    outcomes,
    avgSpeedBps: speeds.length ? speeds.reduce((a, b) => a + b, 0) / speeds.length : null,
    mostRepeated,
  };
}

const fmtGB = (b) => (b / 1e9).toFixed(1) + " GB";
const fmtN = (n) => Number(n).toLocaleString("en-US");
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const maskPeer = (name, anon) => (anon && name.length > 2 ? name.slice(0, 2) + "***" : name);

// ---- Shareable links ----
// A share link carries the *computed stats* (aggregates only), not the raw
// transfer list and never the .db file. That keeps it small enough for a URL
// and means no server ever sees anyone's data: the link is just the page
// plus a compressed blob in the #hash. Peer names are shared exactly as
// displayed (masked when the hide-usernames box is ticked).
function buildSharePayload(data, anonymize) {
  const stamps = data.transfers.map((t) => t.requested_at).filter(Boolean);
  const payload = {
    v: 2,
    source: data.source,
    range: stamps.length ? [stamps[0].slice(0, 10), stamps[stamps.length - 1].slice(0, 10)] : null,
    anonymized: anonymize,
    stats: {},
  };
  for (const direction of ["upload", "download"]) {
    const s = computeStats(data.transfers, direction);
    payload.stats[direction] = {
      attempted: s.attempted,
      succeeded: s.succeeded,
      unique: s.unique,
      bytes: s.bytes,
      peers: s.peers,
      busiest: s.busiest,
      busiestCount: s.busiestCount,
      avgSpeedBps: s.avgSpeedBps ? Math.round(s.avgSpeedBps) : null,
      outcomes: s.outcomes,
      topFiles: s.topFiles,
      topPeersCount: s.topPeersCount.map(([k, v]) => [maskPeer(k, anonymize), v]),
      topPeersBytes: s.topPeersBytes.map(([k, v]) => [maskPeer(k, anonymize), v.b]),
      fileTypes: s.fileTypes,
      topFolders: s.topFolders,
      byDay: s.byDay,
      mostRepeated: s.mostRepeated
        ? { peer: maskPeer(s.mostRepeated.peer, anonymize), file: s.mostRepeated.file, count: s.mostRepeated.count }
        : null,
    };
  }
  return payload;
}

function b64urlEncode(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function gzip(bytes) {
  if (typeof CompressionStream === "undefined") return null;
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gunzip(bytes) {
  if (typeof DecompressionStream === "undefined") return null;
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Encoded form is "g." + base64url(gzip(json)) when compression is
// available, else "p." + base64url(json).
async function encodeShare(payload) {
  const json = new TextEncoder().encode(JSON.stringify(payload));
  const gz = await gzip(json);
  if (gz) return "g." + b64urlEncode(gz);
  return "p." + b64urlEncode(json);
}

async function decodeShare(encoded) {
  if (encoded.startsWith("g.")) {
    const raw = await gunzip(b64urlDecode(encoded.slice(2)));
    if (!raw) throw new Error("this browser can't decompress a share link");
    return JSON.parse(new TextDecoder().decode(raw));
  }
  if (encoded.startsWith("p.")) return JSON.parse(new TextDecoder().decode(b64urlDecode(encoded.slice(2))));
  throw new Error("unrecognized share link");
}

// Render a shared payload: reuse the normal renderer by expanding the
// aggregates back into the shape render() expects.
function payloadToView(payload) {
  return {
    shared: true,
    source: payload.source || { client: "slskd", username: "shared Wrapped" },
    range: payload.range,
    stats: payload.stats,
  };
}

// ---- DOM rendering (browser only) ----
let DATA = null, dir = "upload", anon = false, SHARED_PAYLOAD = null;

const OUTCOME_COLORS = { succeeded: "#2fbf71", errored: "#e5484d", timed_out: "#f5a623", rejected: "#9ca3af", aborted: "#6b7280", other: "#a78bfa" };
const fmtSpeed = (bps) => (bps ? (bps / 1e6).toFixed(2) + " MB/s" : "—");
const shortDate = (iso) => (iso || "").slice(5).replace("-", "/");

function showView(view) {
  document.getElementById("upload-view").hidden = view !== "upload";
  document.getElementById("recap-view").hidden = view !== "recap";
}

function viewMeta() {
  if (DATA.shared) {
    return {
      username: DATA.source?.username || "someone's library",
      range: DATA.range,
      total: (DATA.stats.upload.attempted || 0) + (DATA.stats.download.attempted || 0),
    };
  }
  const stamps = DATA.transfers.map((t) => t.requested_at).filter(Boolean);
  return {
    username: DATA.source?.username || "your library",
    range: stamps.length ? [stamps[0].slice(0, 10), stamps[stamps.length - 1].slice(0, 10)] : null,
    total: DATA.transfers.length,
  };
}

function renderHero() {
  const m = viewMeta();
  document.getElementById("hero-sub").textContent = m.username;
  document.getElementById("hero-meta").textContent =
    (m.range ? `${m.range[0]} → ${m.range[1]} · ` : "") + `${fmtN(m.total)} transfers · slskd`;
}

function hbars(title, entries, fmt, note) {
  if (!entries.length) return "";
  const max = Math.max(...entries.map(([, v]) => v));
  return `<div class="panel"><h3>${title}</h3>${entries.map((entry, i) => {
    const [k, v] = entry;
    return `
    <div class="hbar-row">
      <span class="lbl"><span class="rank">${i + 1}.</span>${esc(k)}</span>
      <span class="val">${fmt(v, entry)}${note && note(v, entry) ? ` · ${note(v, entry)}` : ""}</span>
      <span class="hbar"><i style="width:${max ? (v / max) * 100 : 0}%"></i></span>
    </div>`;
  }).join("")}</div>`;
}

function render() {
  if (!DATA) return;
  // A shared link carries precomputed stats; a local file is computed here.
  const s = DATA.shared ? DATA.stats[dir] : computeStats(DATA.transfers, dir);
  const peersBytes = s.topPeersBytes.map(([k, v]) => [k, typeof v === "number" ? v : v.b]);
  const days = Object.keys(s.byDay).sort();
  const maxDay = Math.max(0, ...Object.values(s.byDay));
  // v2 stats dedupe per (peer, file): headline counts are unique shares.
  // Older share links carry raw counts only and keep the old labels.
  const uniq = s.unique != null;
  const totalOk = (uniq ? s.unique : s.succeeded) || 1;
  const outcomeEntries = Object.entries(s.outcomes).sort((a, b) => b[1] - a[1]);
  const outcomeTotal = outcomeEntries.reduce((a, [, v]) => a + v, 0) || 1;
  const label = dir === "upload" ? "Uploads" : "Downloads";
  // Axis labels: at most ~8, evenly spaced, so they never collide or clip
  // no matter how many days the history spans.
  const labelStep = Math.max(1, Math.ceil(days.length / 8));
  const isLabeled = (i) => i % labelStep === 0 ||
    (i === days.length - 1 && i % labelStep >= Math.ceil(labelStep / 2));
  // Bar gap shrinks as history grows so hundreds of days still fit.
  const chartGap = days.length <= 60 ? 4 : days.length <= 120 ? 2 : days.length <= 240 ? 1 : 0;
  const mr = s.mostRepeated;
  const repeatPanel = mr ? `
    <div class="panel"><h3>${dir === "upload" ? "Most repeated request" : "Most repeated fetch"}</h3>
      <p style="margin:0">${dir === "upload"
        ? `<b>${esc(maskPeer(mr.peer, anon))}</b> downloaded <b>${esc(mr.file)}</b> ${fmtN(mr.count)} times`
        : `You fetched <b>${esc(mr.file)}</b> from <b>${esc(maskPeer(mr.peer, anon))}</b> ${fmtN(mr.count)} times`}</p>
    </div>` : "";
  document.getElementById("recap").innerHTML = `
    <div class="cards">
      <div class="card"><div class="n">${fmtN(uniq ? s.unique : s.succeeded)}</div><div class="l">${uniq ? (dir === "upload" ? "unique shares" : "unique downloads") : `completed ${dir}s`}</div></div>
      <div class="card"><div class="n">${fmtGB(s.bytes)}</div><div class="l">transferred</div></div>
      <div class="card"><div class="n">${fmtN(s.peers)}</div><div class="l">unique peers</div></div>
      <div class="card"><div class="n">${s.busiest ? shortDate(s.busiest) : "—"}</div><div class="l">busiest day (${fmtN(s.busiestCount)}${uniq ? " unique" : ` ${dir}s`})</div></div>
      <div class="card"><div class="n">${fmtSpeed(s.avgSpeedBps)}</div><div class="l">average speed</div></div>
    </div>
    <div class="panel"><h3>Daily ${label.toLowerCase()} — your busiest stretch</h3>
      <div class="bar-chart" style="gap:${chartGap}px">${days.map((d) => `
        <div class="col${d === s.busiest ? " hot" : ""}" title="${d}: ${s.byDay[d]}">
          <i style="height:${maxDay ? Math.max(2, (s.byDay[d] / maxDay) * 100) : 0}%"></i>
        </div>`).join("")}</div>
      <div class="bar-axis" style="gap:${chartGap}px">${days.map((d, i) => `
        <div class="tick${isLabeled(i) ? " labeled" : ""}"><span>${shortDate(d)}</span></div>`).join("")}</div>
    </div>
    ${hbars(dir === "upload" ? "Most requested from you" : "Most fetched by you", s.topFiles,
      uniq ? (v) => fmtN(v) + (v === 1 ? " person" : " people") : (v) => fmtN(v) + "×",
      uniq ? (v, entry) => (entry[2] > v ? fmtN(entry[2]) + "× total" : "") : null)}
    ${repeatPanel}
    <div class="duo">
      ${hbars(uniq ? "Top peers by files" : "Top peers by count", s.topPeersCount.map(([k, v]) => [maskPeer(k, anon), v]),
        uniq ? (v) => fmtN(v) + (v === 1 ? " file" : " files") : (v) => fmtN(v) + "×")}
      ${hbars("Top peers by bytes", peersBytes.map(([k, b]) => [maskPeer(k, anon), b]), (v) => fmtGB(v))}
    </div>
    ${hbars("File types", s.fileTypes, (v) => fmtN(v), (v) => Math.round((v / totalOk) * 100) + "%")}
    ${hbars("Top folders", s.topFolders, (v) => fmtN(v))}
    <div class="panel"><h3>Outcomes — ${fmtN(s.attempted)} attempted</h3>
      <div class="seg">${outcomeEntries.map(([k, v]) => `<i title="${k}: ${v}" style="width:${(v / outcomeTotal) * 100}%;background:${OUTCOME_COLORS[k] || "#a78bfa"}"></i>`).join("")}</div>
      <div class="legend">${outcomeEntries.map(([k, v]) => `<span><b style="background:${OUTCOME_COLORS[k] || "#a78bfa"}"></b>${k} ${fmtN(v)}</span>`).join("")}</div>
    </div>`;
}

function enteredUsername() {
  const el = typeof document !== "undefined" ? document.getElementById("username") : null;
  return el ? el.value.trim() : "";
}

function showData(data, sourceLabel, note) {
  DATA = data;
  SHARED_PAYLOAD = null;
  // The username box, when filled in, names the Wrapped — it is the user's
  // own handle, so it is shown as-is and carried into share links.
  const name = enteredUsername();
  data.source = data.source || { client: "slskd" };
  if (name) data.source.username = name;
  else if (!data.source.username) data.source.username = "your library";
  const stamps = data.transfers.map((t) => t.requested_at).filter(Boolean);
  const range = stamps.length ? `${stamps[0].slice(0, 10)} → ${stamps[stamps.length - 1].slice(0, 10)}` : "no dated transfers";
  document.getElementById("status").innerHTML =
    `<span class="ok">Loaded ${fmtN(data.transfers.length)} transfers</span> — ${esc(sourceLabel)} · ${esc(range)}.${note ? ` <span class="warn">${esc(note)}</span>` : ""}`;
  document.getElementById("err").textContent = "";
  renderHero();
  showView("recap");
  render();
}

async function loadDbFile(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  // SQLite header bytes 18-19: file format write version, 2 = WAL mode.
  const walMode = buf.length > 19 && buf[18] === 0 && buf[19] === 2;
  const SQL = await initSqlJs({ locateFile: (f) => `https://cdn.jsdelivr.net/npm/sql.js@1.14.0/dist/${f}` });
  let db;
  try {
    db = new SQL.Database(buf);
  } catch (e) {
    throw new Error("couldn't open this as a SQLite database — is it really transfers.db?");
  }
  const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='Transfers'");
  if (!tables.length || !tables[0].values.length) throw new Error("no Transfers table in this database — is it from slskd?");
  const cols = db.exec("PRAGMA table_info(Transfers)")[0].values.map((r) => r[1]);
  const sql = buildTransfersQuery(cols);
  const result = db.exec(sql);
  const transfers = rowsToTransfers(result);
  db.close();
  showData(
    { schema_version: 1, source: { client: "slskd", username: "your library" }, transfers },
    `slskd transfers.db (${file.name})`,
    walMode ? "WAL mode: recent transfers may live in transfers.db-wal and be missing here — copy while slskd is stopped, or checkpoint first, for the freshest data." : ""
  );
}

async function loadJsonFile(file) {
  const data = JSON.parse(await file.text());
  if (!Array.isArray(data.transfers)) throw new Error("that JSON has no transfers array — expected a wrapped-data.json export.");
  showData(data, `wrapped-data.json (${file.name})`, "");
}

function showShared(payload) {
  SHARED_PAYLOAD = payload;
  DATA = payloadToView(payload);
  renderHero();
  showView("recap");
  render();
}

function fail(msg) {
  document.getElementById("err").textContent = msg;
  document.getElementById("status").textContent = "";
}

if (typeof document !== "undefined") {
  document.getElementById("dbfile").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    document.getElementById("status").textContent = "Parsing… (in your browser, nothing is uploaded)";
    try {
      if (/\.json$/i.test(file.name)) await loadJsonFile(file);
      else await loadDbFile(file);
    } catch (err) { fail(String(err.message || err)); }
  });
  document.getElementById("sample").addEventListener("click", async () => {
    try {
      const r = await fetch("sample-wrapped-data.json");
      if (!r.ok) throw new Error("sample data not found");
      showData(await r.json(), "sample data (synthetic)", "");
    } catch (err) { fail(String(err.message || err)); }
  });
  document.getElementById("back").addEventListener("click", () => {
    DATA = null; SHARED_PAYLOAD = null;
    document.getElementById("dbfile").value = "";
    document.getElementById("status").textContent = "";
    document.getElementById("err").textContent = "";
    document.getElementById("share-status").textContent = "";
    history.replaceState(null, "", location.pathname);
    showView("upload");
  });
  document.getElementById("anon").addEventListener("change", (e) => { anon = e.target.checked; render(); });
  document.getElementById("tab-up").addEventListener("click", () => { dir = "upload"; tab(); });
  document.getElementById("tab-down").addEventListener("click", () => { dir = "download"; tab(); });
  document.getElementById("share").addEventListener("click", async () => {
    const status = document.getElementById("share-status");
    try {
      if (!DATA) { status.textContent = "Load a database or sample data first."; return; }
      const payload = SHARED_PAYLOAD || buildSharePayload(DATA, anon);
      const encoded = await encodeShare(payload);
      const url = location.origin + location.pathname + "#s=" + encoded;
      // Put the link in the address bar too, so it stays copyable even
      // when clipboard access is blocked (e.g. headless/automated browsers).
      history.replaceState(null, "", "#s=" + encoded);
      await navigator.clipboard.writeText(url);
      status.textContent = `Share link copied (${(url.length / 1024).toFixed(1)} KB — stats only, no raw data, nothing uploaded).`;
    } catch (err) {
      status.textContent = "Couldn't copy the link: " + (err.message || err) + " — you can copy the URL from the address bar after sharing.";
    }
  });
  // Open a shared link: #s=<compressed stats>
  if (location.hash.startsWith("#s=")) {
    (async () => {
      try {
        showShared(await decodeShare(location.hash.slice(3)));
      } catch (err) { fail("Couldn't open this share link: " + (err.message || err)); }
    })();
  }
  // Same, when a share link is pasted into a tab where the site is already
  // loaded (a fresh tab hits the block above; this covers the rest).
  window.addEventListener("hashchange", () => {
    if (location.hash.startsWith("#s=")) {
      (async () => {
        try {
          showShared(await decodeShare(location.hash.slice(3)));
        } catch (err) { fail("Couldn't open this share link: " + (err.message || err)); }
      })();
    }
  });
  function tab() {
    document.getElementById("tab-up").classList.toggle("on", dir === "upload");
    document.getElementById("tab-down").classList.toggle("on", dir === "download");
    render();
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { basename, folderOf, extension, parseTs, outcomeFrom, directionFrom, rowsToTransfers, buildTransfersQuery, computeStats, buildSharePayload, encodeShare, decodeShare };
}
