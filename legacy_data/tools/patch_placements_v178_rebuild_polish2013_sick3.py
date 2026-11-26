#!/usr/bin/env python3
"""
patch_placements_v178_rebuild_polish2013_sick3.py

Rebuilds Sick 3 at the 13th Annual Polish Footbag Championships 2013 (event
1376036018) and restores the 2-Square, Big One and Most Rippin' Run contests
beside it, from the page's results.

The page lists "Sick 3" with eleven players, then "2Square" with sixteen,
"BigOne" with thirteen and "Most Rippin Run" with seven. The lock had read none of
the three later headings, so it filed all four lists under Sick 3 (38 rows, up to
seven players a place). Each contest now holds its own list.

The places are copied as the page gives them. Its 2Square list runs 5th four
times, then 6th four times, 7th twice and 8th twice; its Most Rippin Run list runs
4th twice, then 5th twice.

Players keep the identities the lock already gave them at this event: "Tomasz
Ostrowski" is the lock's Tomas Ostrowski, "Sylwia Kocyk" its Sylwia Kocyck, and
"Radosław Turek" the record the lock gives him here.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v178_rebuild_polish2013_sick3.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

SOBOTKA = "Krzysztof Sobótka", "ddf2f704-a4d2-5653-a82a-45987d37645c"
WOJCIK = "Filip Wojcik", "6d948954-90cb-5446-9a60-9d4ca0ef4734"
STANEK = "Arkadiusz Stanek", "8859edda-82f6-5013-97d0-1057cb8bdd3b"
BUJKO = "Marcin Bujko", "4f0fcdbc-8dfe-51fc-b92c-b3cda4dd0c00"
T_OSTROWSKI = "Tomas Ostrowski", "7921325b-8eab-5f32-aaa9-38578c2760bc"
MOSCISZEWSKI = "Jakub Mosciszewski", "7a8314b4-2af9-584d-bd79-4af7a74d9c21"
TUREK = "Radosław Turek", "2002626c-155f-5447-8115-bba010c6a418"
NOWAK = "Pawel Nowak", "9fccb3a3-3408-518a-aacb-43d9678fcce4"
TENDERENDA = "Patryk Tenderenda", "6694222e-0569-530d-a4f2-c7b12aab7a93"
K_BUBULA = "Krystian Bubula", "f07b9590-cb35-55ba-8277-3e9c15e177d0"
DEBSKI = "Wiktor Debski", "c917c04b-83fa-5c1a-8f2c-292f24db5616"
KALWAK = "Szymon Kalwak", "4ae1304e-960b-554f-8ce7-c59e0d7607b2"
ROG = "Michal Rog", "392ef8ff-d969-5917-8bc5-176805ecb787"
SCIERSKI = "Pawel Scierski", "ac0d2fdd-9032-5edc-9023-e8d611dfc8c6"
BUDZIK = "Damian Budzik", "a3781ac2-c529-5316-b22b-2bdcfa67bb67"
MICHALOWICZ = "Dawid Michalowicz", "5d240aa8-3e6f-5a7c-8ab6-5630620f6f6d"
ROZEK = "Pawel Rozek", "0b3ffb10-2257-510e-a69a-26ff2fc87508"
KOCYCK = "Sylwia Kocyck", "152714dc-cf47-5412-aa32-f44c311de83e"
M_OSTROWSKI = "Michal Ostrowski", "da3fbe76-ba2d-51ee-a019-97e7ba93089a"


def placed(*rows):
    """Rows as (place, player), each player a (name, person id) pair."""
    return tuple(Player(place, *p) for place, p in rows)


DIVISIONS = [
    Division("Sick 3", "freestyle", "complete", placed(
        (1, SOBOTKA), (2, WOJCIK), (3, STANEK), (4, BUJKO), (5, T_OSTROWSKI),
        (6, MOSCISZEWSKI), (6, TUREK), (6, NOWAK), (9, TENDERENDA), (10, K_BUBULA),
        (11, DEBSKI))),
    Division("2-Square", "sideline", "complete", placed(
        (1, KALWAK), (2, WOJCIK), (3, ROG), (4, DEBSKI),
        (5, SOBOTKA), (5, SCIERSKI), (5, BUDZIK), (5, MICHALOWICZ),
        (6, MOSCISZEWSKI), (6, BUJKO), (6, ROZEK), (6, T_OSTROWSKI),
        (7, TENDERENDA), (7, KOCYCK), (8, M_OSTROWSKI), (8, STANEK))),
    Division("Big One", "freestyle", "complete", placed(
        (1, SOBOTKA), (2, BUJKO), (3, NOWAK), (4, MOSCISZEWSKI), (5, WOJCIK),
        (6, BUDZIK), (7, T_OSTROWSKI), (7, TENDERENDA),
        (9, STANEK), (9, SCIERSKI), (9, TUREK), (9, MICHALOWICZ), (9, DEBSKI))),
    Division("Most Rippin' Run", "freestyle", "complete", placed(
        (1, SOBOTKA), (2, BUJKO), (3, NOWAK), (4, MOSCISZEWSKI), (4, TENDERENDA),
        (5, WOJCIK), (5, STANEK))),
]

if __name__ == "__main__":
    rebuild("1376036018", "2013", {"Sick 3": 38}, DIVISIONS)
