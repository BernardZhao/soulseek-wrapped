// Soulseek Wrapped, client-side app.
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

const DOW_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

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
// date parsing takes at most 6). Treat naive timestamps as UTC and normalise to ISO.
function parseTs(value) {
  if (!value) return null;
  const s = String(value).trim().replace(/(\.\d{6})\d+/, "$1").replace(" ", "T");
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s);
  const d = new Date(hasTz ? s : s + "Z");
  return isNaN(d) ? String(value) : d.toISOString();
}

function outcomeFrom(stateDescription, state) {
  const desc = String(stateDescription || "");
  if (STATE_MAP[desc]) return STATE_MAP[desc];
  const hay = (desc + " " + String(state || "")).toLowerCase();
  if (hay.includes("succeeded")) return "succeeded";
  if (hay.includes("errored") || hay.includes("error")) return "errored";
  if (hay.includes("rejected")) return "rejected";
  if (hay.includes("timed out") || hay.includes("timedout") || hay.includes("timeout")) return "timed_out";
  if (hay.includes("aborted")) return "aborted";
  return "other";
}

function directionFrom(v) {
  const s = String(v || "").toLowerCase();
  if (s === "upload") return "upload";
  if (s === "download") return "download";
  return null; // unknown encodings are skipped, not guessed
}

// SQLite header bytes 18-19: file format write/read version (1 = legacy, 2 = WAL).
function isWalMode(buf) {
  return Boolean(buf && buf.length > 19 && (buf[18] === 2 || buf[19] === 2));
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
      size_bytes: Number(row[idx("Size")]) || 0,
      bytes_transferred: Number(row[idx("BytesTransferred")]) || 0,
      outcome: outcomeFrom(
        idx("StateDescription") >= 0 ? row[idx("StateDescription")] : null,
        idx("State") >= 0 ? row[idx("State")] : null
      ),
      requested_at: parseTs(idx("RequestedAt") >= 0 ? row[idx("RequestedAt")] : null),
      started_at: parseTs(idx("StartedAt") >= 0 ? row[idx("StartedAt")] : null),
      ended_at: parseTs(idx("EndedAt") >= 0 ? row[idx("EndedAt")] : null),
      average_speed_bps: idx("AverageSpeed") >= 0 ? row[idx("AverageSpeed")] : null,
    });
  }
  return transfers;
}

function buildTransfersQuery(presentColumns) {
  // Always include the core columns when present; State is only needed
  // when StateDescription is absent (pre-0.23 slskd).
  const wanted = ["Direction", "Username", "Filename", "Size", "BytesTransferred",
    "RequestedAt", "StartedAt", "EndedAt", "AverageSpeed"]
    .filter((c) => presentColumns.includes(c));
  if (presentColumns.includes("StateDescription")) wanted.push("StateDescription");
  else if (presentColumns.includes("State")) wanted.push("State");
  const order = presentColumns.includes("RequestedAt") ? " ORDER BY RequestedAt" : "";
  return `SELECT ${wanted.join(", ")} FROM Transfers${order}`;
}

