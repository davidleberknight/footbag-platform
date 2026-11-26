#!/usr/bin/env python3
"""
patch_placements_v184_rebuild_worlds2016_big1.py

Restores the Big 1 contest at the 2016 World Footbag Championships in Trnava
(event 1449259560), from the page's results.

The page lists "2-Square" with two places and an empty 3rd, "Sick 3" with three,
then "Big 1" with three, each with the trick played. The lock holds 2-Square and
Sick 3 as the page gives them but had not read the Big 1 heading, so it dropped
that contest. Big 1 is added as the page gives it.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v184_rebuild_worlds2016_big1.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

DIVISIONS = [
    Division("Big 1", "freestyle", "complete", (
        Player(1, "Evan Gatesman", "be7a8e7f-f052-5c31-b27b-47d4fee9a265"),
        Player(2, "Rafal Kaleta", "82c36f56-236f-4496-826b-cf59a6fcc4ed"),
        Player(3, "Jakub Mosciszewski", "7a8314b4-2af9-584d-bd79-4af7a74d9c21"),
    )),
]

if __name__ == "__main__":
    rebuild("1449259560", "2016", {}, DIVISIONS)
