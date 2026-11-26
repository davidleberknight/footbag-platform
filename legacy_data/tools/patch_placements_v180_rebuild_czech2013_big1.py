#!/usr/bin/env python3
"""
patch_placements_v180_rebuild_czech2013_big1.py

Restores the Big 1 contest at the 2013 Czech Footbag Championships (event
1379414806), from the page's results.

The page lists Routines, Circle and "Sick 3", then "Big 1", each of the last two
with one name and no place number: "Jindra Smola" under both. The lock holds his
Sick 3 win at 1st but had not read the Big 1 heading, so it dropped that contest.
Big 1 is added as the page gives it, with its one name at 1st as the lock reads
Sick 3; the page names no other place, so the contest is partial.

"Jindra Smola" is the lock's Jindrich Smola.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v180_rebuild_czech2013_big1.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

DIVISIONS = [
    Division("Big 1", "freestyle", "partial", (
        Player(1, "Jindrich Smola", "0c1d57ac-f8a6-5c3e-a66f-eac82c8a5df4"),
    )),
]

if __name__ == "__main__":
    rebuild("1379414806", "2013", {}, DIVISIONS)
