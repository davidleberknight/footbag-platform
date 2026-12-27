"""A public club's leadership candidates are the contacts its own old page names.

The old club page lists its contacts in order. The first is recorded as the
club's leader and the rest as co-leaders, and each is asked at sign-up whether
they lead it. Nobody is chosen by name order or by how large the roster is, and
a contact who never competed is still a candidate.

The same contacts decide two more things pinned here: whether a club's contact
has competed recently, which finds the person by account number before trying
the name, and which roster rows of a club outside the public group carry the
contact role.
"""
from __future__ import annotations

import csv
import importlib.util
import sqlite3
import sys
from pathlib import Path

import pandas as pd
import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
LEGACY = REPO_ROOT / "legacy_data"
SCRIPTS = LEGACY / "clubs" / "scripts"
SEED_CLUBS = LEGACY / "seed" / "clubs.csv"
SEED_MEMBERS = LEGACY / "seed" / "club_members.csv"
PERSONS = LEGACY / "event_results" / "canonical_input" / "persons.csv"


def _load(name: str):
    spec = importlib.util.spec_from_file_location(f"contacts_{name[:3]}", SCRIPTS / name)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


mod02 = _load("02_build_legacy_club_candidates.py")
mod03 = _load("03_build_legacy_person_club_affiliations.py")
mod04 = _load("04_build_club_bootstrap_leaders.py")
mod04a = _load("04a_compute_bootstrap_leader_signals.py")
mod07 = _load("07_load_bootstrap_leaders.py")


def _club(key: str, first: str, others: str = "", public: str = "1") -> dict:
    return {
        "club_key": key, "name": f"Club {key}", "contact_member_id": first,
        "other_contact_member_ids": others, "bootstrap_eligible": public,
        "confidence_score": "0.8",
    }


def _roster(key: str, account: str, name: str, person: str = "") -> dict:
    return {
        "club_key": key, "mirror_member_id": account, "display_name": name,
        "matched_person_id": person, "matched_person_name": name if person else "",
        "match_status": "MATCHED" if person else "NO_MATCH",
        "linkable_for_clubs": "1" if person else "0",
        "affiliation_confidence_score": "0.9" if person else "0.7",
    }


def _leaders(clubs: list[dict], roster: list[dict], accounts: dict | None = None) -> list[tuple]:
    out = mod04.build_leaders(pd.DataFrame(clubs), pd.DataFrame(roster), accounts or {})
    return [
        (r["club_key"], r["mirror_member_id"], r["role"], r["person_id"], r["person_name"])
        for r in out.to_dict("records")
    ]


# ─── who leads a public club ────────────────────────────────────────────────


def test_every_contact_is_a_leader_in_page_order_whatever_their_names():
    # Six recognised people; the first two alphabetically are not contacts.
    roster = [
        _roster("k", "1", "Aaron", "p1"), _roster("k", "2", "Bea", "p2"),
        _roster("k", "3", "Zoe", "p3"), _roster("k", "4", "Yan", "p4"),
        _roster("k", "5", "Cal", "p5"), _roster("k", "6", "Dee", "p6"),
    ]
    assert _leaders([_club("k", "3", "4|5")], roster) == [
        ("k", "3", "leader", "p3", "Zoe"),
        ("k", "4", "co_leader", "p4", "Yan"),
        ("k", "5", "co_leader", "p5", "Cal"),
    ]


def test_a_contact_who_never_competed_still_leads_the_club():
    roster = [_roster("k", "1", "Aaron", "p1"), _roster("k", "9", "Never Competed")]
    assert _leaders([_club("k", "9")], roster) == [
        ("k", "9", "leader", "", "Never Competed"),
    ]


def test_a_contact_is_found_by_account_number_when_the_names_differ():
    roster = [_roster("k", "9", "Old Spelling")]
    accounts = {"9": {"person_id": "p9", "person_name": "New Spelling"}}
    assert _leaders([_club("k", "9")], roster, accounts) == [
        ("k", "9", "leader", "p9", "New Spelling"),
    ]


def test_a_person_with_two_accounts_on_one_page_is_shown_once():
    roster = [_roster("k", "8", "Twice", "p8"), _roster("k", "9", "Twice", "p8")]
    assert _leaders([_club("k", "8", "9")], roster) == [("k", "8", "leader", "p8", "Twice")]


