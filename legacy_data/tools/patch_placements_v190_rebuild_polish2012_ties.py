#!/usr/bin/env python3
"""
patch_placements_v190_rebuild_polish2012_ties.py

Rebuilds Open Freestyle Routines, Circle Contest, 2 Square and Golf at the 12th
Annual IFPA Polish Footbag Championships 2012 (event 1336988107), from the page's
results.

The page writes players tied at a place on one line, separated by commas, and
the place number after the line skips the places they share: "9. Michał
Ostrowski (Poland), Patryk Tenderenda (Poland)" then "11." in Open Freestyle
Routines; in Circle Contest two players at 5th and 7th, four at 9th and 13th and
three at 17th; in 2 Square four at 5th and eight each at 9th and 17th; in Golf
"7. Rafał Kaleta, Sebastian Stach, Paweł Ścierski" then "10.". The lock read each
such line as a two-person team of its first two names and lost the rest. Each
tied player is now his own row at the shared place.

Players keep the identities the lock gives them at this event. "Sylwia Kocyk" is
the lock's Sylwia Kocyck, "Michał R?g" its Michal Rog, "Małgorzata Dębska" its
Malgorzata Debska, and the 2 Square "Wojciech Ignaczak" the record the lock gives
that spelling in Golf. Paweł Rożek, Małgorzata Olędzka, Gosia Olędzka, Paulina
Brzezińska and Kinga Gw?źdź, whom the lock held only inside a team or not at all,
are the persons-truth records their spellings are verified aliases of. "Paula
Brzezińska" in Golf stays unresolved, as the lock had her.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v190_rebuild_polish2012_ties.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

GIELNICKI = "Damian Gielnicki", "ac1268dc-a961-568f-860e-63e9ea815c01"
DUDZINSKI = "Arkadiusz Dudzinski", "6513b145-8a4a-556a-a04f-981d95db2d70"
BUJKO = "Marcin Bujko", "4f0fcdbc-8dfe-51fc-b92c-b3cda4dd0c00"
BUBULA = "Bartosz Bubula", "e719220a-29e0-5844-869b-58c53a0b88b9"
KALETA = "Rafal Kaleta", "82c36f56-236f-4496-826b-cf59a6fcc4ed"
STANEK = "Arkadiusz Stanek", "8859edda-82f6-5013-97d0-1057cb8bdd3b"
MICHALOWICZ = "Dawid Michalowicz", "5d240aa8-3e6f-5a7c-8ab6-5630620f6f6d"
SOBOTKA = "Krzysztof Sobótka", "ddf2f704-a4d2-5653-a82a-45987d37645c"
OSTROWSKI = "Michal Ostrowski", "da3fbe76-ba2d-51ee-a019-97e7ba93089a"
TENDERENDA = "Patryk Tenderenda", "6694222e-0569-530d-a4f2-c7b12aab7a93"
MOSCISZEWSKI = "Jakub Mosciszewski", "7a8314b4-2af9-584d-bd79-4af7a74d9c21"
NICZYPORUK = "Maciej Niczyporuk", "401af1f3-a976-5403-9740-210e2849f159"
TUREK = "Radosław Turek", "2002626c-155f-5447-8115-bba010c6a418"
NOWAK = "Pawel Nowak", "9fccb3a3-3408-518a-aacb-43d9678fcce4"
SCIERSKI = "Pawel Scierski", "ac0d2fdd-9032-5edc-9023-e8d611dfc8c6"
KOCYCK = "Sylwia Kocyck", "152714dc-cf47-5412-aa32-f44c311de83e"
ROZEK = "Pawel Rozek", "0b3ffb10-2257-510e-a69a-26ff2fc87508"
STACH = "Sebastian Stach", "14fa34a3-4831-550a-a7b1-b0263ca452ad"
PICHURA = "Artur Pichura", "abe227f2-b4d5-5baa-9f72-2b6dfa32036e"
OLEDZKA = "Malgorzata Oledzka", "21e3e2db-cc50-541f-9ce9-928da111bb6a"
DEBSKI = "Wiktor Debski", "c917c04b-83fa-5c1a-8f2c-292f24db5616"
BUDZIK = "Damian Budzik", "a3781ac2-c529-5316-b22b-2bdcfa67bb67"
ROG = "Michal Rog", "392ef8ff-d969-5917-8bc5-176805ecb787"
DEBSKA = "Malgorzata Debska", "8340d924-f9ab-5b34-baa9-9f799b607030"
FRACZEK = "Pawel Fraczek", "9a45d2ec-cf90-5686-9e97-65d0b06918ae"
BIRCH = "Caroline Birch", "a6500854-2f53-5a6f-b63f-a3c072838ebd"
GOSIA_OLEDZSKA = "Gosia Oledzska", "dc19ddb6-e563-5c1c-a11d-4c3716b3befc"
IGNACZAK = "Wojciech Ignaczak", "56ecef47-5ea7-5d81-8de8-3efb1e66c81b"
BRZEZINSKA = "Paulina Brzezi ska", "135d9b99-1deb-5d4c-bd28-8c5bd60df3eb"
GWOZDZ = "Kinga Gwozdz", "f2936893-0ca3-5314-b8fe-8f89595b93d0"
GRABARCZYK = "Jakub Grabarczyk", "3568ce18-bf1b-55b6-aefd-61f65f55b08c"
WIERZBICKI = "Marek Wierzbicki", "3e4ed48b-69aa-5d80-b014-c620b26bcc8a"


def placed(*rows):
    """Rows as (place, player), each player a (name, person id) pair or a bare name."""
    return tuple(Player(place, *(p if isinstance(p, tuple) else (p,))) for place, p in rows)


def tied(place, *players):
    """The given players all at one place."""
    return tuple((place, p) for p in players)


DIVISIONS = [
    Division("Open Freestyle Routines", "freestyle", "complete", placed(
        (1, GIELNICKI), (2, DUDZINSKI), (3, BUJKO), (4, BUBULA), (5, KALETA),
        (6, STANEK), (7, MICHALOWICZ), (8, SOBOTKA),
        *tied(9, OSTROWSKI, TENDERENDA), (11, MOSCISZEWSKI))),
    Division("Circle Contest", "freestyle", "complete", placed(
        (1, DUDZINSKI), (2, BUBULA), (3, BUJKO), (4, KALETA),
        *tied(5, OSTROWSKI, NICZYPORUK),
        *tied(7, STANEK, TUREK),
        *tied(9, NOWAK, SCIERSKI, SOBOTKA, KOCYCK),
        *tied(13, MICHALOWICZ, MOSCISZEWSKI, ROZEK, TENDERENDA),
        *tied(17, STACH, PICHURA, OLEDZKA))),
    Division("2 Square", "sideline", "complete", placed(
        (1, DEBSKI), (2, SOBOTKA), (3, DUDZINSKI), (4, KALETA),
        *tied(5, OSTROWSKI, BUDZIK, BUBULA, ROG),
        *tied(9, MICHALOWICZ, STACH, DEBSKA, KOCYCK, STANEK, NICZYPORUK, SCIERSKI,
              TENDERENDA),
        *tied(17, FRACZEK, BIRCH, NOWAK, MOSCISZEWSKI, GOSIA_OLEDZSKA, IGNACZAK,
              BRZEZINSKA, GWOZDZ))),
    Division("Golf", "golf", "partial", placed(
        (1, BUDZIK), (2, GRABARCZYK), (3, OSTROWSKI), (4, DUDZINSKI), (5, ROG),
        (6, WIERZBICKI), *tied(7, KALETA, STACH, SCIERSKI), (10, IGNACZAK),
        (11, MOSCISZEWSKI), (12, MICHALOWICZ), (13, DEBSKA), (14, BIRCH),
        (15, "Paula Brzezińska"))),
]

if __name__ == "__main__":
    rebuild("1336988107", "2012",
            {"Open Freestyle Routines": 10, "Circle Contest": 9, "2 Square": 7, "Golf": 13},
            DIVISIONS)
