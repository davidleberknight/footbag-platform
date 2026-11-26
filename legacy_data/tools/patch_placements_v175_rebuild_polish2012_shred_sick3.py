#!/usr/bin/env python3
"""
patch_placements_v175_rebuild_polish2012_shred_sick3.py

Rebuilds Shred 30 and Sick 3 at the 12th Annual IFPA Polish Footbag Championships
2012 (event 1336988107) and restores the Big One and Most Rippin' Run contests
beside them, from the page's results.

The page lists "Shred 30" with thirteen places, then "Big One" with fourteen
players; and "Sick 3" with six, then "Most Rippin Run" with fourteen. The lock had
read neither "Big One" nor "Most Rippin Run", so it filed each second list under
the contest above it (26 rows and 12, two players at most places, Shred 30 running
to a 15th place it never had, and the players the page lists tied as one entry
read as two-person teams). Each contest now holds its own list.

The page gives places as it writes them. Big One goes from 7th to 9th, where
Dawid Michałowicz and Arkadiusz Stanek tie, each with his own "Montage"; no 8th
place is listed. Most Rippin Run has four players tied 5th and six tied 9th.

Players keep the identities the lock gives them at this event. Radosław Turek,
whom the lock had left unresolved here, is the persons-truth record of that name,
the player the lock gives that id at the next year's championships.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v175_rebuild_polish2012_shred_sick3.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

BUJKO = "Marcin Bujko", "4f0fcdbc-8dfe-51fc-b92c-b3cda4dd0c00"
DUDZINSKI = "Arkadiusz Dudzinski", "6513b145-8a4a-556a-a04f-981d95db2d70"
NICZYPORUK = "Maciej Niczyporuk", "401af1f3-a976-5403-9740-210e2849f159"
STANEK = "Arkadiusz Stanek", "8859edda-82f6-5013-97d0-1057cb8bdd3b"
BUBULA = "Bartosz Bubula", "e719220a-29e0-5844-869b-58c53a0b88b9"
SOBOTKA = "Krzysztof Sobótka", "ddf2f704-a4d2-5653-a82a-45987d37645c"
KALETA = "Rafal Kaleta", "82c36f56-236f-4496-826b-cf59a6fcc4ed"
NOWAK = "Pawel Nowak", "9fccb3a3-3408-518a-aacb-43d9678fcce4"
MICHALOWICZ = "Dawid Michalowicz", "5d240aa8-3e6f-5a7c-8ab6-5630620f6f6d"
MOSCISZEWSKI = "Jakub Mosciszewski", "7a8314b4-2af9-584d-bd79-4af7a74d9c21"
STACH = "Sebastian Stach", "14fa34a3-4831-550a-a7b1-b0263ca452ad"
KOCYCK = "Sylwia Kocyck", "152714dc-cf47-5412-aa32-f44c311de83e"
TENDERENDA = "Patryk Tenderenda", "6694222e-0569-530d-a4f2-c7b12aab7a93"
TUREK = "Radosław Turek", "2002626c-155f-5447-8115-bba010c6a418"
PICHURA = "Artur Pichura", "abe227f2-b4d5-5baa-9f72-2b6dfa32036e"
SCIERSKI = "Pawel Scierski", "ac0d2fdd-9032-5edc-9023-e8d611dfc8c6"
CISEK = "Pawel Cisek", "603bbc2d-6488-5891-a942-b5c5c79e0018"
GRABARCZYK = "Jakub Grabarczyk", "3568ce18-bf1b-55b6-aefd-61f65f55b08c"
WOJTASIUK = "Dorota Wojtasiuk", "7a8c8b83-9ae8-5b65-8f1f-6923058cc237"
OSTROWSKI = "Michal Ostrowski", "da3fbe76-ba2d-51ee-a019-97e7ba93089a"


def placed(*rows):
    """Rows as (place, player), each player a (name, person id) pair."""
    return tuple(Player(place, *p) for place, p in rows)


DIVISIONS = [
    Division("Shred 30", "freestyle", "complete", placed(
        (1, BUJKO), (2, DUDZINSKI), (3, NICZYPORUK), (4, STANEK), (5, BUBULA),
        (6, SOBOTKA), (7, KALETA), (8, NOWAK), (9, MICHALOWICZ), (10, MOSCISZEWSKI),
        (11, STACH), (12, KOCYCK), (13, TENDERENDA))),
    Division("Big One", "freestyle", "partial", placed(
        (1, DUDZINSKI), (2, KALETA), (3, NICZYPORUK), (4, SOBOTKA), (5, TUREK),
        (6, BUBULA), (7, NOWAK), (9, MICHALOWICZ), (9, STANEK), (11, PICHURA),
        (12, SCIERSKI), (13, MOSCISZEWSKI), (14, TENDERENDA), (15, CISEK))),
    Division("Sick 3", "freestyle", "complete", placed(
        (1, DUDZINSKI), (2, NICZYPORUK), (3, BUBULA), (4, MICHALOWICZ),
        (5, MOSCISZEWSKI), (6, TENDERENDA))),
    Division("Most Rippin' Run", "freestyle", "complete", placed(
        (1, DUDZINSKI), (2, SOBOTKA), (3, BUBULA), (4, STANEK),
        (5, MICHALOWICZ), (5, NICZYPORUK), (5, GRABARCZYK), (5, SCIERSKI),
        (9, WOJTASIUK), (9, OSTROWSKI), (9, TENDERENDA), (9, CISEK), (9, KALETA),
        (9, PICHURA))),
]

if __name__ == "__main__":
    rebuild("1336988107", "2012", {"Shred 30": 26, "Sick 3": 12}, DIVISIONS)