def test_only_the_public_group_gets_leadership_candidates():
    roster = [_roster("pub", "1", "Aaron", "p1"), _roster("old", "2", "Bea", "p2")]
    clubs = [_club("pub", "1"), _club("old", "2", public="0")]
    assert _leaders(clubs, roster) == [("pub", "1", "leader", "p1", "Aaron")]


def test_a_public_club_with_no_contact_shows_nobody_and_breaks_nothing():
    clubs = pd.DataFrame([_club("k", "")])
    roster = pd.DataFrame([_roster("k", "1", "Aaron", "p1")])
    out = mod04.build_leaders(clubs, roster, {})
    assert list(out["club_key"]) == []
    assert {"club_key", "mirror_member_id", "role", "person_id"}.issubset(out.columns)


# ─── the listed-contact signal ──────────────────────────────────────────────


@pytest.mark.parametrize("account, expected", [("3", 1), ("5", 1), ("4", 1), ("1", 0), ("", 0)])
def test_the_listed_contact_signal_is_true_for_any_of_the_contacts(account, expected):
    present, _ = mod04a.compute_listed_contact(
        {"mirror_member_id": account}, _club("k", "3", "5|4"))
    assert present == expected


# ─── has the contact competed recently ──────────────────────────────────────


def _contact_last_year(roster: list[dict], accounts: dict, universe: list[dict]) -> dict:
    clubs = pd.DataFrame([{"_club_key": "k", "contact_member_id": "9"}])
    out = mod02.compute_contact_member_last_year(
        clubs, pd.DataFrame(roster), pd.DataFrame(universe), accounts)
    return {k: int(v) for k, v in zip(out["_club_key"], out["contact_member_last_year"])}


def test_the_contacts_last_year_is_found_by_account_number_when_the_name_misses():
    assert _contact_last_year(
        [_roster("k", "9", "Old Spelling")],
        {"9": {"person_id": "p9", "person_name": "New Spelling"}},
        [{"person_id": "p9", "last_year": "2025"}],
    ) == {"k": 2025}


def test_the_account_number_outranks_a_namesake():
    assert _contact_last_year(
        [_roster("k", "9", "Same Name", "other")],
        {"9": {"person_id": "p9", "person_name": "Same Name"}},
        [{"person_id": "p9", "last_year": "2009"}, {"person_id": "other", "last_year": "2025"}],
    ) == {"k": 2009}


def test_a_contact_without_a_recorded_account_is_still_found_by_name():
    assert _contact_last_year(
        [_roster("k", "9", "Known Name", "p9")], {},
        [{"person_id": "p9", "last_year": "2021"}],
    ) == {"k": 2021}


# ─── the contact role on old club records ───────────────────────────────────


def _roles(clubs: list[dict], rows: list[tuple[str, str]]) -> list[str]:
    frame = pd.DataFrame([{"club_key": k, "mirror_member_id": m} for k, m in rows])
    return list(mod03.infer_roles(frame, pd.DataFrame(clubs)))


def test_contacts_keep_their_role_only_outside_the_public_group():
    # On a public club the contacts are already its leadership candidates, so a
    # contact role there would record the same person twice.
    clubs = [_club("old", "1", "2", public="0"), _club("pub", "1", "2", public="1")]
    rows = [("old", "1"), ("old", "2"), ("old", "3"), ("pub", "1"), ("pub", "2"), ("pub", "3")]
    assert _roles(clubs, rows) == ["contact", "contact", "member", "member", "member", "member"]


def test_a_roster_row_without_an_account_is_never_a_contact():
    clubs = [_club("old", "", public="0"), _club("other", "7", public="0")]
    assert _roles(clubs, [("old", ""), ("other", "7")]) == ["member", "contact"]


def test_the_contact_row_survives_when_a_merge_collapses_one_person():
    frame = pd.DataFrame({
        "club_key": ["k", "k"], "matched_person_id": ["p", "p"],
        "affiliation_confidence_score": [0.9, 0.9], "inferred_role": ["member", "contact"],
    })
    out = mod03.dedupe_resolved(frame)
    assert list(out["inferred_role"]) == ["contact"]


# ─── loading them ───────────────────────────────────────────────────────────


