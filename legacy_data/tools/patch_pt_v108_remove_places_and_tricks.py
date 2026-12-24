#!/usr/bin/env python3
"""
patch_pt_v108_remove_places_and_tricks.py

Removes thirteen records from the persons registry that are text from a results
page, not people: five home towns, six tricks, a club and a heading.

The event pages print a player followed by a town, a club or a trick, and the text
after the player was minted as a second person:

    1.Scott Bevier - Oxford, Ohio
    2. Jocelyn Sandoval - Dallas DFC
    7. Taishi Ishida (Japan) - Alpine Smog

"Of All Pools" comes from the pool heading "3rd of all pools". No player is lost:
each keeps their own record and result. The placement rows that named these records
are corrected by patch_placements_v195_unpair_places_and_tricks.py, which runs first.

Persons_Truth_Final.csv is rewritten line by line: the thirteen rows are deleted and
every other line is copied through byte for byte. The patch checks, before writing,
that each record carries the expected name and no account link, and that no
placement, display-name or alias row names it. A second run stops on its
pre-condition checks; checking out the file is the rollback.

Usage (from legacy_data/):
    .venv/bin/python tools/patch_pt_v108_remove_places_and_tricks.py
"""

from __future__ import annotations

import csv
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PT = ROOT / "inputs" / "identity_lock" / "Persons_Truth_Final.csv"
PBP = ROOT / "inputs" / "identity_lock" / "Placements_ByPerson.csv"
DISPLAY = ROOT / "inputs" / "identity_lock" / "Person_Display_Names_v1.csv"
ALIASES = ROOT / "overrides" / "person_aliases.csv"

DOOMED = {
    "ff61e6f1-ddee-5f7d-aa31-7b689d602033": "Alpine Smog",
    "54921e82-57a6-55ce-bc52-aa7218fc6c4f": "Alpine Whirlgig",
    "bc2d057c-f74b-54bd-accd-78440b84214d": "Food Processor",
    "dab6b1fc-0f5c-5d40-88a9-fdb99cc76497": "Phasing Rev",
    "aa072ca1-bc85-5550-bd94-1d2ae96a22e1": "Rip Walk",
    "544393b5-01e8-5a52-a46b-59487a761e37": "Symple Foodprocessor",
    "dedeb265-0b57-5729-89be-8382b2fd4e8b": "British Victoria",
    "19e2e21d-c5fe-5039-8db1-f2f5aa4bba8b": "New Paltz",
    "d0ad2839-ffe6-574b-bc87-c5b9fd6130e2": "Ohio Oxford",
    "e9640e77-ec4a-5526-addc-91ca3c438c95": "Ontario Guelph",
    "3da8df16-6a2a-5b1b-91db-63bad5d5f474": "Pennsylvania Langhorne",
    "8127198e-116c-5fb4-a004-d62f285f210e": "Dallas DFC",
    "5b02851d-7234-5981-a8d3-6a301aff3e04": "Of All Pools",
}


def main() -> None:
    for p in (PT, PBP, DISPLAY, ALIASES):
        if not p.exists():
            print(f"ERROR: {p} not found; it is committed, restore it from git", file=sys.stderr)
            sys.exit(1)
    for p in (PBP, DISPLAY, ALIASES):
        text = p.read_text(encoding="utf-8")
        named = [name for pid, name in DOOMED.items() if pid in text]
        if named:
            raise AssertionError(
                f"{p.name} still names {named}; run patch_placements_v195_unpair_places_and_tricks.py first"
            )

    raw = PT.read_bytes().decode("utf-8")
    if "\r\n" in raw:
        raise AssertionError(f"{PT.name}: expected LF line endings")
    lines = raw.split("\n")
    header = next(csv.reader([lines[0]]))
    out, dropped = [lines[0]], []
    for line in lines[1:]:
        pid = line.split(",", 1)[0] if line else ""
        if pid not in DOOMED:
            out.append(line)
            continue
        r = dict(zip(header, next(csv.reader([line]))))
        if r["person_canon"] != DOOMED[pid]:
            raise AssertionError(f"{pid}: expected {DOOMED[pid]!r}, got {r['person_canon']!r}")
        if r["legacyid"].strip():
            raise AssertionError(f"{DOOMED[pid]} carries a legacy account link")
        dropped.append(DOOMED[pid])
    if len(dropped) != len(DOOMED):
        missing = sorted(set(DOOMED.values()) - set(dropped))
        raise AssertionError(f"persons truth: {missing} not found (already removed?)")

    PT.write_bytes("\n".join(out).encode("utf-8"))
    print(f"{PT.relative_to(ROOT)}: {len(dropped)} rows deleted: {', '.join(dropped)}")


if __name__ == "__main__":
    main()
