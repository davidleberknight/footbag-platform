#!/usr/bin/env python3
"""
patch_placements_v163_rebuild_defrance2006_sick_big.py

Rebuilds Sick 3 at the 8e Open de France de Footbag 2006 (event 1149763452) and
restores the Big 1 contest beside it, from the page's results.

The page lists "Sick 3" with twelve places, then "Big 1" with eight, each player
followed by his trick on the next line. The lock had not read the Big 1
heading, so it filed places 1 to 5 of that list under Sick 3 (16 rows, two
players at several places), and read Max Boucoiran's second trick line,
"Spinning Simple Swirl", as a heading, filing Big 1 places 6 to 8 under a net
division of that name that the event never held. Both lock divisions are
replaced by the two contests the page lists.

Players keep the identities the lock gave them ("Matthias Schmidt" is the lock's
Matthias Lino Schmidt, "Max Boucoiran" its Maxime Boucoiran).

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v163_rebuild_defrance2006_sick_big.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

WAGNER = ("Jakob Wagner", "c90a00eb-95d7-5375-a769-b71cbce34d87")
DAOUK = ("Karim Daouk", "eb025239-b9ab-5cef-9307-7639f88a225a")
KALDANY = ("Serge Kaldany", "8983b558-9cb9-5a25-bb28-589435a8f34e")
ROSET = ("Joel Roset", "a16f307e-68d5-5ad4-be8f-234aeefc45fc")
REMY = ("Franck Rémy", "d31e8ab0-0924-5e2c-b3f8-560279e37c9a")
SCHMIDT = ("Matthias Lino Schmidt", "f52e0fe8-4eff-5532-9af4-14124f1e92ee")
BOUCOIRAN = ("Maxime Boucoiran", "8069a4cf-1543-5a0a-bf83-92edff9e120f")
CANADY = ("Daryl Canady", "cef01455-9290-53a6-9fab-a9c9dad8fc34")
MEYER = ("Daniel Meyer", "60c41b2e-1175-5698-99b7-6e5ee25bec58")
MASSELIS = ("Jeremy Masselis", "1f864e5e-28bc-5370-8f30-49bc3c65c64c")
TIFFOU = ("Augustin Tiffou", "4ea3ca6a-daf2-5ea6-aa76-f521e7cac688")
ROMITI = ("Julien Romiti", "ad56005f-3da3-5f45-99c3-a691e7e6773c")
VAN_VERRE = ("Wim Van Verre", "12b6e3c7-45ff-57a9-9846-7f17716552fa")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Sick 3", "freestyle", "complete", ranked(
        WAGNER, DAOUK, KALDANY, ROSET, REMY, SCHMIDT, BOUCOIRAN, CANADY, MEYER, MASSELIS,
        TIFFOU, ROMITI)),
    Division("Big 1", "freestyle", "complete", ranked(
        DAOUK, ROSET, KALDANY, SCHMIDT, BOUCOIRAN, VAN_VERRE, ROMITI, CANADY)),
]

if __name__ == "__main__":
    rebuild("1149763452", "2006", {"Sick 3": 16, "Spinning Simple Swirl": 3}, DIVISIONS)
