"""The dev clubs seed links an event to its host club only when nothing has.

In a full dev build the pipeline's host-club step runs first. It links each
event either to a current club or, where the host was never made a club, to the
old legacy club record, and the schema allows only one of the two. The clubs
seed then creates every seed club and links events to them by host name. It
must leave an event the host-club step already linked exactly as it found it,
whichever link it holds, and link only an event that holds neither.
"""
import csv
import os
import sqlite3
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SCHEMA_PATH = REPO_ROOT / "database" / "schema.sql"
LOADER = REPO_ROOT / "legacy_data" / "scripts" / "load_clubs_seed.py"
TS = "2026-01-01T00:00:00Z"
HOST = "Portland Footbag"


def _db(tmp_path: Path) -> Path:
    db = tmp_path / "footbag-test.db"
    con = sqlite3.connect(db)
    con.executescript(SCHEMA_PATH.read_text())
    con.executemany(
        "INSERT INTO tags (id, created_at, created_by, updated_at, updated_by, version, "
        "tag_normalized, tag_display, is_standard, standard_type) "
        "VALUES (?, ?, 'test', ?, 'test', 1, ?, ?, 1, ?)",
        [
            ("tag-other", TS, TS, "#club_other", "#club_other", "club"),
            ("tag-legacy", TS, TS, "#event_legacy", "#event_legacy", "event"),
            ("tag-current", TS, TS, "#event_current", "#event_current", "event"),
            ("tag-none", TS, TS, "#event_none", "#event_none", "event"),
        ],
    )
    con.execute(
        "INSERT INTO clubs (id, created_at, created_by, updated_at, updated_by, version, "
        "name, city, country, status, hashtag_tag_id) "
        "VALUES ('club-other', ?, 'test', ?, 'test', 1, 'Other Club', 'Elsewhere', "
        "'United States', 'active', 'tag-other')",
        (TS, TS),
    )
    con.execute(
        "INSERT INTO legacy_club_candidates (id, created_at, created_by, updated_at, updated_by, "
        "version, legacy_club_key, display_name, classification) "
        "VALUES ('lcc-old', ?, 'test', ?, 'test', 1, 'k-old', ?, 'onboarding_visible')",
        (TS, TS, HOST),
    )
    con.executemany(
        "INSERT INTO events (id, created_at, created_by, updated_at, updated_by, version, "
        "title, start_date, end_date, city, country, status, hashtag_tag_id, "
        "host_club_id, host_legacy_club_candidate_id) "
        "VALUES (?, ?, 'test', ?, 'test', 1, ?, '2005-06-01', '2005-06-02', 'Portland', "
        "'United States', 'completed', ?, ?, ?)",
        [
            ("2005_legacy_link", TS, TS, "Legacy Link Open", "tag-legacy", None, "lcc-old"),
            ("2005_current_link", TS, TS, "Current Link Open", "tag-current", "club-other", None),
            ("2005_no_link", TS, TS, "No Link Open", "tag-none", None, None),
        ],
    )
    con.commit()
    con.close()
    return db


def _inputs(tmp_path: Path) -> list[str]:
    clubs = tmp_path / "clubs.csv"
    with clubs.open("w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["legacy_club_key", "name", "country", "city", "description", "region",
                    "external_url"])
        w.writerow(["k-portland", HOST, "United States", "Portland", "", "Oregon", ""])
    events = tmp_path / "events.csv"
    events.write_text(
        "event_key,host_club\n"
        f"2005_legacy_link,{HOST}\n"
        f"2005_current_link,{HOST}\n"
        f"2005_no_link,{HOST}\n",
        encoding="utf-8",
    )
    return ["--clubs-csv", str(clubs), "--events-csv", str(events),
            "--verdicts-csv", str(tmp_path / "no-verdicts.csv")]


def _links(db: Path) -> dict[str, tuple]:
    with sqlite3.connect(db) as con:
        return {r[0]: (r[1], r[2]) for r in con.execute(
            "SELECT id, host_club_id, host_legacy_club_candidate_id FROM events")}


def test_seed_links_only_events_the_host_club_step_left_unlinked(tmp_path: Path) -> None:
    db = _db(tmp_path)
    env = {**os.environ, "NODE_ENV": "", "FOOTBAG_ENV": ""}
    result = subprocess.run(
        [sys.executable, str(LOADER), "--db", str(db), *_inputs(tmp_path)],
        capture_output=True, text=True, cwd=REPO_ROOT, env=env, timeout=120,
    )
    assert result.returncode == 0, result.stderr

    with sqlite3.connect(db) as con:
        seeded = con.execute("SELECT id FROM clubs WHERE name = ?", (HOST,)).fetchone()
    assert seeded is not None, "the seed club was not created"

    links = _links(db)
    # An event held on its legacy club record keeps it, and gains no club.
    assert links["2005_legacy_link"] == (None, "lcc-old")
    # An event already linked to a club keeps that club, not the name match.
    assert links["2005_current_link"] == ("club-other", None)
    # An event with neither link is linked to the seed club its host names.
    assert links["2005_no_link"] == (seeded[0], None)
