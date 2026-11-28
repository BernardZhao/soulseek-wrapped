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

  const byDay = {};
  const byHour = new Array(24).fill(0);
  const byDow = new Array(7).fill(0);
  for (const t of ok) {
    const ts = t.requested_at || "";
    const d = ts.slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) byDay[d] = (byDay[d] || 0) + 1;
    const dt = ts ? new Date(ts) : null;
    if (dt && !isNaN(dt)) {
      byHour[dt.getUTCHours()]++;
      byDow[(dt.getUTCDay() + 6) % 7]++; // Mon=0 .. Sun=6
    }
  }
  const days = Object.keys(byDay).sort();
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

  return {
    attempted: all.length,
    succeeded: ok.length,
    successRate: all.length ? Math.round((ok.length / all.length) * 100) : null,
    bytes,
    peers: new Set(ok.map((t) => t.peer).filter(Boolean)).size,
    topFiles: topBy(ok, (t) => t.filename),
    topPeersCount: topBy(ok, (t) => t.peer),
    topPeersBytes: topBytesByPeer(ok),
    fileTypes: topBy(ok, (t) => t.extension || "(none)", 8),
    topFolders: topBy(ok, (t) => t.folder),
    byDay,
    byHour,
    byDow,
    busiest,
    busiestCount: busiest ? byDay[busiest] : 0,
    activeDays: days.length,
    longestStreak: computeStreak(days),
    biggestFile,
    fastestTransfer,
    outcomes,
    avgSpeedBps,
  };
}

