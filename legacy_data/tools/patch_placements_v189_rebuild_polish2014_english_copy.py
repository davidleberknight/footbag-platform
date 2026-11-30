#!/usr/bin/env python3
"""
patch_placements_v189_rebuild_polish2014_english_copy.py

Keeps one copy of each contest at the 14th Polish Footbag Championships 2014
(event 1406219099), from the page's results.

The page gives the results twice: an English list, then a Polish one. The lock
held several contests from both lists, as two divisions each:

- Open Singles Net and Single Net, the same three players.
- Open Doubles Net and Double Net, the same three teams.
- Open Singles Routines and Open Routine. The Polish list reads "2.Evan
  Gatesman/Rafał Kaleta (jako top 3 polski)", Kaleta shown again as the best
  Polish player, which the lock read as a two-person team at 2nd.
- Women's Singles Routines and Women Freestyle, the same two players.
- Open Circle Contest and Circle Contest, the Polish list again showing a Polish
  top 3 beside Gatesman at 1st.

The English copy of each is kept and the Polish copy removed. The English copies
of these contests, and of Open Sick Trick (the Polish list's Big One) and Open
Rippin' Run, were flagged sparse, so the platform export dropped them and showed
only the Polish copies or nothing. They are rebuilt as complete lists. Open
Circle Contest already stands complete and is left as it is.

Players keep the identities the lock gives them at this event: "Maciek
Niczyporuk" is its Maciej Niczyporuk, "Filip Wójcik" its Filip Wojcik and "Rados
Turek" its Radosław Turek. Teams carry the page's names without the country.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v189_rebuild_polish2014_english_copy.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, Team, rebuild  # noqa: E402

DEBSKI = ("Wiktor Debski", "c917c04b-83fa-5c1a-8f2c-292f24db5616")
JAMSKI = ("Wojciech Jamski", "2fe08509-fcb3-5ecd-8828-40411bc4a036")
GRABARCZYK = ("Jakub Grabarczyk", "3568ce18-bf1b-55b6-aefd-61f65f55b08c")
BUJKO = ("Marcin Bujko", "4f0fcdbc-8dfe-51fc-b92c-b3cda4dd0c00")
GATESMAN = ("Evan Gatesman", "be7a8e7f-f052-5c31-b27b-47d4fee9a265")
KALETA = ("Rafal Kaleta", "82c36f56-236f-4496-826b-cf59a6fcc4ed")
STANEK = ("Arkadiusz Stanek", "8859edda-82f6-5013-97d0-1057cb8bdd3b")
MOSCISZEWSKI = ("Jakub Mosciszewski", "7a8314b4-2af9-584d-bd79-4af7a74d9c21")
WOJCIK = ("Filip Wojcik", "6d948954-90cb-5446-9a60-9d4ca0ef4734")
NOWAK = ("Pawel Nowak", "9fccb3a3-3408-518a-aacb-43d9678fcce4")
BIRCH = ("Caroline Birch", "a6500854-2f53-5a6f-b63f-a3c072838ebd")
WOJTASIUK = ("Dorota Wojtasiuk", "7a8c8b83-9ae8-5b65-8f1f-6923058cc237")
TUREK = ("Radosław Turek", "2002626c-155f-5447-8115-bba010c6a418")
NICZYPORUK = ("Maciej Niczyporuk", "401af1f3-a976-5403-9740-210e2849f159")
WOREK = ("Jakub Worek", "0da84e00-c9f5-5d23-82b6-9ec1e759c74c")
WILK = ("Mariusz Wilk", "4ad82639-801d-5c4b-aae6-f07e5dfe67d2")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Open Singles Net", "net", "complete", ranked(DEBSKI, JAMSKI, GRABARCZYK)),
    Division("Open Doubles Net", "net", "complete", (
        Team(1, ("Wiktor Debski", "Wojciech Jamski")),
        Team(2, ("Marcin Staron", "Jakub Grabarczyk")),
        Team(3, ("Michal Rog", "Michal Klimczak")),
    )),
    Division("Open Singles Routines", "freestyle", "complete", ranked(
        BUJKO, GATESMAN, KALETA, STANEK, DEBSKI, MOSCISZEWSKI, WOJCIK, NOWAK)),
    Division("Women's Singles Routines", "freestyle", "complete", ranked(BIRCH, WOJTASIUK)),
    Division("Open Sick Trick", "freestyle", "complete", ranked(
        KALETA, TUREK, NICZYPORUK, WOREK, MOSCISZEWSKI, GATESMAN)),
    Division("Open Rippin' Run", "freestyle", "complete", ranked(MOSCISZEWSKI, TUREK, WILK)),
]

if __name__ == "__main__":
    rebuild("1406219099", "2014",
            {"Open Singles Net": 3, "Open Doubles Net": 3, "Open Singles Routines": 8,
             "Women's Singles Routines": 2, "Open Sick Trick": 6, "Open Rippin' Run": 3,
             "Single Net": 3, "Double Net": 3, "Open Routine": 7, "Women Freestyle": 2,
             "Circle Contest": 3},
            DIVISIONS)