function topBy(list, key, n = 5) {
  const m = new Map();
  for (const t of list) {
    const k = key(t);
    if (k === null || k === undefined || k === "") continue;
    m.set(k, (m.get(k) || 0) + 1);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

function topFilesByUniquePeers(list, n = 5) {
  const m = new Map();
  for (const t of list) {
    if (!t.filename) continue;
    let peers = m.get(t.filename);
    if (!peers) { peers = new Set(); m.set(t.filename, peers); }
    peers.add(t.peer || "");
  }
  return [...m.entries()].map(([k, peers]) => [k, peers.size]).sort((a, b) => b[1] - a[1]).slice(0, n);
}

function topLargestUniqueFiles(list, n = 10) {
  const m = new Map();
  for (const t of list) {
    if (!t.filename) continue;
    const b = Number(t.bytes_transferred) || Number(t.size_bytes) || 0;
    if (b <= 0) continue;
    if (!m.has(t.filename) || b > m.get(t.filename)) m.set(t.filename, b);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

function dedupByPeerFile(list) {
  const m = new Map();
  for (const t of list) {
    if (!t.peer) continue;
    const key = t.peer + "\0" + (t.filename || "");
    const b = Number(t.bytes_transferred) || 0;
    const prev = m.get(key);
    if (!prev || b > prev.bytes_transferred) m.set(key, { peer: t.peer, filename: t.filename || "", bytes_transferred: b });
  }
  return [...m.values()];
}

function topBytesByPeer(list, n = 5) {
  const m = new Map();
  for (const t of list) {
    if (!t.peer) continue;
    const v = m.get(t.peer) || { n: 0, b: 0 };
    v.n++; v.b += Number(t.bytes_transferred) || 0; m.set(t.peer, v);
  }
  return [...m.entries()].sort((a, b) => b[1].b - a[1].b).slice(0, n);
}

function dateRangeOf(transfers) {
  let min = null, max = null;
  for (const t of transfers) {
    const d = (t.requested_at || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    if (!min || d < min) min = d;
    if (!max || d > max) max = d;
  }
  return min && max ? [min, max] : null;
}

function yearsOf(transfers) {
  const s = new Set();
  for (const t of transfers) {
    const y = (t.requested_at || "").slice(0, 4);
    if (/^\d{4}$/.test(y)) s.add(y);
  }
  return [...s].sort().reverse();
}

function computeStreak(days) {
  if (!days.length) return 0;
  let best = 1, cur = 1;
  for (let i = 1; i < days.length; i++) {
    const prev = Date.parse(days[i - 1] + "T00:00:00Z");
    const next = Date.parse(days[i] + "T00:00:00Z");
    if (Math.round((next - prev) / 86400000) === 1) {
      cur++;
      if (cur > best) best = cur;
    } else {
      cur = 1;
    }
  }
  return best;
}

function computeOverall(transfers) {
  const upOk = transfers.filter((t) => t.direction === "upload" && t.outcome === "succeeded");
  const downOk = transfers.filter((t) => t.direction === "download" && t.outcome === "succeeded");
  const uploadBytes = upOk.reduce((s, t) => s + (Number(t.bytes_transferred) || 0), 0);
  const downloadBytes = downOk.reduce((s, t) => s + (Number(t.bytes_transferred) || 0), 0);
  const shareRatio = downloadBytes > 0 ? uploadBytes / downloadBytes : (uploadBytes > 0 ? Infinity : null);

  const upPeers = new Set(upOk.map((t) => t.peer).filter(Boolean));
  const downPeers = new Set(downOk.map((t) => t.peer).filter(Boolean));
  const mutualPeers = [...upPeers].filter((p) => downPeers.has(p)).sort();

  const daySet = new Set();
  for (const t of transfers) {
    if (t.outcome !== "succeeded") continue;
    const d = (t.requested_at || "").slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) daySet.add(d);
  }
  const activeDaysList = [...daySet].sort();
  return {
    uploadBytes,
    downloadBytes,
    shareRatio: shareRatio === Infinity ? null : shareRatio,
    uploadOnly: downloadBytes === 0 && uploadBytes > 0,
    mutualPeersCount: mutualPeers.length,
    mutualPeers: mutualPeers.slice(0, 5),
    activeDays: activeDaysList.length,
    longestStreak: computeStreak(activeDaysList),
  };
}

function computeStats(transfers, direction) {
  const all = transfers.filter((t) => t.direction === direction);
  const ok = all.filter((t) => t.outcome === "succeeded");
  const bytes = ok.reduce((s, t) => s + (Number(t.bytes_transferred) || 0), 0);

  // Unique shares: one per (peer, file) pair, first completion wins. A peer
  // re-downloading the same file 900 times is one share, not 900 — the
  // repeat count itself becomes its own stat (mostRepeated). Headline
  // counts, the daily timeline, and format/folder rankings use unique
  // shares; raw totals (bytes, outcomes, heatmap) stay raw.
  const seenPairs = new Set();
  const pairCounts = new Map();
  const uniqueOk = [];
  for (const t of ok) {
    const key = (t.peer || "") + "\0" + (t.filename || "");
    pairCounts.set(key, (pairCounts.get(key) || 0) + 1);
    if (!seenPairs.has(key)) { seenPairs.add(key); uniqueOk.push(t); }
  }
  let mostRepeated = null;
  for (const [key, count] of pairCounts) {
    if (!mostRepeated || count > mostRepeated.count) {
      const [peer, file] = key.split("\0");
      mostRepeated = { peer, file, count };
    }
  }
  if (mostRepeated && mostRepeated.count < 2) mostRepeated = null;

  const byDay = {};
  for (const t of uniqueOk) {
    const d = (t.requested_at || "").slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) byDay[d] = (byDay[d] || 0) + 1;
  }
  const byHour = new Array(24).fill(0);
  const byDow = new Array(7).fill(0);
  const byDowHour = new Array(168).fill(0);
  const rawDaySet = new Set();
  for (const t of ok) {
    const ts = t.requested_at || "";
    const d = ts.slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) rawDaySet.add(d);
    const dt = ts ? new Date(ts) : null;
    if (dt && !isNaN(dt)) {
      const h = dt.getUTCHours();
      const dow = (dt.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
      byHour[h]++;
      byDow[dow]++;
      byDowHour[dow * 24 + h]++;
    }
  }
  const days = Object.keys(byDay).sort();
  const rawDays = [...rawDaySet].sort();
  const busiest = days.length ? days.reduce((a, b) => (byDay[a] >= byDay[b] ? a : b)) : null;

  // Byte-weighted average speed (falls back to unweighted mean when bytes are 0).
  let weightedSum = 0, weightTotal = 0, speedSum = 0, speedCount = 0;
  let biggestFile = null, fastestTransfer = null;
  for (const t of ok) {
    const b = Number(t.bytes_transferred) || Number(t.size_bytes) || 0;
    const sp = typeof t.average_speed_bps === "number" && t.average_speed_bps > 0 ? t.average_speed_bps : 0;
    if (sp > 0) {
      speedSum += sp; speedCount++;
      if (b > 0) { weightedSum += sp * b; weightTotal += b; }
      if (!fastestTransfer || sp > fastestTransfer[1]) fastestTransfer = [t.filename, Math.round(sp)];
    }
    if (b > 0 && (!biggestFile || b > biggestFile[1])) biggestFile = [t.filename, b];
  }
  const avgSpeedBps = weightTotal > 0 ? weightedSum / weightTotal : (speedCount > 0 ? speedSum / speedCount : null);

  const outcomes = {};
  for (const t of all) outcomes[t.outcome] = (outcomes[t.outcome] || 0) + 1;

  const uniquePeerFiles = dedupByPeerFile(ok);

  return {
    attempted: all.length,
    succeeded: ok.length,
    unique: uniqueOk.length,
    mostRepeated,
    successRate: all.length ? Math.round((ok.length / all.length) * 100) : null,
    bytes,
    peers: new Set(ok.map((t) => t.peer).filter(Boolean)).size,
    topFiles: direction === "upload" ? topFilesByUniquePeers(ok, 10) : topLargestUniqueFiles(ok, 10),
    topPeersCount: topBy(uniquePeerFiles, (t) => t.peer),
    topPeersBytes: topBytesByPeer(uniquePeerFiles),
    fileTypes: topBy(uniqueOk, (t) => t.extension || "(none)", 8),
    topFolders: topBy(uniqueOk, (t) => t.folder),
    byDay,
    byHour,
    byDow,
    byDowHour,
    busiest,
    busiestCount: busiest ? byDay[busiest] : 0,
    activeDays: rawDays.length,
    longestStreak: computeStreak(rawDays),
    biggestFile,
    fastestTransfer,
    outcomes,
    avgSpeedBps,
  };
}

// Fill zero-transfer days and auto-bucket into day / week / month so long
// spans (like a full year) don't crush the bar chart.
function bucketTimeline(byDay) {
  const keys = Object.keys(byDay || {}).filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k)).sort();
  if (!keys.length) return { unit: "day", buckets: [] };
  const startMs = Date.parse(keys[0] + "T00:00:00Z");
  const endMs = Date.parse(keys[keys.length - 1] + "T00:00:00Z");
  const spanDays = Math.max(1, Math.round((endMs - startMs) / 86400000) + 1);

  if (spanDays <= 45) {
    const buckets = [];
    for (let ms = startMs; ms <= endMs; ms += 86400000) {
      const iso = new Date(ms).toISOString().slice(0, 10);
      buckets.push({ key: iso, label: shortDate(iso), count: Number(byDay[iso]) || 0 });
    }
    return { unit: "day", buckets };
  }

  if (spanDays <= 180) {
    const weekMap = new Map();
    for (let ms = startMs; ms <= endMs; ms += 86400000) {
      const dt = new Date(ms);
      const dayShift = (dt.getUTCDay() + 6) % 7;
      const monIso = new Date(ms - dayShift * 86400000).toISOString().slice(0, 10);
      const iso = dt.toISOString().slice(0, 10);
      weekMap.set(monIso, (weekMap.get(monIso) || 0) + (Number(byDay[iso]) || 0));
    }
    const buckets = [...weekMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, count]) => ({ key: k, label: shortDate(k), count }));
    return { unit: "week", buckets };
  }

  const monthMap = new Map();
  const startDt = new Date(startMs), endDt = new Date(endMs);
  let y = startDt.getUTCFullYear(), m = startDt.getUTCMonth();
  const endY = endDt.getUTCFullYear(), endM = endDt.getUTCMonth();
  while (y < endY || (y === endY && m <= endM)) {
    const ym = `${y}-${String(m + 1).padStart(2, "0")}`;
    monthMap.set(ym, 0);
    m++;
    if (m === 12) { m = 0; y++; }
  }
  for (const k of keys) {
    const ym = k.slice(0, 7);
    monthMap.set(ym, (monthMap.get(ym) || 0) + (Number(byDay[k]) || 0));
  }
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const buckets = [...monthMap.entries()].map(([k, count]) => ({
    key: k,
    label: MONTHS[Number(k.slice(5, 7)) - 1] || k,
    count,
  }));
  return { unit: "month", buckets };
}

function fmtBytes(b) {
  const n = Number(b) || 0;
  if (n < 1e3) return `${Math.round(n)} B`;
  if (n < 1e6) return `${(n / 1e3).toFixed(1)} KB`;
  if (n < 1e9) return `${(n / 1e6).toFixed(1)} MB`;
  if (n < 1e12) return `${(n / 1e9).toFixed(n >= 100e9 ? 0 : 1)} GB`;
  return `${(n / 1e12).toFixed(2)} TB`;
}

function fmtSpeed(bps) {
  const n = Number(bps) || 0;
  if (n <= 0) return "-";
  if (n < 1e3) return `${Math.round(n)} B/s`;
  if (n < 1e6) return `${(n / 1e3).toFixed(0)} KB/s`;
  return `${(n / 1e6).toFixed(2)} MB/s`;
}

const fmtN = (n) => Number(n || 0).toLocaleString("en-US");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const maskPeer = (name, anon) => {
  const s = String(name || "");
  return anon && s.length > 2 ? s.slice(0, 2) + "***" : s;
};
const shortDate = (iso) => (String(iso || "").length >= 10 ? String(iso).slice(5, 10).replace("-", "/") : String(iso || ""));

function fmtHour(h) {
  const n = ((Number(h) % 24) + 24) % 24;
  if (n === 0) return "12a";
  if (n < 12) return n + "a";
  if (n === 12) return "12p";
  return (n - 12) + "p";
}

