#!/usr/bin/env python3
"""
patch_placements_v155_rebuild_polish2023_freestyle.py

Rebuilds Sick3 at the XXIII Polish Footbag Championships 2023 (event 1694170899)
and restores the Big 1 and 2-Square contests beside it, from the page's
"Manually Entered Results".

The page lists Sick3 with eight places, then " Big1 (BestTrick)" with eight and
"2Square" with eleven. The lock had read neither later heading, so it filed all
three lists under Sick3 (25 rows, up to three players a place and places 9 to 11
that Sick3 never had). Each contest now holds its own list.

Players keep the identities the lock already gave them. "Przemek Pietrzycki" is
the lock's Przemysław Pietrzycki; the four first-name-only 2-Square players stay
unresolved, as the lock had them.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v155_rebuild_polish2023_freestyle.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

KALETA = ("Rafal Kaleta", "82c36f56-236f-4496-826b-cf59a6fcc4ed")
GIELNICKI = ("Damian Gielnicki", "ac1268dc-a961-568f-860e-63e9ea815c01")
WILK = ("Mariusz Wilk", "4ad82639-801d-5c4b-aae6-f07e5dfe67d2")
NICZYPORUK = ("Maciej Niczyporuk", "401af1f3-a976-5403-9740-210e2849f159")
NOWAK = ("Pawel Nowak", "9fccb3a3-3408-518a-aacb-43d9678fcce4")
WOREK = ("Jakub Worek", "0da84e00-c9f5-5d23-82b6-9ec1e759c74c")
MOSCISZEWSKI = ("Jakub Mosciszewski", "7a8314b4-2af9-584d-bd79-4af7a74d9c21")
WOJCIK = ("Filip Wojcik", "6d948954-90cb-5446-9a60-9d4ca0ef4734")
KUDYNIUK = ("Kacper Kudyniuk", "3058e63d-f79f-58de-a433-2732a7caca12")
KALWAK = ("Szymon Kalwak", "4ae1304e-960b-554f-8ce7-c59e0d7607b2")
ROZEK = ("Pawel Rozek", "0b3ffb10-2257-510e-a69a-26ff2fc87508")
PIETRZYCKI = ("Przemysław Pietrzycki", "8a15006e-bc85-5621-bbe6-66090397b7d2")
CZECH = ("Marcin Czech", "bb89d2bb-12af-5038-a092-0b4cf1269860")
ROG = ("Michal Rog", "392ef8ff-d969-5917-8bc5-176805ecb787")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair or a bare name."""
    return tuple(Player(i, *(p if isinstance(p, tuple) else (p,)))
                 for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Sick3", "freestyle", "complete", ranked(
        KALETA, GIELNICKI, WILK, NICZYPORUK, NOWAK, WOREK, MOSCISZEWSKI, WOJCIK)),
    Division("Big 1", "freestyle", "complete", ranked(
        KALETA, MOSCISZEWSKI, GIELNICKI, NOWAK, WOJCIK, WOREK, NICZYPORUK, KUDYNIUK)),
    Division("2-Square", "sideline", "partial", ranked(
        KALWAK, WOJCIK, ROZEK, PIETRZYCKI, GIELNICKI, "Konrad", "Mikołaj", "Michał",
        CZECH, ROG, "Kamil")),
]

if __name__ == "__main__":
    rebuild("1694170899", "2023", {"Sick3": 25}, DIVISIONS)
