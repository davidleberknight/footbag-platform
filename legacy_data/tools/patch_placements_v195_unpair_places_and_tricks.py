#!/usr/bin/env python3
"""
patch_placements_v195_unpair_places_and_tricks.py

Corrects fifteen lock rows that pair a player with a home town, a club or a trick
name as if the two were a team.

The event pages print one player per place, followed by where they come from or the
trick they landed: "1.Scott Bevier - Oxford, Ohio", "7. Taishi Ishida (Japan) -
Alpine Smog", "1. Zerg : Phoenix / Rip Walk / PS Whirl". The text after the player
was read as a second player. Each row keeps its place and becomes the player alone,
with the identity the lock already gives that player; a player with no identity
stays an unresolved name.

The 2005 Sick 3 first place already has a row for Zerg alone, so its paired row is
dropped rather than rewritten.

The file is rewritten line by line: every other line is copied through byte for
byte. Each row is checked against the text it must hold before anything is written.
A second run stops on that check; checking out the file is the rollback.

Usage (from legacy_data/):
    .venv/bin/python tools/patch_placements_v195_unpair_places_and_tricks.py
"""

from __future__ import annotations

import csv
import io
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from pipeline.identity.alias_resolver import normalize_name  # noqa: E402

PBP = ROOT / "inputs" / "identity_lock" / "Placements_ByPerson.csv"
PT = ROOT / "inputs" / "identity_lock" / "Persons_Truth_Final.csv"

# (event, division, place, paired text) -> (player, person id); a blank id is an
# unresolved name, and None drops the row.
ROWS: dict[tuple[str, str, str, str], tuple[str, str] | None] = {
    ("1045628278", "Intermediate Routines", "1", "Chad Ellen / Ontario Guelph"):
        ("Chad Ellen", "74447ea5-f452-5635-91ba-e1236110fd3d"),
    ("1045628278", "Intermediate Routines", "3", "Jordan Moir / Ontario Guelph"):
        ("Jordan Moir", "1def020d-d02c-5d7a-9744-3b4451c38ee6"),
    ("1045628278", "Intermediate Shred30", "2", "Matt Emmings / British Victoria"):
        ("Matt Emmings", "8fc2faf7-21e5-501f-94b7-bb5d3f037d01"),
    ("1045628278", "Intermediate Shred30", "3", "Nick Miller / Pennsylvania Langhorne"):
        ("Nick Miller", "c9fc7508-8c52-5188-b931-9ca02ee55ddc"),
    ("1045628278", "Pro Routines", "1", "Scott Bevier / Ohio Oxford"):
        ("Scott Bevier", "e1b0b026-9914-5ebb-8321-fe835ac96c25"),
    ("1045628278", "Pro Shred30", "1", "Scott Bevier / Ohio Oxford"):
        ("Scott Bevier", "e1b0b026-9914-5ebb-8321-fe835ac96c25"),
    ("1058378281", "Women's Freestyle", "2", "Jocelyn Sandoval / Dallas DFC"):
        ("Jocelyn Sandoval", "1cbaa989-68df-5416-984a-564f619af31f"),
    ("1103297805", "Sick 3", "1", "Zerg / Rip Walk"): None,
    ("1103297805", "Sick 3", "3", "Leuch / Rip Walk"): ("Leuch", ""),
    ("1124840254", "Open Sick 1", "2", "Andrew Grant / Symple Foodprocessor"):
        ("Andrew Grant", "8606f658-92cd-570c-bf5e-2865de4a9b48"),
    ("1191627566", "Intermediate Circle", "1", "David B. / New Paltz"): ("David B.", ""),
    ("1417735560", "Open Sick Trick", "3", "Mariusz Wilk / Alpine Whirlgig"):
        ("Mariusz Wilk", "4ad82639-801d-5c4b-aae6-f07e5dfe67d2"),
    ("1417735560", "Open Sick Trick", "7", "Taishi Ishida / Alpine Smog"):
        ("Taishi Ishida", "b7d020fd-3376-5224-9aa6-d56ae56ad9cb"),
    ("1417735560", "Open Sick Trick", "8", "Jakub Mosciszewski / Phasing Rev"):
        ("Jakub Mosciszewski", "7a8314b4-2af9-584d-bd79-4af7a74d9c21"),
    ("1417735560", "Women's Sick Trick", "1", "Verena Lenneis / Food Processor"):
        ("Verena Lenneis", "205ca842-1055-506b-8c48-118afc6ae681"),
}


def _write_row(row: dict[str, str], header: list[str]) -> str:
    buf = io.StringIO()
    csv.writer(buf, lineterminator="").writerow([row[h] for h in header])
    return buf.getvalue()


def main() -> None:
    for p in (PBP, PT):
        if not p.exists():
            print(f"ERROR: {p} not found; it is committed, restore it from git", file=sys.stderr)
            sys.exit(1)
    with PT.open(newline="", encoding="utf-8") as f:
        names = {r["effective_person_id"]: r["person_canon"] for r in csv.DictReader(f)}
    for new in ROWS.values():
        if new and new[1] and names.get(new[1]) != new[0]:
            raise AssertionError(f"persons truth holds {names.get(new[1])!r} for {new[1]}, not {new[0]!r}")

    raw = PBP.read_bytes().decode("utf-8")
    if "\r\n" in raw:
        raise AssertionError(f"{PBP.name}: expected LF line endings")
    lines = raw.split("\n")
    header = next(csv.reader([lines[0]]))
    parsed = [dict(zip(header, next(csv.reader([ln])))) if ln else {} for ln in lines[1:]]
    if not any(
        r and (r["event_id"], r["division_canon"], r["place"], r["competitor_type"], r["person_canon"])
        == ("1103297805", "Sick 3", "1", "player", "Zerg") for r in parsed
    ):
        raise AssertionError("no row for Zerg alone at 2005 Sick 3 first; its paired row must not be dropped")

    out, seen = [lines[0]], []
    for line, r in zip(lines[1:], parsed):
        key = (r["event_id"], r["division_canon"], r["place"], r["team_display_name"]) if r else None
        if key not in ROWS:
            out.append(line)
            continue
        if r["competitor_type"] != "team" or r["person_id"]:
            raise AssertionError(f"{key}: not an unlinked team row")
        seen.append(key)
        new = ROWS[key]
        if new is None:
            continue
        name, pid = new
        if pid and pid not in r["team_person_key"].split("|"):
            raise AssertionError(f"{key}: the row does not name {pid}")
        r.update(competitor_type="player", person_id=pid, team_person_key="", person_canon=name,
                 team_display_name="", person_unresolved="" if pid else "1", norm=normalize_name(name),
                 coverage_flag=r["coverage_flag"] if pid else "unresolved")
        out.append(_write_row(r, header))
    if sorted(seen) != sorted(ROWS):
        raise AssertionError(f"placements: expected each row once, missing {sorted(set(ROWS) - set(seen))} (already corrected?)")

    PBP.write_bytes("\n".join(out).encode("utf-8"))
    print(f"{PBP.relative_to(ROOT)}: {len(seen) - 1} rows now hold the player alone, 1 duplicate dropped")


if __name__ == "__main__":
    main()
