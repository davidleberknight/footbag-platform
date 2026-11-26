#!/usr/bin/env python3
"""
patch_placements_v186_rebuild_polish2017_big1.py

Rebuilds Sick 3 at the 17th Polish Footbag Championships 2017 (event 1485863923)
and restores the Big 1 contest beside it, from the page's "Manually Entered
Results".

The page lists "Sick 3" with nine places, then "Big 1" with eight, each with the
tricks played. The lock had not read the second heading, so it filed both lists
under Sick 3 (14 rows, two players at most places), and it had lost three
entries whose tricks run onto a second line: Jakub Mościszewski at 1st and
Wiktor Dębski at 9th in Sick 3, and Maciek Niczyporuk at 3rd in Big 1. Each
contest now holds its own full list.

Players keep the identities the lock gave them at this event: "Maciek
Niczyporuk" is the lock's Maciej Niczyporuk, "Przemek Pietrzycki" its
Przemysław Pietrzycki, "Wojtek Jamski" its Wojtek Jamski.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v186_rebuild_polish2017_big1.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

MOSCISZEWSKI = ("Jakub Mosciszewski", "7a8314b4-2af9-584d-bd79-4af7a74d9c21")
STANEK = ("Arkadiusz Stanek", "8859edda-82f6-5013-97d0-1057cb8bdd3b")
GIELNICKI = ("Damian Gielnicki", "ac1268dc-a961-568f-860e-63e9ea815c01")
NICZYPORUK = ("Maciej Niczyporuk", "401af1f3-a976-5403-9740-210e2849f159")
NOWAK = ("Pawel Nowak", "9fccb3a3-3408-518a-aacb-43d9678fcce4")
PIETRZYCKI = ("Przemysław Pietrzycki", "8a15006e-bc85-5621-bbe6-66090397b7d2")
WOREK = ("Jakub Worek", "0da84e00-c9f5-5d23-82b6-9ec1e759c74c")
WILK = ("Mariusz Wilk", "4ad82639-801d-5c4b-aae6-f07e5dfe67d2")
DEBSKI = ("Wiktor Debski", "c917c04b-83fa-5c1a-8f2c-292f24db5616")
KALETA = ("Rafal Kaleta", "82c36f56-236f-4496-826b-cf59a6fcc4ed")
JAMSKI = ("Wojtek Jamski", "f6824998-743f-55b0-9d1b-e8749f9bb3d3")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Sick 3", "freestyle", "complete", ranked(
        MOSCISZEWSKI, STANEK, GIELNICKI, NICZYPORUK, NOWAK, PIETRZYCKI, WOREK, WILK,
        DEBSKI)),
    Division("Big 1", "freestyle", "complete", ranked(
        KALETA, MOSCISZEWSKI, NICZYPORUK, STANEK, NOWAK, WILK, PIETRZYCKI, JAMSKI)),
]

if __name__ == "__main__":
    rebuild("1485863923", "2017", {"Sick 3": 14}, DIVISIONS)
