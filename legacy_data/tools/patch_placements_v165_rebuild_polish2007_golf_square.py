#!/usr/bin/env python3
"""
patch_placements_v165_rebuild_polish2007_golf_square.py

Rebuilds Open Golf at Footbagmania 3007, the 2007 Polish Footbag Championships
(event 1185458086), and restores the 4 Square contest beside it, from the
page's results.

The page lists "OPEN GOLF" with three places, then "4 SQUARE" with three. The
lock had not read the second heading, so it filed both lists under Open Golf
(six rows, two players a place). Players keep the identities the lock gave them.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v165_rebuild_polish2007_golf_square.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

DIVISIONS = [
    Division("Open Golf", "golf", "complete", (
        Player(1, "Michal Ostrowski", "da3fbe76-ba2d-51ee-a019-97e7ba93089a"),
        Player(2, "Kurt Piotr", "d7059564-ee81-570b-80ea-1be696f7a83d"),
        Player(3, "Łukasz Krysiewicz", "75235a9f-e5ba-5876-9908-1901cd20c6fa"),
    )),
    Division("4 Square", "sideline", "complete", (
        Player(1, "Arkadiusz Dudzinski", "6513b145-8a4a-556a-a04f-981d95db2d70"),
        Player(2, "Szymon Kalwak", "4ae1304e-960b-554f-8ce7-c59e0d7607b2"),
        Player(3, "Pawel Rozek", "0b3ffb10-2257-510e-a69a-26ff2fc87508"),
    )),
]

if __name__ == "__main__":
    rebuild("1185458086", "2007", {"Open Golf": 6}, DIVISIONS)
