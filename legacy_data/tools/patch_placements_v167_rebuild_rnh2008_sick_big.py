#!/usr/bin/env python3
"""
patch_placements_v167_rebuild_rnh2008_sick_big.py

Rebuilds Sick 3 at the RNH Contest 2008 (event 1204904987) and restores the Big 1
contest beside it, from the page's results.

The page lists "Sick 3" with four places, then "Big 1" with four, each name
followed by its trick. The lock had not read the Big 1 heading and kept a
three-row Sick 3 that mixed the two lists (Serge Kaldany 1st, then Sébastien
Maillet 3rd and Grischa Tellenbach 4th from Big 1), losing Thomas Sustrac's and
Augustin Tiffou's Sick 3 places and the rest of Big 1. Players keep the
identities the lock gave them at this event.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v167_rebuild_rnh2008_sick_big.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

KALDANY = ("Serge Kaldany", "8983b558-9cb9-5a25-bb28-589435a8f34e")
SUSTRAC = ("Thomas Sustrac", "a0bcdd4a-2d77-522f-8f5c-b74c30ade8d2")
TIFFOU = ("Augustin Tiffou", "4ea3ca6a-daf2-5ea6-aa76-f521e7cac688")
MAILLET = ("Sébastien Maillet", "a9518594-35d9-53cd-8e8d-a7bc4de94236")
TELLENBACH = ("Grischa Tellenbach", "ec1d5118-cd4b-591f-a84a-04bbe20868bc")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Sick 3", "freestyle", "complete", ranked(KALDANY, SUSTRAC, TIFFOU, MAILLET)),
    Division("Big 1", "freestyle", "complete", ranked(KALDANY, TIFFOU, MAILLET, TELLENBACH)),
]

if __name__ == "__main__":
    rebuild("1204904987", "2008", {"Sick 3": 3}, DIVISIONS)
