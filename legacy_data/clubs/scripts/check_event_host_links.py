#!/usr/bin/env python3
"""Check that every event in a built database still has the host it was linked to.

08_resolve_event_host_clubs.py links each imported event to its host club, or to
the host's old record when no listed club was made from it, and writes what it
decided to an audit file. A later build step can undo that without an error:
deleting an old record clears the link of every event that names it. This compares
the finished database with the audit file of the last linking run, event by event,
so a lost or changed link fails the build.

Read-only. Prints counts, never a name. Exits 1 when any event differs, when the
audit file is missing, or when it records no linked event, because an empty record
proves nothing.

Usage (from the repo root):
    python legacy_data/clubs/scripts/check_event_host_links.py --db database/footbag.db
"""

from __future__ import annotations

import argparse
import csv
import sys
try:
    import pysqlite3 as sqlite3
except ImportError:
    import sqlite3
from pathlib import Path

DEFAULT_AUDIT = Path(__file__).resolve().parents[1] / "out" / "event_host_clubs_audit.csv"

Host = tuple[str | None, str | None]


def main() -> int:
    ap = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    ap.add_argument("--db", required=True)
    ap.add_argument("--audit", default=str(DEFAULT_AUDIT),
                    help="audit file of the last 08_resolve_event_host_clubs.py run")
    args = ap.parse_args()

    audit = Path(args.audit)
    if not audit.is_file():
        print(f"ERROR: no audit file at {audit}; run 08_resolve_event_host_clubs.py --apply "
              "first (scripts/reset-local-db.sh does).", file=sys.stderr)
        return 1
    with audit.open(encoding="utf-8", newline="") as handle:
        recorded: dict[str, Host] = {
            row["event_id"]: (row["new_host_club_id"] or None, row["new_host_record_id"] or None)
            for row in csv.DictReader(handle)
        }
    clubs = sum(1 for club, _ in recorded.values() if club)
    records = sum(1 for _, record in recorded.values() if record)
    if not clubs and not records:
        print(f"ERROR: the linking run recorded in {audit} linked no event to a host.",
              file=sys.stderr)
        return 1

    con = sqlite3.connect(f"file:{Path(args.db).resolve()}?mode=ro", uri=True)
    held: dict[str, Host] = {
        row[0]: (row[1], row[2]) for row in con.execute(
            "SELECT id, host_club_id, host_legacy_club_candidate_id FROM events")
    }
    con.close()

    # An event the audit file does not name had no host in the source, so it must
    # hold none; one the database lacks differs whatever the file says of it.
    every = recorded.keys() | held.keys()
    wrong = sum(1 for event in every
                if event not in held or held[event] != recorded.get(event, (None, None)))
    if wrong:
        print(f"ERROR: {wrong} of {len(every)} event(s) no longer hold the host the last "
              f"linking run recorded in {audit}.", file=sys.stderr)
        return 1
    print(f"Every event holds its recorded host: {clubs} on a club, {records} on an old record.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
