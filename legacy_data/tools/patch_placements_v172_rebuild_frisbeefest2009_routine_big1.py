#!/usr/bin/env python3
"""
patch_placements_v172_rebuild_frisbeefest2009_routine_big1.py

Rebuilds Routine at the Frisbee Footbag Fest 2009 (event 1241031822) and restores
the Big 1 contest beside it, from the page's results.

The page lists Routine with seven places, then "Big1" with three. The lock had
not read the second heading, so it filed both lists under Routine (ten rows, two
players at each of places 1 to 3). Each contest now holds its own list.

Every row keeps the person id the lock gave it. The lock had given the three Big 1
rows their own records ("Andrey Pomanov", "Andrey Egorov") where the Routine rows
use "Pomanov Andrey" and "Egorov Andrey"; that is left as it was. The page then
lists a "Sick3" with two players and no places; with no place to give them, it is
not added.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v172_rebuild_frisbeefest2009_routine_big1.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

MOTOROV = ("Pavel Motorov", "9d12fe41-0154-57a6-b312-5f3b46f621b5")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Routine", "freestyle", "complete", ranked(
        MOTOROV,
        ("Artem Zabolotniy", "d114b01e-b1b3-5b88-81f2-ac15f275ff37"),
        ("Pomanov Andrey", "27906256-df7d-5101-8427-d2735d2bda7a"),
        ("Maximov Pavel", "a3b920f0-d00d-56b5-96b2-38afd35715e8"),
        ("Egorov Andrey", "7e031708-3cc3-5262-bf0c-0fa9c10a67bc"),
        ("Ylugin Alexey", "a26afc0f-bd6e-5139-b55a-6bc85585f68c"),
        ("Kuharenko Evgeniy", "13272576-5e70-5828-89eb-5068ad59ace5"))),
    Division("Big 1", "freestyle", "complete", ranked(
        ("Andrey Pomanov", "1b6fef39-315b-5b21-9a35-79fa14111082"),
        ("Andrey Egorov", "b7fd7ad9-7a6e-5fd2-aab1-a4a7c934ef2f"),
        MOTOROV)),
]

if __name__ == "__main__":
    rebuild("1241031822", "2009", {"Routine": 10}, DIVISIONS)
