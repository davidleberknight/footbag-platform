#!/usr/bin/env python3
"""
patch_placements_v162_rebuild_defrance2005_freestyle.py

Rebuilds Open Singles Freestyle at the 7e Open de France de Footbag 2005 (event
1125936037) and restores the Big 1 and Sick 3 contests beside it, from the
page's results.

The page lists "Open Singles Freestyle" with places 1 to 7 one player each, then
"8. Dylan Fry, Wiktor Debski", "10. Franck Remy", "11. Manu Schmid, Charles
Dupuy", and four players each at 13 and 17: players tied at a place, as the
place number after each line shows. "Big 1" follows with six places, then "Sick
3" with ten. The lock had read neither later heading: it filed the Big 1 list
under Open Singles Freestyle (21 rows, two players at places 2 to 6, Yves
Kreil's Big 1 win lost) and had dropped Sick 3, and it held each tied line as
one team beside its first player, losing the others. Each tied player is now
his own row at the shared place.

Players keep the identities the lock gave them ("Renato Zuelli" is the lock's
Renatto Zülli, "Max Kerkoff" its Max Kerkhoff, "Philipp Schaefer" its Phillip
Schaefer); Wiktor Debski and Ian Pritchard, whom the lock held only inside a
team, are their persons-truth records.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v162_rebuild_defrance2005_freestyle.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

K_DAOUK = ("Karim Daouk", "eb025239-b9ab-5cef-9307-7639f88a225a")
KREIL = ("Yves Kreil", "b274fbcc-9283-5e2e-9c68-704f3212796e")
KALDANY = ("Serge Kaldany", "8983b558-9cb9-5a25-bb28-589435a8f34e")
SIEGERT = ("Stefan Siegert", "78d0c91f-b1ec-572e-855b-a7d3f706f8b7")
ZULLI = ("Renatto Zülli", "73961edb-d45f-5638-9401-1a0de345da6f")
WAGNER = ("Jakob Wagner", "c90a00eb-95d7-5375-a769-b71cbce34d87")
KERKHOFF = ("Max Kerkhoff", "ce7e0e5a-0d7f-542c-8d5d-fb4895184909")
AEBERLI = ("Tina Aeberli", "6c84f5b5-7da4-5b72-bdd7-453421a3c3d8")
HOFSTETTER = ("David Hofstetter", "6879d4b4-d8d3-5cb2-8e9e-65a82d3167e8")
GAJSEK = ("Nils Gajsek", "570cf2b8-8017-5964-8f1b-94f9525c7933")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Open Singles Freestyle", "freestyle", "complete", (
        Player(1, *K_DAOUK),
        Player(2, *KREIL),
        Player(3, *KALDANY),
        Player(4, *SIEGERT),
        Player(5, *ZULLI),
        Player(6, *WAGNER),
        Player(7, *KERKHOFF),
        Player(8, "Dylan Fry", "9aa9e85a-1dbb-54ad-8aed-10bd7e5719ad"),
        Player(8, "Wiktor Debski", "c917c04b-83fa-5c1a-8f2c-292f24db5616"),
        Player(10, "Franck Rémy", "d31e8ab0-0924-5e2c-b3f8-560279e37c9a"),
        Player(11, "Manu Schmid", "39ea5117-0f3d-54aa-91ce-326e4d1d3c83"),
        Player(11, "Charles Dupuy", "a6177af9-a854-56a6-a47a-083c3aacf209"),
        Player(13, "Phillip Schaefer", "1ef51b9d-a795-592e-8d0c-46184f784bf4"),
        Player(13, "Fred Touzelet", "414acac1-acb2-58f9-9c40-c0f8a8f2d70c"),
        Player(13, "Yves Mingard", "c4f49339-ef54-500b-bedc-3e3ae2e081e1"),
        Player(13, *GAJSEK),
        Player(17, "Silwan Daouk", "8000b520-2bfb-5767-86a7-b5c8eefc7651"),
        Player(17, *HOFSTETTER),
        Player(17, "Ian Pritchard", "b39aea2d-6370-5381-88ec-ffc5a9d3f9de"),
        Player(17, "Justin Eichenlaub", "c476f406-2f03-5f67-88aa-f90dcc36ac42"),
    )),
    Division("Big 1", "freestyle", "complete", ranked(
        KREIL, K_DAOUK, AEBERLI, KALDANY, KERKHOFF, SIEGERT)),
    Division("Sick 3", "freestyle", "complete", ranked(
        K_DAOUK, KREIL, SIEGERT, KALDANY, ZULLI, WAGNER, AEBERLI, HOFSTETTER, GAJSEK,
        KERKHOFF)),
]

if __name__ == "__main__":
    rebuild("1125936037", "2005", {"Open Singles Freestyle": 21}, DIVISIONS)
