"""The totals stored on a player record are counted from the results linked to it.

A build links names to players, splits tied teams into separate results and
withholds some contests, so only the loaded results can say how many events and
results a player has. Loader 08 therefore counts both after the results are in,
and a figure typed in the seed never reaches the database.

The first competition year gets a default on the same pass: the earlier of the
recorded year and the first linked result.

Every expected figure below is worked out by hand from the seeded rows.
"""
from __future__ import annotations

import csv
import sqlite3
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SCHEMA_PATH = REPO_ROOT / "database" / "schema.sql"
LOADER_08 = "legacy_data/event_results/scripts/08_load_mvfp_seed_full_to_sqlite.py"

ANN = "aaaaaaaa-1111-1111-1111-111111111111"
BOB = "bbbbbbbb-2222-2222-2222-222222222222"
CAT = "cccccccc-3333-3333-3333-333333333333"
STUB = "dddddddd-4444-4444-4444-444444444444"
NO_RESULTS = "eeeeeeee-5555-5555-5555-555555555555"
CLUB_ONLY = "ffffffff-6666-6666-6666-666666666666"

SINGLES = "open_singles_net"
DOUBLES = "open_doubles_net"

PERSON_FIELDS = [
    "person_id", "person_name", "member_id", "country", "first_year", "last_year",
    "event_count", "placement_count", "bap_member", "bap_nickname",
    "bap_induction_year", "hof_member", "hof_induction_year", "freestyle_sequences",
    "freestyle_max_add", "freestyle_unique_tricks", "freestyle_diversity_ratio",
    "signature_trick_1", "signature_trick_2", "signature_trick_3", "source_scope",
]

# (event, discipline, placement, participant order, person, note)
RESULTS = [
    ("2001_open", SINGLES, 1, 1, ANN, ""),
    ("2001_open", DOUBLES, 1, 1, ANN, ""),
    ("2001_open", DOUBLES, 1, 2, BOB, ""),
    # Two teams share third place; the note puts the second in an entry of its own.
    ("2003_open", DOUBLES, 3, 1, ANN, ""),
    ("2003_open", DOUBLES, 3, 2, STUB, ""),
    ("2003_open", DOUBLES, 3, 3, BOB, "tied_team:2"),
    ("2003_open", DOUBLES, 3, 4, CAT, "tied_team:2"),
]

# Seed figures that no result supports, so any that survive are visible.
WRONG = {"event_count": "77", "placement_count": "88"}


def write_csv(path: Path, fieldnames: list[str], rows: list[dict]) -> None:
    with path.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=fieldnames)
        w.writeheader()
        w.writerows(rows)


def person(pid: str, name: str, first_year: str = "", scope: str = "CANONICAL",
           totals: dict | None = None) -> dict:
    row = dict.fromkeys(PERSON_FIELDS, "")
    row.update({"person_id": pid, "person_name": name, "first_year": first_year,
                "bap_member": "0", "hof_member": "0", "source_scope": scope})
    row.update(WRONG if totals is None else totals)
    return row


PEOPLE = [
    person(ANN, "Ann Early", first_year="1995"),
    person(BOB, "Bob Late", first_year="2002"),
    person(CAT, "Cat Blank"),
    person(STUB, "Stub Name", scope="UNRESOLVED_STUB", totals={}),
    person(NO_RESULTS, "Nora None", first_year="1980"),
]


def build_seed(seed_dir: Path, results: list[tuple]) -> Path:
    seed_dir.mkdir()
    events = sorted({r[0] for r in results})
    contests = sorted({r[:2] for r in results})
    places = sorted({r[:3] for r in results})
    write_csv(
        seed_dir / "seed_events.csv",
        ["event_key", "legacy_event_id", "year", "event_name", "event_slug",
         "start_date", "end_date", "city", "region", "country", "host_club",
         "status", "notes", "source"],
        [{"event_key": e, "legacy_event_id": e, "year": e[:4], "event_name": f"Open {e[:4]}",
          "event_slug": f"open_{e[:4]}", "start_date": f"{e[:4]}-06-01",
          "end_date": f"{e[:4]}-06-02", "city": "Town", "region": "State",
          "country": "United States", "host_club": "", "status": "completed",
          "notes": "", "source": "mirror"} for e in events],
    )
    write_csv(
        seed_dir / "seed_event_disciplines.csv",
        ["event_key", "discipline_key", "discipline_name", "discipline_category",
         "team_type", "sort_order", "coverage_flag", "notes"],
        [{"event_key": e, "discipline_key": d,
          "discipline_name": "Open Singles Net" if d == SINGLES else "Open Doubles Net",
          "discipline_category": "net",
          "team_type": "singles" if d == SINGLES else "doubles",
          "sort_order": "1", "coverage_flag": "partial", "notes": ""} for e, d in contests],
    )
    write_csv(
        seed_dir / "seed_event_results.csv",
        ["event_key", "discipline_key", "placement", "score_text", "notes", "source"],
        [{"event_key": e, "discipline_key": d, "placement": str(p), "score_text": "",
          "notes": "", "source": ""} for e, d, p in places],
    )
    write_csv(
        seed_dir / "seed_event_result_participants.csv",
        ["event_key", "discipline_key", "placement", "participant_order",
         "display_name", "person_id", "notes"],
        [{"event_key": e, "discipline_key": d, "placement": str(p),
          "participant_order": str(o), "display_name": f"Player {pid[:4]}",
          "person_id": pid, "notes": note} for e, d, p, o, pid, note in results],
    )
    write_csv(seed_dir / "seed_persons.csv", PERSON_FIELDS, PEOPLE)
    return seed_dir