// ---- Shareable links ----
function buildSharePayload(data, anonymize, hideFolders = false, year = "all") {
  const transfers = filterTransfersByYear(data.transfers, year);
  const overall = computeOverall(transfers);
  const payload = {
    v: 2,
    source: {
      client: data.source?.client || "slskd",
      username: data.source?.username || "your library",
    },
    year: year !== "all" ? year : null,
    range: dateRangeOf(transfers),
    anonymized: Boolean(anonymize),
    hideFolders: Boolean(hideFolders),
    overall: {
      uploadBytes: overall.uploadBytes,
      downloadBytes: overall.downloadBytes,
      shareRatio: overall.shareRatio !== null ? Number(overall.shareRatio.toFixed(2)) : null,
      uploadOnly: overall.uploadOnly,
      mutualPeersCount: overall.mutualPeersCount,
      mutualPeers: overall.mutualPeers.map((p) => maskPeer(p, anonymize)),
      activeDays: overall.activeDays,
      longestStreak: overall.longestStreak,
    },
    stats: {},
  };
  for (const direction of ["upload", "download"]) {
    const s = computeStats(transfers, direction);
    payload.stats[direction] = {
      attempted: s.attempted,
      succeeded: s.succeeded,
      unique: s.unique,
      mostRepeated: s.mostRepeated
        ? { peer: maskPeer(s.mostRepeated.peer, anonymize), file: s.mostRepeated.file, count: s.mostRepeated.count }
        : null,
      successRate: s.successRate,
      bytes: s.bytes,
      peers: s.peers,
      busiest: s.busiest,
      busiestCount: s.busiestCount,
      activeDays: s.activeDays,
      longestStreak: s.longestStreak,
      avgSpeedBps: s.avgSpeedBps ? Math.round(s.avgSpeedBps) : null,
      biggestFile: s.biggestFile,
      fastestTransfer: s.fastestTransfer,
      outcomes: s.outcomes,
      topFiles: s.topFiles,
      topPeersCount: s.topPeersCount.map(([k, v]) => [maskPeer(k, anonymize), v]),
      topPeersBytes: s.topPeersBytes.map(([k, v]) => [maskPeer(k, anonymize), v.b]),
      fileTypes: s.fileTypes,
      topFolders: hideFolders ? [] : s.topFolders,
      byDay: s.byDay,
      byHour: s.byHour,
      byDow: s.byDow,
      byDowHour: s.byDowHour,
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
  const norm = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm.length % 4 ? "=".repeat(4 - (norm.length % 4)) : "";
  const bin = atob(norm + pad);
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

async function encodeShare(payload) {
  const json = new TextEncoder().encode(JSON.stringify(payload));
  const gz = await gzip(json);
  if (gz) return "g." + b64urlEncode(gz);
  return "p." + b64urlEncode(json);
}

function sanitizePairs(arr, maxLen = 10) {
  if (!Array.isArray(arr)) return [];
  return arr.slice(0, maxLen)
    .filter((x) => Array.isArray(x) && x.length >= 2)
    .map(([k, v]) => [String(k ?? ""), Number(v) || 0]);
}

function sanitizeDirStats(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  const outcomes = {};
  if (s.outcomes && typeof s.outcomes === "object") {
    for (const [k, v] of Object.entries(s.outcomes)) outcomes[String(k)] = Number(v) || 0;
  }
  const byDay = {};
  if (s.byDay && typeof s.byDay === "object") {
    for (const [k, v] of Object.entries(s.byDay)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(k)) byDay[k] = Number(v) || 0;
    }
  }
  const attempted = Number(s.attempted) || 0;
  const succeeded = Number(s.succeeded) || 0;
  const mr = s.mostRepeated && typeof s.mostRepeated === "object" ? s.mostRepeated : null;
  return {
    attempted,
    succeeded,
    // Absent in older share links; null means "raw-count era" stats.
    unique: s.unique !== undefined && s.unique !== null ? Number(s.unique) || 0 : null,
    mostRepeated: mr && Number(mr.count) >= 2
      ? { peer: String(mr.peer ?? ""), file: String(mr.file ?? ""), count: Number(mr.count) }
      : null,
    successRate: s.successRate !== undefined && s.successRate !== null
      ? Number(s.successRate)
      : (attempted ? Math.round((succeeded / attempted) * 100) : null),
    bytes: Number(s.bytes) || 0,
    peers: Number(s.peers) || 0,
    busiest: typeof s.busiest === "string" ? s.busiest : null,
    busiestCount: Number(s.busiestCount) || 0,
    activeDays: Number(s.activeDays) || Object.keys(byDay).length,
    longestStreak: Number(s.longestStreak) || computeStreak(Object.keys(byDay).sort()),
    avgSpeedBps: s.avgSpeedBps ? Number(s.avgSpeedBps) : null,
    biggestFile: Array.isArray(s.biggestFile) && s.biggestFile.length >= 2
      ? [String(s.biggestFile[0] ?? ""), Number(s.biggestFile[1]) || 0] : null,
    fastestTransfer: Array.isArray(s.fastestTransfer) && s.fastestTransfer.length >= 2
      ? [String(s.fastestTransfer[0] ?? ""), Number(s.fastestTransfer[1]) || 0] : null,
    outcomes,
    topFiles: sanitizePairs(s.topFiles, 10),
    topPeersCount: sanitizePairs(s.topPeersCount, 10),
    topPeersBytes: sanitizePairs(s.topPeersBytes, 10),
    fileTypes: sanitizePairs(s.fileTypes, 12),
    topFolders: sanitizePairs(s.topFolders, 10),
    byDay,
    byHour: Array.isArray(s.byHour) && s.byHour.length === 24 ? s.byHour.map((n) => Number(n) || 0) : null,
    byDow: Array.isArray(s.byDow) && s.byDow.length === 7 ? s.byDow.map((n) => Number(n) || 0) : null,
    byDowHour: Array.isArray(s.byDowHour) && s.byDowHour.length === 168 ? s.byDowHour.map((n) => Number(n) || 0) : null,
  };
}

function sanitizePayload(raw) {
  if (!raw || typeof raw !== "object" || !raw.stats || typeof raw.stats !== "object") {
    throw new Error("invalid share payload");
  }
  const upload = sanitizeDirStats(raw.stats.upload);
  const download = sanitizeDirStats(raw.stats.download);
  const overallRaw = raw.overall && typeof raw.overall === "object" ? raw.overall : null;
  const uploadBytes = overallRaw ? Number(overallRaw.uploadBytes) || 0 : upload.bytes;
  const downloadBytes = overallRaw ? Number(overallRaw.downloadBytes) || 0 : download.bytes;
  const allDays = [...new Set([...Object.keys(upload.byDay), ...Object.keys(download.byDay)])].sort();
  return {
    v: Number(raw.v) || 1,
    source: {
      client: String(raw.source?.client || "slskd"),
      username: String(raw.source?.username || "shared Wrapped"),
    },
    year: typeof raw.year === "string" && /^\d{4}$/.test(raw.year) ? raw.year : null,
    range: Array.isArray(raw.range) && raw.range.length === 2
      ? [String(raw.range[0] || ""), String(raw.range[1] || "")] : null,
    anonymized: Boolean(raw.anonymized),
    hideFolders: Boolean(raw.hideFolders),
    overall: {
      uploadBytes,
      downloadBytes,
      shareRatio: downloadBytes > 0 ? uploadBytes / downloadBytes : null,
      uploadOnly: downloadBytes === 0 && uploadBytes > 0,
      mutualPeersCount: overallRaw ? Number(overallRaw.mutualPeersCount) || 0 : 0,
      mutualPeers: overallRaw && Array.isArray(overallRaw.mutualPeers)
        ? overallRaw.mutualPeers.slice(0, 5).map(String) : [],
      activeDays: overallRaw ? Number(overallRaw.activeDays) || allDays.length : allDays.length,
      longestStreak: overallRaw ? Number(overallRaw.longestStreak) || computeStreak(allDays) : computeStreak(allDays),
    },
    stats: { upload, download },
  };
}

async function decodeShare(encoded) {
  let raw;
  if (encoded.startsWith("g.")) {
    const bytes = await gunzip(b64urlDecode(encoded.slice(2)));
    if (!bytes) throw new Error("this browser can't decompress a share link");
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } else if (encoded.startsWith("p.")) {
    raw = JSON.parse(new TextDecoder().decode(b64urlDecode(encoded.slice(2))));
  } else {
    throw new Error("unrecognized share link");
  }
  return sanitizePayload(raw);
}

function payloadToView(payload) {
  return {
    shared: true,
    source: payload.source,
    year: payload.year,
    range: payload.range,
    overall: payload.overall,
    stats: payload.stats,
  };
}

function filterTransfersByYear(transfers, year) {
  if (!year || year === "all") return transfers;
  return transfers.filter((t) => (t.requested_at || "").startsWith(year));
}

// ---- DOM rendering (browser only) ----
let DATA = null, dir = "upload", anon = false, hideFolders = false, selectedYear = "all", SHARED_PAYLOAD = null, WARN_NOTE = "";
let sqlPromise = null;
let STORY_SLIDES = [], STORY_IDX = 0;

const OUTCOME_COLORS = { succeeded: "#22c55e", errored: "#ef4444", timed_out: "#f59e0b", rejected: "#94a3b8", aborted: "#64748b", other: "#8b5cf6" };

function showView(view) {
  document.getElementById("upload-view").hidden = view !== "upload";
  document.getElementById("recap-view").hidden = view !== "recap";
}

function activeTransfers() {
  return DATA && !DATA.shared ? filterTransfersByYear(DATA.transfers, selectedYear) : [];
}

function currentOverall() {
  return DATA.shared ? DATA.overall : computeOverall(activeTransfers());
}

function currentStats(direction) {
  return DATA.shared ? DATA.stats[direction] : computeStats(activeTransfers(), direction);
}

function viewMeta() {
  if (DATA.shared) {
    return {
      username: DATA.source?.username || "someone's library",
      year: DATA.year,
      range: DATA.range,
      total: (DATA.stats.upload.attempted || 0) + (DATA.stats.download.attempted || 0),
    };
  }
  const list = activeTransfers();
  return {
    username: DATA.source?.username || "your library",
    year: selectedYear !== "all" ? selectedYear : null,
    range: dateRangeOf(list),
    total: list.length,
  };
}

function fmtHandle(name) {
  const s = String(name || "").trim();
  if (!s || s === "your library" || s === "someone's library" || s === "shared Wrapped") return s || "your library";
  return s.startsWith("@") ? s : "@" + s;
}

function renderHero() {
  const m = viewMeta();
  const ov = currentOverall();

  document.getElementById("hero-title").textContent = m.year
    ? `Your ${m.year} Soulseek Wrapped`
    : "Your Soulseek Wrapped";
  document.getElementById("hero-sub").textContent = fmtHandle(m.username);
  document.getElementById("hero-meta").textContent =
    (m.range ? `${m.range[0]} → ${m.range[1]} · ` : "") + `${fmtN(m.total)} transfers`;

  const pills = [];
  if (ov.shareRatio !== null) pills.push(`Share ratio ${ov.shareRatio.toFixed(2)}×`);
  else if (ov.uploadOnly) pills.push("Uploads only");
  if (ov.activeDays > 0) pills.push(`${fmtN(ov.activeDays)} active day${ov.activeDays === 1 ? "" : "s"}`);
  if (ov.longestStreak > 1) pills.push(`${fmtN(ov.longestStreak)}-day streak`);
  if (ov.mutualPeersCount > 0) pills.push(`${fmtN(ov.mutualPeersCount)} mutual peer${ov.mutualPeersCount === 1 ? "" : "s"}`);
  document.getElementById("hero-pills").textContent = pills.join(" · ");

  const warnEl = document.getElementById("recap-warn");
  if (WARN_NOTE) {
    warnEl.textContent = WARN_NOTE;
    warnEl.hidden = false;
  } else {
    warnEl.hidden = true;
    warnEl.textContent = "";
  }
}

function hbars(title, entries, fmt, note, isExt = false) {
  if (!entries || !entries.length) return "";
  const max = Math.max(...entries.map(([, v]) => Number(v) || 0));
  return `<div class="panel"><h3>${esc(title)}</h3>${entries.map(([k, v], i) => `
    <div class="hbar-row">
      <span class="lbl" data-tip-overflow="${esc(k)}"><span class="rank">${i + 1}</span>${isExt ? `<span class="ext-badge">.${esc(k)}</span>` : esc(k)}</span>
      <span class="val">${esc(fmt(v))}${note ? ` · ${esc(note(v))}` : ""}</span>
      <span class="hbar"><i style="width:${max ? (v / max) * 100 : 0}%"></i></span>
    </div>`).join("")}</div>`;
}

function renderTimeline(byDay, label) {
  const { unit, buckets } = bucketTimeline(byDay);
  if (!buckets.length) return "";
  const max = Math.max(0, ...buckets.map((b) => b.count));
  const hotKey = buckets.reduce((a, b) => (b.count > a.count ? b : a), buckets[0]).key;
  const dense = buckets.length > 24;
  const maxTicks = unit === "month" ? 12 : 7;
  const step = buckets.length > maxTicks ? Math.ceil((buckets.length - 1) / (maxTicks - 1)) : 1;
  const minEndGap = step > 1 ? Math.ceil(step * 0.6) : 1;
  const unitTitle = unit === "day" ? "Daily" : unit === "week" ? "Weekly" : "Monthly";
  return `<div class="panel"><h3>${esc(unitTitle)} ${esc(label.toLowerCase())} <small>${buckets.length} ${esc(unit)}${buckets.length === 1 ? "" : "s"}</small></h3>
    <div class="bar-chart${dense ? " dense" : ""}">${buckets.map((b, idx) => {
      const isLast = idx === buckets.length - 1;
      const showLbl = idx === 0 || isLast || (idx % step === 0 && (buckets.length - 1 - idx) >= minEndGap);
      const cls = b.count === 0 ? " zero" : (b.key === hotKey && max > 0 ? " hot" : "");
      const pct = max && b.count > 0 ? Math.max(5, (b.count / max) * 100) : 2;
      return `<div class="col${cls}" data-tip="${esc(b.key)}: ${fmtN(b.count)} ${esc(label.toLowerCase())}">
        <i style="height:${pct}%"></i>
        <span>${showLbl ? esc(b.label) : ""}</span>
      </div>`;
    }).join("")}</div>
  </div>`;
}

function renderRhythm(byDowHour, byHour, byDow, label) {
  if (byDowHour && byDowHour.length === 168) {
    const max = Math.max(0, ...byDowHour);
    if (max === 0) return "";
    const peakIdx = byDowHour.indexOf(max);
    const peakDow = Math.floor(peakIdx / 24);
    const peakHr = peakIdx % 24;
    const hdr = `<div></div>` + Array.from({ length: 24 }, (_, h) =>
      `<div class="hm-hdr">${h % 3 === 0 ? esc(fmtHour(h)) : ""}</div>`
    ).join("");
    let rows = "";
    for (let d = 0; d < 7; d++) {
      rows += `<div class="hm-dow">${esc(DOW_LABELS[d])}</div>`;
      for (let h = 0; h < 24; h++) {
        const c = byDowHour[d * 24 + h];
        const ratio = c / max;
        const lvl = c === 0 ? "" : (ratio > 0.85 ? " l4" : ratio > 0.5 ? " l3" : ratio > 0.25 ? " l2" : " l1");
        rows += `<div class="hm-cell${lvl}" data-tip="${esc(DOW_LABELS[d])} ${esc(fmtHour(h))} UTC: ${fmtN(c)} ${esc(label.toLowerCase())}"></div>`;
      }
    }
    return `<div class="panel">
      <h3>Activity heatmap (UTC) <small>Peak ${esc(DOW_LABELS[peakDow])} ${esc(fmtHour(peakHr))} · ${fmtN(max)}</small></h3>
      <div class="hm-grid">${hdr}${rows}</div>
      <div class="hm-foot">Less <i style="background:rgba(1,133,228,.12)"></i><i style="background:rgba(1,133,228,.32)"></i><i style="background:rgba(1,133,228,.60)"></i><i style="background:#0185E4"></i><i style="background:#E6742F"></i> More</div>
    </div>`;
  }
  if (!byHour || !byDow) return "";
  const hourMax = Math.max(0, ...byHour);
  const dowMax = Math.max(0, ...byDow);
  if (hourMax === 0 && dowMax === 0) return "";
  const peakHour = byHour.indexOf(hourMax);
  const peakDow = byDow.indexOf(dowMax);
  return `<div class="duo duo-wrap">
    <div class="panel">
      <h3>By hour (UTC) <small>Peak ${esc(fmtHour(peakHour))}</small></h3>
      <div class="bar-chart dense mini">${byHour.map((c, h) => {
        const cls = c === 0 ? " zero" : (h === peakHour ? " hot" : "");
        const pct = hourMax && c > 0 ? Math.max(5, (c / hourMax) * 100) : 2;
        return `<div class="col${cls}" data-tip="${esc(fmtHour(h))} UTC: ${fmtN(c)}">
          <i style="height:${pct}%"></i>
          <span>${h % 6 === 0 ? esc(fmtHour(h)) : ""}</span>
        </div>`;
      }).join("")}</div>
    </div>
    <div class="panel">
      <h3>By day of week <small>Peak ${esc(DOW_LABELS[peakDow])}</small></h3>
      <div class="bar-chart mini">${byDow.map((c, i) => {
        const cls = c === 0 ? " zero" : (i === peakDow ? " hot" : "");
        const pct = dowMax && c > 0 ? Math.max(5, (c / dowMax) * 100) : 2;
        return `<div class="col${cls}" data-tip="${esc(DOW_LABELS[i])}: ${fmtN(c)}">
          <i style="height:${pct}%"></i>
          <span>${esc(DOW_LABELS[i])}</span>
        </div>`;
      }).join("")}</div>
    </div>
  </div>`;
}

function renderHighlights(s, ov) {
  const items = [];
  if (s.mostRepeated) {
    const peer = DATA.shared ? s.mostRepeated.peer : maskPeer(s.mostRepeated.peer, anon);
    items.push({
      k: dir === "upload" ? "Most repeated request" : "Most repeated fetch",
      v: `${fmtN(s.mostRepeated.count)}×`,
      d: `${peer} — ${s.mostRepeated.file}`,
    });
  }
  if (dir === "download" && s.succeeded > 0 && s.bytes > 0) {
    items.push({ k: "Avg file size", v: fmtBytes(s.bytes / s.succeeded), d: `${fmtN(s.succeeded)} completed downloads` });
  } else if (s.biggestFile) {
    items.push({ k: "Biggest file", v: fmtBytes(s.biggestFile[1]), d: s.biggestFile[0] });
  }
  if (s.fastestTransfer) {
    items.push({ k: "Fastest transfer", v: fmtSpeed(s.fastestTransfer[1]), d: s.fastestTransfer[0] });
  }
  if (s.longestStreak > 1) {
    items.push({ k: "Longest streak", v: `${fmtN(s.longestStreak)} days`, d: `${fmtN(s.activeDays)} active days total` });
  }
  if (ov && ov.mutualPeersCount > 0) {
    const allNames = DATA.shared ? ov.mutualPeers : ov.mutualPeers.map((p) => maskPeer(p, anon));
    const names = allNames.slice(0, 3);
    items.push({
      k: "Mutual peers",
      v: `${fmtN(ov.mutualPeersCount)} peer${ov.mutualPeersCount === 1 ? "" : "s"}`,
      d: names.join(", ") + (ov.mutualPeersCount > names.length ? "…" : ""),
      full: allNames.join(", ") + (ov.mutualPeersCount > allNames.length ? ` (+${ov.mutualPeersCount - allNames.length} more)` : ""),
    });
  }
  if (!items.length) return "";
  return `<div class="highlights">${items.map((it) => `
    <div class="hl">
      <div class="k">${esc(it.k)}</div>
      <div class="v">${esc(it.v)}</div>
      <div class="d" ${it.full ? `data-tip="${esc(it.full)}"` : `data-tip-overflow="${esc(it.d)}"`}>${esc(it.d)}</div>
    </div>`).join("")}</div>`;
}

function render() {
  if (!DATA) return;
  const s = currentStats(dir);
  const ov = currentOverall();
  const maskOnDisplay = !DATA.shared && anon;
  const peersBytes = s.topPeersBytes.map(([k, v]) => [k, typeof v === "number" ? v : v.b]);
  const uniq = s.unique !== null && s.unique !== undefined;
  const totalOk = (uniq ? s.unique : s.succeeded) || 1;
  const outcomeEntries = Object.entries(s.outcomes).sort((a, b) => b[1] - a[1]);
  const outcomeTotal = outcomeEntries.reduce((a, [, v]) => a + v, 0) || 1;
  const label = dir === "upload" ? "Uploads" : "Downloads";
  const showFolders = !hideFolders && s.topFolders && s.topFolders.length > 0;

  document.getElementById("recap").innerHTML = `
    <div class="cards">
      <div class="card"><div class="n">${fmtN(uniq ? s.unique : s.succeeded)}</div><div class="l">${uniq ? (dir === "upload" ? "unique shares" : "unique downloads") : `completed ${esc(dir)}s`}</div></div>
      <div class="card"><div class="n">${esc(fmtBytes(s.bytes))}</div><div class="l">data moved</div></div>
      <div class="card"><div class="n">${fmtN(s.peers)}</div><div class="l">unique peers</div></div>
      <div class="card hot"><div class="n">${s.busiest ? esc(shortDate(s.busiest)) : "-"}</div><div class="l">busiest day (${fmtN(s.busiestCount)}${uniq ? " unique" : ""})</div></div>
      <div class="card"><div class="n">${esc(fmtSpeed(s.avgSpeedBps))}</div><div class="l">avg speed</div></div>
      <div class="card"><div class="n">${s.successRate !== null ? s.successRate + "%" : "-"}</div><div class="l">success rate</div></div>
    </div>
    ${renderHighlights(s, ov)}
    ${renderTimeline(s.byDay, label)}
    ${renderRhythm(s.byDowHour, s.byHour, s.byDow, label)}
    ${hbars(
      dir === "upload" ? "Your #1 crowd-pleasers" : "Largest files fetched",
      s.topFiles,
      dir === "upload" ? (v) => fmtN(v) + (v === 1 ? " peer" : " peers") : (v) => fmtBytes(v)
    )}
    <div class="duo duo-wrap">
      ${hbars("Top peers by count", s.topPeersCount.map(([k, v]) => [maskPeer(k, maskOnDisplay), v]), (v) => fmtN(v) + "×")}
      ${hbars("Top peers by data", peersBytes.map(([k, b]) => [maskPeer(k, maskOnDisplay), b]), (v) => fmtBytes(v))}
    </div>
    ${hbars("File formats", s.fileTypes, (v) => fmtN(v), (v) => Math.round((v / totalOk) * 100) + "%", true)}
    ${showFolders ? hbars("Top folders", s.topFolders, (v) => fmtN(v)) : ""}
    <div class="panel"><h3>Transfer outcomes <small>${fmtN(s.attempted)} attempted</small></h3>
      <div class="seg">${outcomeEntries.map(([k, v]) => `<i data-tip="${esc(k)}: ${fmtN(v)}" style="width:${(v / outcomeTotal) * 100}%;background:${OUTCOME_COLORS[k] || "#8b5cf6"}"></i>`).join("")}</div>
      <div class="legend">${outcomeEntries.map(([k, v]) => `<span><b style="background:${OUTCOME_COLORS[k] || "#8b5cf6"}"></b>${esc(k)} ${fmtN(v)}</span>`).join("")}</div>
    </div>`;
}

// ---- Wrapped Story Slides ----
function buildStorySlides() {
  const m = viewMeta();
  const ov = currentOverall();
  const up = currentStats("upload");
  const down = currentStats("download");
  const maskOnDisplay = !DATA.shared && anon;
  const primary = up.succeeded >= down.succeeded ? { s: up, verb: "shared", label: "uploads" } : { s: down, verb: "fetched", label: "downloads" };
  const topFile = primary.s.topFiles[0];
  const topPeer = primary.s.topPeersCount[0];
  const topExt = primary.s.fileTypes[0];

  const uniqTotal = (up.unique !== null && up.unique !== undefined && down.unique !== null && down.unique !== undefined)
    ? up.unique + down.unique : null;
  const slides = [
    {
      theme: "theme-blue",
      eyebrow: m.year ? `${m.year} Soulseek Wrapped` : "Soulseek Wrapped",
      big: fmtHandle(m.username),
      stat: fmtN(uniqTotal !== null ? uniqTotal : up.succeeded + down.succeeded),
      sub: uniqTotal !== null
        ? `unique shares moving ${fmtBytes(ov.uploadBytes + ov.downloadBytes)} across the network.`
        : `completed transfers moving ${fmtBytes(ov.uploadBytes + ov.downloadBytes)} across the network.`,
      chip: m.range ? `${m.range[0]} → ${m.range[1]}` : "",
    },
    {
      theme: "theme-orange",
      eyebrow: "Give & Take",
      big: ov.uploadOnly ? "Uploads only" : "Share ratio",
      stat: ov.shareRatio !== null ? `${ov.shareRatio.toFixed(2)}×` : (ov.uploadOnly ? "∞" : "-"),
      sub: `${fmtBytes(ov.uploadBytes)} uploaded · ${fmtBytes(ov.downloadBytes)} downloaded`,
      chip: ov.activeDays ? `${fmtN(ov.activeDays)} active days` : "",
    },
  ];

  if (topFile) {
    const extDenom = primary.s.unique !== null && primary.s.unique !== undefined ? primary.s.unique : primary.s.succeeded;
    const extPct = topExt && extDenom ? Math.round((topExt[1] / extDenom) * 100) : null;
    slides.push({
      theme: "theme-slate",
      eyebrow: primary.label === "uploads" ? "Your #1 crowd-pleaser" : "Your biggest pull",
      big: topFile[0],
      stat: primary.label === "uploads" ? `${fmtN(topFile[1])} peer${topFile[1] === 1 ? "" : "s"}` : fmtBytes(topFile[1]),
      sub: primary.label === "uploads"
        ? "Peers couldn't stop grabbing this one from your library."
        : "The largest single file you pulled from the network.",
      chip: topExt && extPct ? `Top format: .${topExt[0].toUpperCase()} (${extPct}%)` : "",
    });
  }

  if (primary.s.busiest) {
    const peakHour = primary.s.byHour ? primary.s.byHour.indexOf(Math.max(...primary.s.byHour)) : null;
    slides.push({
      theme: "theme-mint",
      eyebrow: "Busiest Day",
      big: `${primary.s.busiest} was your peak`,
      stat: `${fmtN(primary.s.busiestCount)}`,
      sub: (primary.s.unique !== null && primary.s.unique !== undefined
        ? `unique ${primary.label} in a single day`
        : `completed ${primary.label} in a single day`) + (ov.longestStreak > 1 ? `, with a ${fmtN(ov.longestStreak)}-day active streak.` : "."),
      chip: peakHour !== null ? `Peak hour: ${fmtHour(peakHour)} UTC` : "",
    });
  }

  if (topPeer) {
    const peerName = maskPeer(topPeer[0], maskOnDisplay);
    slides.push({
      theme: "theme-blue",
      eyebrow: "Your Soulseek Circle",
      big: peerName,
      stat: `${fmtN(up.peers + down.peers)} peers`,
      sub: `Your #1 connection (${fmtN(topPeer[1])} transfers)` +
        (ov.mutualPeersCount > 0 ? `, plus ${fmtN(ov.mutualPeersCount)} mutual peer${ov.mutualPeersCount === 1 ? "" : "s"} you traded with both ways.` : "."),
      chip: primary.s.fastestTransfer ? `Peak speed: ${fmtSpeed(primary.s.fastestTransfer[1])}` : "",
    });
  }

  return slides;
}

