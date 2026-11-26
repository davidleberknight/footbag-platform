#!/usr/bin/env python3
"""
patch_placements_v156_rebuild_bedford1997.py

Rebuilds Open Singles Net at the 1997 Bedford Indoor Championships (event
857880054) and restores the timed consecutives beside it, from the page's report.

The report gives two lists: the individual standings from seven games of footbag
net (five players), then "the five minute timed consecutives" (three). The lock
filed both under Open Singles Net, so places 1 to 3 each held two players. The
report spells the consecutives winner "Grant Cobett"; he is the net list's Grant
Corbett, who travelled from Queensland for the meet.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v156_rebuild_bedford1997.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

CORBETT = ("Grant Corbett", "a039bd92-83bc-5ec8-9929-899b08c6aa11")
BURRAGE = ("John Burrage", "572c71da-62c3-573c-a0b0-615839f3fe87")
MAZZUCCHELLI = ("Trevor Mazzucchelli", "4769377d-8226-5262-a82a-ab1f99af6a59")
BENEVOLI = ("John Benevoli", "3af3ee36-e7ee-5a5f-8822-f5b3069be75c")
DOWNS = ("Peter Downs", "0b930b8f-3c35-5ddc-8ac3-54c4a7d0d446")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Open Singles Net", "net", "complete", ranked(
        CORBETT, BURRAGE, MAZZUCCHELLI, BENEVOLI, DOWNS)),
    Division("Open Singles Timed Consecutives", "sideline", "complete", ranked(
        BURRAGE, MAZZUCCHELLI, CORBETT)),
]

if __name__ == "__main__":
    rebuild("857880054", "1997", {"Open Singles Net": 8}, DIVISIONS)
