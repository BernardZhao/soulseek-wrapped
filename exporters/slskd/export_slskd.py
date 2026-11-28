#!/usr/bin/env python3
"""Export slskd transfer history to the Soulseek Wrapped common schema.

Reads transfers.db READ-ONLY (open it with mode=ro so we can never lock or
modify the live database — copy the file off the slskd host first and point
--db at the copy).

What slskd actually stores (verified 2026-11-27 against slskd 0.26.2,
Transfers table, 2,885 rows):
  Direction: 'Upload' / 'Download' (TEXT)
  Username, Filename (Windows-style backslash path, e.g. tracks\\file.mp3),
  Size, BytesTransferred, StateDescription ('Completed, Succeeded',
  'Completed, Errored', 'Completed, Rejected', 'Completed, TimedOut',
  'Completed, Aborted', 'Queued, Remotely', ...),
  RequestedAt / StartedAt / EndedAt, AverageSpeed, Removed (0/1).
  Batches table exists but was empty; transfers carry their own fields.
  No genre/artist/geo — filenames are the only content signal, and the
  exporter deliberately does NOT parse artist/title (file-type agnostic).

Usage:
  python3 export_slskd.py --db transfers.db --out wrapped-data.json \
      --username your-handle [--anonymize] [--client-version 0.26.2]
"""
import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
from datetime import datetime, timezone

STATE_MAP = {
    "Completed, Succeeded": "succeeded",
    "Completed, Errored": "errored",
    "Completed, Rejected": "rejected",
    "Completed, TimedOut": "timed_out",
    "Completed, Aborted": "aborted",
}

CORE_COLUMNS = [
    "Direction",
    "Username",
    "Filename",
    "Size",
    "BytesTransferred",
    "RequestedAt",
    "StartedAt",
    "EndedAt",
    "AverageSpeed",
]


def basename(filename):
    # slskd stores Windows-style paths; split on both separators.
    return filename.replace("\\", "/").rstrip("/").rsplit("/", 1)[-1]


def folder_of(filename):
    parts = [p for p in filename.replace("\\", "/").split("/") if p]
    if parts:
        parts.pop()
    return "/".join(parts) or "(root)"


def extension(filename):
    base = basename(filename)
    if "." not in base or (base.startswith(".") and base.count(".") == 1):
        return ""
    return base.rsplit(".", 1)[-1].lower()


def outcome_from(state_description, state):
    desc = str(state_description or "")
    if desc in STATE_MAP:
        return STATE_MAP[desc]
    hay = f"{desc} {state or ''}".lower()
    if "succeeded" in hay:
        return "succeeded"
    if "errored" in hay or "error" in hay:
        return "errored"
    if "rejected" in hay:
        return "rejected"
    if "timed out" in hay or "timedout" in hay or "timeout" in hay:
        return "timed_out"
    if "aborted" in hay:
        return "aborted"
    return "other"


def direction_from(value):
    s = str(value or "").lower()
    if s == "upload":
        return "upload"
    if s == "download":
        return "download"
    return None


def parse_ts(value):
    if not value:
        return None
    # slskd stores '2026-11-15 03:19:20.7677248' (no timezone; server local
    # time in practice UTC on the vault). Normalise to ISO with Z.
    # Python's %f takes at most 6 fractional digits; slskd writes 7.
    value = re.sub(r"(\.\d{6})\d+", r"\1", str(value))
    try:
        dt = datetime.fromisoformat(value.replace(" ", "T"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        else:
            dt = dt.astimezone(timezone.utc)
        return dt.isoformat().replace("+00:00", "Z")
    except ValueError:
        return value


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--db", required=True, help="path to a COPY of transfers.db")
    ap.add_argument("--out", required=True)
    ap.add_argument("--username", required=True, help="your Soulseek username")
    ap.add_argument("--client-version", default="0.26.2")
    ap.add_argument("--anonymize", action="store_true",
                    help="SHA-256 hash peer usernames (first 12 hex chars) instead of storing them")
    ap.add_argument("--salt", default="soulseek-wrapped",
                    help="salt for --anonymize hashing")
    args = ap.parse_args()

    if not os.path.exists(args.db):
        sys.exit(f"db not found: {args.db}")
    uri = "file:" + os.path.abspath(args.db) + "?mode=ro"
    conn = sqlite3.connect(uri, uri=True)
    present = [r[1] for r in conn.execute("PRAGMA table_info(Transfers)").fetchall()]
    if not present:
        conn.close()
        sys.exit("no Transfers table found in database")

    wanted = [c for c in CORE_COLUMNS if c in present]
    if "StateDescription" in present:
        wanted.append("StateDescription")
    elif "State" in present:
        wanted.append("State")

    order_clause = " ORDER BY RequestedAt" if "RequestedAt" in present else ""
    rows = conn.execute(f"SELECT {', '.join(wanted)} FROM Transfers{order_clause}").fetchall()
    conn.close()

    col_idx = {c: i for i, c in enumerate(wanted)}

    def get(row, name):
        i = col_idx.get(name)
        return row[i] if i is not None else None

    def peer(name):
        if not args.anonymize:
            return name or ""
        h = hashlib.sha256(f"{args.salt}:{name}".encode()).hexdigest()
        return "user-" + h[:12]

    transfers = []
    for row in rows:
        direction = direction_from(get(row, "Direction"))
        if not direction:
            continue
        raw_filename = get(row, "Filename") or ""
        transfers.append({
            "direction": direction,
            "peer": peer(get(row, "Username")),
            "filename": basename(raw_filename),
            "folder": folder_of(raw_filename),
            "extension": extension(raw_filename),
            "size_bytes": get(row, "Size") or 0,
            "bytes_transferred": get(row, "BytesTransferred") or 0,
            "outcome": outcome_from(get(row, "StateDescription"), get(row, "State")),
            "requested_at": parse_ts(get(row, "RequestedAt")),
            "started_at": parse_ts(get(row, "StartedAt")),
            "ended_at": parse_ts(get(row, "EndedAt")),
            "average_speed_bps": get(row, "AverageSpeed"),
        })

    stamps = [t["requested_at"] for t in transfers if t["requested_at"]]
    data = {
        "schema_version": 1,
        "generated_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "source": {
            "client": "slskd",
            "client_version": args.client_version,
            "username": args.username,
            "anonymized": args.anonymize,
        },
        "range": {
            "start": min(stamps) if stamps else None,
            "end": max(stamps) if stamps else None,
        },
        "transfers": transfers,
    }
    with open(args.out, "w") as f:
        json.dump(data, f, indent=2)
    up = sum(1 for t in transfers if t["direction"] == "upload" and t["outcome"] == "succeeded")
    down = sum(1 for t in transfers if t["direction"] == "download" and t["outcome"] == "succeeded")
    print(f"wrote {args.out}: {len(transfers)} transfers "
          f"({up} uploads succeeded, {down} downloads succeeded)")


if __name__ == "__main__":
    main()