function renderStorySlide() {
  const s = STORY_SLIDES[STORY_IDX];
  if (!s) return;
  const card = document.getElementById("story-card");
  card.className = `story-card ${s.theme}`;
  document.getElementById("story-bars").innerHTML = STORY_SLIDES
    .map((_, i) => `<span class="${i < STORY_IDX ? "done" : (i === STORY_IDX ? "now" : "")}"></span>`).join("");
  document.getElementById("story-body").innerHTML = `
    <div class="story-eyebrow">${esc(s.eyebrow)}</div>
    <h2 class="story-big">${esc(s.big)}</h2>
    <div class="story-stat">${esc(s.stat)}</div>
    <p class="story-sub">${esc(s.sub)}</p>
    ${s.chip ? `<div class="story-chip">${esc(s.chip)}</div>` : ""}`;
  document.getElementById("story-count").textContent = `${STORY_IDX + 1} / ${STORY_SLIDES.length}`;
  document.getElementById("story-prev").disabled = STORY_IDX === 0;
  document.getElementById("story-next").textContent = STORY_IDX === STORY_SLIDES.length - 1 ? "Done" : "Next";
}

function openStory() {
  if (!DATA) return;
  STORY_SLIDES = buildStorySlides();
  STORY_IDX = 0;
  document.getElementById("story-overlay").hidden = false;
  renderStorySlide();
}

