#!/usr/bin/env python3
"""
patch_placements_v181_rebuild_polish2014_sick3_shred.py

Rebuilds Sick 3 and Shred 30 at the 14th Polish Footbag Championships 2014 (event
1406219099), from the page's results.

The page gives the results twice: an English list ("Open Sick 3-Trick", "Open
Sick Trick", "Open Rippin' Run" and the rest), then a Polish one. In the Polish
list "SICK 3" has six places and is followed by "Big One" with six, and "Shred 30"
has five, followed by "Most Rippin?run" with three. The lock had read neither
later heading, so it filed Big One under Sick 3 (11 rows, two players a place)
and the Rippin' Run under Shred 30 (7 rows).

Only the two swallowing lists are rebuilt. Big One and the Rippin' Run are not
added again: the lock already holds the same lists from the English copy, as
Open Sick Trick and Open Rippin' Run.

Players keep the identities the lock gave them in these lists: "Filip Wójcie"
stays the separate record the lock gave that spelling, "Kuba Mościszewski" the
lock's Kuba Mosciszewski, and "Michał Klimczok" is its Michal Klimczak.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v181_rebuild_polish2014_sick3_shred.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

GATESMAN = ("Evan Gatesman", "be7a8e7f-f052-5c31-b27b-47d4fee9a265")
NICZYPORUK = ("Maciej Niczyporuk", "401af1f3-a976-5403-9740-210e2849f159")
MOSCISZEWSKI = ("Jakub Mosciszewski", "7a8314b4-2af9-584d-bd79-4af7a74d9c21")
KUBA = ("Kuba Mosciszewski", "7803c245-2181-5686-bd08-95d6d178974a")
WOREK = ("Jakub Worek", "0da84e00-c9f5-5d23-82b6-9ec1e759c74c")
WOJCIE = ("Filip Wójcie", "f467ec3c-f9f2-5b71-be8a-484ffa9ab628")
KLIMCZAK = ("Michal Klimczak", "b980fe51-dd4b-54fd-bb60-21cbb482f674")
BUJKO = ("Marcin Bujko", "4f0fcdbc-8dfe-51fc-b92c-b3cda4dd0c00")
WILK = ("Mariusz Wilk", "4ad82639-801d-5c4b-aae6-f07e5dfe67d2")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Sick 3", "freestyle", "complete", ranked(
        GATESMAN, NICZYPORUK, MOSCISZEWSKI, WOREK, WOJCIE, KLIMCZAK)),
    Division("Shred 30", "freestyle", "complete", ranked(
        BUJKO, KUBA, WILK, GATESMAN, NICZYPORUK)),
]

if __name__ == "__main__":
    rebuild("1406219099", "2014", {"Sick 3": 11, "Shred 30": 7}, DIVISIONS)
