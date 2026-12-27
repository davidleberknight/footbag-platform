#!/usr/bin/env python3
"""
04_build_club_bootstrap_leaders.py

Names the leadership candidates of every club in the public group: the contacts
the club's own old page lists, in page order. The first is the leader and the
rest are co-leaders. Each is asked at sign-up whether they lead the club, and
until then no page shows them as its leader. Nobody else is proposed, because an
old roster says who once ticked a box, while the contacts are the people the
club itself named.

A contact is matched to a competition record by account number first, then by
the name match on the club's roster. One who never competed keeps a blank
person_id and is still a candidate; the account is what the row stands on.

A merged duplicate listing adds no candidates: only the kept club's page counts.

Reads:  clubs/out/legacy_club_candidates.csv          (script 02)
        clubs/out/legacy_person_club_affiliations.csv (script 03)
        event_results/canonical_input/persons.csv
Writes: clubs/out/club_bootstrap_leaders.csv
"""
from __future__ import annotations

import sys
from pathlib import Path
import pandas as pd

REPO_ROOT = Path(__file__).resolve().parents[3]

sys.path.insert(0, str(REPO_ROOT / "legacy_data" / "scripts"))
from club_curation import club_contact_ids, load_persons_by_account  # noqa: E402

CLUB_CANDIDATES_CSV = REPO_ROOT / "legacy_data" / "clubs" / "out" / "legacy_club_candidates.csv"
AFFILIATIONS_CSV = REPO_ROOT / "legacy_data" / "clubs" / "out" / "legacy_person_club_affiliations.csv"
PERSONS_CSV = REPO_ROOT / "legacy_data" / "event_results" / "canonical_input" / "persons.csv"

OUT_DIR = REPO_ROOT / "legacy_data" / "clubs" / "out"
OUT_CSV = OUT_DIR / "club_bootstrap_leaders.csv"

OUTPUT_COLUMNS = [
    "club_key",
    "club_name",
    "person_id",
    "person_name",
    "mirror_member_id",
    "role",
    "status",
    "affiliation_confidence_score",
    "club_confidence_score",
    "selection_rank",
    "selection_reason",
]


def require_columns(df: pd.DataFrame, required: set[str], label: str) -> None:
    missing = required - set(df.columns)
    if missing:
        raise ValueError(f"{label} missing required columns: {sorted(missing)}")


def norm_text(x: str) -> str:
    return " ".join(str(x).strip().split())


def build_leaders(
    clubs: pd.DataFrame, aff: pd.DataFrame, persons_by_account: dict[str, dict],
) -> pd.DataFrame:
    """One row per contact of each public club, in club then page order."""
    require_columns(
        clubs,
        {"club_key", "name", "bootstrap_eligible", "confidence_score",
         "contact_member_id", "other_contact_member_ids"},
        "legacy_club_candidates.csv",
    )
    require_columns(
        aff,
        {"club_key", "mirror_member_id", "display_name", "matched_person_id",
         "matched_person_name", "match_status", "linkable_for_clubs",
         "affiliation_confidence_score"},
        "legacy_person_club_affiliations.csv",
    )

    roster = {
        (norm_text(r["club_key"]), norm_text(r["mirror_member_id"])): r
        for r in aff.to_dict("records")
    }

    rows = []
    for club in clubs.to_dict("records"):
        if norm_text(club["bootstrap_eligible"]) != "1":
            continue
        club_key = norm_text(club["club_key"])
        shown: set[str] = set()
        rank = 0
        for account in club_contact_ids(club):
            entry = roster.get((club_key, account), {})
            person = persons_by_account.get(account)
            if person:
                person_id, person_name = person["person_id"], person["person_name"]
            elif entry.get("match_status") == "MATCHED" and str(entry["linkable_for_clubs"]) == "1":
                person_id, person_name = entry["matched_person_id"], entry["matched_person_name"]
            else:
                person_id, person_name = "", entry.get("display_name", "")
            if person_id and person_id in shown:
                continue
            shown.add(person_id)
            rank += 1
            rows.append({
                "club_key": club_key,
                "club_name": club["name"],
                "person_id": person_id,
                "person_name": person_name,
                "mirror_member_id": account,
                "role": "leader" if rank == 1 else "co_leader",
                "status": "provisional",
                "affiliation_confidence_score": entry.get("affiliation_confidence_score", ""),
                "club_confidence_score": club["confidence_score"],
                "selection_rank": rank,
                "selection_reason": "listed_contact",
            })

    return pd.DataFrame(rows, columns=OUTPUT_COLUMNS).sort_values(
        by=["club_key", "selection_rank"], kind="stable",
    ).reset_index(drop=True)


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    clubs = pd.read_csv(CLUB_CANDIDATES_CSV, dtype=str).fillna("")
    aff = pd.read_csv(AFFILIATIONS_CSV, dtype=str).fillna("")

    out = build_leaders(clubs, aff, load_persons_by_account(PERSONS_CSV))
    out.to_csv(OUT_CSV, index=False)

    public = int((clubs["bootstrap_eligible"] == "1").sum())
    led = out["club_key"].nunique()

    print(f"Wrote {len(out):,} rows to {OUT_CSV}")
    print()
    print("Summary:")
    print(f"  clubs in the public group:   {public:>4}")
    print(f"  clubs with a listed contact: {led:>4}")
    print(f"  clubs with none:             {public - led:>4}")
    print(f"  leader rows:                 {int((out['role'] == 'leader').sum()):>4}")
    print(f"  co_leader rows:              {int((out['role'] == 'co_leader').sum()):>4}")
    print(f"  with no competition record:  {int((out['person_id'] == '').sum()):>4}")


if __name__ == "__main__":
    main()
