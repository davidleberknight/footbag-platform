#!/usr/bin/env python3
"""
patch_placements_v160_rebuild_shredzero2003_rippen_big.py

Rebuilds Intermediate 30 Second Shred at the 2003 Shred Zero Summer Open (event
1036653244) and restores the Most Rippen Run, Big 3 and Big 1 contests beside it,
from the page's results.

The page lists "Intermediate 30 Second Shred" with three places, then "Most
Rippen Run" with three, then "Big 3 Competition" and "Big 1 Competition" with one
name each and no place number. The lock had read none of the later headings, so
it filed the Most Rippen Run list under Intermediate 30 Second Shred (six rows,
two players a place) and had lost the two trick contests. The one name under
each trick contest heading is that contest's winner; the page gives no other
places, so both are partial.

"Eric Reile" is the lock's Eric Reiley.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v160_rebuild_shredzero2003_rippen_big.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

DIVISIONS = [
    Division("Intermediate 30 Second Shred", "freestyle", "complete", (
        Player(1, "Dave Purdy", "cb42080a-44a1-5345-9e18-75dcbfd90d76"),
        Player(2, "Dennis Gosnell", "62d87afe-3614-546d-8364-2064326de708"),
        Player(3, "Jamie Lloyd", "25e41527-c521-5b2c-804e-a02fd2d532c5"),
    )),
    Division("Most Rippen Run", "freestyle", "complete", (
        Player(1, "Jon Zaleski", "6efdb5a3-bd47-5d5c-be3e-991001358bde"),
        Player(2, "Brian Johnson", "92038581-bf67-512b-8d09-c41ce57276ba"),
        Player(3, "Eric Reiley", "e66d59f6-6fb8-5ca7-b989-208de0ec0dc6"),
    )),
    Division("Big 3", "freestyle", "partial", (
        Player(1, "Jon Zaleski", "6efdb5a3-bd47-5d5c-be3e-991001358bde"),
    )),
    Division("Big 1", "freestyle", "partial", (
        Player(1, "Rob Fuller", "02e78072-c966-56b4-8a92-f64bb3b778cd"),
    )),
]

if __name__ == "__main__":
    rebuild("1036653244", "2003", {"Intermediate 30 Second Shred": 6}, DIVISIONS)