// Playful P2P persona derived from real transfer patterns.
function computePersona(ov, up, down) {
  const topExt = ((up.fileTypes[0] || down.fileTypes[0] || [])[0] || "").toLowerCase();
  const isLossless = ["flac", "wav", "aiff", "alac", "ape"].includes(topExt);
  if (ov.uploadOnly) return { title: "Pure Seeder Legend", blurb: "All give, no take — keeping the network alive." };
  if (ov.shareRatio !== null && ov.shareRatio >= 2.0) {
    return isLossless
      ? { title: "Lossless Patron", blurb: `Sharing ${ov.shareRatio.toFixed(1)}× more than you fetch, mostly in crisp .${topExt}.` }
      : { title: "Generous Archivist", blurb: `Uploading ${ov.shareRatio.toFixed(1)}× more data than you download.` };
  }
  if (ov.shareRatio !== null && ov.shareRatio >= 0.85) {
    return { title: "Balanced Trader", blurb: "Giving back right alongside every crate-digging run." };
  }
  const combinedHours = new Array(24).fill(0);
  if (up.byHour) up.byHour.forEach((v, i) => { combinedHours[i] += v; });
  if (down.byHour) down.byHour.forEach((v, i) => { combinedHours[i] += v; });
  const maxH = Math.max(0, ...combinedHours);
  const peakH = maxH > 0 ? combinedHours.indexOf(maxH) : 12;
  if (peakH >= 22 || peakH < 5) {
    return { title: "Midnight Crate-Digger", blurb: "Your Soulseek queues come alive after dark." };
  }
  if (isLossless) {
    return { title: "Hi-Fi Collector", blurb: `Hunting down pristine .${topExt} gems across the network.` };
  }
  return { title: "Dedicated Explorer", blurb: `Connected with ${fmtN(up.peers + down.peers)} peers across Soulseek.` };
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
  if (n <= 0) return "—";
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

function timePersona(peakHour) {
  if (peakHour >= 22 || peakHour < 5) return "Night Owl";
  if (peakHour < 11) return "Early Bird";
  if (peakHour < 17) return "Daytime Sharer";
  return "Evening Regular";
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
  return {
    attempted,
    succeeded,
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

function renderHero() {
  const m = viewMeta();
  const ov = currentOverall();
  const up = currentStats("upload");
  const down = currentStats("download");
  const persona = computePersona(ov, up, down);

  const personaEl = document.getElementById("hero-persona");
  personaEl.textContent = `✦ ${persona.title}`;
  personaEl.hidden = false;

  document.getElementById("hero-title").innerHTML = m.year
    ? `Your ${esc(m.year)} Soulseek<br>Wrapped`
    : "Your Soulseek<br>Wrapped";
  document.getElementById("hero-sub").textContent = m.username;
  document.getElementById("hero-meta").textContent =
    (m.range ? `${m.range[0]} → ${m.range[1]} · ` : "") + `${fmtN(m.total)} transfers · ${DATA.source?.client || "slskd"}`;

  const pills = [];
  if (ov.shareRatio !== null) pills.push({ text: `Share ratio ${ov.shareRatio.toFixed(2)}×`, accent: true });
  else if (ov.uploadOnly) pills.push({ text: "Pure seeder (uploads only)", accent: true });
  if (ov.activeDays > 0) pills.push({ text: `${fmtN(ov.activeDays)} active day${ov.activeDays === 1 ? "" : "s"}` });
  if (ov.longestStreak > 1) pills.push({ text: `${fmtN(ov.longestStreak)}-day streak` });
  if (ov.mutualPeersCount > 0) pills.push({ text: `${fmtN(ov.mutualPeersCount)} mutual peer${ov.mutualPeersCount === 1 ? "" : "s"}` });
  document.getElementById("hero-pills").innerHTML = pills
    .map((p) => `<span class="pill${p.accent ? " accent" : ""}">${esc(p.text)}</span>`).join("");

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
  return `<div class="panel anim-in"><h3>${esc(title)}</h3>${entries.map(([k, v], i) => `
    <div class="hbar-row">
      <span class="lbl" title="${esc(k)}"><span class="rank">${i + 1}</span>${isExt ? `<span class="ext-badge">.${esc(k)}</span>` : esc(k)}</span>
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
  const step = buckets.length > 30 ? Math.ceil(buckets.length / 10) : (buckets.length > 14 ? 2 : 1);
  const unitTitle = unit === "day" ? "Daily" : unit === "week" ? "Weekly" : "Monthly";
  return `<div class="panel anim-in"><h3>${esc(unitTitle)} ${esc(label.toLowerCase())} <small>${buckets.length} ${esc(unit)}${buckets.length === 1 ? "" : "s"}</small></h3>
    <div class="bar-chart${dense ? " dense" : ""}">${buckets.map((b, idx) => {
      const showLbl = idx === 0 || idx === buckets.length - 1 || idx % step === 0;
      const cls = b.count === 0 ? " zero" : (b.key === hotKey && max > 0 ? " hot" : "");
      const pct = max && b.count > 0 ? Math.max(5, (b.count / max) * 100) : 2;
      return `<div class="col${cls}" title="${esc(b.key)}: ${fmtN(b.count)}">
        <i style="height:${pct}%"></i>
        <span>${showLbl ? esc(b.label) : ""}</span>
      </div>`;
    }).join("")}</div>
  </div>`;
}

function renderRhythm(byHour, byDow) {
  if (!byHour || !byDow) return "";
  const hourMax = Math.max(0, ...byHour);
  const dowMax = Math.max(0, ...byDow);
  if (hourMax === 0 && dowMax === 0) return "";
  const peakHour = byHour.indexOf(hourMax);
  const peakDow = byDow.indexOf(dowMax);
  return `<div class="duo duo-wrap">
    <div class="panel anim-in">
      <h3>By hour (UTC) <small>${esc(timePersona(peakHour))} · ${esc(fmtHour(peakHour))}</small></h3>
      <div class="bar-chart dense mini">${byHour.map((c, h) => {
        const cls = c === 0 ? " zero" : (h === peakHour ? " hot" : "");
        const pct = hourMax && c > 0 ? Math.max(5, (c / hourMax) * 100) : 2;
        return `<div class="col${cls}" title="${esc(fmtHour(h))} UTC: ${fmtN(c)}">
          <i style="height:${pct}%"></i>
          <span>${h % 6 === 0 ? esc(fmtHour(h)) : ""}</span>
        </div>`;
      }).join("")}</div>
    </div>
    <div class="panel anim-in">
      <h3>By day of week <small>Peak ${esc(DOW_LABELS[peakDow])}</small></h3>
      <div class="bar-chart mini">${byDow.map((c, i) => {
        const cls = c === 0 ? " zero" : (i === peakDow ? " hot" : "");
        const pct = dowMax && c > 0 ? Math.max(5, (c / dowMax) * 100) : 2;
        return `<div class="col${cls}" title="${esc(DOW_LABELS[i])}: ${fmtN(c)}">
          <i style="height:${pct}%"></i>
          <span>${esc(DOW_LABELS[i])}</span>
        </div>`;
      }).join("")}</div>
    </div>
  </div>`;
}

function renderHighlights(s, ov) {
  const items = [];
  if (s.biggestFile) {
    items.push({ k: "Biggest file", v: fmtBytes(s.biggestFile[1]), d: s.biggestFile[0] });
  }
  if (s.fastestTransfer) {
    items.push({ k: "Fastest transfer", v: fmtSpeed(s.fastestTransfer[1]), d: s.fastestTransfer[0] });
  }
  if (s.longestStreak > 1) {
    items.push({ k: "Longest streak", v: `${fmtN(s.longestStreak)} days`, d: `${fmtN(s.activeDays)} active days total` });
  }
  if (ov && ov.mutualPeersCount > 0) {
    const names = (DATA.shared ? ov.mutualPeers : ov.mutualPeers.map((p) => maskPeer(p, anon))).slice(0, 3);
    items.push({
      k: "Mutual peers",
      v: `${fmtN(ov.mutualPeersCount)} peer${ov.mutualPeersCount === 1 ? "" : "s"}`,
      d: names.join(", ") + (ov.mutualPeersCount > names.length ? "…" : ""),
    });
  }
  if (!items.length) return "";
  return `<div class="highlights anim-in">${items.map((it) => `
    <div class="hl">
      <div class="k">${esc(it.k)}</div>
      <div class="v" title="${esc(it.v)}">${esc(it.v)}</div>
      <div class="d" title="${esc(it.d)}">${esc(it.d)}</div>
    </div>`).join("")}</div>`;
}

function render() {
  if (!DATA) return;
  const s = currentStats(dir);
  const ov = currentOverall();
  const maskOnDisplay = !DATA.shared && anon;
  const peersBytes = s.topPeersBytes.map(([k, v]) => [k, typeof v === "number" ? v : v.b]);
  const totalOk = s.succeeded || 1;
  const outcomeEntries = Object.entries(s.outcomes).sort((a, b) => b[1] - a[1]);
  const outcomeTotal = outcomeEntries.reduce((a, [, v]) => a + v, 0) || 1;
  const label = dir === "upload" ? "Uploads" : "Downloads";
  const showFolders = !hideFolders && s.topFolders && s.topFolders.length > 0;

  document.getElementById("recap").innerHTML = `
    <div class="cards anim-in">
      <div class="card"><div class="n">${fmtN(s.succeeded)}</div><div class="l">completed ${esc(dir)}s</div></div>
      <div class="card"><div class="n">${esc(fmtBytes(s.bytes))}</div><div class="l">data moved</div></div>
      <div class="card"><div class="n">${fmtN(s.peers)}</div><div class="l">unique peers</div></div>
      <div class="card hot"><div class="n">${s.busiest ? esc(shortDate(s.busiest)) : "—"}</div><div class="l">busiest day (${fmtN(s.busiestCount)})</div></div>
      <div class="card"><div class="n">${esc(fmtSpeed(s.avgSpeedBps))}</div><div class="l">avg speed</div></div>
      <div class="card mint"><div class="n">${s.successRate !== null ? s.successRate + "%" : "—"}</div><div class="l">success rate</div></div>
    </div>
    ${renderHighlights(s, ov)}
    ${renderTimeline(s.byDay, label)}
    ${renderRhythm(s.byHour, s.byDow)}
    ${hbars(dir === "upload" ? "Your #1 crowd-pleasers" : "Most fetched by you", s.topFiles, (v) => fmtN(v) + "×")}
    <div class="duo duo-wrap">
      ${hbars("Top peers by count", s.topPeersCount.map(([k, v]) => [maskPeer(k, maskOnDisplay), v]), (v) => fmtN(v) + "×")}
      ${hbars("Top peers by data", peersBytes.map(([k, b]) => [maskPeer(k, maskOnDisplay), b]), (v) => fmtBytes(v))}
    </div>
    ${hbars("File formats", s.fileTypes, (v) => fmtN(v), (v) => Math.round((v / totalOk) * 100) + "%", true)}
    ${showFolders ? hbars("Top folders", s.topFolders, (v) => fmtN(v)) : ""}
    <div class="panel anim-in"><h3>Transfer outcomes <small>${fmtN(s.attempted)} attempted</small></h3>
      <div class="seg">${outcomeEntries.map(([k, v]) => `<i title="${esc(k)}: ${fmtN(v)}" style="width:${(v / outcomeTotal) * 100}%;background:${OUTCOME_COLORS[k] || "#8b5cf6"}"></i>`).join("")}</div>
      <div class="legend">${outcomeEntries.map(([k, v]) => `<span><b style="background:${OUTCOME_COLORS[k] || "#8b5cf6"}"></b>${esc(k)} ${fmtN(v)}</span>`).join("")}</div>
    </div>`;
}

// ---- Wrapped Story Slides ----
function buildStorySlides() {
  const m = viewMeta();
  const ov = currentOverall();
  const up = currentStats("upload");
  const down = currentStats("download");
  const persona = computePersona(ov, up, down);
  const maskOnDisplay = !DATA.shared && anon;
  const primary = up.succeeded >= down.succeeded ? { s: up, verb: "shared", label: "uploads" } : { s: down, verb: "fetched", label: "downloads" };
  const topFile = primary.s.topFiles[0];
  const topPeer = primary.s.topPeersCount[0];
  const topExt = primary.s.fileTypes[0];

  const slides = [
    {
      theme: "theme-blue",
      eyebrow: m.year ? `${m.year} Soulseek Wrapped` : "Soulseek Wrapped",
      big: m.username,
      stat: fmtN(up.succeeded + down.succeeded),
      sub: `completed transfers moving ${fmtBytes(ov.uploadBytes + ov.downloadBytes)} across the network.`,
      chip: m.range ? `${m.range[0]} → ${m.range[1]}` : "slskd history",
    },
    {
      theme: "theme-orange",
      eyebrow: "Your P2P Persona",
      big: persona.title,
      stat: ov.shareRatio !== null ? `${ov.shareRatio.toFixed(2)}×` : (ov.uploadOnly ? "∞" : "—"),
      sub: `${persona.blurb} (${fmtBytes(ov.uploadBytes)} up · ${fmtBytes(ov.downloadBytes)} down)`,
      chip: ov.activeDays ? `${fmtN(ov.activeDays)} active days` : "",
    },
  ];

  if (topFile) {
    const extPct = topExt && primary.s.succeeded ? Math.round((topExt[1] / primary.s.succeeded) * 100) : null;
    slides.push({
      theme: "theme-slate",
      eyebrow: primary.label === "uploads" ? "Your #1 crowd-pleaser" : "Your #1 fetched file",
      big: topFile[0],
      stat: `${fmtN(topFile[1])}×`,
      sub: primary.label === "uploads"
        ? "Peers couldn't stop grabbing this one from your library."
        : "Your most frequently pulled file on the network.",
      chip: topExt && extPct ? `Top format: .${topExt[0].toUpperCase()} (${extPct}%)` : "",
    });
  }

  if (primary.s.busiest) {
    const peakHour = primary.s.byHour ? primary.s.byHour.indexOf(Math.max(...primary.s.byHour)) : null;
    slides.push({
      theme: "theme-mint",
      eyebrow: "Peak Soulseek Energy",
      big: `${primary.s.busiest} was your busiest day`,
      stat: `${fmtN(primary.s.busiestCount)}`,
      sub: `completed ${primary.label} in a single day` + (ov.longestStreak > 1 ? `, with a ${fmtN(ov.longestStreak)}-day active streak.` : "."),
      chip: peakHour !== null ? `${timePersona(peakHour)} · Peak ${fmtHour(peakHour)} UTC` : "",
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
  document.getElementById("story-next").textContent = STORY_IDX === STORY_SLIDES.length - 1 ? "Done ✓" : "Next →";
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
  const W = 1200, H = 720;
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");

  // White card background
  ctx.fillStyle = "#f7fbff";
  ctx.fillRect(0, 0, W, H);

  // Header gradient (slsknet.org style)
  const grad = ctx.createLinearGradient(0, 0, W, 180);
  grad.addColorStop(0, "#0177cf");
  grad.addColorStop(0.55, "#2ca0f5");
  grad.addColorStop(1, "#93d4ff");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, 185);

  const m = viewMeta();
  const ov = currentOverall();
  const up = currentStats("upload");
  const down = currentStats("download");
  const persona = computePersona(ov, up, down);
  const maskOnDisplay = !DATA.shared && anon;

  // Persona pill in header
  ctx.font = "700 15px system-ui, -apple-system, sans-serif";
  const pillText = `✦  ${persona.title.toUpperCase()}`;
  const pillW = ctx.measureText(pillText).width + 28;
  drawRoundedRect(ctx, 48, 22, pillW, 28, 14);
  ctx.fillStyle = "rgba(255,255,255,0.22)";
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.fillText(pillText, 62, 41);

  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 50px Georgia, 'Times New Roman', serif";
  ctx.fillText(m.year ? `${m.year} Soulseek Wrapped` : "Soulseek Wrapped", 48, 102);

  ctx.fillStyle = "#e8f5ff";
  ctx.font = "700 22px system-ui, -apple-system, sans-serif";
  ctx.fillText(truncateCanvasText(ctx, m.username, 700), 48, 136);

  ctx.fillStyle = "#d9effe";
  ctx.font = "17px system-ui, -apple-system, sans-serif";
  const rangeStr = m.range ? `${m.range[0]} → ${m.range[1]}  ·  ` : "";
  const ratioStr = ov.shareRatio !== null ? `  ·  Share ratio ${ov.shareRatio.toFixed(2)}×` : "";
  ctx.fillText(`${rangeStr}${fmtN(m.total)} transfers${ratioStr}`, 48, 166);

  // Two summary columns: Uploads & Downloads
  const cols = [
    { title: "↑  UPLOADS", s: up, x: 48, accent: "#0185E4" },
    { title: "↓  DOWNLOADS", s: down, x: 616, accent: "#0185E4" },
  ];
  for (const col of cols) {
    drawRoundedRect(ctx, col.x, 210, 536, 300, 16);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    ctx.strokeStyle = "#d4e6f6";
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.fillStyle = "#5a7d9e";
    ctx.font = "700 15px system-ui, -apple-system, sans-serif";
    ctx.fillText(col.title, col.x + 24, 244);

    ctx.fillStyle = col.accent;
    ctx.font = "800 40px system-ui, -apple-system, sans-serif";
    ctx.fillText(fmtBytes(col.s.bytes), col.x + 24, 294);

    ctx.fillStyle = "#243242";
    ctx.font = "600 19px system-ui, -apple-system, sans-serif";
    ctx.fillText(`${fmtN(col.s.succeeded)} files  ·  ${fmtN(col.s.peers)} peers`, col.x + 24, 328);

    ctx.font = "16px system-ui, -apple-system, sans-serif";
    const topFile = col.s.topFiles[0] ? `${col.s.topFiles[0][0]} (${fmtN(col.s.topFiles[0][1])}×)` : "—";
    const topPeer = col.s.topPeersCount[0] ? `${maskPeer(col.s.topPeersCount[0][0], maskOnDisplay)} (${fmtN(col.s.topPeersCount[0][1])}×)` : "—";
    const busiest = col.s.busiest ? `${col.s.busiest} (${fmtN(col.s.busiestCount)})` : "—";

    ctx.fillStyle = "#8596a8";
    ctx.fillText("Top file", col.x + 24, 368);
    ctx.fillStyle = "#243242";
    ctx.fillText(truncateCanvasText(ctx, topFile, 488), col.x + 24, 392);

    ctx.fillStyle = "#8596a8";
    ctx.fillText("Top peer", col.x + 24, 428);
    ctx.fillStyle = "#243242";
    ctx.fillText(truncateCanvasText(ctx, topPeer, 240), col.x + 24, 452);

    ctx.fillStyle = "#8596a8";
    ctx.fillText("Busiest day", col.x + 286, 428);
    ctx.fillStyle = "#E6742F";
    ctx.fillText(truncateCanvasText(ctx, busiest, 226), col.x + 286, 452);

    ctx.fillStyle = "#64748b";
    ctx.font = "15px system-ui, -apple-system, sans-serif";
    ctx.fillText(`Avg speed ${fmtSpeed(col.s.avgSpeedBps)}  ·  Success ${col.s.successRate !== null ? col.s.successRate + "%" : "—"}`, col.x + 24, 488);
  }

  // Mini timeline bar chart for currently selected direction
  const active = currentStats(dir);
  const { buckets } = bucketTimeline(active.byDay);
  drawRoundedRect(ctx, 48, 530, 1104, 126, 16);
  ctx.fillStyle = "#ffffff";
  ctx.fill();
  ctx.strokeStyle = "#d4e6f6";
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = "#243242";
  ctx.font = "600 16px Georgia, 'Times New Roman', serif";
  ctx.fillText(`${dir === "upload" ? "Upload" : "Download"} activity`, 72, 558);

  if (buckets.length) {
    const max = Math.max(1, ...buckets.map((b) => b.count));
    const chartX = 72, chartY = 572, chartW = 1056, chartH = 66;
    const gap = buckets.length > 40 ? 2 : 4;
    const barW = Math.max(2, (chartW - gap * (buckets.length - 1)) / buckets.length);
    const hotKey = buckets.reduce((a, b) => (b.count > a.count ? b : a), buckets[0]).key;
    buckets.forEach((b, i) => {
      const h = b.count > 0 ? Math.max(4, (b.count / max) * chartH) : 3;
      ctx.fillStyle = b.count === 0 ? "#e6f0f8" : (b.key === hotKey ? "#E6742F" : "#0185E4");
      ctx.fillRect(chartX + i * (barW + gap), chartY + chartH - h, barW, h);
    });
  }

  // Footer
  ctx.fillStyle = "#323E4D";
  ctx.fillRect(0, 676, W, 44);
  ctx.fillStyle = "#dce7f3";
  ctx.font = "15px system-ui, -apple-system, sans-serif";
  ctx.fillText("soulseek-wrapped.nymori.com  ·  parsed locally in your browser", 48, 703);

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
  const el = typeof document !== "undefined" ? document.getElementById("username") : null;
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
  document.getElementById("recap-username").value = DATA.source?.username === "your library" ? "" : (DATA.source?.username || "");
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
    `<span class="ok">Loaded ${fmtN(data.transfers.length)} transfers</span> — ${esc(sourceLabel)} · ${esc(rangeTxt)}.`;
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
    throw new Error("couldn't open this as a SQLite database — is it really transfers.db?");
  }
  const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='Transfers'");
  if (!tables.length || !tables[0].values.length) {
    db.close();
    throw new Error("no Transfers table in this database — is it from slskd?");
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
  if (!Array.isArray(data.transfers)) throw new Error("that JSON has no transfers array — expected a wrapped-data.json export.");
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
    history.replaceState(null, "", location.pathname);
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
  document.getElementById("recap-username").addEventListener("input", (e) => {
    if (!DATA || DATA.shared) return;
    const val = e.target.value.trim();
    document.getElementById("username").value = val;
    DATA.source.username = val || "your library";
    renderHero();
  });
  document.getElementById("year-filter").addEventListener("change", (e) => {
    selectedYear = e.target.value;
    renderHero();
    render();
  });

  document.getElementById("tab-up").addEventListener("click", () => { dir = "upload"; tab(); });
  document.getElementById("tab-down").addEventListener("click", () => { dir = "download"; tab(); });
  document.getElementById("export-png").addEventListener("click", () => renderShareCardPNG());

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
      status.textContent = `Share link copied (${(url.length / 1024).toFixed(1)} KB — stats only, no raw data, nothing uploaded).`;
    } catch (err) {
      status.textContent = "Couldn't copy the link: " + (err.message || err) + " — you can copy the URL from the address bar after sharing.";
    }
  });

  async function openHash() {
    if (!location.hash.startsWith("#s=")) return;
    try {
      showShared(await decodeShare(location.hash.slice(3)));
    } catch (err) {
      fail("Couldn't open this share link: " + (err.message || err));
      showView("upload");
    }
  }
  openHash();
  window.addEventListener("hashchange", openHash);

  function tab() {
    document.getElementById("tab-up").classList.toggle("on", dir === "upload");
    document.getElementById("tab-down").classList.toggle("on", dir === "download");
    render();
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    basename, folderOf, extension, parseTs, outcomeFrom, directionFrom, isWalMode,
    rowsToTransfers, buildTransfersQuery, computeStats, computeOverall, computePersona,
    bucketTimeline, fmtBytes, fmtSpeed, esc, buildSharePayload, encodeShare, decodeShare, sanitizePayload,
  };
}
