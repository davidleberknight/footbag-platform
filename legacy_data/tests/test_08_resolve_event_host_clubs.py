"""
test_08_resolve_event_host_clubs.py
====================================

Verifies `legacy_data/clubs/scripts/08_resolve_event_host_clubs.py` —
the Phase H step that resolves `events.host_club_id` from canonical
`events.csv` host_club text against the live `clubs` table.

Contract pinned here:

  • Happy path: events whose `host_club` text normalizes to a club name
    in the `clubs` table get `host_club_id` stamped. Events with no
    `host_club` text stay NULL. Events whose `host_club` text doesn't
    match any club (federation hosts NHSA/WFA, or clubs absent from
    `clubs`) also stay NULL.
  • A host that is an old record no club was made from is kept on
    `host_legacy_club_candidate_id`, never guessed between two records.
  • Idempotency: re-running produces the same DB state.
  • Preflight: missing events.csv → ERROR + non-zero exit.
  • Preflight: empty clubs table → ERROR + non-zero exit.

Background: until 2026-05-18 this UPDATE logic lived in the dev-only
`scripts/load_clubs_seed.py:221-265`, which was removed from production
orchestration in commit 3cc3a97. The logic was ported to Phase H so
production retains event→club linkage.

Run from repo root:
    python -m pytest legacy_data/tests/test_08_resolve_event_host_clubs.py -v
"""
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
SCHEMA_PATH = REPO_ROOT / "database" / "schema.sql"
SCRIPT = REPO_ROOT / "legacy_data" / "clubs" / "scripts" / "08_resolve_event_host_clubs.py"


@pytest.fixture
def fresh_db(tmp_path: Path) -> Path:
    """Fresh on-disk SQLite DB with the project schema loaded."""
    db_path = tmp_path / "footbag-test.db"
    conn = sqlite3.connect(db_path)
    conn.executescript(SCHEMA_PATH.read_text())
    conn.close()
    return db_path


def _seed_clubs(db_path: Path) -> None:
    """Seed two clubs that the test events.csv can match against."""
    conn = sqlite3.connect(db_path)
    ts = "2026-01-01T00:00:00Z"
    # tags rows first (clubs.hashtag_tag_id FK target)
    conn.executemany(
        """
        INSERT INTO tags (
          id, created_at, created_by, updated_at, updated_by, version,
          tag_normalized, tag_display, is_standard, standard_type
        ) VALUES (?, ?, 'test', ?, 'test', 1, ?, ?, 1, 'club')
        """,
        [
            ("tag-alpha", ts, ts, "#club_alpha", "#club_alpha"),
            ("tag-beta",  ts, ts, "#club_beta",  "#club_beta"),
        ],
    )
    conn.executemany(
        """
        INSERT INTO clubs (
          id, created_at, created_by, updated_at, updated_by, version,
          name, city, country, status, hashtag_tag_id
        ) VALUES (?, ?, 'test', ?, 'test', 1, ?, ?, ?, 'active', ?)
        """,
        [
            ("club-alpha", ts, ts, "Alpha Footbag Club",  "Alpha City", "United States", "tag-alpha"),
            ("club-beta",  ts, ts, "Beta Footbag Crew",   "Beta City",  "Canada",        "tag-beta"),
        ],
    )
    conn.commit()
    conn.close()


