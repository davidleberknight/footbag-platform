#!/usr/bin/env python3
"""
patch_placements_v185_rebuild_polish2016_freestyle.py

Rebuilds Open Circle Contest, Sick 3 and Request Contest at the 16th Polish
Footbag Championships 2016 (event 1467142686) and restores the Big 1 and Rippin
Run beside them, from the page's freestyle results.

The page lists "Open Circle Contest" with four places, "Shred30" with its scores,
"Sick 3" with three (each with the tricks played), "Big 1" with three, "Request
Contest" with three and "Rippin Run" with three. The lock had mixed these lists:

- Open Circle Contest held the circle list and the Shred30 list together (10
  rows, two players at most places and places 5 to 7 the circle never had).
- Sick 3 held the Big 1 list (Kaleta, Stanek, Mosciszewski) in place of its own
  (Kaleta, Bujko, Nowak), and Big 1 was missing.
- Request Contest held the request list and the Rippin Run list together (5
  rows), and Rippin Run was missing.

Each contest now holds its own list. Shred30 already stands on its own in the
lock and is left as it is. Players keep the identities the lock already gave
them; the page's garbled Polish letters ("Rafa³", "Mo¶ciszewski", "Pawe³") are
the lock's Kaleta, Mosciszewski and Nowak.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v185_rebuild_polish2016_freestyle.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

BUJKO = ("Marcin Bujko", "4f0fcdbc-8dfe-51fc-b92c-b3cda4dd0c00")
MOSCISZEWSKI = ("Jakub Mosciszewski", "7a8314b4-2af9-584d-bd79-4af7a74d9c21")
KALETA = ("Rafal Kaleta", "82c36f56-236f-4496-826b-cf59a6fcc4ed")
WILK = ("Mariusz Wilk", "4ad82639-801d-5c4b-aae6-f07e5dfe67d2")
NOWAK = ("Pawel Nowak", "9fccb3a3-3408-518a-aacb-43d9678fcce4")
STANEK = ("Arkadiusz Stanek", "8859edda-82f6-5013-97d0-1057cb8bdd3b")
WOJCIK = ("Filip Wojcik", "6d948954-90cb-5446-9a60-9d4ca0ef4734")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Open Circle Contest", "freestyle", "complete", ranked(
        BUJKO, MOSCISZEWSKI, KALETA, WILK)),
    Division("Sick 3", "freestyle", "complete", ranked(KALETA, BUJKO, NOWAK)),
    Division("Big 1", "freestyle", "complete", ranked(KALETA, STANEK, MOSCISZEWSKI)),
    Division("Request Contest", "freestyle", "complete", ranked(WILK, KALETA, BUJKO)),
    Division("Rippin Run", "freestyle", "complete", ranked(WILK, WOJCIK, STANEK)),
]

if __name__ == "__main__":
    rebuild("1467142686", "2016",
            {"Open Circle Contest": 10, "Sick 3": 3, "Request Contest": 5}, DIVISIONS)
