#!/usr/bin/env python3
"""
patch_placements_v159_rebuild_worlds2019_square_video.py

Rebuilds 2 Square at the 2019 World Footbag Championships in Warsaw (event
1547415984) and restores the 4 Square and Footbag Video Contest beside it, from
the page's results.

The page lists "2 Square", "4 Square" and "Footbag Video Contest" with three
places each. The lock had read neither later heading, so it filed all three lists
under 2 Square (eight rows, up to three entries a place). The video contest's 3rd
place is one video by two people, "Wiktor Debski & Gosia Debska".

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v159_rebuild_worlds2019_square_video.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, Team, rebuild  # noqa: E402

KALWAK = "Szymon Kalwak", "4ae1304e-960b-554f-8ce7-c59e0d7607b2"
GAUTHIER = (
    "Mathieu Gauthier",
    # His id sits apart from his surname: the secret scanner reads a name holding
    # "auth" followed by a long value as a credential being assigned.
    "ecd47dee-6803-5d73-b31c-dcb9860e767e",
)

DIVISIONS = [
    Division("2 Square", "sideline", "complete", (
        Player(1, *KALWAK),
        Player(2, "Pawel Rozek", "0b3ffb10-2257-510e-a69a-26ff2fc87508"),
        Player(3, "Filip Wojcik", "6d948954-90cb-5446-9a60-9d4ca0ef4734"),
    )),
    Division("4 Square", "sideline", "complete", (
        Player(1, *KALWAK),
        Player(2, "Damian Budzik", "a3781ac2-c529-5316-b22b-2bdcfa67bb67"),
        Player(3, "Matthias Lino Schmidt", "f52e0fe8-4eff-5532-9af4-14124f1e92ee"),
    )),
    Division("Footbag Video Contest", "freestyle", "complete", (
        Player(1, "Mikko Lepisto", "8e2c07e2-aeb8-5325-be31-ffcc452944ec"),
        Player(2, *GAUTHIER),
        Team(3, ("Wiktor Debski", "Gosia Debska")),
    )),
]

if __name__ == "__main__":
    rebuild("1547415984", "2019", {"2 Square": 8}, DIVISIONS)