def _seed_events(db_path: Path) -> None:
    """Seed three events: one matches club-alpha by host_club text,
    one is a federation host (NHSA, no match), one has no host_club text.
    All start with host_club_id=NULL as the canonical loader leaves them.
    Each event needs its own #event tag row (events.hashtag_tag_id is
    NOT NULL with FK to tags)."""
    conn = sqlite3.connect(db_path)
    ts = "2026-01-01T00:00:00Z"
    conn.executemany(
        """
        INSERT INTO tags (
          id, created_at, created_by, updated_at, updated_by, version,
          tag_normalized, tag_display, is_standard, standard_type
        ) VALUES (?, ?, 'test', ?, 'test', 1, ?, ?, 1, 'event')
        """,
        [
            ("tag-evt-alpha", ts, ts, "#event_alpha",       "#event_alpha"),
            ("tag-evt-fed",   ts, ts, "#event_federation",  "#event_federation"),
            ("tag-evt-nohost",ts, ts, "#event_no_host",     "#event_no_host"),
        ],
    )
    conn.executemany(
        """
        INSERT INTO events (
          id, created_at, created_by, updated_at, updated_by, version,
          title, start_date, end_date, city, country, status, hashtag_tag_id
        ) VALUES (?, ?, 'test', ?, 'test', 1, ?, '2020-06-01', '2020-06-03', ?, ?, 'completed', ?)
        """,
        [
            ("2020_alpha_open",   ts, ts, "Alpha Open",     "Alpha City", "United States", "tag-evt-alpha"),
            ("1985_federation",   ts, ts, "Federation Cup", "Boulder",    "United States", "tag-evt-fed"),
            ("2020_no_host",      ts, ts, "Hostless Event", "Somewhere",  "Mars",          "tag-evt-nohost"),
        ],
    )
    conn.commit()
    conn.close()


def _write_events_csv(path: Path) -> None:
    """events.csv mirroring the canonical_input shape (subset of columns
    the script actually reads: event_key + host_club)."""
    path.write_text(
        "event_key,host_club\n"
        "2020_alpha_open,Alpha Footbag Club\n"
        "1985_federation,NHSA\n"
        "2020_no_host,\n",
        encoding="utf-8",
    )


def _run(db_path: Path, events_csv: Path) -> subprocess.CompletedProcess[str]:
    # --apply because the resolver plans and stops without it, and the artifacts
    # go beside the test database rather than into the repository directory
    # their defaults name.
    return subprocess.run(
        [
            sys.executable, str(SCRIPT),
            "--db", str(db_path),
            "--events-csv", str(events_csv),
            "--apply",
            "--audit-out", str(db_path.parent / "host_clubs_audit.csv"),
            "--rollback-out", str(db_path.parent / "host_clubs_rollback.sql"),
        ],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        check=False,
    )


def test_happy_path_matches_only_real_clubs(fresh_db: Path, tmp_path: Path) -> None:
    """events whose host_club text matches a clubs.name get stamped;
    federation host (NHSA) stays NULL; empty host_club stays NULL."""
    _seed_clubs(fresh_db)
    _seed_events(fresh_db)
    events_csv = tmp_path / "events.csv"
    _write_events_csv(events_csv)

    result = _run(fresh_db, events_csv)
    assert result.returncode == 0, (
        f"Script failed.\nstdout: {result.stdout}\nstderr: {result.stderr}"
    )

    conn = sqlite3.connect(fresh_db)
    rows = dict(conn.execute(
        "SELECT id, host_club_id FROM events ORDER BY id"
    ).fetchall())
    conn.close()

    assert rows["2020_alpha_open"] == "club-alpha", (
        "Real-club host should be stamped with the matched club id."
    )
    assert rows["1985_federation"] is None, (
        "Federation host NHSA has no clubs row → host_club_id stays NULL."
    )
    assert rows["2020_no_host"] is None, (
        "Empty host_club text → host_club_id stays NULL (silently skipped)."
    )

    # Reporting line on stdout names the matched count and unmatched-distinct count.
    assert "Resolved host_club_id on 1 events" in result.stdout
    assert "1 distinct host_club value(s) unmatched" in result.stdout


