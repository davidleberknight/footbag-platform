#!/usr/bin/env python3
"""
patch_placements_v170_rebuild_polish2008_circle_square.py

Rebuilds Circle Contest at the 8th Annual Polish Footbag Championships 2008
(event 1219405634) and restores the 2-Square and Most Rippin' Run contests beside
it, from the page's "Manually Entered Results".

The page lists Circle Contest with places 1 to 23, then "2Square" with eight
players and "Most Rippin` Run" with three. The lock had read neither later
heading, so it filed all three lists under Circle Contest (34 rows, up to three
players at places 1 to 3 and eight at 5th). Each contest now holds its own list.

The Circle Contest list ends "23.Sylwia Kocyk" and, after a gap, "18.Sylwia Kocyk".
The page does not say which line stands, so both are kept, as the lock had them.

Players keep the identities the lock already gave them. "Jamski Wojciech" is the
lock's Wojciech Jamski and "Sylwia Kocyk" its Sylwia Kocyck; "Bartosz Rząsa" stays
unresolved, as the lock had him.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v170_rebuild_polish2008_circle_square.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

DUDZINSKI = "Arek Dudzinski", "c8b304b5-9268-54ef-8e11-3a1b8d2252d8"
WYSOCKI = "Kamil Wysocki", "565a1720-a819-5c05-b44e-0a53c2027237"
BUJKO = "Marcin Bujko", "4f0fcdbc-8dfe-51fc-b92c-b3cda4dd0c00"
BIARDA = "Michal Biarda", "437d9bc1-f872-5687-9191-689dccedb6d0"
OSTROWSKI = "Michal Ostrowski", "da3fbe76-ba2d-51ee-a019-97e7ba93089a"
GIELNICKI = "Damian Gielnicki", "ac1268dc-a961-568f-860e-63e9ea815c01"
BUBULA = "Bartosz Bubula", "e719220a-29e0-5844-869b-58c53a0b88b9"
KALETA = "Rafal Kaleta", "82c36f56-236f-4496-826b-cf59a6fcc4ed"
KALWAK = "Szymon Kalwak", "4ae1304e-960b-554f-8ce7-c59e0d7607b2"
NICZYPORUK = "Maciej Niczyporuk", "401af1f3-a976-5403-9740-210e2849f159"
STARON = "Marcin Staron", "21154756-b8d4-512e-872a-c5b206fac8d3"
SOBOTKA = "Krzysztof Sobótka", "ddf2f704-a4d2-5653-a82a-45987d37645c"
RYTELEWSKI = "Pawel Rytelewski", "0fb0d143-7399-55de-ac21-58b2f4227fbf"
IGNACZAK = "Wojciech Ignaczak", "56ecef47-5ea7-5d81-8de8-3efb1e66c81b"
GRABARCZYK = "Jakub Grabarczyk", "3568ce18-bf1b-55b6-aefd-61f65f55b08c"
JAMSKI = "Wojciech Jamski", "2fe08509-fcb3-5ecd-8828-40411bc4a036"
FRACZEK = "Pawel Fraczek", "9a45d2ec-cf90-5686-9e97-65d0b06918ae"
JURZYSTA = "Sebastian Jurzysta", "004e21dd-b3a5-5cb2-9600-e5d84454d823"
WILK = "Mariusz Wilk", "4ad82639-801d-5c4b-aae6-f07e5dfe67d2"
ZALEWSKI = "Marek Zalewski", "509aadba-dc64-537a-b98b-ca71889c9f2c"
CISEK = "Pawel Cisek", "603bbc2d-6488-5891-a942-b5c5c79e0018"
GADZINSKI = "Marcin Gadziński", "129c5d3b-cbda-52d5-a38f-d2cadc58715b"
KOCYCK = "Sylwia Kocyck", "152714dc-cf47-5412-aa32-f44c311de83e"
DEBSKI = "Wiktor Debski", "c917c04b-83fa-5c1a-8f2c-292f24db5616"


def placed(*rows):
    """Rows as (place, player), each player a (name, person id) pair or a bare name."""
    return tuple(Player(place, *(p if isinstance(p, tuple) else (p,))) for place, p in rows)


DIVISIONS = [
    Division("Circle Contest", "freestyle", "partial", placed(
        (1, DUDZINSKI), (2, WYSOCKI), (3, BUJKO), (4, BIARDA),
        (5, OSTROWSKI), (5, GIELNICKI), (5, BUBULA), (5, KALETA),
        (9, KALWAK), (9, NICZYPORUK), (9, STARON), (9, SOBOTKA),
        (12, RYTELEWSKI), (12, IGNACZAK), (12, GRABARCZYK), (12, JAMSKI), (12, FRACZEK),
        (12, "Bartosz Rząsa"),
        (18, JURZYSTA), (18, WILK), (18, ZALEWSKI), (18, CISEK), (18, GADZINSKI),
        (23, KOCYCK), (18, KOCYCK))),
    Division("2-Square", "sideline", "complete", placed(
        (1, KALWAK), (2, BIARDA), (3, DEBSKI), (4, OSTROWSKI),
        (5, WYSOCKI), (5, SOBOTKA), (5, JURZYSTA), (5, STARON))),
    Division("Most Rippin' Run", "freestyle", "complete", placed(
        (1, DUDZINSKI), (2, GIELNICKI), (3, BUJKO))),
]

if __name__ == "__main__":
    rebuild("1219405634", "2008", {"Circle Contest": 34}, DIVISIONS)
