#!/usr/bin/env python3
"""
patch_placements_v194_correct_worlds2015_open2square.py

Rebuilds Open 2-Square at the 2015 World Footbag Championships in Copenhagen
(event 1417735560), from the event page's results.

The page lists fifteen numbered places. The maintainer corrected its 5th and 8th:
Dave Leberknight placed 5th and Steve Goldberg 8th, and the lock carried them the
other way round. Every other place stands as the page lists it.

Players keep the identities the lock gives them at this event; only the places of
those two rows move.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v194_correct_worlds2015_open2square.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

DIVISIONS = [
    Division("Open 2-Square", "sideline", "complete", (
        Player(1, "Brian Sherrill", "11542335-67de-5fd2-9d43-5f2b55ea1fef"),
        Player(2, "Wiktor Debski", "c917c04b-83fa-5c1a-8f2c-292f24db5616"),
        Player(3, "Tuukka Antikainen", "dfd9c592-0f50-582b-8e8c-fcb60d9c2bb8"),
        Player(4, "Michal Ostrowski", "da3fbe76-ba2d-51ee-a019-97e7ba93089a"),
        Player(5, "Dave Leberknight", "63cda333-9780-5bb4-a4f1-7618bf7fe937"),
        Player(6, "Pawel Rozek", "0b3ffb10-2257-510e-a69a-26ff2fc87508"),
        Player(7, "Filip Wojcik", "6d948954-90cb-5446-9a60-9d4ca0ef4734"),
        Player(8, "Steve Goldberg", "0ae92001-5680-502c-95fa-500e6a808f14"),
        Player(9, "Alex Dworetzky", "337dc937-b022-51ef-8470-99fff306e2c9"),
        Player(10, "Rory Dawson", "e53e759e-e2e1-589b-a5b2-4c95e89b8e8c"),
        Player(11, "Daryl Genz", "bd97ebe2-5ecd-5854-9d2e-b877a27ac527"),
        Player(12, "Milan Benda", "0b3204c8-7e99-586e-aeb2-4186d0901fe3"),
        Player(13, "Caroline Birch", "a6500854-2f53-5a6f-b63f-a3c072838ebd"),
        Player(14, "Joey Monti", "f839fd7d-f3d4-5582-a47d-19838389afab"),
        Player(15, "Katryna Yasinski", "8980806b-fdc4-5705-84cd-a9f4480dbcfe"),
    )),
]

if __name__ == "__main__":
    rebuild("1417735560", "2015", {"Open 2-Square": 15}, DIVISIONS)
