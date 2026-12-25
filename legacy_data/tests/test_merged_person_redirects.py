"""A merged player's old page address leads to the player the merge kept.

Merging a duplicate deletes its record, so any link made to its page before the
merge would otherwise go dead. The loader that rebuilds the player records turns
each ruled merge into one redirect. A wrong redirect is worse than a dead link,
because it presents one person as another, so only a pair ruled one person counts.
"""
from __future__ import annotations

import csv
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
LOADER_08 = "legacy_data/event_results/scripts/08_load_mvfp_seed_full_to_sqlite.py"

KEPT = "aaaaaaaa-0000-0000-0000-000000000001"
OTHER = "aaaaaaaa-0000-0000-0000-000000000002"
RETIRED = "bbbbbbbb-0000-0000-0000-000000000001"
RETIRED_FIRST = "bbbbbbbb-0000-0000-0000-000000000002"
NOWHERE = "cccccccc-0000-0000-0000-000000000001"

SEED_FILES = {
    "seed_events.csv": ["event_key", "legacy_event_id", "year", "event_name", "event_slug",
                        "start_date", "end_date", "city", "region", "country", "host_club",
                        "status", "notes", "source"],
    "seed_event_disciplines.csv": ["event_key", "discipline_key", "discipline_name",
                                   "discipline_category", "team_type", "sort_order",
                                   "coverage_flag", "notes"],
    "seed_event_results.csv": ["event_key", "discipline_key", "placement", "score_text",
                               "notes", "source"],
    "seed_event_result_participants.csv": ["event_key", "discipline_key", "placement",
                                           "participant_order", "display_name", "person_id",
                                           "notes"],
}
RULING_FIELDS = ["pair_id", "alias_name", "canon_name", "alias_pid", "canon_pid", "status"]


def write_csv(path: Path, fields: list[str], rows: list[dict]) -> None:
    with path.open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=fields)
        writer.writeheader()
        writer.writerows(rows)


def ruling(pair_id: str, retired: str, kept: str, status: str = "SAME") -> dict:
    return {"pair_id": pair_id, "alias_name": f"Retired {pair_id}",
            "canon_name": f"Kept {pair_id}", "alias_pid": retired, "canon_pid": kept,
            "status": status}


@pytest.fixture
def db(tmp_path: Path) -> Path:
    path = tmp_path / "footbag-test.db"
    conn = sqlite3.connect(path)
    conn.executescript((REPO_ROOT / "database" / "schema.sql").read_text(encoding="utf-8"))
    conn.close()
    return path


def load(db: Path, people: list[str], rulings: list[dict]) -> subprocess.CompletedProcess:
    seed = db.parent / "seed"
    seed.mkdir(exist_ok=True)
    for name, fields in SEED_FILES.items():
        write_csv(seed / name, fields, [])
    write_csv(seed / "seed_persons.csv",
              ["person_id", "person_name", "source_scope"],
              [{"person_id": p, "person_name": f"Player {p[-1]}", "source_scope": "CANONICAL"}
               for p in people])
    write_csv(db.parent / "rulings.csv", RULING_FIELDS, rulings)
    return subprocess.run(
        [sys.executable, LOADER_08, "--db", str(db), "--seed-dir", str(seed),
         "--identity-rulings", str(db.parent / "rulings.csv"), "--no-backup"],
        cwd=str(REPO_ROOT), capture_output=True, text=True, timeout=120)


def redirects(db: Path) -> dict[str, str]:
    conn = sqlite3.connect(db)
    try:
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
        return dict(conn.execute(
            "SELECT retired_person_id, person_id FROM historical_person_redirects"))
    finally:
        conn.close()


def test_only_a_pair_ruled_one_person_gets_a_redirect(db: Path) -> None:
    undecided = {f"dddddddd-0000-0000-0000-00000000000{i}": status for i, status in
                 enumerate(["DIFFERENT", "CANNOT_TELL", "REVIEW", "RESOLVED"])}
    result = load(db, [KEPT, OTHER], [
        ruling("R-1", RETIRED, KEPT),
        *(ruling(f"R-{s}", pid, KEPT, s) for pid, s in undecided.items()),
    ])
    assert result.returncode == 0, result.stderr
    assert redirects(db) == {RETIRED: KEPT}


def test_a_record_that_still_exists_keeps_its_own_page(db: Path) -> None:
    result = load(db, [KEPT, OTHER], [ruling("R-1", OTHER, KEPT), ruling("R-2", RETIRED, KEPT)])
    assert result.returncode == 0, result.stderr
    assert redirects(db) == {RETIRED: KEPT}


def test_a_chain_of_merges_leads_to_the_record_that_remains(db: Path) -> None:
    result = load(db, [KEPT], [
        ruling("R-1", RETIRED_FIRST, RETIRED), ruling("R-2", RETIRED, KEPT)])
    assert result.returncode == 0, result.stderr
    assert redirects(db) == {RETIRED_FIRST: KEPT, RETIRED: KEPT}


def test_a_ruling_that_leads_nowhere_is_named_and_left_out(db: Path) -> None:
    result = load(db, [KEPT], [
        ruling("R-1", RETIRED, KEPT), ruling("R-9", RETIRED_FIRST, NOWHERE)])
    assert result.returncode == 0, result.stderr
    assert redirects(db) == {RETIRED: KEPT}
    assert "R-9: Retired R-9 -> Kept R-9" in result.stdout


def test_one_retired_record_ruled_into_two_people_stops_the_load(db: Path) -> None:
    result = load(db, [KEPT, OTHER], [ruling("R-1", RETIRED, KEPT), ruling("R-2", RETIRED, OTHER)])
    assert result.returncode != 0
    assert "R-1" in result.stderr and "R-2" in result.stderr
    assert redirects(db) == {}


def test_a_kept_record_can_itself_be_merged_on_a_later_load(db: Path) -> None:
    first = [ruling("R-1", RETIRED, OTHER)]
    assert load(db, [KEPT, OTHER], first).returncode == 0
    assert redirects(db) == {RETIRED: OTHER}
    result = load(db, [KEPT], [*first, ruling("R-2", OTHER, KEPT)])
    assert result.returncode == 0, result.stderr
    assert redirects(db) == {RETIRED: KEPT, OTHER: KEPT}


def test_the_committed_rulings_never_join_the_two_players_named_vu() -> None:
    """Tu Vu and Tuan Vu were teammates and are ruled two people."""
    with (REPO_ROOT / "legacy_data/overrides/identity_review_queue.csv").open(
            encoding="utf-8", newline="") as f:
        joined = [r["pair_id"] for r in csv.DictReader(f)
                  if r["status"] == "SAME" and {r["alias_name"], r["canon_name"]} == {"Tu Vu", "Tuan Vu"}]
    assert joined == []