def test_the_loader_accepts_a_contact_without_a_record_and_refuses_an_unknown_person(
    tmp_path, monkeypatch,
):
    db = tmp_path / "footbag-test.db"
    con = sqlite3.connect(db)
    con.executescript((REPO_ROOT / "database" / "schema.sql").read_text(encoding="utf-8"))
    ts = "2026-01-01T00:00:00Z"
    con.execute(
        "INSERT INTO tags (id, created_at, created_by, updated_at, updated_by, version, "
        "tag_normalized, tag_display, is_standard, standard_type) "
        "VALUES ('t', ?, 'test', ?, 'test', 1, '#club_k', '#club_k', 1, 'club')", (ts, ts))
    con.execute(
        "INSERT INTO clubs (id, created_at, created_by, updated_at, updated_by, version, "
        "name, city, country, status, hashtag_tag_id) "
        "VALUES ('club-k', ?, 'test', ?, 'test', 1, 'Club k', 'X', 'Canada', 'active', 't')",
        (ts, ts))
    con.execute(
        "INSERT INTO legacy_club_candidates (id, created_at, created_by, updated_at, updated_by, "
        "version, legacy_club_key, display_name, classification, mapped_club_id) "
        "VALUES ('c', ?, 'test', ?, 'test', 1, 'k', 'Club k', 'pre_populate', 'club-k')",
        (ts, ts))
    con.commit()
    con.close()

    leaders = tmp_path / "leaders.csv"
    leaders.write_text(
        "club_key,club_name,person_id,person_name,mirror_member_id,role,status,"
        "affiliation_confidence_score,club_confidence_score,selection_rank,selection_reason\n"
        "k,Club k,,Never Competed,9,leader,provisional,0.7,0.8,1,listed_contact\n"
        "k,Club k,ghost,Unknown Person,8,co_leader,provisional,0.9,0.8,2,listed_contact\n",
        encoding="utf-8")
    monkeypatch.setattr(mod07, "LEADERS_CSV", leaders)
    monkeypatch.setattr(sys, "argv", [
        "07", "--db", str(db), "--apply",
        "--audit-out", str(tmp_path / "a.csv"), "--rollback-out", str(tmp_path / "r.sql")])
    status = mod07.main()

    con = sqlite3.connect(db)
    rows = con.execute(
        "SELECT club_id, legacy_member_id, role FROM club_bootstrap_leaders").fetchall()
    con.close()
    assert rows == [("club-k", "9", "leader")]
    assert status == 1


# ─── the committed data ─────────────────────────────────────────────────────


def _rows(path: Path) -> list[dict]:
    with path.open(encoding="utf-8", newline="") as handle:
        return list(csv.DictReader(handle))


def test_every_committed_club_would_open_with_its_first_contact_as_leader():
    # Any club can become public, so the whole list is checked.
    clubs = _rows(SEED_CLUBS)
    frame = pd.DataFrame([
        _club(c["legacy_club_key"], c["contact_member_id"], c["other_contact_member_ids"])
        for c in clubs])
    roster = pd.DataFrame([
        _roster(m["legacy_club_key"], m["mirror_member_id"], m["display_name"])
        for m in _rows(SEED_MEMBERS)])
    out = mod04.build_leaders(frame, roster, {})
    leaders = out[out["role"] == "leader"]
    assert dict(zip(leaders["club_key"], leaders["mirror_member_id"])) == {
        c["legacy_club_key"]: c["contact_member_id"] for c in clubs}
    assert [r["club_key"] for r in out.to_dict("records") if not r["person_name"]] == []


def test_every_committed_contact_is_on_that_clubs_roster_once():
    on_roster = {(m["legacy_club_key"], m["mirror_member_id"]) for m in _rows(SEED_MEMBERS)}
    several = 0
    for club in _rows(SEED_CLUBS):
        others = [x for x in club["other_contact_member_ids"].split("|") if x]
        listed = [club["contact_member_id"], *others]
        several += bool(others)
        assert len(set(listed)) == len(listed), club["name"]
        strangers = [x for x in listed if (club["legacy_club_key"], x) not in on_roster]
        assert strangers == [], club["name"]
    assert several == 73


def test_the_committed_records_find_a_contact_who_competed_under_another_spelling():
    # X-PRO's contact is recorded on the club page under a different spelling.
    accounts = mod04.load_persons_by_account(PERSONS)
    club = next(c for c in _rows(SEED_CLUBS) if c["legacy_club_key"] == "1240323964")
    assert "Lezama" in accounts[club["contact_member_id"]]["person_name"]
