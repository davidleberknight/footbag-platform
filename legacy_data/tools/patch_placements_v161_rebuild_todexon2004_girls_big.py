#!/usr/bin/env python3
"""
patch_placements_v161_rebuild_todexon2004_girls_big.py

Rebuilds Open Singles Freestyle at TODEXON 5 in 2004 (event 1070734498) and
restores the Girls and Big 1 contests beside it, from the page's results.

The page lists "Open singles freestyle" with ten places, then "Girls" with four,
and after Shred 30 and Sick 3 a "Big 1" list with three. The lock had read
neither the Girls nor the Big 1 heading: it filed the Girls list under Open
Singles Freestyle (14 rows, two players at each of places 1 to 4) and had lost
Big 1. Shred 30 and Sick 3 were read correctly and are left as they are.

Players keep the identities the lock already gave them; the page's damaged
Czech letters ("Va?ek Klouda", "Ale? Zelinka") are the lock's Vaclav Klouda and
Ales Zelinka, and "Honza Weber" its Jan Weber.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v161_rebuild_todexon2004_girls_big.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

KLOUDA = ("Vaclav Klouda", "98ce4e04-05ca-56ca-b8c6-83f51c164c89")
WEBER = ("Jan Weber", "1e09ba09-ec4b-5961-8b95-e0d638dc4f5c")
ZELINKA = ("Ales Zelinka", "f2e73bec-d859-51b9-8312-edb5a473e83e")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Open Singles Freestyle", "freestyle", "complete", ranked(
        KLOUDA,
        WEBER,
        ("Skyler Lon Smith", "11d216c3-891d-5728-981f-dc20ba381dd9"),
        ZELINKA,
        ("Samuel Hufschmidt", "36d4df82-6354-54fe-b2fe-da3383ca536a"),
        ("Pavel Cerveny", "23462c9a-29d4-578f-9cfc-19d9ba086f45"),
        ("Damian Budzik", "a3781ac2-c529-5316-b22b-2bdcfa67bb67"),
        ("Paul Cronjaeger", "be1b4187-c73a-58a6-beb7-1bba61be3f28"),
        ("Matthias Lino Schmidt", "f52e0fe8-4eff-5532-9af4-14124f1e92ee"),
        ("Alex Michelewski", "f83826ed-30c2-5608-9dad-50453e899eff"))),
    Division("Girls", "freestyle", "complete", ranked(
        ("Verena Lenneis", "205ca842-1055-506b-8c48-118afc6ae681"),
        ("Hannia Mickiewicz", "d31ec18e-4fa1-5538-8eac-b7d5fcab24c6"),
        ("Fine Schwengbeck", "93981cd5-55c5-5bc6-a418-3c9984e9cdb7"),
        ("Nora Locher", "2147dbe3-da70-55cd-a988-43bcec841389"))),
    Division("Big 1", "freestyle", "complete", ranked(ZELINKA, KLOUDA, WEBER)),
]

if __name__ == "__main__":
    rebuild("1070734498", "2004", {"Open Singles Freestyle": 14}, DIVISIONS)
