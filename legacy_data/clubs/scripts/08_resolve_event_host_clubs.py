#!/usr/bin/env python3
"""
08_resolve_event_host_clubs.py

Phase H step 3 — resolve `events.host_club_id` from canonical event rows.

Background: step 08 in `event_results/scripts/` inserts events with
`host_club_id = NULL` by design (clubs don't exist yet at that point in
the pipeline). The cross-track linkage is established later, once both
events and clubs are in the DB: scan `event_results/canonical_input/events.csv`
for the `host_club` text, normalize-match against `clubs.name`, and
UPDATE `events.host_club_id` accordingly. A host that is an old record no
club was made from goes on `events.host_legacy_club_candidate_id` instead, so
the event reaches the club if that record ever becomes one. A host written
another way than the club writes itself is found through HOST_CLUB_ALIASES,
the table the classifier credits hosting by. Federation hosts
(NHSA, WFA) and any other host remain NULL in both.

Until 2026-05-18 this resolution lived in the dev-convenience
`legacy_data/scripts/load_clubs_seed.py:221-265`, which was removed
from production orchestration in commit 3cc3a97 (Phase H became the
sole creator of live clubs). The UPDATE logic was orphaned along with
the loader; this script restores it as a first-class Phase H step.

Reads:
  - `event_results/canonical_input/events.csv` (produced earlier in
    the pipeline by `pipeline/platform/export_canonical_platform.py`)
  - `clubs` table (created by Phase H step 06)
  - `legacy_club_candidates` (merged and still unlisted records)

Writes:
  - `events.host_club_id` and `events.host_legacy_club_candidate_id`, one or
    the other (UPDATE only; never INSERTs / DELETEs)

Idempotent: re-running produces no further changes after the first
successful application. All writes land in a single transaction.

Must run after the last step that replaces `legacy_club_candidates`: deleting an
old record clears the link of every event that names it. The local rebuild
reloads those records after the pipeline, so it runs this script again, and
check_event_host_links.py then compares the database with the audit file.

Preflight failures exit non-zero with operator-actionable messages:
  - events.csv missing → name the producer script
  - clubs table empty  → name Phase H step 06

Usage (from legacy_data/ or repo root):
    python clubs/scripts/08_resolve_event_host_clubs.py [--db path/to/footbag.db] [--events-csv path/to/events.csv]
"""

from __future__ import annotations

import argparse
import csv
import os
import re
import sys
try:
    import pysqlite3 as sqlite3
except ImportError:
    import sqlite3
import unicodedata
from datetime import datetime, timezone
from pathlib import Path


sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "scripts" / "lib"))
from db_cutover_guard import assert_maintainer_db_target  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _cutover_write_contract import (  # noqa: E402
    CutoverWrite, add_contract_args, report_artifacts, sql_literal,
)

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from club_curation import HOST_CLUB_ALIASES  # noqa: E402


SCRIPT_DIR = Path(__file__).resolve().parent
LEGACY_DATA_ROOT = SCRIPT_DIR.parent.parent  # legacy_data/
DEFAULT_EVENTS_CSV = LEGACY_DATA_ROOT / "event_results" / "canonical_input" / "events.csv"

AUDIT_FIELDS = [
    "action", "event_id", "host_club_text", "old_host_club_id",
    "new_host_club_id", "old_host_record_id", "new_host_record_id", "reason",
]


def make_snapshot(event_ids: set[str]):
    """The stamp columns of exactly the events this run would touch.

    Restricted to the planned ids rather than the whole table: an unrelated
    event edited elsewhere is not a reason to refuse a write that would not
    have touched it, and a check that refuses on movement it does not care
    about is one an operator learns to work around.
    """
    def snapshot(conn):
        return [row for row in conn.execute(
            "SELECT id, host_club_id, host_legacy_club_candidate_id, updated_at, updated_by "
            "FROM events ORDER BY id"
        ) if row[0] in event_ids]
    return snapshot


def rollback_statements(before: list[tuple]) -> list[str]:
    """Put each touched event's host and stamp back as they were."""
    lines = []
    for event_id, host_club_id, host_record_id, updated_at, updated_by in before:
        lines.append(
            f"UPDATE events SET host_club_id = {sql_literal(host_club_id)}, "
            f"host_legacy_club_candidate_id = {sql_literal(host_record_id)}, "
            f"updated_at = {sql_literal(updated_at)}, "
            f"updated_by = {sql_literal(updated_by)} "
            f"WHERE id = {sql_literal(event_id)};")
    return lines


def now_iso() -> str:
    return (
        datetime.now(timezone.utc)
        .replace(microsecond=0)
        .isoformat()
        .replace("+00:00", "Z")
    )