function closeStory() {
  document.getElementById("story-overlay").hidden = true;
}

// ---- PNG share card export ----
function truncateCanvasText(ctx, text, maxWidth) {
  const s = String(text || "");
  if (ctx.measureText(s).width <= maxWidth) return s;
  let out = s;
  while (out.length > 1 && ctx.measureText(out + "…").width > maxWidth) out = out.slice(0, -1);
  return out + "…";
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function renderShareCardPNG() {
  if (!DATA) return;
  // 9:16 phone-story share card rendered at 2x (2160x3840 px) for Retina sharpness.
  const W = 1080, H = 1920, DPR = 2;
  const canvas = document.createElement("canvas");
  canvas.width = W * DPR; canvas.height = H * DPR;
  const ctx = canvas.getContext("2d");
  ctx.scale(DPR, DPR);

  const FONT = "-apple-system, BlinkMacSystemFont, 'Helvetica Neue', Arial, sans-serif";
  const PAD = 72;
  const CW = W - PAD * 2; // 936

  // Full-bleed flat Soulseek blue background (matches Story Mode)
  ctx.fillStyle = "#0185E4";
  ctx.fillRect(0, 0, W, H);

  const m = viewMeta();
  const ov = currentOverall();
  const up = currentStats("upload");
  const down = currentStats("download");
  const active = currentStats(dir);

  // ---- Header ----
  ctx.fillStyle = "#ffffff";
  ctx.font = `700 72px ${FONT}`;
  ctx.fillText(m.year ? `${m.year} Soulseek Wrapped` : "Soulseek Wrapped", PAD, 148);

  ctx.font = `700 42px ${FONT}`;
  ctx.fillText(truncateCanvasText(ctx, fmtHandle(m.username), CW), PAD, 214);

  ctx.fillStyle = "rgba(255,255,255,0.88)";
  ctx.font = `400 28px ${FONT}`;
  const rangeStr = m.range ? `${m.range[0]} → ${m.range[1]}  ·  ` : "";
  ctx.fillText(`${rangeStr}${fmtN(m.total)} transfers`, PAD, 264);

  // ---- 2x2 Stat Grid ----
  const gap = 24;
  const tileW = (CW - gap) / 2;
  const tileH = 186;
  const gridY = 320;
  const busiestSrc = up.busiestCount >= down.busiestCount ? up : down;
  const tiles = [
    {
      label: "Uploaded",
      val: fmtBytes(up.bytes),
      sub: up.unique !== null && up.unique !== undefined
        ? `${fmtN(up.unique)} unique shares · ${fmtN(up.peers)} peers`
        : `${fmtN(up.succeeded)} files · ${fmtN(up.peers)} peers`,
      color: "#0185E4",
    },
    {
      label: "Downloaded",
      val: fmtBytes(down.bytes),
      sub: down.unique !== null && down.unique !== undefined
        ? `${fmtN(down.unique)} unique downloads · ${fmtN(down.peers)} peers`
        : `${fmtN(down.succeeded)} files · ${fmtN(down.peers)} peers`,
      color: "#0185E4",
    },
    {
      label: ov.uploadOnly ? "Mode" : "Share ratio",
      val: ov.shareRatio !== null ? `${ov.shareRatio.toFixed(2)}×` : (ov.uploadOnly ? "Uploads only" : "-"),
      sub: `${fmtN(ov.activeDays)} active day${ov.activeDays === 1 ? "" : "s"}`,
      color: "#E6742F",
    },
    {
      label: "Busiest day",
      val: busiestSrc.busiest ? shortDate(busiestSrc.busiest) : "-",
      sub: `${fmtN(busiestSrc.busiestCount)} ${busiestSrc.unique !== null && busiestSrc.unique !== undefined ? "unique shares" : "transfers"}` + (ov.longestStreak > 1 ? ` · ${fmtN(ov.longestStreak)}d streak` : ""),
      color: "#E6742F",
    },
  ];

  tiles.forEach((t, i) => {
    const col = i % 2;
    const row = Math.floor(i / 2);
    const x = PAD + col * (tileW + gap);
    const y = gridY + row * (tileH + gap);
    drawRoundedRect(ctx, x, y, tileW, tileH, 22);
    ctx.fillStyle = "#ffffff";
    ctx.fill();

    ctx.fillStyle = "#566d82";
    ctx.font = `700 24px ${FONT}`;
    ctx.fillText(t.label, x + 32, y + 50);

    ctx.fillStyle = t.color;
    ctx.font = `700 54px ${FONT}`;
    ctx.fillText(truncateCanvasText(ctx, t.val, tileW - 64), x + 32, y + 114);

    ctx.fillStyle = "#566d82";
    ctx.font = `400 24px ${FONT}`;
    ctx.fillText(truncateCanvasText(ctx, t.sub, tileW - 64), x + 32, y + 156);
  });

  // ---- Top 5 Files Card ----
  const listY = gridY + tileH * 2 + gap + 32; // 748
  const listH = 470;
  const listIsUp = up.topFiles.length > 0;
  const listFiles = (listIsUp ? up.topFiles : down.topFiles).slice(0, 5);

  drawRoundedRect(ctx, PAD, listY, CW, listH, 24);
  ctx.fillStyle = "#ffffff";
  ctx.fill();

  ctx.fillStyle = "#13283d";
  ctx.font = `700 30px ${FONT}`;
  ctx.fillText(listIsUp ? "Your #1 crowd-pleasers" : "Largest files fetched", PAD + 36, listY + 62);

  if (listFiles.length) {
    const maxVal = Math.max(1, ...listFiles.map(([, v]) => v));
    listFiles.forEach(([name, val], i) => {
      const ry = listY + 122 + i * 68;
      const valText = listIsUp ? `${fmtN(val)} ${val === 1 ? "peer" : "peers"}` : fmtBytes(val);

      ctx.font = `700 24px ${FONT}`;
      ctx.fillStyle = i === 0 ? "#E6742F" : "#566d82";
      ctx.fillText(`${i + 1}`, PAD + 36, ry);

      ctx.font = `700 24px ${FONT}`;
      const valW = ctx.measureText(valText).width;
      ctx.fillStyle = "#566d82";
      ctx.fillText(valText, PAD + CW - 36 - valW, ry);

      ctx.font = `400 25px ${FONT}`;
      ctx.fillStyle = "#13283d";
      ctx.fillText(truncateCanvasText(ctx, name, CW - 120 - valW), PAD + 74, ry);

      // Clean progress bar
      const barX = PAD + 36, barY = ry + 14, barW = CW - 72, barH = 10;
      drawRoundedRect(ctx, barX, barY, barW, barH, 5);
      ctx.fillStyle = "rgba(1,133,228,0.14)";
      ctx.fill();
      drawRoundedRect(ctx, barX, barY, Math.max(12, (val / maxVal) * barW), barH, 5);
      ctx.fillStyle = i === 0 ? "#E6742F" : "#0185E4";
      ctx.fill();
    });
  } else {
    ctx.fillStyle = "#566d82";
    ctx.font = `400 26px ${FONT}`;
    ctx.fillText("No completed transfers yet", PAD + 36, listY + 130);
  }

  // ---- 7x24 Activity Heatmap Card ----
  const hmY = listY + listH + 32; // 1250
  const hmH = 490;
  drawRoundedRect(ctx, PAD, hmY, CW, hmH, 24);
  ctx.fillStyle = "#ffffff";
  ctx.fill();

  const hmData = (active.byDowHour && active.byDowHour.length === 168)
    ? active.byDowHour
    : (up.byDowHour && up.byDowHour.length === 168 ? up.byDowHour : null);

  ctx.fillStyle = "#13283d";
  ctx.font = `700 30px ${FONT}`;
  ctx.fillText(`${dir === "upload" ? "Upload" : "Download"} activity (UTC)`, PAD + 36, hmY + 62);

  if (hmData) {
    const maxC = Math.max(0, ...hmData);
    if (maxC > 0) {
      const peakIdx = hmData.indexOf(maxC);
      const peakText = `Peak ${DOW_LABELS[Math.floor(peakIdx / 24)]} ${fmtHour(peakIdx % 24)} · ${fmtN(maxC)}`;
      ctx.font = `400 24px ${FONT}`;
      ctx.fillStyle = "#566d82";
      const pw = ctx.measureText(peakText).width;
      ctx.fillText(peakText, PAD + CW - 36 - pw, hmY + 62);
    }

    const labelW = 62;
    const cellGap = 6;
    const gridX = PAD + 36 + labelW;
    const gridTop = hmY + 124;
    const cellW = Math.floor((CW - 72 - labelW - cellGap * 23) / 24);
    const cellH = 38;

    // Hour headers
    ctx.font = `400 20px ${FONT}`;
    ctx.fillStyle = "#566d82";
    for (let h = 0; h < 24; h += 3) {
      ctx.fillText(fmtHour(h), gridX + h * (cellW + cellGap), gridTop - 16);
    }

    // 7x24 cells
    for (let d = 0; d < 7; d++) {
      const cy = gridTop + d * (cellH + cellGap);
      ctx.font = `400 22px ${FONT}`;
      ctx.fillStyle = "#566d82";
      ctx.fillText(DOW_LABELS[d], PAD + 36, cy + 27);
      for (let h = 0; h < 24; h++) {
        const c = hmData[d * 24 + h];
        const ratio = maxC ? c / maxC : 0;
        ctx.fillStyle = c === 0 ? "rgba(1,133,228,0.12)"
          : (ratio > 0.85 ? "#E6742F" : ratio > 0.5 ? "#0185E4" : ratio > 0.25 ? "rgba(1,133,228,0.60)" : "rgba(1,133,228,0.32)");
        drawRoundedRect(ctx, gridX + h * (cellW + cellGap), cy, cellW, cellH, 7);
        ctx.fill();
      }
    }
  } else {
    // Fallback for older share links without byDowHour
    const { buckets } = bucketTimeline(active.byDay);
    if (buckets.length) {
      const maxB = Math.max(1, ...buckets.map((b) => b.count));
      const chartX = PAD + 36, chartY = hmY + 110, chartW = CW - 72, chartH = 320;
      const bGap = buckets.length > 40 ? 3 : 6;
      const barW = Math.max(3, (chartW - bGap * (buckets.length - 1)) / buckets.length);
      const hotKey = buckets.reduce((a, b) => (b.count > a.count ? b : a), buckets[0]).key;
      buckets.forEach((b, i) => {
        const bh = b.count > 0 ? Math.max(8, (b.count / maxB) * chartH) : 6;
        ctx.fillStyle = b.count === 0 ? "rgba(1,133,228,0.16)" : (b.key === hotKey ? "#E6742F" : "#0185E4");
        drawRoundedRect(ctx, chartX + i * (barW + bGap), chartY + chartH - bh, barW, bh, 5);
        ctx.fill();
      });
    }
  }

  // ---- Footer ----
  ctx.fillStyle = "#ffffff";
  ctx.font = `700 28px ${FONT}`;
  ctx.fillText("soulseek-wrapped.nymori.com", PAD, 1838);

  const safeUser = (m.username || "wrapped").replace(/[^a-z0-9_-]+/gi, "-").slice(0, 32) || "wrapped";
  canvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `soulseek-wrapped-${safeUser}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }, "image/png");
}

function enteredUsername() {
  const el = typeof document !== "undefined" ? document.getElementById("display-name") : null;
  return el ? el.value.trim() : "";
}

function populateYearFilter() {
  const sel = document.getElementById("year-filter");
  if (!DATA || DATA.shared) {
    sel.hidden = true;
    selectedYear = "all";
    return;
  }
  const years = yearsOf(DATA.transfers);
  if (years.length < 2) {
    sel.hidden = true;
    selectedYear = "all";
    return;
  }
  sel.innerHTML = `<option value="all">All time</option>` + years.map((y) => `<option value="${esc(y)}">${esc(y)}</option>`).join("");
  sel.value = selectedYear;
  sel.hidden = false;
}

function syncRecapControls() {
  const bar = document.getElementById("recap-controls");
  if (!DATA || DATA.shared) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  document.getElementById("recap-anon").checked = anon;
  document.getElementById("recap-hide-folders").checked = hideFolders;
}

function showData(data, sourceLabel, note) {
  DATA = data;
  SHARED_PAYLOAD = null;
  WARN_NOTE = note || "";
  selectedYear = "all";
  const name = enteredUsername();
  data.source = data.source || { client: "slskd" };
  if (name) data.source.username = name;
  else if (!data.source.username) data.source.username = "your library";

  const range = dateRangeOf(data.transfers);
  const rangeTxt = range ? `${range[0]} → ${range[1]}` : "no dated transfers";
  document.getElementById("status").innerHTML =
    `<span class="ok">Loaded ${fmtN(data.transfers.length)} transfers</span>, ${esc(sourceLabel)} · ${esc(rangeTxt)}.`;
  document.getElementById("err").textContent = "";
  document.getElementById("share-status").textContent = "";
  populateYearFilter();
  syncRecapControls();
  renderHero();
  showView("recap");
  render();
}

function getSqlJs() {
  if (!sqlPromise) {
    sqlPromise = initSqlJs({ locateFile: (f) => `https://cdn.jsdelivr.net/npm/sql.js@1.14.0/dist/${f}` });
  }
  return sqlPromise;
}

