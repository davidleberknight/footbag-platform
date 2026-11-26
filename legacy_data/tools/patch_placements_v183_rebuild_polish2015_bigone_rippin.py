#!/usr/bin/env python3
"""
patch_placements_v183_rebuild_polish2015_bigone_rippin.py

Rebuilds Sick 3 and Request Contest at the XV IFPA Polish Footbag Championships
2015 (event 1439332196) and restores the Big One and Most Rippin Run beside them,
from the page's results.

The page lists "Sick 3" with three places, then "Big One" with three, and
"Request Contest" with three, then "Most Rippin Run" with three. The lock had
read neither later heading, so it filed Big One under Sick 3 and the Rippin Run
under Request Contest (6 rows each, two players a place). Each contest now holds
its own list.

Players keep the identities the lock already gave them; the page's garbled
Polish letters ("Mo¶ciszewski", "Rafa³", "Pawe³", "Przemys³aw") are the lock's
Mosciszewski, Kaleta, Nowak and Pietrzycki.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v183_rebuild_polish2015_bigone_rippin.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

NICZYPORUK = ("Maciej Niczyporuk", "401af1f3-a976-5403-9740-210e2849f159")
MOSCISZEWSKI = ("Jakub Mosciszewski", "7a8314b4-2af9-584d-bd79-4af7a74d9c21")
PIETRZYCKI = ("Przemysław Pietrzycki", "8a15006e-bc85-5621-bbe6-66090397b7d2")
KALETA = ("Rafal Kaleta", "82c36f56-236f-4496-826b-cf59a6fcc4ed")
WOREK = ("Jakub Worek", "0da84e00-c9f5-5d23-82b6-9ec1e759c74c")
NOWAK = ("Pawel Nowak", "9fccb3a3-3408-518a-aacb-43d9678fcce4")
BUJKO = ("Marcin Bujko", "4f0fcdbc-8dfe-51fc-b92c-b3cda4dd0c00")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Sick 3", "freestyle", "complete", ranked(
        NICZYPORUK, MOSCISZEWSKI, PIETRZYCKI)),
    Division("Big One", "freestyle", "complete", ranked(KALETA, NICZYPORUK, WOREK)),
    Division("Request Contest", "freestyle", "complete", ranked(
        MOSCISZEWSKI, NICZYPORUK, KALETA)),
    Division("Most Rippin Run", "freestyle", "complete", ranked(
        NOWAK, MOSCISZEWSKI, BUJKO)),
]

if __name__ == "__main__":
    rebuild("1439332196", "2015", {"Sick 3": 6, "Request Contest": 6}, DIVISIONS)