def test_a_host_merged_into_another_club_links_to_that_club(
    fresh_db: Path, tmp_path: Path,
) -> None:
    """An event can name a record that was merged into a club of another name.
    Without following the merge the event loses its host and the club loses part
    of its history. A live club's own name still wins over a merged record's, and
    a record no club was made from links no club."""
    _seed_clubs(fresh_db)
    _seed_events(fresh_db)
    conn = sqlite3.connect(fresh_db)
    ts = "2026-01-01T00:00:00Z"
    conn.executemany(
        """
        INSERT INTO legacy_club_candidates (
          id, created_at, created_by, updated_at, updated_by, version,
          legacy_club_key, display_name, classification, mapped_club_id
        ) VALUES (?, ?, 'test', ?, 'test', 1, ?, ?, 'onboarding_visible', ?)
        """,
        [
            ("lcc-merged", ts, ts, "k-merged", "Old Beta Society", "club-beta"),
            ("lcc-clash", ts, ts, "k-clash", "Alpha Footbag Club", "club-beta"),
            ("lcc-hidden", ts, ts, "k-hidden", "Hidden Crew", None),
        ],
    )
    conn.commit()
    conn.close()
    events_csv = tmp_path / "events.csv"
    events_csv.write_text(
        "event_key,host_club\n"
        "2020_alpha_open,Alpha Footbag Club\n"
        "1985_federation,Old Beta Society\n"
        "2020_no_host,Hidden Crew\n",
        encoding="utf-8",
    )

    result = _run(fresh_db, events_csv)
    assert result.returncode == 0, result.stderr

    conn = sqlite3.connect(fresh_db)
    rows = dict(conn.execute("SELECT id, host_club_id FROM events").fetchall())
    conn.close()
    assert rows == {
        "2020_alpha_open": "club-alpha",
        "1985_federation": "club-beta",
        "2020_no_host": None,
    }


def test_a_host_that_is_not_listed_is_kept_as_its_old_record(
    fresh_db: Path, tmp_path: Path,
) -> None:
    """Nothing can link these events after launch, so a hidden club's history is
    lost unless the load keeps which record hosted them. A name two open records
    share is left alone rather than guessed, a closed or junk record is never
    used, and a later run with the club listed moves the event onto it."""
    _seed_clubs(fresh_db)
    _seed_events(fresh_db)
    conn = sqlite3.connect(fresh_db)
    ts = "2026-01-01T00:00:00Z"
    conn.executemany(
        """
        INSERT INTO legacy_club_candidates (
          id, created_at, created_by, updated_at, updated_by, version,
          legacy_club_key, display_name, classification, lifecycle_state
        ) VALUES (?, ?, 'test', ?, 'test', 1, ?, ?, ?, ?)
        """,
        [
            ("lcc-hidden", ts, ts, "k1", "Hidden Crew", "onboarding_visible", None),
            ("lcc-closed", ts, ts, "k2", "Hidden Crew", "onboarding_visible", "archived"),
            ("lcc-junk", ts, ts, "k3", "Hidden Crew", "junk", None),
            ("lcc-twin-a", ts, ts, "k4", "Twin Club", "dormant", None),
            ("lcc-twin-b", ts, ts, "k5", "Twin Club", "dormant", None),
        ],
    )
    conn.commit()
    conn.close()
    events_csv = tmp_path / "events.csv"
    events_csv.write_text(
        "event_key,host_club\n"
        "2020_alpha_open,Alpha Footbag Club\n"
        "1985_federation,Hidden Crew\n"
        "2020_no_host,Twin Club\n",
        encoding="utf-8",
    )

    def hosts() -> dict:
        conn = sqlite3.connect(fresh_db)
        try:
            return {row[0]: row[1:] for row in conn.execute(
                "SELECT id, host_club_id, host_legacy_club_candidate_id FROM events")}
        finally:
            conn.close()

    unlinked = {key: (None, None) for key in hosts()}
    first = _run(fresh_db, events_csv)
    assert first.returncode == 0, first.stderr
    kept = {
        "2020_alpha_open": ("club-alpha", None),
        "1985_federation": (None, "lcc-hidden"),
        "2020_no_host": (None, None),
    }
    assert hosts() == kept
    assert "Twin Club" in first.stderr

    undo = (fresh_db.parent / "host_clubs_rollback.sql").read_text(encoding="utf-8")
    conn = sqlite3.connect(fresh_db)
    conn.executescript(undo)
    conn.close()
    assert hosts() == unlinked

    assert _run(fresh_db, events_csv).returncode == 0
    conn = sqlite3.connect(fresh_db)
    conn.execute(
        "UPDATE legacy_club_candidates SET mapped_club_id = 'club-beta' WHERE id = 'lcc-hidden'")
    conn.commit()
    conn.close()
    assert _run(fresh_db, events_csv).returncode == 0
    assert hosts()["1985_federation"] == ("club-beta", None)