async function loadDbFile(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const walMode = isWalMode(buf);
  const SQL = await getSqlJs();
  let db;
  try {
    db = new SQL.Database(buf);
  } catch (e) {
    throw new Error("couldn't open this as a SQLite database, is it really transfers.db?");
  }
  const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='Transfers'");
  if (!tables.length || !tables[0].values.length) {
    db.close();
    throw new Error("no Transfers table in this database, is it from slskd?");
  }
  const cols = db.exec("PRAGMA table_info(Transfers)")[0].values.map((r) => r[1]);
  const sql = buildTransfersQuery(cols);
  const result = db.exec(sql);
  const transfers = rowsToTransfers(result);
  db.close();
  showData(
    { schema_version: 1, source: { client: "slskd", username: "your library" }, transfers },
    `slskd transfers.db (${file.name})`,
    walMode ? "WAL mode detected: recent transfers may still live in transfers.db-wal and be missing here. For the freshest data, copy transfers.db while slskd is stopped, or run PRAGMA wal_checkpoint(TRUNCATE) first." : ""
  );
}

async function loadJsonFile(file) {
  const data = JSON.parse(await file.text());
  if (!Array.isArray(data.transfers)) throw new Error("that JSON has no transfers array, expected a wrapped-data.json export.");
  showData(data, `wrapped-data.json (${file.name})`, "");
}