def normalize_name(s: str) -> str:
    """NFKD + strip combining marks + lowercase + drop leading numeric
    prefix ('12. Foo' → 'foo') + collapse non-alphanumerics to single
    spaces. Same shape as the load_clubs_seed.py:227 logic so the lookup
    behavior is preserved across the move."""
    s = unicodedata.normalize("NFKD", s or "")
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = s.lower()
    s = re.sub(r"^\d+\.\s*", "", s)
    s = re.sub(r"[^a-z0-9]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[1] if __doc__ else "")
    ap.add_argument(
        "--db",
        default=os.environ.get("FOOTBAG_DB_PATH", "database/footbag.db"),
    )
    ap.add_argument(
        "--events-csv",
        default=str(DEFAULT_EVENTS_CSV),
        help="canonical events.csv (default: legacy_data/event_results/canonical_input/events.csv)",
    )
    add_contract_args(ap, audit_default="event_host_clubs_audit.csv",
                      rollback_default="event_host_clubs_rollback.sql")
    args = ap.parse_args()

    # This step writes to events on the same workstation database as its three
    # Phase H siblings, and carried no target guard of its own: it was the one
    # writer here that would still have run against a restored post-cutover
    # snapshot.
    assert_maintainer_db_target(args.db, "08_resolve_event_host_clubs.py")

    db_path = Path(args.db)
    if not db_path.exists():
        print(f"ERROR: database not found at {db_path}", file=sys.stderr)
        return 1

    events_csv = Path(args.events_csv)
    if not events_csv.exists():
        print(
            f"ERROR: events CSV not found at {events_csv}.",
            file=sys.stderr,
        )
        print(
            "       pipeline/platform/export_canonical_platform.py produced the "
            "committed canonical_input, which ./run_pipeline.sh csv_only "
            "copies here; run that before this script.",
            file=sys.stderr,
        )
        return 1

    con = sqlite3.connect(db_path)
    con.execute("PRAGMA foreign_keys = ON")

    # Preflight: clubs must exist. Phase H step 06 is the producer.
    clubs_count = con.execute("SELECT COUNT(*) FROM clubs").fetchone()[0]
    if clubs_count == 0:
        print(
            "ERROR: clubs table is empty; nothing to resolve host_club_id "
            "against.",
            file=sys.stderr,
        )
        print(
            "       Run Phase H step 06 first: "
            "python clubs/scripts/06_cutover_pre_populated_clubs.py "
            "(or ./run_pipeline.sh csv_only).",
            file=sys.stderr,
        )
        con.close()
        return 1

    # Build normalized-name → club_id map. On duplicate normalized names,
    # WARN and use the first club_id when sorted alphabetically (deterministic
    # tie-break; the original load_clubs_seed.py path was non-deterministic
    # dict-overwrite). Real-data dupes are unexpected; this is a defensive
    # log path rather than a hard fail.
    name_to_club_ids: dict[str, list[str]] = {}
    for club_id, name in con.execute("SELECT id, name FROM clubs"):
        norm = normalize_name(name)
        if not norm:
            continue
        name_to_club_ids.setdefault(norm, []).append(club_id)
    # An event can name a record that was merged into a live club under another
    # name. A live club's own name always wins over a merged record's.
    merged_names: dict[str, list[str]] = {}
    for club_id, name in con.execute(
        "SELECT DISTINCT mapped_club_id, display_name FROM legacy_club_candidates "
        "WHERE mapped_club_id IS NOT NULL"
    ):
        norm = normalize_name(name)
        if norm and norm not in name_to_club_ids:
            merged_names.setdefault(norm, []).append(club_id)
    name_to_club_ids.update(merged_names)
    name_to_club_id: dict[str, str] = {}
    duplicate_groups: list[tuple[str, list[str]]] = []
    for norm, ids in name_to_club_ids.items():
        if len(ids) > 1:
            sorted_ids = sorted(ids)
            duplicate_groups.append((norm, sorted_ids))
            name_to_club_id[norm] = sorted_ids[0]
        else:
            name_to_club_id[norm] = ids[0]
    if duplicate_groups:
        print(
            f"WARN: {len(duplicate_groups)} normalized club name(s) map to "
            f"multiple club_ids; using the alphabetically-first id deterministically.",
            file=sys.stderr,
        )
        for norm, ids in duplicate_groups[:5]:
            print(f"      '{norm}' → {ids[0]} (also: {', '.join(ids[1:])})", file=sys.stderr)
        if len(duplicate_groups) > 5:
            print(f"      ... and {len(duplicate_groups) - 5} more", file=sys.stderr)

    # Old records still waiting to be confirmed or settled. Two under one name
    # cannot be told apart by the host text, so neither is guessed at.
    waiting_records: dict[str, list[str]] = {}
    for record_id, name in con.execute(
        "SELECT id, display_name FROM legacy_club_candidates "
        "WHERE mapped_club_id IS NULL AND lifecycle_state IS NULL "
        "AND classification != 'junk' ORDER BY id"
    ):
        norm = normalize_name(name)
        if norm:
            waiting_records.setdefault(norm, []).append(record_id)

    # Consulted only when no club or record really carries the written name.
    aliases = {normalize_name(k): normalize_name(v) for k, v in HOST_CLUB_ALIASES.items()}

    # Read canonical events.csv for host_club text.
    with events_csv.open("r", encoding="utf-8", newline="") as f:
        events_rows = list(csv.DictReader(f))

    ts = now_iso()
    host_unmatched: set[str] = set()
    no_host_text = 0
    not_in_events_table: set[str] = set()
    host_ambiguous: set[str] = set()
    planned: list[tuple[str, str | None, str | None]] = []
    audit: list[dict] = []

    # The events table decides which rows exist; reading that here rather than
    # inferring it from an UPDATE's rowcount is what lets the plan be written
    # down before the transaction opens.
    current_hosts: dict[str, tuple[str | None, str | None]] = {
        row[0]: (row[1], row[2]) for row in con.execute(
            "SELECT id, host_club_id, host_legacy_club_candidate_id FROM events")
    }

    for row in events_rows:
        host = (row.get("host_club") or "").strip()
        if not host:
            no_host_text += 1
            continue
        norm_host = normalize_name(host)
        if norm_host not in name_to_club_id and norm_host not in waiting_records:
            norm_host = aliases.get(norm_host, norm_host)
        club_id = name_to_club_id.get(norm_host)
        records = [] if club_id else waiting_records.get(norm_host, [])
        record_id = records[0] if len(records) == 1 else None
        if not club_id and not record_id:
            (host_ambiguous if records else host_unmatched).add(host)
            audit.append({
                "action": "skip", "event_id": row.get("event_key", ""),
                "host_club_text": host, "old_host_club_id": "",
                "new_host_club_id": "", "old_host_record_id": "",
                "new_host_record_id": "",
                "reason": ("host name matches more than one old record" if records
                           else "host name matches no live club or old record"),
            })
            continue
        event_key = row["event_key"]
        if event_key not in current_hosts:
            # event_key in canonical_input/events.csv but not in events table.
            # Should not happen on the normal pipeline path; report it.
            not_in_events_table.add(event_key)
            audit.append({
                "action": "skip", "event_id": event_key, "host_club_text": host,
                "old_host_club_id": "", "new_host_club_id": club_id or "",
                "old_host_record_id": "", "new_host_record_id": record_id or "",
                "reason": "event_key absent from the events table",
            })
            continue
        old = current_hosts[event_key]
        changed = old != (club_id, record_id)
        planned.append((event_key, club_id, record_id))
        audit.append({
            "action": "update" if changed else "restamp",
            "event_id": event_key, "host_club_text": host,
            "old_host_club_id": old[0] or "", "new_host_club_id": club_id or "",
            "old_host_record_id": old[1] or "", "new_host_record_id": record_id or "",
            "reason": "" if changed else "already resolved to this host",
        })

    planned_ids = {event_key for event_key, _, _ in planned}
    clubs_planned = sum(1 for _, club_id, _ in planned if club_id)
    records_planned = len(planned) - clubs_planned
    snapshot = make_snapshot(planned_ids)
    before = snapshot(con)

    contract = CutoverWrite("08_resolve_event_host_clubs.py", args,
                            audit_fields=AUDIT_FIELDS)
    contract.plan(
        con,
        snapshot=snapshot,
        audit_rows=audit,
        rollback_sql=rollback_statements(before),
        rollback_note=("Restores the host and the update stamp on exactly the "
                       "events this run would touch. Events it does not touch are "
                       "absent from this file rather than reset."),
    )
    report_artifacts(contract, len(planned))

    def write(cur) -> None:
        cur.executemany(
            "UPDATE events SET host_club_id = ?, host_legacy_club_candidate_id = ?, "
            "updated_at = ?, updated_by = 'phase_h_resolve' WHERE id = ?",
            [(club_id, record_id, ts, event_key) for event_key, club_id, record_id in planned],
        )

    written = contract.apply(con, write)
    host_matched = clubs_planned if written else 0
    record_matched = records_planned if written else 0

    con.close()

    print(
        f"Resolved host_club_id on {host_matched} events "
        f"({clubs_planned} planned); "
        f"kept the old record on {record_matched} events ({records_planned} planned); "
        f"{len(host_unmatched)} distinct host_club value(s) unmatched "
        f"(federation hosts and other hosts with no record are expected to be NULL); "
        f"{no_host_text} event rows had no host_club text."
    )
    if host_ambiguous:
        print(
            f"WARN: {len(host_ambiguous)} host_club value(s) match more than one old "
            f"record and were left unlinked: {sorted(host_ambiguous)[:5]}. Rule the pair "
            f"in overrides/club_duplicates.csv.",
            file=sys.stderr,
        )
    if not_in_events_table:
        print(
            f"WARN: {len(not_in_events_table)} canonical event_key(s) absent from "
            f"events table; sample: {list(sorted(not_in_events_table))[:5]}",
            file=sys.stderr,
        )

    return 0


if __name__ == "__main__":
    sys.exit(main())