def test_a_host_written_another_way_links_to_the_club_it_means(
    fresh_db: Path, tmp_path: Path,
) -> None:
    """Two result pages write a club's name differently from the club's own page.
    Matching only the exact name leaves a World Championships with no host club,
    and loses the second event from a club not yet listed. A live club that
    really carries the written name still wins."""
    _seed_clubs(fresh_db)
    _seed_events(fresh_db)
    conn = sqlite3.connect(fresh_db)
    ts = "2026-01-01T00:00:00Z"
    conn.execute("UPDATE clubs SET name = 'Sole Purpose' WHERE id = 'club-alpha'")
    conn.execute(
        "INSERT INTO legacy_club_candidates (id, created_at, created_by, updated_at, "
        "updated_by, version, legacy_club_key, display_name, classification) "
        "VALUES ('lcc-jfk', ?, 'test', ?, 'test', 1, 'k', "
        "'Jyväskylän Footbag-klubi, JFK', 'onboarding_visible')", (ts, ts))
    conn.commit()
    events_csv = tmp_path / "events.csv"
    events_csv.write_text(
        "event_key,host_club\n"
        "2020_alpha_open,Sole Purpose Footbag Club\n"
        "1985_federation,Jyväskylän Footbag-klubi\n"
        "2020_no_host,NHSA\n",
        encoding="utf-8",
    )
    query = "SELECT id, host_club_id, host_legacy_club_candidate_id FROM events"

    result = _run(fresh_db, events_csv)
    assert result.returncode == 0, result.stderr
    assert {row[0]: row[1:] for row in conn.execute(query)} == {
        "2020_alpha_open": ("club-alpha", None),
        "1985_federation": (None, "lcc-jfk"),
        "2020_no_host": (None, None),
    }

    conn.execute("UPDATE clubs SET name = 'Sole Purpose Footbag Club' WHERE id = 'club-beta'")
    conn.commit()
    assert _run(fresh_db, events_csv).returncode == 0
    assert {row[0]: row[1] for row in conn.execute(query)}["2020_alpha_open"] == "club-beta"
    conn.close()


def test_idempotent_on_rerun(fresh_db: Path, tmp_path: Path) -> None:
    """Re-running produces the same DB state. No partial writes, no
    UPDATE drift, identical match counts."""
    _seed_clubs(fresh_db)
    _seed_events(fresh_db)
    events_csv = tmp_path / "events.csv"
    _write_events_csv(events_csv)

    first = _run(fresh_db, events_csv)
    assert first.returncode == 0

    conn = sqlite3.connect(fresh_db)
    first_rows = conn.execute(
        "SELECT id, host_club_id FROM events ORDER BY id"
    ).fetchall()
    conn.close()

    second = _run(fresh_db, events_csv)
    assert second.returncode == 0

    conn = sqlite3.connect(fresh_db)
    second_rows = conn.execute(
        "SELECT id, host_club_id FROM events ORDER BY id"
    ).fetchall()
    conn.close()

    assert first_rows == second_rows, (
        f"Idempotency broken: first={first_rows}, second={second_rows}"
    )


def test_missing_events_csv_exits_nonzero(fresh_db: Path, tmp_path: Path) -> None:
    """Preflight: events.csv absent → ERROR + non-zero exit + actionable
    message naming the producer script."""
    _seed_clubs(fresh_db)
    _seed_events(fresh_db)
    missing_csv = tmp_path / "does-not-exist.csv"

    result = _run(fresh_db, missing_csv)
    assert result.returncode != 0
    assert "ERROR: events CSV not found" in result.stderr
    assert "export_canonical_platform.py" in result.stderr


def test_empty_clubs_table_exits_nonzero(fresh_db: Path, tmp_path: Path) -> None:
    """Preflight: clubs table empty → ERROR + non-zero exit + actionable
    message naming Phase H step 06."""
    # No _seed_clubs() here — clubs table stays empty.
    _seed_events(fresh_db)
    events_csv = tmp_path / "events.csv"
    _write_events_csv(events_csv)

    result = _run(fresh_db, events_csv)
    assert result.returncode != 0
    assert "ERROR: clubs table is empty" in result.stderr
    assert "06_cutover_pre_populated_clubs.py" in result.stderr