def load(db: Path, seed_dir: Path) -> None:
    r = subprocess.run(
        [sys.executable, LOADER_08, "--db", str(db), "--seed-dir", str(seed_dir),
         "--no-backup"],
        cwd=str(REPO_ROOT), capture_output=True, text=True, timeout=120,
    )
    assert r.returncode == 0, f"load failed\n{r.stdout}\n{r.stderr}"


def loaded_db(tmp_path: Path) -> Path:
    db = tmp_path / "footbag-test.db"
    conn = sqlite3.connect(db)
    conn.executescript(SCHEMA_PATH.read_text(encoding="utf-8"))
    conn.execute(
        "INSERT INTO historical_persons (person_id, person_name, source_scope, source) "
        "VALUES (?, 'Club Person', 'PROVISIONAL', 'CLUB')", (CLUB_ONLY,))
    conn.commit()
    conn.close()
    load(db, build_seed(tmp_path / "seed1", RESULTS))
    return db


def stored(db: Path, columns: str) -> dict[str, tuple]:
    conn = sqlite3.connect(db)
    try:
        return {r[0]: r[1:] for r in conn.execute(
            f"SELECT person_id, {columns} FROM historical_persons")}
    finally:
        conn.close()


def test_totals_are_counted_from_the_linked_results(tmp_path):
    totals = stored(loaded_db(tmp_path), "event_count, placement_count")

    assert totals[ANN] == (2, 3), "two results at one event are one event and two results"
    assert totals[BOB] == (2, 2), "a tied team's own entry counts once"
    assert totals[CAT] == (1, 1)
    assert totals[STUB] == (1, 1), "a placeholder holding a result has real totals"
    assert totals[NO_RESULTS] == (0, 0), "a player with no result holds none"
    assert totals[CLUB_ONLY] == (None, None), "another loader's record is left alone"


def test_a_result_moved_to_another_player_corrects_both(tmp_path):
    """A merge or a corrected link is a changed result row; the next load must
    leave neither player with the old figure."""
    db = loaded_db(tmp_path)
    moved = [("2001_open", SINGLES, 1, 1, CAT, "") if r[:2] == ("2001_open", SINGLES) else r
             for r in RESULTS]

    load(db, build_seed(tmp_path / "seed2", moved))

    totals = stored(db, "event_count, placement_count")
    assert totals[ANN] == (2, 2)
    assert totals[CAT] == (2, 2)


def test_a_player_who_loses_every_result_keeps_nothing_from_them(tmp_path):
    """A wrong link lowers a first year too; correcting it must take that back."""
    db = loaded_db(tmp_path)

    load(db, build_seed(tmp_path / "seed2", [r for r in RESULTS if r[4] != CAT]))

    assert stored(db, "first_year, event_count, placement_count")[CAT] == (None, 0, 0)


def test_the_showcase_player_is_counted_with_everyone_else(tmp_path):
    conn = sqlite3.connect(loaded_db(tmp_path))
    try:
        rows = conn.execute(
            "SELECT event_count, placement_count FROM historical_persons "
            "WHERE person_name = 'Footbag Hacky'").fetchall()
    finally:
        conn.close()
    assert rows == [(1, 1)]


def test_first_year_defaults_to_the_first_linked_result(tmp_path):
    years = stored(loaded_db(tmp_path), "first_year")

    assert years[CAT] == (2003,), "a blank year takes the first result's"
    assert years[BOB] == (2001,), "a year later than the first result is corrected"
    assert years[ANN] == (1995,), "a recorded year earlier than any result stays"
    assert years[NO_RESULTS] == (1980,), "with no result the recorded year stays"
    assert years[CLUB_ONLY] == (None,)
