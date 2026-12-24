"""
The built database keeps the host every imported event was linked to.

An event hosted by a club that is not listed yet points at that club's old
record, so its history follows if the club is listed later. Reloading the old
records clears those links without an error, because the column is set to null
when the record it names is deleted. The rebuild therefore links the hosts again
after the reload, and a check compares the finished database with the audit file
of that last run.

Run from repo root:
    python -m pytest legacy_data/tests/test_event_host_links_survive_reload.py -v
"""
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
CLUB_SCRIPTS = REPO_ROOT / "legacy_data" / "clubs" / "scripts"
RESOLVER = CLUB_SCRIPTS / "08_resolve_event_host_clubs.py"
CHECK = CLUB_SCRIPTS / "check_event_host_links.py"
TS = "2026-01-01T00:00:00Z"

EVENTS = ("listed", "hidden_a", "hidden_b", "federation", "hostless")
RECORDS = [("lcc-a", "k-a", "Hidden Crew"), ("lcc-b", "k-b", "Quiet Circle")]
LINKED = {
    "listed": ("club-alpha", None),
    "hidden_a": (None, "lcc-a"),
    "hidden_b": (None, "lcc-b"),
    "federation": (None, None),
    "hostless": (None, None),
}


def _load_records(conn: sqlite3.Connection) -> None:
    conn.executemany(
        """
        INSERT INTO legacy_club_candidates (
          id, created_at, created_by, updated_at, updated_by, version,
          legacy_club_key, display_name, classification
        ) VALUES (?, ?, 'test', ?, 'test', 1, ?, ?, 'onboarding_visible')
        """,
        [(rid, TS, TS, key, name) for rid, key, name in RECORDS],
    )


@pytest.fixture
def build(tmp_path: Path) -> Path:
    """A database whose events have been linked to their hosts once."""
    db = tmp_path / "footbag-test.db"
    conn = sqlite3.connect(db)
    conn.executescript((REPO_ROOT / "database" / "schema.sql").read_text())
    conn.executemany(
        """
        INSERT INTO tags (
          id, created_at, created_by, updated_at, updated_by, version,
          tag_normalized, tag_display, is_standard, standard_type
        ) VALUES (?, ?, 'test', ?, 'test', 1, ?, ?, 1, ?)
        """,
        [("tag-alpha", TS, TS, "#club_alpha", "#club_alpha", "club")]
        + [(f"tag-{e}", TS, TS, f"#event_{e}", f"#event_{e}", "event") for e in EVENTS],
    )
    conn.execute(
        """
        INSERT INTO clubs (
          id, created_at, created_by, updated_at, updated_by, version,
          name, city, country, status, hashtag_tag_id
        ) VALUES ('club-alpha', ?, 'test', ?, 'test', 1,
                  'Alpha Footbag Club', 'Alpha City', 'Canada', 'active', 'tag-alpha')
        """,
        (TS, TS),
    )
    conn.executemany(
        """
        INSERT INTO events (
          id, created_at, created_by, updated_at, updated_by, version,
          title, start_date, end_date, city, country, status, hashtag_tag_id
        ) VALUES (?, ?, 'test', ?, 'test', 1, ?, '2020-06-01', '2020-06-03',
                  'Alpha City', 'Canada', 'completed', ?)
        """,
        [(e, TS, TS, e, f"tag-{e}") for e in EVENTS],
    )
    _load_records(conn)
    conn.commit()
    conn.close()
    (tmp_path / "events.csv").write_text(
        "event_key,host_club\n"
        "listed,Alpha Footbag Club\n"
        "hidden_a,Hidden Crew\n"
        "hidden_b,Quiet Circle\n"
        "federation,NHSA\n"
        "hostless,\n",
        encoding="utf-8",
    )
    _link(db)
    return db


def _link(db: Path) -> None:
    result = subprocess.run(
        [sys.executable, str(RESOLVER), "--db", str(db),
         "--events-csv", str(db.parent / "events.csv"), "--apply",
         "--audit-out", str(db.parent / "audit.csv"),
         "--rollback-out", str(db.parent / "rollback.sql")],
        cwd=str(REPO_ROOT), capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stderr


def _check(db: Path, audit: Path | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(CHECK), "--db", str(db),
         "--audit", str(audit or db.parent / "audit.csv")],
        cwd=str(REPO_ROOT), capture_output=True, text=True, check=False)


def _change(db: Path, *statements: str) -> None:
    conn = sqlite3.connect(db)
    conn.execute("PRAGMA foreign_keys = ON")
    for statement in statements:
        conn.execute(statement)
    conn.commit()
    conn.close()


def _hosts(db: Path) -> dict:
    conn = sqlite3.connect(db)
    try:
        return {row[0]: row[1:] for row in conn.execute(
            "SELECT id, host_club_id, host_legacy_club_candidate_id FROM events")}
    finally:
        conn.close()


def test_a_reload_loses_the_links_and_linking_again_restores_each_one(build: Path) -> None:
    """Defect caught: the build finished clean with every old-record host gone,
    so a club listed after launch would never receive the events it hosted."""
    assert _hosts(build) == LINKED
    assert _check(build).returncode == 0

    conn = sqlite3.connect(build)
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("DELETE FROM legacy_club_candidates")
    _load_records(conn)
    conn.commit()
    conn.close()
    assert _hosts(build)["hidden_a"] == (None, None)

    lost = _check(build)
    assert lost.returncode == 1
    assert "ERROR: 2 of 5 event(s)" in lost.stderr

    _link(build)
    assert _hosts(build) == LINKED
    assert _check(build).returncode == 0


@pytest.mark.parametrize("statement", [
    # The totals still agree when two events swap or share a record.
    "UPDATE events SET host_legacy_club_candidate_id = 'lcc-b' WHERE id = 'hidden_a'",
    # An event whose host matched nothing gains a club nobody recorded.
    "UPDATE events SET host_club_id = 'club-alpha' WHERE id = 'federation'",
    # The source names no host at all, yet the event holds one.
    "UPDATE events SET host_club_id = 'club-alpha' WHERE id = 'hostless'",
])
def test_one_event_on_the_wrong_host_fails(build: Path, statement: str) -> None:
    """Defect caught: a check that only counted links passed an event credited
    to a club that did not host it."""
    _change(build, statement)
    wrong = _check(build)
    assert wrong.returncode == 1
    assert "ERROR: 1 of 5 event(s)" in wrong.stderr


def test_an_event_missing_from_the_database_fails(build: Path) -> None:
    """Defect caught: an event the run linked is dropped later in the build and
    the check, looking only at surviving events, says all is well."""
    _change(build, "DELETE FROM events WHERE id = 'hidden_a'")
    gone = _check(build)
    assert gone.returncode == 1
    assert "ERROR: 1 of 5 event(s)" in gone.stderr


def test_a_missing_audit_file_fails(build: Path) -> None:
    """Defect caught: with nothing to compare against, the check passes."""
    absent = _check(build, build.parent / "absent.csv")
    assert absent.returncode == 1
    assert "08_resolve_event_host_clubs.py" in absent.stderr


def test_an_audit_file_that_linked_nothing_fails(build: Path) -> None:
    """Defect caught: a linking run that resolved no host leaves a database with
    no links, which agrees with its own empty record."""
    audit = build.parent / "audit.csv"
    audit.write_text(audit.read_text(encoding="utf-8").splitlines()[0] + "\n", encoding="utf-8")
    _change(build, "UPDATE events SET host_club_id = NULL, host_legacy_club_candidate_id = NULL")
    empty = _check(build)
    assert empty.returncode == 1
    assert "linked no event" in empty.stderr
