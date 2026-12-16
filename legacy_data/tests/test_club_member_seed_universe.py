"""
test_club_member_seed_universe.py
=================================

The club-member seed names only clubs the club seed contains.

Both seeds are committed and edited by hand. A member row whose club is not in
the club seed is a roster for a club the site does not have, so the two files
disagree about which clubs exist. Asserted over the committed artifacts, because
that is what ships.

Run from repo root:
    python -m pytest legacy_data/tests/test_club_member_seed_universe.py -v
"""
from __future__ import annotations

import csv
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SEED_DIR = REPO_ROOT / "legacy_data" / "seed"
CLUBS_CSV = SEED_DIR / "clubs.csv"
MEMBERS_CSV = SEED_DIR / "club_members.csv"


def _keys(path: Path, column: str) -> list[str]:
    with path.open(newline="", encoding="utf-8") as handle:
        return [(row.get(column) or "").strip() for row in csv.DictReader(handle)]


def test_every_member_row_names_a_club_the_seed_contains():
    clubs = set(_keys(CLUBS_CSV, "legacy_club_key"))
    assert clubs, "the club seed parsed into no keys"

    members = _keys(MEMBERS_CSV, "legacy_club_key")
    assert members, "the member seed parsed into no rows"

    orphans = sorted({key for key in members if key not in clubs})
    assert not orphans, (
        f"{len(orphans)} club key(s) appear in club_members.csv and not in "
        f"clubs.csv: {orphans[:8]}. Remove those member rows, or add the club "
        f"to clubs.csv, by hand.")