function showShared(payload) {
  SHARED_PAYLOAD = payload;
  WARN_NOTE = "";
  selectedYear = "all";
  hideFolders = Boolean(payload.hideFolders);
  DATA = payloadToView(payload);
  populateYearFilter();
  syncRecapControls();
  renderHero();
  showView("recap");
  render();
}

function fail(msg) {
  document.getElementById("err").textContent = msg;
  document.getElementById("status").textContent = "";
}

async function handleSelectedFile(file) {
  if (!file) return;
  document.getElementById("status").textContent = "Parsing… (in your browser, nothing is uploaded)";
  document.getElementById("err").textContent = "";
  try {
    if (/\.json$/i.test(file.name)) await loadJsonFile(file);
    else await loadDbFile(file);
  } catch (err) {
    fail(String(err.message || err));
  }
}

if (typeof document !== "undefined") {
  const dropzone = document.getElementById("dropzone");
  const fileInput = document.getElementById("dbfile");

  dropzone.addEventListener("click", () => fileInput.click());
  dropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fileInput.click(); }
  });
  dropzone.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("dragover"); });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    handleSelectedFile(e.dataTransfer?.files?.[0]);
  });
  fileInput.addEventListener("change", (e) => handleSelectedFile(e.target.files[0]));

  document.getElementById("sample").addEventListener("click", async () => {
    try {
      const r = await fetch("sample-wrapped-data.json");
      if (!r.ok) throw new Error("sample data not found");
      showData(await r.json(), "sample data (synthetic)", "");
    } catch (err) { fail(String(err.message || err)); }
  });

  document.getElementById("back").addEventListener("click", () => {
    closeStory();
    DATA = null; SHARED_PAYLOAD = null; WARN_NOTE = ""; selectedYear = "all";
    fileInput.value = "";
    document.getElementById("status").textContent = "";
    document.getElementById("err").textContent = "";
    document.getElementById("share-status").textContent = "";
    if (location.hash) history.pushState(null, "", location.pathname);
    showView("upload");
  });

  document.getElementById("anon").addEventListener("change", (e) => {
    anon = e.target.checked;
    document.getElementById("recap-anon").checked = anon;
    render();
  });
  document.getElementById("recap-anon").addEventListener("change", (e) => {
    anon = e.target.checked;
    document.getElementById("anon").checked = anon;
    render();
  });
  document.getElementById("recap-hide-folders").addEventListener("change", (e) => {
    hideFolders = e.target.checked;
    render();
  });
  document.getElementById("year-filter").addEventListener("change", (e) => {
    selectedYear = e.target.value;
    renderHero();
    render();
  });

  document.getElementById("tab-up").addEventListener("click", () => { dir = "upload"; tab(); });
  document.getElementById("tab-down").addEventListener("click", () => { dir = "download"; tab(); });
  document.getElementById("export-png").addEventListener("click", () => renderShareCardPNG());

  // Instant hover tooltip for charts, outcome segments, and truncated labels
  const chartTip = document.getElementById("chart-tip");
  const recapEl = document.getElementById("recap");
  recapEl.addEventListener("pointermove", (e) => {
    const target = e.target.closest("[data-tip], [data-tip-overflow]");
    if (!target) { chartTip.hidden = true; return; }
    let text = target.dataset.tip;
    if (!text && target.dataset.tipOverflow) {
      if (target.scrollWidth > target.clientWidth + 1) text = target.dataset.tipOverflow;
    }
    if (!text) { chartTip.hidden = true; return; }
    chartTip.textContent = text;
    chartTip.hidden = false;
    const half = Math.min(210, chartTip.offsetWidth / 2 + 12);
    const x = Math.max(half, Math.min(window.innerWidth - half, e.clientX));
    const y = Math.max(44, e.clientY);
    chartTip.style.left = x + "px";
    chartTip.style.top = y + "px";
  });
  recapEl.addEventListener("pointerleave", () => { chartTip.hidden = true; });

  // Wrapped Story modal controls
  document.getElementById("play-story").addEventListener("click", openStory);
  document.getElementById("story-close").addEventListener("click", closeStory);
  document.getElementById("story-overlay").addEventListener("click", (e) => {
    if (e.target.id === "story-overlay") closeStory();
  });
  document.getElementById("story-prev").addEventListener("click", () => {
    if (STORY_IDX > 0) { STORY_IDX--; renderStorySlide(); }
  });
  document.getElementById("story-next").addEventListener("click", () => {
    if (STORY_IDX < STORY_SLIDES.length - 1) { STORY_IDX++; renderStorySlide(); }
    else closeStory();
  });
  document.addEventListener("keydown", (e) => {
    if (document.getElementById("story-overlay").hidden) return;
    if (e.key === "Escape") closeStory();
    else if (e.key === "ArrowRight" || e.key === " ") {
      e.preventDefault();
      if (STORY_IDX < STORY_SLIDES.length - 1) { STORY_IDX++; renderStorySlide(); }
      else closeStory();
    } else if (e.key === "ArrowLeft" && STORY_IDX > 0) {
      e.preventDefault();
      STORY_IDX--; renderStorySlide();
    }
  });

  document.getElementById("share").addEventListener("click", async () => {
    const status = document.getElementById("share-status");
    try {
      if (!DATA) { status.textContent = "Load a database or sample data first."; return; }
      const payload = SHARED_PAYLOAD || buildSharePayload(DATA, anon, hideFolders, selectedYear);
      const encoded = await encodeShare(payload);
      const url = location.origin + location.pathname + "#s=" + encoded;
      history.replaceState(null, "", "#s=" + encoded);
      await navigator.clipboard.writeText(url);
      status.textContent = `Share link copied (${(url.length / 1024).toFixed(1)} KB, stats only, no raw data, nothing uploaded).`;
    } catch (err) {
      status.textContent = "Couldn't copy the link: " + (err.message || err) + ", you can copy the URL from the address bar after sharing.";
    }
  });

  async function openHash() {
    if (!location.hash.startsWith("#s=")) {
      if (DATA && DATA.shared) {
        DATA = null; SHARED_PAYLOAD = null;
        showView("upload");
      }
      return;
    }
    try {
      showShared(await decodeShare(location.hash.slice(3)));
    } catch (err) {
      fail("Couldn't open this share link: " + (err.message || err));
      showView("upload");
    }
  }
  openHash();
  window.addEventListener("hashchange", openHash);
  window.addEventListener("popstate", openHash);

  function tab() {
    document.getElementById("tab-up").classList.toggle("on", dir === "upload");
    document.getElementById("tab-down").classList.toggle("on", dir === "download");
    render();
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    basename, folderOf, extension, parseTs, outcomeFrom, directionFrom, isWalMode,
    rowsToTransfers, buildTransfersQuery, computeStats, computeOverall,
    bucketTimeline, fmtBytes, fmtSpeed, esc, buildSharePayload, encodeShare, decodeShare, sanitizePayload,
  };
}
